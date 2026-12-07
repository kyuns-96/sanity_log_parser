import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import {
  AlertTriangle,
  Cable,
  Eye,
  FlipHorizontal2,
  FlipVertical2,
  Grid2x2,
  Lock,
  Maximize2,
  MousePointer2,
  Pentagon,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Scan,
  Scissors,
  Square,
  Trash2,
  Undo2,
  Unlock,
} from 'lucide-react'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import {
  flipOrientX,
  flipOrientY,
  offsetPolygonHalo,
  orientedSize,
  rotateOrient90,
  type Orient,
} from './floorplanApi'
import {
  TOP_BUS_PROTOCOL_COLORS,
  TOP_IO_INST,
  computeSubblockUtil,
  computeTopPlanSummary,
  evaluateTopPlanCollisions,
  resizeBusLinksForSubblock,
  subblockWorldBbox,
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

export type TopCanvasLayers = {
  internalMacros: boolean
  ports: boolean
  buses: boolean
  utilTint: boolean
  halo: boolean
  origOutline: boolean
  labels: boolean
}

interface DragState {
  kind: 'pan' | 'move' | 'resize' | 'poly-edge' | 'poly-vertex'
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
  moved: boolean
}

interface PolygonContextMenuState {
  x: number
  y: number
  instName: string
  kind: 'edge' | 'vertex'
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
  selectedBusId: string
  onSelectBusId: (busId: string) => void
  hoveredBusId: string
  onHoverBusId: (busId: string) => void
  focusConnectedOnly: boolean
  onToggleFocusConnectedOnly: () => void
  protocolFilter: TopBusProtocol | 'ALL'
  onPreviewPlanChange: (next: TopFloorplanPlan) => void
  onCommitPlanChange: (next: TopFloorplanPlan) => void
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  focusTarget?: { x: number; y: number; seq: number } | null
  onNotify?: (msg: string) => void
}

function pointsAttr(pts: [number, number][], dieH: number): string {
  return pts.map(([x, y]) => `${x.toFixed(2)},${(dieH - y).toFixed(2)}`).join(' ')
}

function snapValue(v: number, grid: number): number {
  if (grid <= 0) return Math.round(v * 10) / 10
  return Math.round(v / grid) * grid
}

function edgeNormalSvg(side: 'L' | 'R' | 'B' | 'T' | null): [number, number] {
  // SVG Y points downward, so world T (+Y) -> SVG -Y, world B (-Y) -> SVG +Y
  if (side === 'L') return [-1, 0]
  if (side === 'R') return [1, 0]
  if (side === 'T') return [0, -1]
  if (side === 'B') return [0, 1]
  return [0, 0]
}

type Side = 'L' | 'R' | 'B' | 'T'

const flipSide = (s: Side | null): Side | null =>
  !s ? null : s === 'L' ? 'R' : s === 'R' ? 'L' : s === 'B' ? 'T' : 'B'

/** Outward-facing edge of each bus endpoint (TOP IO pins face into the die). */
function busEndpointSides(bus: ResolvedTopBusGeometry): { src: Side | null; dst: Side | null } {
  return {
    src: bus.link.src_inst === TOP_IO_INST ? flipSide(bus.srcWorldSide) : bus.srcWorldSide,
    dst: bus.link.dst_inst === TOP_IO_INST ? flipSide(bus.dstWorldSide) : bus.dstWorldSide,
  }
}

/**
 * Lane index per bus endpoint so several buses leaving the same block edge fan out into
 * separate parallel tracks instead of stacking on one line. Lanes are ordered along the edge
 * (and by the far end) so neighbouring tracks do not cross.
 */
function computeBusLanes(buses: ResolvedTopBusGeometry[]): Map<string, { src: number; dst: number }> {
  const groups = new Map<string, { id: string; end: 'src' | 'dst'; key: number }[]>()
  const push = (inst: string, side: Side | null, id: string, end: 'src' | 'dst', along: number, far: number) => {
    const k = `${inst}::${side ?? '-'}`
    const list = groups.get(k) || []
    list.push({ id, end, key: along * 1e6 + far })
    groups.set(k, list)
  }
  for (const b of buses) {
    const { src, dst } = busEndpointSides(b)
    const horizS = src === 'L' || src === 'R'
    const horizD = dst === 'L' || dst === 'R'
    push(b.link.src_inst, src, b.link.id, 'src', horizS ? b.srcWorld[1] : b.srcWorld[0], horizS ? b.dstWorld[1] : b.dstWorld[0])
    push(b.link.dst_inst, dst, b.link.id, 'dst', horizD ? b.dstWorld[1] : b.dstWorld[0], horizD ? b.srcWorld[1] : b.srcWorld[0])
  }
  const out = new Map<string, { src: number; dst: number }>()
  for (const list of groups.values()) {
    list.sort((x, y) => x.key - y.key)
    list.forEach((e, i) => {
      const cur = out.get(e.id) || { src: 0, dst: 0 }
      cur[e.end] = i
      out.set(e.id, cur)
    })
  }
  return out
}

/**
 * Orthogonal (Manhattan) bus route in SVG coordinates: leave the source edge along its outward
 * normal, run horizontal/vertical segments only, and enter the destination edge along its normal.
 * `stubS`/`stubD` (world units) set how far each end runs straight out of its block edge; distinct
 * per-lane stubs keep parallel buses on separate tracks.
 */
function buildBusManhattanPath(
  bus: ResolvedTopBusGeometry,
  dieH: number,
  stubS: number,
  stubD: number,
  laneShift: number,
  labelT = 0.5,
): { d: string; midX: number; midY: number } {
  const S: [number, number] = [bus.srcWorld[0], dieH - bus.srcWorld[1]]
  const D: [number, number] = [bus.dstWorld[0], dieH - bus.dstWorld[1]]
  const sides = busEndpointSides(bus)
  const towardX = (from: number, to: number): Side => (to >= from ? 'R' : 'L')
  const sSide: Side = sides.src ?? towardX(S[0], D[0])
  const dSide: Side = sides.dst ?? towardX(D[0], S[0])
  const [snx, sny] = edgeNormalSvg(sSide)
  const [dnx, dny] = edgeNormalSvg(dSide)
  const sH = snx !== 0
  const dH = dnx !== 0
  const S1: [number, number] = [S[0] + snx * stubS, S[1] + sny * stubS]
  const D1: [number, number] = [D[0] + dnx * stubD, D[1] + dny * stubD]

  let pts: [number, number][]
  if (sH && dH) {
    const facing = (D[0] - S[0]) * snx > 0 && (S[0] - D[0]) * dnx > 0
    if (facing) {
      const mx = (S[0] + D[0]) / 2 + laneShift
      pts = [S, [mx, S[1]], [mx, D[1]], D]
    } else {
      const sameDir = snx === dnx
      const x = sameDir ? (snx > 0 ? Math.max(S1[0], D1[0]) : Math.min(S1[0], D1[0])) : S1[0]
      pts = sameDir
        ? [S, [x, S[1]], [x, D[1]], D]
        : [S, S1, [S1[0], (S[1] + D[1]) / 2 + laneShift], [D1[0], (S[1] + D[1]) / 2 + laneShift], D1, D]
    }
  } else if (!sH && !dH) {
    const facing = (D[1] - S[1]) * sny > 0 && (S[1] - D[1]) * dny > 0
    if (facing) {
      const my = (S[1] + D[1]) / 2 + laneShift
      pts = [S, [S[0], my], [D[0], my], D]
    } else {
      const sameDir = sny === dny
      const y = sameDir ? (sny > 0 ? Math.max(S1[1], D1[1]) : Math.min(S1[1], D1[1])) : S1[1]
      pts = sameDir
        ? [S, [S[0], y], [D[0], y], D]
        : [S, S1, [(S[0] + D[0]) / 2 + laneShift, S1[1]], [(S[0] + D[0]) / 2 + laneShift, D1[1]], D1, D]
    }
  } else {
    // One horizontal, one vertical end: a single L corner when it lies in front of both edges.
    const corner: [number, number] = sH ? [D[0], S[1]] : [S[0], D[1]]
    const inFrontS = sH ? (corner[0] - S[0]) * snx > 0 : (corner[1] - S[1]) * sny > 0
    const inFrontD = dH ? (corner[0] - D[0]) * dnx > 0 : (corner[1] - D[1]) * dny > 0
    if (inFrontS && inFrontD) {
      pts = [S, corner, D]
    } else {
      pts = sH ? [S, S1, [S1[0], D1[1]], D1, D] : [S, S1, [D1[0], S1[1]], D1, D]
    }
  }

  // Drop duplicate / collinear points so the path stays clean.
  const clean: [number, number][] = []
  for (const p of pts) {
    const last = clean[clean.length - 1]
    if (last && Math.abs(last[0] - p[0]) < 1e-6 && Math.abs(last[1] - p[1]) < 1e-6) continue
    if (clean.length >= 2) {
      const a = clean[clean.length - 2]
      const b = clean[clean.length - 1]
      if ((Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(b[0] - p[0]) < 1e-6) || (Math.abs(a[1] - b[1]) < 1e-6 && Math.abs(b[1] - p[1]) < 1e-6)) {
        clean[clean.length - 1] = p
        continue
      }
    }
    clean.push(p)
  }

  // Label anchor at `labelT` of the path length (0 = source end, 1 = destination end).
  const segLens = clean.slice(1).map((p, i) => Math.abs(p[0] - clean[i][0]) + Math.abs(p[1] - clean[i][1]))
  const total = segLens.reduce((x, y) => x + y, 0)
  let acc = 0
  let midX = (S[0] + D[0]) / 2
  let midY = (S[1] + D[1]) / 2
  for (let i = 0; i < segLens.length; i++) {
    if (acc + segLens[i] >= total * labelT && segLens[i] > 0) {
      const t = (total * labelT - acc) / segLens[i]
      midX = clean[i][0] + (clean[i + 1][0] - clean[i][0]) * t
      midY = clean[i][1] + (clean[i + 1][1] - clean[i][1]) * t
      break
    }
    acc += segLens[i]
  }
  return {
    d: clean.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' '),
    midX,
    midY,
  }
}

export function TopFloorplanCanvas({
  plan,
  bundlesByFpId,
  macroLayoutsByInst,
  resolvedBuses,
  selectedInst,
  onSelectInst,
  selectedBusId,
  onSelectBusId,
  hoveredBusId,
  onHoverBusId,
  focusConnectedOnly,
  onToggleFocusConnectedOnly,
  protocolFilter,
  onPreviewPlanChange,
  onCommitPlanChange,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  focusTarget,
  onNotify,
}: TopFloorplanCanvasProps) {
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDark = colorTheme === 'dark'

  const stageRef = useRef<HTMLDivElement | null>(null)
  const [stageSize, setStageSize] = useState({ w: 960, h: 680 })
  const [zoom, setZoom] = useState(1)
  const [panX, setPanX] = useState(0)
  const [panY, setPanY] = useState(0)
  const [snapGrid, setSnapGrid] = useState<number>(10)
  const [canvasMode, setCanvasMode] = useState<'edit' | 'polygon' | 'bus'>('edit')
  const [autoCarveL, setAutoCarveL] = useState(true)
  const [layers, setLayers] = useState<TopCanvasLayers>({
    internalMacros: true,
    ports: true,
    buses: true,
    utilTint: true,
    halo: true,
    origOutline: true,
    labels: true,
  })
  const [showLayerMenu, setShowLayerMenu] = useState(false)
  const [contextMenu, setContextMenu] = useState<PolygonContextMenuState | null>(null)
  const [hoveredEdgeIdx, setHoveredEdgeIdx] = useState<number | null>(null)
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
    setZoom(1)
    setPanX(0)
    setPanY(0)
  }, [])

  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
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
    const targetZoom = Math.max(zoomRef.current, 1.35)
    const effScale = baseScaleRef.current * targetZoom
    const { dieW: curDieW, dieH: curDieH } = dieSizeRef.current
    const svgX = focusTarget.x
    const svgY = curDieH - focusTarget.y
    const dieCenterX = curDieW * 0.5
    const dieCenterY = curDieH * 0.5
    setZoom(targetZoom)
    setPanX((dieCenterX - svgX) * effScale)
    setPanY((dieCenterY - svgY) * effScale)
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

  const visibleBuses = useMemo(() => {
    return resolvedBuses.filter(b => protocolFilter === 'ALL' || b.link.protocol === protocolFilter)
  }, [resolvedBuses, protocolFilter])
  const busLanes = useMemo(() => computeBusLanes(visibleBuses), [visibleBuses])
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

  const selectedSb = useMemo(
    () => plan.subblocks.find(s => s.inst_name === selectedInst) || null,
    [plan.subblocks, selectedInst],
  )

  const handleWheel = (e: ReactWheelEvent<SVGSVGElement>) => {
    e.preventDefault()
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top
    const factor = e.deltaY < 0 ? (e.shiftKey ? 1.32 : 1.16) : 1 / (e.shiftKey ? 1.32 : 1.16)
    const nextZoom = Math.max(0.25, Math.min(2000, zoom * factor))
    const ratio = nextZoom / zoom
    const cx = stageSize.w * 0.5
    const cy = stageSize.h * 0.5
    setPanX(prev => mx - cx - (mx - cx - prev) * ratio)
    setPanY(prev => my - cy - (my - cy - prev) * ratio)
    setZoom(nextZoom)
  }

  const startPan = (e: ReactPointerEvent) => {
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    dragRef.current = {
      kind: 'pan',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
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
    if (e.button === 2) return
    e.stopPropagation()
    setContextMenu(null)
    onSelectInst(sb.inst_name)
    if (canvasMode === 'bus' || sb.locked) return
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
      moved: false,
    }
  }

  const startResizeSubblock = (e: ReactPointerEvent, sb: TopSubblockEntry, handle: ResizeHandleKey) => {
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
    if (sb.locked || sb.kind !== 'subblock') return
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
    if (sb.locked || sb.kind !== 'subblock') return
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
    setCanvasMode('polygon')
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
    setCanvasMode('polygon')
    onNotify?.(`${sb.inst_name} 코너를 L자로 깎았습니다. 변·코너 핸들을 드래그해 세밀하게 조정하세요.`)
  }

  const handleResetRectAction = (sb: TopSubblockEntry) => {
    const nextSb = resetSubblockToRectangle(sb)
    commitSubblockGeometry(sb, nextSb)
    onNotify?.(`${sb.inst_name} 외곽을 직사각형으로 복원했습니다.`)
  }

  const handlePointerMove = (e: ReactPointerEvent) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const dxPx = e.clientX - drag.startClientX
    const dyPx = e.clientY - drag.startClientY
    if (!drag.moved && Math.hypot(dxPx, dyPx) < 3) return
    drag.moved = true

    if (drag.kind === 'pan') {
      setPanX(drag.startPanX + dxPx)
      setPanY(drag.startPanY + dyPx)
      return
    }

    const dxUm = dxPx / effScale
    const dyUm = -dyPx / effScale // SVG +Y is world -Y
    const curPlan = planRef.current
    const orig = drag.origSb
    const origBox = drag.origWorldBbox
    if (!orig || !origBox) return

    if (drag.kind === 'move') {
      let nextLlx = snapValue(orig.llx + dxUm, snapGrid)
      let nextLly = snapValue(orig.lly + dyUm, snapGrid)
      const [ow, oh] = orientedSize(orig.width, orig.height, orig.orient)

      // Smart edge snapping against Die & neighboring sub-blocks (within 18um screen-adjusted)
      const snapTol = Math.max(8, 12 / effScale)
      const guideXs: number[] = []
      const guideYs: number[] = []
      const targetXs = [0, dieW]
      const targetYs = [0, dieH]
      for (const other of curPlan.subblocks) {
        if (other.inst_name === orig.inst_name) continue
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
      setAlignGuides({ xs: guideXs, ys: guideYs })
      const nextSubblocks = curPlan.subblocks.map(s =>
        s.inst_name === orig.inst_name ? { ...s, llx: Math.round(nextLlx * 10) / 10, lly: Math.round(nextLly * 10) / 10 } : s,
      )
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
    if (
      (drag.kind === 'move' || drag.kind === 'resize' || drag.kind === 'poly-edge' || drag.kind === 'poly-vertex') &&
      drag.moved
    ) {
      onCommitPlanChange(planRef.current)
    }
    basePlanBeforeDragRef.current = null
  }

  const updateSelectedOrient = (fn: (o: Orient) => Orient) => {
    if (!selectedSb || selectedSb.locked) return
    const nextOrient = fn(selectedSb.orient)
    const [oldW, oldH] = orientedSize(selectedSb.width, selectedSb.height, selectedSb.orient)
    const [newW, newH] = orientedSize(selectedSb.width, selectedSb.height, nextOrient)
    // Keep center stationary on rotate/flip
    const cx = selectedSb.llx + oldW * 0.5
    const cy = selectedSb.lly + oldH * 0.5
    const nextLlx = Math.round((cx - newW * 0.5) * 10) / 10
    const nextLly = Math.round((cy - newH * 0.5) * 10) / 10
    const nextSubblocks = plan.subblocks.map(s =>
      s.inst_name === selectedSb.inst_name ? { ...s, orient: nextOrient, llx: nextLlx, lly: nextLly } : s,
    )
    onCommitPlanChange({ ...plan, subblocks: nextSubblocks })
  }

  const toggleSelectedLock = () => {
    if (!selectedSb) return
    const nextSubblocks = plan.subblocks.map(s =>
      s.inst_name === selectedSb.inst_name ? { ...s, locked: !s.locked } : s,
    )
    onCommitPlanChange({ ...plan, subblocks: nextSubblocks })
  }

  // Keyboard shortcuts (Undo/Redo, Fit, Rotate, Nudge)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) onRedo()
        else onUndo()
        return
      }
      if (e.key === 'Escape' && contextMenu) {
        setContextMenu(null)
        return
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === 'f' || e.key === 'F' || e.code === 'KeyF') {
          fitView()
        } else if ((e.key === 'r' || e.key === 'R') && selectedSb && !selectedSb.locked) {
          updateSelectedOrient(o => (e.shiftKey ? rotateOrient90(o) : rotateOrient90(rotateOrient90(rotateOrient90(o)))))
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  // Adaptive grid step in um
  const gridStepUm = useMemo(() => {
    const maxDim = Math.max(dieW, dieH)
    if (maxDim <= 1000) return 100
    if (maxDim <= 4000) return 200
    if (maxDim <= 10000) return 500
    return 1000
  }, [dieW, dieH])

  const diePoly = plan.die_polygon && plan.die_polygon.length >= 3
    ? plan.die_polygon
    : [[0, 0], [dieW, 0], [dieW, dieH], [0, dieH]] as [number, number][]

  const hasBusSpotlight = Boolean(selectedBusId || hoveredBusId || (selectedInst && (focusConnectedOnly || canvasMode === 'bus')))
  const liveHudSb = liveHud ? plan.subblocks.find(s => s.inst_name === liveHud.inst) : null
  const liveHudUtil = liveHudSb ? utilByInst.get(liveHudSb.inst_name) : null
  const liveHudMacroLayout = liveHudSb ? macroLayoutsByInst[liveHudSb.inst_name] : undefined
  const totalMacroOverflow = useMemo(
    () => Object.values(macroLayoutsByInst).reduce((s, r) => s + r.overflowCount, 0),
    [macroLayoutsByInst],
  )

  // Scale-invariant UI sizes in SVG world units
  const invS = 1 / Math.max(effScale, 0.01)
  const handleHalf = 5.5 * invS
  const baseFont = Math.max(10 * invS, Math.min(28 * invS, 12.5 * invS))

  const bgCanvas = isDark ? '#0f172a' : '#f1f5f9'
  const dieFill = isDark ? '#1e293b' : '#ffffff'
  const dieStroke = isDark ? '#94a3b8' : '#334155'
  const gridColor = isDark ? 'rgba(148,163,184,0.12)' : 'rgba(100,116,139,0.14)'

  return (
    <div className="fp-top-canvas-shell">
      {/* Top KPI summary bar */}
      <div className="fp-top-kpi-strip" aria-label="TOP Floorplan KPI 요약">
        <span className="fp-top-kpi-chip">
          <strong>Die</strong> {dieW.toFixed(0)} × {dieH.toFixed(0)} µm ({(summary.dieAreaUm2 / 1e6).toFixed(2)} mm²)
        </span>
        <span className="fp-top-kpi-chip">
          <strong>배치 점유</strong> {summary.packingRatioPct.toFixed(1)}% · 채널 여유 {summary.freeChannelPct.toFixed(1)}%
        </span>
        <span className={`fp-top-kpi-chip ${summary.overUtilBlockCount > 0 ? 'is-danger' : ''}`}>
          <strong>가중 Std Util</strong> {summary.weightedStdUtilPct !== null ? `${summary.weightedStdUtilPct.toFixed(1)}%` : '—'}
          {summary.weightedTotalUtilPct !== null ? ` (Tot ${summary.weightedTotalUtilPct.toFixed(1)}%)` : ''}
        </span>
        <span className={`fp-top-kpi-chip ${summary.detourBusCount > 0 ? 'is-warn' : ''}`}>
          <strong>Bus</strong> {summary.totalBusCount}개 · {summary.totalBusBits.toLocaleString()}b · WL {(summary.totalBusManhattanUm / 1000).toFixed(2)} mm
          {summary.detourBusCount > 0 ? ` · 우회 ${summary.detourBusCount}` : ''}
        </span>
        {(collisions.overlaps.length > 0 || collisions.outOfBounds.length > 0) && (
          <span className="fp-top-kpi-chip is-danger">
            <AlertTriangle size={12} aria-hidden="true" />
            겹침 {collisions.overlaps.length} · Die 이탈 {collisions.outOfBounds.length}
          </span>
        )}
        {totalMacroOverflow > 0 && (
          <span className="fp-top-kpi-chip is-danger" data-testid="top-kpi-macro-overflow">
            <AlertTriangle size={12} aria-hidden="true" />
            매크로 배치 불가 {totalMacroOverflow}건
          </span>
        )}
      </div>

      {/* Interactive CAD toolbar */}
      <div className="fp-top-toolbar" role="toolbar" aria-label="TOP 캔버스 도구">
        <div className="fp-top-toolbar-group">
          <button
            type="button"
            className={`fp-top-tbtn${canvasMode === 'edit' ? ' is-active' : ''}`}
            onClick={() => { setCanvasMode('edit'); setContextMenu(null) }}
            title="Sub-block 선택 · 이동 · 핸들 리사이즈 (변 우클릭으로 꼭짓점 추가 가능)"
          >
            <MousePointer2 size={13} /><span>이동 · 리사이즈</span>
          </button>
          <button
            type="button"
            className={`fp-top-tbtn${canvasMode === 'polygon' ? ' is-active' : ''}`}
            onClick={() => { setCanvasMode(m => (m === 'polygon' ? 'edit' : 'polygon')); setContextMenu(null) }}
            title="직교 폴리곤 편집: 변·꼭짓점 직접 드래그, 변 우클릭 꼭짓점 추가, 꼭짓점 우클릭 제거"
            data-testid="top-polygon-mode-btn"
          >
            <Pentagon size={13} /><span>폴리곤 편집</span>
          </button>
          <button
            type="button"
            className={`fp-top-tbtn${autoCarveL ? ' is-active' : ''}`}
            onClick={() => setAutoCarveL(v => !v)}
            title="리사이즈 시 매크로 때문에 더 못 줄이면 빈 영역을 자동으로 L자로 깎습니다"
            aria-pressed={autoCarveL}
            data-testid="top-auto-carve-l-btn"
          >
            <Scissors size={13} /><span>L자 자동 깎기</span>
          </button>
          <button
            type="button"
            className={`fp-top-tbtn${canvasMode === 'bus' ? ' is-active' : ''}`}
            onClick={() => {
              setCanvasMode('bus')
              setContextMenu(null)
              setLayers(prev => ({ ...prev, buses: true, ports: true }))
            }}
            title="블록 클릭 시 연결된 AHB/AXI/APB 버스만 강조해 포트 위치 검토"
          >
            <Cable size={13} /><span>버스 집중 검토</span>
          </button>
          <button
            type="button"
            className={`fp-top-tbtn${focusConnectedOnly ? ' is-active' : ''}`}
            onClick={onToggleFocusConnectedOnly}
            title="선택한 Sub-block에 연결된 버스만 강조하고 나머지는 흐리게 표시"
          >
            <span>선택 블록 버스만 강조</span>
          </button>
        </div>

        <div className="fp-top-toolbar-group">
          <label className="fp-top-snap-select" title="이동 및 크기 조절 스냅 그리드">
            <Grid2x2 size={12} />
            <select value={snapGrid} onChange={e => setSnapGrid(Number(e.target.value))}>
              <option value={0}>Snap OFF</option>
              <option value={5}>5 µm</option>
              <option value={10}>10 µm</option>
              <option value={25}>25 µm</option>
              <option value={50}>50 µm</option>
            </select>
          </label>

          {selectedSb && (
            <>
              <button
                type="button"
                className="fp-top-tbtn"
                disabled={selectedSb.locked}
                onClick={() => updateSelectedOrient(o => rotateOrient90(o))}
                title="선택 블록 반시계 90° 회전 (Shift+R)"
              >
                <RotateCcw size={13} />
              </button>
              <button
                type="button"
                className="fp-top-tbtn"
                disabled={selectedSb.locked}
                onClick={() => updateSelectedOrient(o => rotateOrient90(rotateOrient90(rotateOrient90(o))))}
                title="선택 블록 시계 90° 회전 (R)"
              >
                <RotateCw size={13} />
              </button>
              <button
                type="button"
                className="fp-top-tbtn"
                disabled={selectedSb.locked}
                onClick={() => updateSelectedOrient(flipOrientX)}
                title="선택 블록 좌우 반전 (MY)"
              >
                <FlipHorizontal2 size={13} />
              </button>
              <button
                type="button"
                className="fp-top-tbtn"
                disabled={selectedSb.locked}
                onClick={() => updateSelectedOrient(flipOrientY)}
                title="선택 블록 상하 반전 (MX)"
              >
                <FlipVertical2 size={13} />
              </button>
              <button
                type="button"
                className={`fp-top-tbtn${selectedSb.locked ? ' is-active' : ''}`}
                onClick={toggleSelectedLock}
                title={selectedSb.locked ? '위치/크기 잠금 해제' : '위치/크기 잠금'}
              >
                {selectedSb.locked ? <Lock size={13} /> : <Unlock size={13} />}
              </button>
            </>
          )}
        </div>

        <div className="fp-top-toolbar-group">
          <div className="fp-top-layer-wrap">
            <button
              type="button"
              className={`fp-top-tbtn${showLayerMenu ? ' is-active' : ''}`}
              onClick={() => setShowLayerMenu(v => !v)}
            >
              <Eye size={13} /><span>레이어</span>
            </button>
            {showLayerMenu && (
              <div className="fp-top-layer-popover">
                {(
                  [
                    ['buses', 'Port / Bus 연결선'],
                    ['ports', 'Sub-block 경계 포트'],
                    ['internalMacros', '실제 DB 내부 SRAM/IP'],
                    ['utilTint', 'Utilization 상태 채색'],
                    ['halo', 'Halo Keepout 영역'],
                    ['origOutline', '리사이즈 시 원본 DB 외곽'],
                    ['labels', '블록 · Util · 버스 라벨'],
                  ] as [keyof TopCanvasLayers, string][]
                ).map(([key, label]) => (
                  <label key={key} className="fp-top-layer-row">
                    <input
                      type="checkbox"
                      checked={layers[key]}
                      onChange={e => setLayers(prev => ({ ...prev, [key]: e.target.checked }))}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <button type="button" className="fp-top-tbtn" disabled={!canUndo} onClick={onUndo} title="실행 취소 (Ctrl+Z)">
            <Undo2 size={13} />
          </button>
          <button type="button" className="fp-top-tbtn" disabled={!canRedo} onClick={onRedo} title="다시 실행 (Ctrl+Shift+Z)">
            <Redo2 size={13} />
          </button>
          <button type="button" className="fp-top-tbtn" onClick={fitView} title="화면 맞춤 (F)">
            <Scan size={13} /><span>맞춤</span>
          </button>
          <span className="fp-top-zoom-pill">{Math.round(zoom * 100).toLocaleString()}%</span>
        </div>
      </div>

      {/* Main SVG Interactive Stage */}
      <div
        ref={stageRef}
        className="fp-top-stage"
        style={{ background: bgCanvas }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onClick={() => {
          if (showLayerMenu) setShowLayerMenu(false)
          if (contextMenu) setContextMenu(null)
        }}
      >
        <svg
          width={stageSize.w}
          height={stageSize.h}
          className="fp-top-svg"
          onWheel={handleWheel}
          onPointerDown={e => {
            if (contextMenu) setContextMenu(null)
            if (e.button === 1 || e.button === 2 || e.altKey || e.target === e.currentTarget) {
              if (e.target === e.currentTarget && e.button === 0) {
                onSelectInst('')
                onSelectBusId('')
              }
              startPan(e)
            }
          }}
          onContextMenu={e => e.preventDefault()}
        >
          <defs>
            <pattern id="fp-top-bb-hatch" width={14 * invS} height={14 * invS} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2={14 * invS} stroke={isDark ? 'rgba(148,163,184,0.2)' : 'rgba(71,85,105,0.14)'} strokeWidth={1.5 * invS} />
            </pattern>
            <pattern id="fp-top-err-hatch" width={10 * invS} height={10 * invS} patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
              <line x1="0" y1="0" x2="0" y2={10 * invS} stroke="rgba(220,38,38,0.45)" strokeWidth={2.5 * invS} />
            </pattern>
            {Object.entries(TOP_BUS_PROTOCOL_COLORS).map(([proto, col]) => (
              <marker
                key={proto}
                id={`fp-top-arrow-${proto}`}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill={col} />
              </marker>
            ))}
          </defs>

          <g transform={`translate(${originScreenX}, ${originScreenY}) scale(${effScale})`}>
            {/* Die background & outline */}
            <polygon
              points={pointsAttr(diePoly, dieH)}
              fill={dieFill}
              stroke={dieStroke}
              strokeWidth={2 * invS}
              onPointerDown={e => {
                if (e.button === 0) {
                  onSelectInst('')
                  onSelectBusId('')
                }
                startPan(e)
              }}
            />

            {/* Coordinate grid & axis ruler ticks */}
            {Array.from({ length: Math.floor(dieW / gridStepUm) + 1 }, (_, i) => i * gridStepUm).map(gx => (
              <g key={`gx-${gx}`} pointerEvents="none">
                <line x1={gx} y1={0} x2={gx} y2={dieH} stroke={gridColor} strokeWidth={1 * invS} />
                <text
                  x={gx}
                  y={dieH + 14 * invS}
                  textAnchor="middle"
                  fontSize={9.5 * invS}
                  fill={isDark ? '#94a3b8' : '#64748b'}
                >
                  {gx}
                </text>
              </g>
            ))}
            {Array.from({ length: Math.floor(dieH / gridStepUm) + 1 }, (_, i) => i * gridStepUm).map(gy => (
              <g key={`gy-${gy}`} pointerEvents="none">
                <line x1={0} y1={dieH - gy} x2={dieW} y2={dieH - gy} stroke={gridColor} strokeWidth={1 * invS} />
                <text
                  x={-8 * invS}
                  y={dieH - gy + 3 * invS}
                  textAnchor="end"
                  fontSize={9.5 * invS}
                  fill={isDark ? '#94a3b8' : '#64748b'}
                >
                  {gy}
                </text>
              </g>
            ))}

            {/* Alignment snap guides during move */}
            {alignGuides.xs.map(gx => (
              <line key={`agx-${gx}`} x1={gx} y1={-30 * invS} x2={gx} y2={dieH + 30 * invS} stroke="#0ea5e9" strokeWidth={1.3 * invS} strokeDasharray={`${5 * invS} ${3 * invS}`} pointerEvents="none" />
            ))}
            {alignGuides.ys.map(gy => (
              <line key={`agy-${gy}`} x1={-30 * invS} y1={dieH - gy} x2={dieW + 30 * invS} y2={dieH - gy} stroke="#0ea5e9" strokeWidth={1.3 * invS} strokeDasharray={`${5 * invS} ${3 * invS}`} pointerEvents="none" />
            ))}

            {/* TOP-level IO pins on die perimeter */}
            {layers.ports && plan.top_pins.map((pin, idx) => (
              <g key={`top-pin-${pin.name}-${idx}`} pointerEvents="none">
                <circle
                  cx={pin.x}
                  cy={dieH - pin.y}
                  r={3.8 * invS}
                  fill={pin.direction === 'OUTPUT' ? '#16a34a' : pin.direction === 'INPUT' ? '#2563eb' : '#d97706'}
                  stroke="#ffffff"
                  strokeWidth={1 * invS}
                />
                {layers.labels && zoom >= 0.8 && (
                  <text
                    x={pin.x + (pin.side === 'L' ? -7 * invS : pin.side === 'R' ? 7 * invS : 0)}
                    y={dieH - pin.y + (pin.side === 'T' ? -7 * invS : pin.side === 'B' ? 12 * invS : 3 * invS)}
                    textAnchor={pin.side === 'L' ? 'end' : pin.side === 'R' ? 'start' : 'middle'}
                    fontSize={9 * invS}
                    fill={isDark ? '#cbd5e1' : '#334155'}
                  >
                    {pin.name}
                  </text>
                )}
              </g>
            ))}

            {/* Sub-blocks & Hard IPs */}
            {plan.subblocks.map(sb => {
              const isSelected = sb.inst_name === selectedInst
              const isOob = collisions.oobSet.has(sb.inst_name)
              const isOverlap = collisions.overlapSet.has(sb.inst_name)
              const util = utilByInst.get(sb.inst_name)
              const utilColor = util ? utilSeverityColor(util.severity) : '#64748b'
              const worldPoly = subblockWorldPolygon(sb)
              const [wx0, wy0, wx1, wy1] = subblockWorldBbox(sb)
              const bw = wx1 - wx0
              const bh = wy1 - wy0
              const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
              const macroLayout = macroLayoutsByInst[sb.inst_name]
              const hasMacroOverflow = Boolean(macroLayout && macroLayout.overflowCount > 0)
              const [hl, hb, hr, ht] = sb.halo_um || [0, 0, 0, 0]

              // Determine fill tint: subtle utilization tint or block accent
              const baseFill = sb.kind === 'ip' || sb.kind === 'macro'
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

              // Scale factors for boundary ports inside resized sub-block (internal macros stay 1:1 fixed size)
              const origDbW = bundle ? Math.max(1e-6, bundle.die_bbox[2] - bundle.die_bbox[0]) : (sb.orig_db_width || sb.width)
              const origDbH = bundle ? Math.max(1e-6, bundle.die_bbox[3] - bundle.die_bbox[1]) : (sb.orig_db_height || sb.height)
              const dbSx = sb.width / origDbW
              const dbSy = sb.height / origDbH
              const isResizedFromDb = Boolean(
                sb.mode === 'real_db' && sb.orig_db_width && sb.orig_db_height &&
                (Math.abs(sb.width - sb.orig_db_width) > 0.5 || Math.abs(sb.height - sb.orig_db_height) > 0.5),
              )

              // Check if this block participates in selected bus
              const isBusPeer = layers.buses && busPeerInsts.has(sb.inst_name)

              const effectivePins = sb.mode === 'real_db' && bundle
                ? bundle.pins.map(p => ({
                    ...p,
                    x: (p.x - bundle.die_bbox[0]) * dbSx,
                    y: (p.y - bundle.die_bbox[1]) * dbSy,
                  }))
                : (sb.custom_pins || [])

              return (
                <g
                  key={sb.id}
                  data-top-inst={sb.inst_name}
                  style={{ cursor: canvasMode === 'edit' && !sb.locked ? 'move' : 'pointer' }}
                  onPointerDown={e => startMoveSubblock(e, sb)}
                >
                  {/* Halo outer keepout (polygon-aware for L/T-shaped sub-blocks) */}
                  {layers.halo && (hl > 0 || hb > 0 || hr > 0 || ht > 0) && (
                    sb.polygon && sb.polygon.length >= 3 ? (
                      <polygon
                        points={pointsAttr(offsetPolygonHalo(worldPoly, sb.halo_um), dieH)}
                        fill="none"
                        stroke={isOverlap ? '#dc2626' : (isDark ? 'rgba(148,163,184,0.35)' : 'rgba(100,116,139,0.35)')}
                        strokeWidth={1 * invS}
                        strokeDasharray={`${4 * invS} ${3 * invS}`}
                        pointerEvents="none"
                      />
                    ) : (
                      <rect
                        x={wx0 - hl}
                        y={dieH - (wy1 + ht)}
                        width={bw + hl + hr}
                        height={bh + hb + ht}
                        fill="none"
                        stroke={isOverlap ? '#dc2626' : (isDark ? 'rgba(148,163,184,0.35)' : 'rgba(100,116,139,0.35)')}
                        strokeWidth={1 * invS}
                        strokeDasharray={`${4 * invS} ${3 * invS}`}
                        pointerEvents="none"
                      />
                    )
                  )}

                  {/* Original DB outline ghost when resized (uses original die_polygon if L/T-shaped) */}
                  {layers.origOutline && isResizedFromDb && sb.orig_db_width && sb.orig_db_height && (() => {
                    const origStroke = isDark ? 'rgba(148,163,184,0.65)' : 'rgba(71,85,105,0.55)'
                    if (bundle && bundle.die_polygon && bundle.die_polygon.length >= 3) {
                      const ox0 = bundle.die_bbox[0]
                      const oy0 = bundle.die_bbox[1]
                      const origPts = bundle.die_polygon.map(([px, py]) =>
                        transformLocalToWorld(
                          px - ox0,
                          py - oy0,
                          sb.orig_db_width!,
                          sb.orig_db_height!,
                          sb.orient,
                          sb.llx,
                          sb.lly,
                        ),
                      )
                      return (
                        <polygon
                          points={pointsAttr(origPts, dieH)}
                          fill="none"
                          stroke={origStroke}
                          strokeWidth={1.4 * invS}
                          strokeDasharray={`${6 * invS} ${4 * invS}`}
                          pointerEvents="none"
                        />
                      )
                    }
                    const [oow, ooh] = orientedSize(sb.orig_db_width, sb.orig_db_height, sb.orient)
                    return (
                      <rect
                        x={sb.llx}
                        y={dieH - (sb.lly + ooh)}
                        width={oow}
                        height={ooh}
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
                    points={pointsAttr(worldPoly, dieH)}
                    fill={baseFill}
                    stroke={isBusPeer ? '#f59e0b' : strokeCol}
                    strokeWidth={(isSelected || isBusPeer ? 2.6 : sb.mode === 'real_db' ? 1.9 : 1.5) * invS}
                    strokeDasharray={sb.kind === 'subblock' && sb.mode === 'blackbox' && !isSelected ? `${7 * invS} ${4 * invS}` : undefined}
                  />

                  {/* Black-box diagonal hatch texture (only BLK sub-blocks; fixed Hard IP/Macro are drawn solid) */}
                  {sb.kind === 'subblock' && sb.mode === 'blackbox' && (
                    <polygon points={pointsAttr(worldPoly, dieH)} fill="url(#fp-top-bb-hatch)" pointerEvents="none" />
                  )}

                  {/* Collision / OOB hazard overlay */}
                  {(isOob || isOverlap) && (
                    <polygon points={pointsAttr(worldPoly, dieH)} fill="url(#fp-top-err-hatch)" pointerEvents="none" />
                  )}

                  {/* Real DB Internal Hard Macros (SRAM / IP / Macro): strictly fixed 1:1 physical size & orientation, auto-repositioned on resize */}
                  {layers.internalMacros && sb.mode === 'real_db' && macroLayout && macroLayout.macros.length > 0 && (() => {
                    const orderedMacros = [
                      ...macroLayout.macros.filter(pm => !pm.overflow),
                      ...macroLayout.macros.filter(pm => pm.overflow),
                    ]
                    return (
                      <g pointerEvents="none">
                        {orderedMacros.map((pm, mi) => {
                          const corners: [number, number][] = pm.localPolygon.map(([u, v]) =>
                            transformLocalToWorld(u, v, sb.width, sb.height, sb.orient, sb.llx, sb.lly),
                          )
                          const pts = pointsAttr(corners, dieH)
                          if (pm.overflow) {
                            return (
                              <g
                                key={`${sb.id}-im-${pm.macro.inst_name}-${mi}`}
                                data-internal-macro={pm.macro.inst_name}
                                data-macro-overflow="1"
                                data-macro-size={`${pm.width}x${pm.height}`}
                                data-macro-vertices={String(pm.localPolygon.length)}
                              >
                                <polygon
                                  points={pts}
                                  fill={isDark ? 'rgba(239,68,68,0.42)' : 'rgba(220,38,38,0.28)'}
                                  stroke={isDark ? '#f87171' : '#dc2626'}
                                  strokeWidth={1.6 * invS}
                                  strokeDasharray={`${4 * invS} ${2.5 * invS}`}
                                />
                                <polygon points={pts} fill="url(#fp-top-err-hatch)" />
                              </g>
                            )
                          }
                          const m = pm.macro
                          const mFill = m.kind === 'sram'
                            ? (isDark ? 'rgba(59,130,246,0.45)' : 'rgba(37,99,235,0.28)')
                            : m.kind === 'ip'
                              ? (isDark ? 'rgba(168,85,247,0.45)' : 'rgba(147,51,234,0.28)')
                              : (isDark ? 'rgba(20,184,166,0.42)' : 'rgba(13,148,136,0.26)')
                          const mStroke = m.kind === 'sram'
                            ? (isDark ? '#60a5fa' : '#2563eb')
                            : m.kind === 'ip'
                              ? (isDark ? '#c084fc' : '#9333ea')
                              : (isDark ? '#2dd4bf' : '#0f766e')
                          return (
                            <polygon
                              key={`${sb.id}-im-${pm.macro.inst_name}-${mi}`}
                              data-internal-macro={pm.macro.inst_name}
                              data-macro-overflow="0"
                              data-macro-relocated={pm.relocated ? '1' : '0'}
                              data-macro-size={`${pm.width}x${pm.height}`}
                              data-macro-vertices={String(pm.localPolygon.length)}
                              points={pts}
                              fill={mFill}
                              stroke={mStroke}
                              strokeWidth={0.85 * invS}
                              opacity={isDark ? 0.84 : 0.78}
                            />
                          )
                        })}
                      </g>
                    )
                  })()}

                  {/* Boundary Ports (Real DB pins or Black-box custom pins) */}
                  {layers.ports && effectivePins.length > 0 && (
                    <g pointerEvents="none">
                      {effectivePins.slice(0, 260).map((pin, pi) => {
                        const [pwX, pwY] = transformLocalToWorld(pin.x, pin.y, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
                        const pCol = pin.direction === 'OUTPUT' ? '#16a34a' : pin.direction === 'INPUT' ? '#2563eb' : '#d97706'
                        return (
                          <circle
                            key={`${sb.id}-p-${pi}`}
                            cx={pwX}
                            cy={dieH - pwY}
                            r={2.8 * invS}
                            fill={pCol}
                            stroke={isDark ? '#0f172a' : '#ffffff'}
                            strokeWidth={0.7 * invS}
                          />
                        )
                      })}
                    </g>
                  )}

                  {/* Center block card label + Live Utilization Badge */}
                  {layers.labels && (() => {
                    const cx = (wx0 + wx1) * 0.5
                    const cySvg = dieH - (wy0 + wy1) * 0.5
                    const screenW = bw * effScale
                    const screenH = bh * effScale
                    if (screenW < 42 || screenH < 28) return null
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
                    const desiredBadgeW = Math.max(92 * invS, (utilText.length * 6.8 + 18) * invS)
                    const badgeW = hasMacroOverflow ? desiredBadgeW : Math.min(bw * 0.92, desiredBadgeW)
                    const badgeH = 19 * invS
                    return (
                      <g pointerEvents="none">
                        {/* Mode badge (Black-box vs Real DB) */}
                        {screenH >= 68 && (
                          <text
                            x={wx0 + 8 * invS}
                            y={dieH - wy1 + 14 * invS}
                            fontSize={9 * invS}
                            fontWeight={700}
                            fill={sb.mode === 'real_db' ? (isDark ? '#93c5fd' : '#1d4ed8') : (isDark ? '#cbd5e1' : '#475569')}
                          >
                            {sb.mode === 'real_db'
                              ? `DB · ${sb.bound_block_name || sb.master}`
                              : sb.kind === 'ip'
                                ? 'HARD IP · 고정'
                                : sb.kind === 'macro'
                                  ? 'MACRO · 고정'
                                  : 'BLACK-BOX'}
                            {sb.locked ? ' 🔒' : ''}
                          </text>
                        )}
                        <text
                          x={cx}
                          y={cySvg - (screenH >= 64 ? 10 * invS : 0)}
                          textAnchor="middle"
                          fontSize={baseFont}
                          fontWeight={700}
                          fill={isDark ? '#f8fafc' : '#0f172a'}
                        >
                          {sb.inst_name}
                        </text>
                        {screenH >= 52 && (
                          <text
                            x={cx}
                            y={cySvg + 4 * invS}
                            textAnchor="middle"
                            fontSize={9.5 * invS}
                            fill={isDark ? '#cbd5e1' : '#475569'}
                          >
                            {sb.width.toFixed(0)} × {sb.height.toFixed(0)} µm · {sb.orient}
                          </text>
                        )}
                        {screenH >= 72 && utilText && sb.kind === 'subblock' && (
                          <g>
                            <rect
                              x={cx - badgeW * 0.5}
                              y={cySvg + 10 * invS}
                              width={badgeW}
                              height={badgeH}
                              rx={4 * invS}
                              fill={badgeFill}
                              opacity={0.92}
                            />
                            <text
                              x={cx}
                              y={cySvg + 23 * invS}
                              textAnchor="middle"
                              fontSize={9.5 * invS}
                              fontWeight={700}
                              fill="#ffffff"
                            >
                              {utilText}
                            </text>
                          </g>
                        )}
                      </g>
                    )
                  })()}
                </g>
              )
            })}

            {/* Port / Bus Connectivity Overlay */}
            {layers.buses && visibleBuses.map(bus => {
              const isBusFocused =
                bus.link.id === selectedBusId ||
                bus.link.id === hoveredBusId ||
                (Boolean(selectedInst) && (bus.link.src_inst === selectedInst || bus.link.dst_inst === selectedInst))
              const dimmed = hasBusSpotlight && !isBusFocused
              // A selected block isolates its own buses: everything else nearly disappears.
              const opacity = dimmed ? (selectedInst ? 0.06 : 0.14) : isBusFocused ? 0.96 : 0.6
              const thickness = (Math.min(5.5, 1.5 + Math.log2(Math.max(1, bus.link.bit_width)) * 0.55) + (isBusFocused ? 1.2 : 0)) * invS
              const lane = busLanes.get(bus.link.id) || { src: 0, dst: 0 }
              const laneGap = 7 * invS
              const laneShift = (lane.src % 2 === 0 ? 1 : -1) * Math.ceil(lane.src / 2) * laneGap
              const { d, midX, midY } = buildBusManhattanPath(
                bus,
                dieH,
                14 * invS + lane.src * laneGap,
                14 * invS + lane.dst * laneGap,
                laneShift,
                // With a block selected, pin each label near the peer block so neighbouring labels separate.
                selectedInst && !selectedBusId
                  ? (bus.link.src_inst === selectedInst ? 0.8 : bus.link.dst_inst === selectedInst ? 0.2 : 0.5)
                  : 0.5,
              )
              const strokeCol = bus.color
              const arrowId = `fp-top-arrow-${bus.link.protocol}`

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
                  {bus.srcSpanWorld && (
                    <line
                      x1={bus.srcSpanWorld[0][0]}
                      y1={dieH - bus.srcSpanWorld[0][1]}
                      x2={bus.srcSpanWorld[1][0]}
                      y2={dieH - bus.srcSpanWorld[1][1]}
                      stroke={strokeCol}
                      strokeWidth={(isBusFocused ? 7 : 4.5) * invS}
                      strokeLinecap="round"
                    />
                  )}
                  {bus.dstSpanWorld && (
                    <line
                      x1={bus.dstSpanWorld[0][0]}
                      y1={dieH - bus.dstSpanWorld[0][1]}
                      x2={bus.dstSpanWorld[1][0]}
                      y2={dieH - bus.dstSpanWorld[1][1]}
                      stroke={strokeCol}
                      strokeWidth={(isBusFocused ? 7 : 4.5) * invS}
                      strokeLinecap="round"
                    />
                  )}

                  {/* Wide invisible hit target for easy clicking */}
                  <path d={d} fill="none" stroke="transparent" strokeWidth={14 * invS} />

                  {/* White halo under highlighted bus for crisp legibility */}
                  {isBusFocused && (
                    <path
                      d={d}
                      fill="none"
                      stroke={isDark ? '#0f172a' : '#ffffff'}
                      strokeWidth={thickness + 3 * invS}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      opacity={0.85}
                    />
                  )}

                  {/* Main bus bundle: orthogonal (Manhattan) route */}
                  <path
                    d={d}
                    fill="none"
                    stroke={strokeCol}
                    strokeWidth={thickness}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={bus.facing === 'detour' ? `${8 * invS} ${4 * invS}` : undefined}
                    markerEnd={`url(#${arrowId})`}
                  />

                  {/* Endpoint port dots */}
                  <circle
                    cx={bus.srcWorld[0]}
                    cy={dieH - bus.srcWorld[1]}
                    r={(isBusFocused ? 4.8 : 3.4) * invS}
                    fill={strokeCol}
                    stroke="#ffffff"
                    strokeWidth={1.2 * invS}
                  />
                  <circle
                    cx={bus.dstWorld[0]}
                    cy={dieH - bus.dstWorld[1]}
                    r={(isBusFocused ? 4.8 : 3.4) * invS}
                    fill={strokeCol}
                    stroke="#ffffff"
                    strokeWidth={1.2 * invS}
                  />

                  {/* Pill label only for the selected/hovered bus or the selected block's buses */}
                  {layers.labels && isBusFocused && (() => {
                    // With a block selected, name the block on the other end so its connections read at a glance.
                    const peer = selectedInst && !selectedBusId
                      ? (bus.link.src_inst === selectedInst ? bus.link.dst_inst : bus.link.dst_inst === selectedInst ? bus.link.src_inst : '')
                      : ''
                    const peerName = peer === TOP_IO_INST ? 'TOP IO' : peer
                    const dirArrow = peer ? (bus.link.src_inst === selectedInst ? '→ ' : '← ') : ''
                    const labelText = `${dirArrow}${peerName ? `${peerName} · ` : ''}${bus.link.protocol} · ${bus.link.bus_name} (${bus.link.bit_width}b · ${Math.round(bus.manhattanUm)}µm)`
                    const pw = Math.max(76 * invS, (labelText.length * 5.7 + 16) * invS)
                    const ph = 18 * invS
                    return (
                      <g pointerEvents="none">
                        <rect
                          x={midX - pw * 0.5}
                          y={midY - ph * 0.5}
                          width={pw}
                          height={ph}
                          rx={4 * invS}
                          fill={bus.facing === 'detour' ? '#dc2626' : strokeCol}
                          stroke={isDark ? '#0f172a' : '#ffffff'}
                          strokeWidth={1.1 * invS}
                        />
                        <text
                          x={midX}
                          y={midY + 3.5 * invS}
                          textAnchor="middle"
                          fontSize={9 * invS}
                          fontWeight={700}
                          fill="#ffffff"
                        >
                          {labelText}
                        </text>
                      </g>
                    )
                  })()}
                </g>
              )
            })}

            {/* Selection Frame + Outer Resize Handles + Interactive Rectilinear Polygon Edge/Vertex Handles */}
            {(canvasMode === 'edit' || canvasMode === 'polygon') && selectedSb && !selectedSb.locked && (() => {
              const [wx0, wy0, wx1, wy1] = subblockWorldBbox(selectedSb)
              const canResizeSelected = selectedSb.kind === 'subblock'
              const localPoly = getSubblockLocalPolygon(selectedSb)
              const worldPolyPts = localPoly.map(([u, v]) =>
                transformLocalToWorld(u, v, selectedSb.width, selectedSb.height, selectedSb.orient, selectedSb.llx, selectedSb.lly),
              )
              const isPolygonShape = localPoly.length > 4
              const showOuterHandles = canResizeSelected && canvasMode === 'edit'
              const showPolyHandles = canResizeSelected && (canvasMode === 'polygon' || isPolygonShape)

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
                  {canvasMode === 'polygon' && canResizeSelected ? (
                    <polygon
                      points={pointsAttr(worldPolyPts, dieH)}
                      fill="none"
                      stroke="#0ea5e9"
                      strokeWidth={2.2 * invS}
                      pointerEvents="none"
                    />
                  ) : (
                    <rect
                      x={wx0}
                      y={dieH - wy1}
                      width={wx1 - wx0}
                      height={wy1 - wy0}
                      fill="none"
                      stroke="#2563eb"
                      strokeWidth={1.8 * invS}
                      strokeDasharray={canResizeSelected && !isPolygonShape ? undefined : `${5 * invS} ${3 * invS}`}
                      pointerEvents="none"
                    />
                  )}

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
                      // In edit mode, skip the 4 outer bbox corners (already have outer corner resize handles)
                      if (canvasMode === 'edit' && !isSplit && isOuterBboxCorner(px, py)) return null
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
              const w = Math.max(175 * invS, (txt.length * 6.4 + 22) * invS)
              const h = 24 * invS
              const cx = liveHud.x
              const topY = dieH - liveHud.y - h - 10 * invS
              const hudFill = hasOverflow
                ? '#dc2626'
                : liveHud.isAutoL
                  ? '#0284c7'
                  : liveHud.isClamped
                    ? '#d97706'
                    : utilSeverityColor(liveHudUtil.severity)
              return (
                <g pointerEvents="none" data-testid="top-live-hud">
                  <rect
                    x={cx - w * 0.5}
                    y={topY}
                    width={w}
                    height={h}
                    rx={5 * invS}
                    fill={hudFill}
                    stroke="#ffffff"
                    strokeWidth={1.4 * invS}
                  />
                  <text
                    x={cx}
                    y={topY + 15.5 * invS}
                    textAnchor="middle"
                    fontSize={10 * invS}
                    fontWeight={700}
                    fill="#ffffff"
                  >
                    {txt}
                  </text>
                </g>
              )
            })()}
          </g>
        </svg>

        {/* Right-click CAD Context Menu for Polygon Edge / Vertex Editing */}
        {contextMenu && (() => {
          const targetSb = plan.subblocks.find(s => s.inst_name === contextMenu.instName)
          if (!targetSb) return null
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
              aria-label="폴리곤 편집 메뉴"
              data-testid="top-polygon-context-menu"
              style={{ left: contextMenu.x, top: contextMenu.y }}
              onClick={e => e.stopPropagation()}
              onContextMenu={e => e.preventDefault()}
            >
              <div className="fp-top-ctx-header">
                <strong>{targetSb.inst_name}</strong>
                <span>{contextMenu.kind === 'edge' ? '변 편집' : contextMenu.isCollinear ? '분할 꼭짓점' : '코너 꼭짓점'}</span>
              </div>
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

        {/* Bottom-left Legend */}
        <div className="fp-top-legend-pill">
          <span className="fp-top-leg-item"><i style={{ background: '#16a34a' }} /> 적정</span>
          <span className="fp-top-leg-item"><i style={{ background: '#d97706' }} /> 주의</span>
          <span className="fp-top-leg-item"><i style={{ background: '#dc2626' }} /> 과밀/초과</span>
          <span className="fp-top-leg-sep">|</span>
          <span className="fp-top-leg-item"><i style={{ background: TOP_BUS_PROTOCOL_COLORS.AHB }} /> AHB</span>
          <span className="fp-top-leg-item"><i style={{ background: TOP_BUS_PROTOCOL_COLORS.AXI }} /> AXI</span>
          <span className="fp-top-leg-item"><i style={{ background: TOP_BUS_PROTOCOL_COLORS.APB }} /> APB</span>
          <span className="fp-top-leg-item"><i style={{ background: TOP_BUS_PROTOCOL_COLORS.CLK }} /> CLK</span>
          <span className="fp-top-leg-sep">|</span>
          <span className="fp-top-leg-hint"><Maximize2 size={11} /> 변 우클릭 = 꼭짓점 추가 · 꼭짓점 우클릭 = 제거 · 드래그 = L자/리사이즈</span>
        </div>
      </div>
    </div>
  )
}
