import { useEffect, useMemo, useState, useSyncExternalStore, type MouseEvent, type MutableRefObject } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronUp, Crosshair, Layers, Plus, Scissors, Square, Trash2, X } from 'lucide-react'
import {
  computeRegionStdUtilization,
  pointsBbox,
  utilSeverityTone,
  type InstanceStdUtilResult,
  type RegionStdUtilResult,
  type StdUtilRasterContext,
  type UtilProbeRegion,
} from '../stdUtilization'
import {
  isAxisAlignedRect,
  rectToPolygon,
  type BoundResizeHandle,
} from '../boundCommands'
import {
  ROI_CORNER_LABELS,
  carveRoiCornerNotch,
  countCornerVertices,
  ensureCcwRoi,
  findSuggestedRoiCarveCorner,
  hasRoiSplitVertices,
  insertRoiEdgeVertex,
  isCollinearVertex,
  isEditableRectilinearPolygonRoi,
  isPlainRectRoi,
  isRectilinearRoiPolygon,
  isReflexVertex,
  removeRoiVertex,
  resetRoiToRect,
  type RoiCornerKey,
} from '../utilProbePolygon'
import type { CanvasTool, DragState } from './types'
import {
  DASH_CLIP_THRESHOLD_PX,
  formatUm,
  makeSvgClipRect,
  polylinePerimeter,
  renderClippedDashedPolyline,
  svgRectCorners,
} from './helpers'
import { UtilTermTip } from '../UtilTermTip'
import { useTranslation } from 'react-i18next'

export interface UtilProbeTransformDraft {
  probeId: string
  points: [number, number][]
}

export interface UtilDraftSnapshot {
  rectDraft: [number, number, number, number] | null
  transformDraft: UtilProbeTransformDraft | null
}

export interface UtilDraftStore {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => UtilDraftSnapshot
  setRectDraft: (next: [number, number, number, number] | null) => void
  setTransformDraft: (next: UtilProbeTransformDraft | null) => void
  clearLiveDrafts: () => void
}

const EMPTY_UTIL_DRAFT_SNAPSHOT: UtilDraftSnapshot = {
  rectDraft: null,
  transformDraft: null,
}

export function createUtilDraftStore(): UtilDraftStore {
  let snap: UtilDraftSnapshot = EMPTY_UTIL_DRAFT_SNAPSHOT
  const listeners = new Set<() => void>()
  const emit = (next: UtilDraftSnapshot) => {
    snap = next
    for (const fn of listeners) fn()
  }
  return {
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => snap,
    setRectDraft: next => {
      const prev = snap.rectDraft
      if (
        prev === next
        || (prev && next && prev[0] === next[0] && prev[1] === next[1] && prev[2] === next[2] && prev[3] === next[3])
      ) return
      emit({ ...snap, rectDraft: next })
    },
    setTransformDraft: next => {
      const prev = snap.transformDraft
      if (
        prev === next
        || (
          prev
          && next
          && prev.probeId === next.probeId
          && prev.points.length === next.points.length
          && prev.points.every((pt, i) => pt[0] === next.points[i][0] && pt[1] === next.points[i][1])
        )
      ) return
      emit({ ...snap, transformDraft: next })
    },
    clearLiveDrafts: () => {
      if (!snap.rectDraft && !snap.transformDraft) return
      emit(EMPTY_UTIL_DRAFT_SNAPSHOT)
    },
  }
}

const NOOP_UTIL_DRAFT_STORE: UtilDraftStore = {
  subscribe: () => () => {},
  getSnapshot: () => EMPTY_UTIL_DRAFT_SNAPSHOT,
  setRectDraft: () => {},
  setTransformDraft: () => {},
  clearLiveDrafts: () => {},
}

interface RoiContextMenuState {
  x: number
  y: number
  probeId: string
  kind: 'edge' | 'vertex' | 'badge'
  edgeIndex?: number
  vertexIndex?: number
  clickUmX?: number
  clickUmY?: number
  suggestedCorner?: RoiCornerKey | null
  isCollinear?: boolean
  canRemoveVertex?: boolean
  isPolygon: boolean
  isRectilinear: boolean
}

export interface UtilProbeOverlayProps {
  stdUtilContext: StdUtilRasterContext | null
  utilProbes: UtilProbeRegion[]
  utilProbeResults: Map<string, RegionStdUtilResult>
  selectedUtilProbeId: string | null
  onSelectUtilProbe: (id: string | null) => void
  onUpdateUtilProbePoints: (probeId: string, points: [number, number][]) => void
  onDeleteUtilProbe: (id: string) => void
  onClearUtilProbes: () => void
  onFocusBbox: (bbox: [number, number, number, number]) => void
  onInspectInstanceFromProbe?: (path: string) => void
  utilDraftStore?: UtilDraftStore
  instanceUtilResult: InstanceStdUtilResult | null
  instanceUtilColor?: string
  selectedInstanceClusterId?: number | null
  onSelectInstanceCluster?: (clusterId: number | null) => void
  showInstanceTerritory?: boolean
  showInstanceOutliers?: boolean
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
  spaceRef: MutableRefObject<boolean>
  clientToUm: (clientX: number, clientY: number) => [number, number]
  stopArrowPan: () => void
  setCanvasDrag: (next: DragState | null) => void
  topInset?: number
}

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

function fmtArea(um2: number): string {
  if (um2 >= 1_000_000) return `${(um2 / 1_000_000).toFixed(2)} mm²`
  if (um2 >= 10_000) return `${(um2 / 1000).toFixed(1)}k µm²`
  if (um2 >= 100) return `${Math.round(um2).toLocaleString()} µm²`
  return `${um2.toFixed(1)} µm²`
}

function fmtPct(v: number | null): string {
  return v === null || !Number.isFinite(v) ? '—' : `${v.toFixed(1)}%`
}

function polygonsToSvgPath(polys: readonly [number, number][][]): string {
  const parts: string[] = []
  for (const poly of polys) {
    if (poly.length < 3) continue
    parts.push(
      `M ${poly[0][0]} ${-poly[0][1]} `
      + poly.slice(1).map(([x, y]) => `L ${x} ${-y}`).join(' ')
      + ' Z',
    )
  }
  return parts.join(' ')
}

export function UtilProbeOverlay({
  stdUtilContext,
  utilProbes,
  utilProbeResults,
  selectedUtilProbeId,
  onSelectUtilProbe,
  onUpdateUtilProbePoints,
  onDeleteUtilProbe,
  onClearUtilProbes,
  onFocusBbox,
  onInspectInstanceFromProbe,
  utilDraftStore = NOOP_UTIL_DRAFT_STORE,
  instanceUtilResult,
  instanceUtilColor = '#0284c7',
  selectedInstanceClusterId,
  onSelectInstanceCluster,
  showInstanceTerritory = false,
  showInstanceOutliers = false,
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
  spaceRef,
  clientToUm,
  stopArrowPan,
  setCanvasDrag,
  topInset = 0,
}: UtilProbeOverlayProps) {
  const { t } = useTranslation()
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [contextMenu, setContextMenu] = useState<RoiContextMenuState | null>(null)
  const {
    rectDraft: utilRectDraft,
    transformDraft: utilTransformDraft,
  } = useSyncExternalStore(utilDraftStore.subscribe, utilDraftStore.getSnapshot)

  useEffect(() => {
    if (!contextMenu) return
    const onDown = (e: globalThis.MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('.fp-util-ctx-menu')) return
      setContextMenu(null)
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null)
    }
    const close = () => setContextMenu(null)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [contextMenu])

  const visibleProbes = useMemo(
    () => utilProbes.filter(p => p.visible !== false),
    [utilProbes],
  )

  // Live preview STD Util while dragging a new Rect
  const liveRectPreview = useMemo(() => {
    if (!utilRectDraft || !stdUtilContext) return null
    const [x0, y0, x1, y1] = utilRectDraft
    if (x1 - x0 < 0.5 || y1 - y0 < 0.5) return null
    return computeRegionStdUtilization(stdUtilContext, [rectToPolygon(x0, y0, x1, y1)], {
      topN: 0,
      computePeak: false,
    })
  }, [utilRectDraft, stdUtilContext])

  const liveTransformPreview = useMemo(() => {
    if (!utilTransformDraft || !stdUtilContext) return null
    // Axis-aligned rect uses O(1) SAT (~0.001ms); skip heavy polygon re-rasterization mid-drag
    if (!isAxisAlignedRect(utilTransformDraft.points)) return null
    return computeRegionStdUtilization(stdUtilContext, [utilTransformDraft.points], {
      topN: 0,
      computePeak: false,
    })
  }, [utilTransformDraft, stdUtilContext])

  const activeProbe = useMemo(() => {
    if (!visibleProbes.length) return null
    return visibleProbes.find(p => p.id === selectedUtilProbeId) ?? visibleProbes[visibleProbes.length - 1]
  }, [visibleProbes, selectedUtilProbeId])

  const activeProbeResult = activeProbe
    ? (utilTransformDraft?.probeId === activeProbe.id && liveTransformPreview
        ? liveTransformPreview
        : utilProbeResults.get(activeProbe.id) ?? null)
    : null

  const hasInstanceClusters = Boolean(showInstanceTerritory && instanceUtilResult && instanceUtilResult.clusters.length > 0)
  const hasInstanceOutliers = Boolean(
    showInstanceOutliers
    && instanceUtilResult
    && !instanceUtilResult.options.includeOutliers
    && instanceUtilResult.outliers.length > 0,
  )
  const hasAnySvg =
    visibleProbes.length > 0
    || Boolean(utilRectDraft)
    || hasInstanceClusters
    || hasInstanceOutliers

  if (!hasAnySvg) return null

  const svgClipRect = makeSvgClipRect(vbX, vbY, vbW, vbH, Math.max(k * 16, 2))
  const allowInteract = !isOffscreenCapture && (tool === 'inspect' || tool === 'util')

  const openEdgeContextMenu = (e: MouseEvent<SVGElement>, probe: UtilProbeRegion, pts: [number, number][], edgeIndex: number) => {
    e.preventDefault()
    e.stopPropagation()
    if (!allowInteract) return
    onSelectUtilProbe(probe.id)
    const [ux, uy] = clientToUm(e.clientX, e.clientY)
    const isRectilinear = isRectilinearRoiPolygon(pts)
    const isPolygon = !isPlainRectRoi(pts)
    const suggestedCorner = isRectilinear ? findSuggestedRoiCarveCorner(pts, ux, uy) : null
    const menuW = 228
    const menuH = 168
    const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX))
    const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY))
    setContextMenu({
      x,
      y,
      probeId: probe.id,
      kind: 'edge',
      edgeIndex,
      clickUmX: ux,
      clickUmY: uy,
      suggestedCorner,
      isPolygon,
      isRectilinear,
    })
  }

  const openVertexContextMenu = (e: MouseEvent<SVGElement>, probe: UtilProbeRegion, pts: [number, number][], vertexIndex: number) => {
    e.preventDefault()
    e.stopPropagation()
    if (!allowInteract) return
    onSelectUtilProbe(probe.id)
    const isRectilinear = isRectilinearRoiPolygon(pts)
    const collinear = isRectilinear && isCollinearVertex(pts, vertexIndex)
    const canRemove = isRectilinear && (collinear || countCornerVertices(pts) > 4)
    const isPolygon = !isPlainRectRoi(pts)
    const menuW = 216
    const menuH = 148
    const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX))
    const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY))
    setContextMenu({
      x,
      y,
      probeId: probe.id,
      kind: 'vertex',
      vertexIndex,
      isCollinear: collinear,
      canRemoveVertex: canRemove,
      isPolygon,
      isRectilinear,
    })
  }

  const openBadgeContextMenu = (e: MouseEvent<SVGElement>, probe: UtilProbeRegion, pts: [number, number][]) => {
    e.preventDefault()
    e.stopPropagation()
    if (!allowInteract) return
    onSelectUtilProbe(probe.id)
    const menuW = 196
    const menuH = 96
    const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX))
    const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY))
    setContextMenu({
      x,
      y,
      probeId: probe.id,
      kind: 'badge',
      isPolygon: !isPlainRectRoi(pts),
      isRectilinear: isRectilinearRoiPolygon(pts),
    })
  }

  const includedClusters = instanceUtilResult
    ? (instanceUtilResult.options.includeOutliers
        ? [
            ...instanceUtilResult.clusters,
            ...instanceUtilResult.outliers.map(o => ({
              clusterId: -o.id,
              rank: instanceUtilResult.clusters.length + o.id,
              bbox: o.bbox,
              centroid: o.centroid,
              outlinePolygons: [rectToPolygon(o.bbox[0], o.bbox[1], o.bbox[2], o.bbox[3])],
              sharePct: o.sharePct,
              estimatedSelfCells: o.estimatedSelfCells,
              selfAreaUm2: o.selfAreaUm2,
              totalStdAreaUm2: 0,
              otherStdAreaUm2: 0,
              placeableAreaUm2: 0,
              grossAreaUm2: 0,
              effectiveTotalUtilPct: null,
              effectiveSelfUtilPct: null,
              effectiveOtherUtilPct: null,
              grossTotalUtilPct: null,
              selfPurityPct: null,
              isOutlier: true,
            })),
          ]
        : instanceUtilResult.clusters)
    : []

  return (
    <>
      <svg
        viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
        preserveAspectRatio="none"
        className="fp-util-overlay-svg"
        aria-hidden="true"
      >
        {/* 1. Active Instance Territory Clusters (dotted outline, OFF by default) & Outlier Markers (orange X, OFF by default) */}
        {instanceUtilResult && (hasInstanceClusters || hasInstanceOutliers) && (
          <g className="fp-util-inst-layer">
            {showInstanceTerritory && includedClusters.map((cl) => {
              const pathD = polygonsToSvgPath(cl.outlinePolygons)
              if (!pathD) return null
              const isSelected = selectedInstanceClusterId === cl.clusterId
              const isBboxMode = instanceUtilResult.options.territoryMode === 'bbox'
              const [cx0, , cx1, cy1] = cl.bbox
              const labelX = (cx0 + cx1) * 0.5
              const labelY = cy1
              const utilStr = cl.effectiveTotalUtilPct !== null ? `${cl.effectiveTotalUtilPct.toFixed(1)}%` : '—'
              const selfStr = cl.effectiveSelfUtilPct !== null ? t('자체 {{effectiveSelfUtilPct}}%', { effectiveSelfUtilPct: cl.effectiveSelfUtilPct.toFixed(1) }) : ''
              const badgeText = `#${cl.rank} (${cl.sharePct.toFixed(0)}%) · STD ${utilStr}${selfStr ? ` · ${selfStr}` : ''}`
              const badgeW = Math.max(96, badgeText.length * 6.3 + 14)

              const dashStr = isBboxMode ? `${px(6)} ${px(3.5)}` : `${px(4)} ${px(2.5)}`
              const dashPeriod = isBboxMode ? px(9.5) : px(6.5)
              const svgRings = cl.outlinePolygons.map(poly => poly.map(([x, y]) => [x, -y] as [number, number]))
              let totalPerim = 0
              for (const ring of svgRings) totalPerim += polylinePerimeter(ring, true)
              const clipInstDash = k > 0 && totalPerim / k > DASH_CLIP_THRESHOLD_PX

              return (
                <g key={`inst-cl-${cl.clusterId}`} data-util-cluster-id={cl.clusterId}>
                  <path
                    d={pathD}
                    fillRule="evenodd"
                    fill={instanceUtilColor}
                    fillOpacity={isSelected ? (isDarkTheme ? 0.24 : 0.18) : (isDarkTheme ? 0.14 : 0.10)}
                    stroke={clipInstDash ? 'none' : instanceUtilColor}
                    strokeWidth={clipInstDash ? undefined : px(isSelected ? 2.4 : 1.7)}
                    strokeOpacity={clipInstDash ? undefined : (isSelected ? 0.98 : 0.85)}
                    strokeDasharray={clipInstDash ? undefined : dashStr}
                    pointerEvents="none"
                  />
                  {clipInstDash && svgRings.map((ring, ri) =>
                    renderClippedDashedPolyline({
                      keyPrefix: `inst-cl-${cl.clusterId}-${ri}`,
                      svgPts: ring,
                      closed: true,
                      clipRect: svgClipRect,
                      stroke: instanceUtilColor,
                      strokeOpacity: isSelected ? 0.98 : 0.85,
                      strokeWidth: px(isSelected ? 2.4 : 1.7),
                      dashArray: dashStr,
                      dashPeriod,
                    }),
                  )}
                  {!isOffscreenCapture && tool !== 'capture' && onSelectInstanceCluster && (
                    <path
                      d={pathD}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={px(10)}
                      pointerEvents="stroke"
                      style={{ cursor: 'pointer' }}
                      onMouseDown={e => {
                        if (e.button !== 0 || spaceRef.current) return
                        e.stopPropagation()
                        onSelectInstanceCluster(isSelected ? null : cl.clusterId)
                      }}
                    />
                  )}
                  <g transform={screen(labelX, -labelY)} pointerEvents="none">
                    <rect
                      x={-badgeW * 0.5}
                      y={-22}
                      width={badgeW}
                      height={18}
                      rx={4}
                      fill={isDarkTheme ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.94)'}
                      stroke={instanceUtilColor}
                      strokeWidth={isSelected ? 1.6 : 1.1}
                    />
                    <text
                      x={0}
                      y={-9.5}
                      textAnchor="middle"
                      className="fp-util-badge-txt"
                      fill={isDarkTheme ? '#f8fafc' : '#0f172a'}
                    >
                      {badgeText}
                    </text>
                  </g>
                </g>
              )
            })}

            {/* Excluded Outlier Markers (OFF by default, hover explains purpose) */}
            {showInstanceOutliers && !instanceUtilResult.options.includeOutliers && instanceUtilResult.outliers.map(out => {
              const [ox, oy] = out.centroid
              return (
                <g
                  key={`inst-out-${out.id}`}
                  transform={screen(ox, -oy)}
                  pointerEvents={isOffscreenCapture ? 'none' : 'all'}
                  className="fp-util-outlier-marker"
                  style={isOffscreenCapture ? undefined : { cursor: 'help' }}
                >
                  <title>{t('떨어진 셀 이탈 #{{id}} (~{{estimatedSelfCells}} cells · {{sharePct}}%) — Util 계산에서 자동 제외됨', { id: out.id, estimatedSelfCells: out.estimatedSelfCells, sharePct: out.sharePct.toFixed(2) })}</title>
                  <circle
                    cx={0}
                    cy={0}
                    r={6}
                    fill={isDarkTheme ? 'rgba(245, 158, 11, 0.22)' : 'rgba(245, 158, 11, 0.28)'}
                    stroke="#f59e0b"
                    strokeWidth={1.4}
                    strokeDasharray="2.5 2"
                  />
                  <line x1={-3} y1={-3} x2={3} y2={3} stroke="#f59e0b" strokeWidth={1.2} />
                  <line x1={3} y1={-3} x2={-3} y2={3} stroke="#f59e0b" strokeWidth={1.2} />
                </g>
              )
            })}
          </g>
        )}

        {/* 2. Pinned User ROI Utilization Probes */}
        {visibleProbes.map(probe => {
          const isTransforming = utilTransformDraft?.probeId === probe.id
          const rawPts = isTransforming && utilTransformDraft ? utilTransformDraft.points : probe.points
          if (rawPts.length < 3) return null
          const isRectilinear = isRectilinearRoiPolygon(rawPts)
          const pts = isRectilinear ? ensureCcwRoi(rawPts) : rawPts
          const isSelected = activeProbe?.id === probe.id
          const res = isTransforming && liveTransformPreview ? liveTransformPreview : utilProbeResults.get(probe.id)
          const [bx0, by0, bx1, by1] = pointsBbox(pts)
          const plainRect = isPlainRectRoi(pts) ? isAxisAlignedRect(pts) : null
          const isPolyEdit = isEditableRectilinearPolygonRoi(pts)
          const ptsStr = pts.map(([x, y]) => `${x},${-y}`).join(' ')
          const showRectHandles = allowInteract && isSelected && plainRect !== null
          const showPolyHandles = allowInteract && isSelected && isPolyEdit

          const effLabel = res ? fmtPct(res.effectiveUtilPct) : '…'
          const grossLabel = res && res.grossUtilPct !== null && res.effectiveUtilPct !== null && Math.abs(res.effectiveUtilPct - res.grossUtilPct) >= 0.5
            ? ` (Gross ${res.grossUtilPct.toFixed(1)}%)`
            : ''
          const badgeText = `${probe.label} · STD ${effLabel}${grossLabel}`
          const badgeW = Math.max(92, badgeText.length * 6.4 + 14)

          const startMove = (e: MouseEvent<SVGElement>) => {
            if (!allowInteract || spaceRef.current) return
            if (e.button === 2) {
              e.preventDefault()
              e.stopPropagation()
              return
            }
            if (e.button !== 0) return
            e.preventDefault()
            e.stopPropagation()
            setContextMenu(null)
            onSelectUtilProbe(probe.id)
            const [ux, uy] = clientToUm(e.clientX, e.clientY)
            stopArrowPan()
            setCanvasDrag({
              kind: 'util-move',
              probeId: probe.id,
              startUmX: ux,
              startUmY: uy,
              origPoints: pts.map(([x, y]) => [x, y] as [number, number]),
              moved: false,
            })
          }

          const svgPts = pts.map(([x, y]) => [x, -y] as [number, number])
          const clipProbeDash = k > 0 && polylinePerimeter(svgPts, true) / k > DASH_CLIP_THRESHOLD_PX

          return (
            <g key={probe.id} data-util-probe-id={probe.id}>
              <polygon
                points={ptsStr}
                fill={probe.color}
                fillOpacity={isSelected ? (isDarkTheme ? 0.18 : 0.13) : (isDarkTheme ? 0.11 : 0.08)}
                stroke={clipProbeDash ? 'none' : probe.color}
                strokeWidth={clipProbeDash ? undefined : px(isSelected ? 2.2 : 1.6)}
                strokeOpacity={clipProbeDash ? undefined : (isSelected ? 0.96 : 0.85)}
                strokeDasharray={clipProbeDash ? undefined : `${px(6)} ${px(3)}`}
                pointerEvents="none"
              />
              {clipProbeDash && renderClippedDashedPolyline({
                keyPrefix: `util-probe-${probe.id}`,
                svgPts,
                closed: true,
                clipRect: svgClipRect,
                stroke: probe.color,
                strokeOpacity: isSelected ? 0.96 : 0.85,
                strokeWidth: px(isSelected ? 2.2 : 1.6),
                dashArray: `${px(6)} ${px(3)}`,
                dashPeriod: px(9),
              })}

              {/* Per-edge interactive hit targets (Right-click any edge to add vertex / carve L-corner; drag split edges in polygon mode) */}
              {allowInteract && pts.map((a, ei) => {
                const b = pts[(ei + 1) % pts.length]
                const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
                const canDragEdge = showPolyHandles && isRectilinear
                const edgeLenUm = Math.hypot(b[0] - a[0], b[1] - a[1])
                const midX = (a[0] + b[0]) * 0.5
                const midY = (a[1] + b[1]) * 0.5
                return (
                  <g key={`edge-${ei}`}>
                    <line
                      x1={a[0]}
                      y1={-a[1]}
                      x2={b[0]}
                      y2={-b[1]}
                      stroke="transparent"
                      strokeWidth={px(12)}
                      pointerEvents="stroke"
                      data-util-edge={ei}
                      style={{ cursor: canDragEdge ? (isVert ? 'ew-resize' : 'ns-resize') : 'move' }}
                      onMouseDown={e => {
                        if (!allowInteract || spaceRef.current) return
                        if (e.button === 2) {
                          e.preventDefault()
                          e.stopPropagation()
                          return
                        }
                        if (e.button !== 0) return
                        if (canDragEdge) {
                          e.preventDefault()
                          e.stopPropagation()
                          setContextMenu(null)
                          onSelectUtilProbe(probe.id)
                          stopArrowPan()
                          setCanvasDrag({
                            kind: 'util-poly-edge',
                            probeId: probe.id,
                            edgeIndex: ei,
                            origPoints: pts.map(([x, y]) => [x, y] as [number, number]),
                            isVert,
                            origCoord: isVert ? a[0] : a[1],
                            moved: false,
                          })
                        } else {
                          startMove(e)
                        }
                      }}
                      onContextMenu={e => openEdgeContextMenu(e, probe, pts, ei)}
                    >
                      <title>
                        {canDragEdge
                          ? t('변 드래그: 90° 직교 이동 · 변 우클릭: 꼭짓점 추가 / L자 깎기')
                          : t('드래그: 영역 이동 · 변 우클릭: 꼭짓점 추가 (변 분할) / L자 깎기')}
                      </title>
                    </line>
                    {canDragEdge && edgeLenUm >= px(20) && (
                      <g
                        transform={screen(midX, -midY)}
                        pointerEvents="all"
                        data-util-edge-handle={ei}
                        style={{ cursor: isVert ? 'ew-resize' : 'ns-resize' }}
                        onMouseDown={e => {
                          if (!allowInteract || spaceRef.current) return
                          if (e.button === 2) {
                            e.preventDefault()
                            e.stopPropagation()
                            return
                          }
                          if (e.button !== 0) return
                          e.preventDefault()
                          e.stopPropagation()
                          setContextMenu(null)
                          onSelectUtilProbe(probe.id)
                          stopArrowPan()
                          setCanvasDrag({
                            kind: 'util-poly-edge',
                            probeId: probe.id,
                            edgeIndex: ei,
                            origPoints: pts.map(([x, y]) => [x, y] as [number, number]),
                            isVert,
                            origCoord: isVert ? a[0] : a[1],
                            moved: false,
                          })
                        }}
                        onContextMenu={e => openEdgeContextMenu(e, probe, pts, ei)}
                      >
                        <rect x={-9} y={-9} width={18} height={18} fill="transparent" />
                        <rect
                          x={isVert ? -2.5 : -7}
                          y={isVert ? -7 : -2.5}
                          width={isVert ? 5 : 14}
                          height={isVert ? 14 : 5}
                          rx={2.5}
                          fill={isDarkTheme ? '#0f172a' : '#ffffff'}
                          stroke={probe.color}
                          strokeWidth={1.5}
                        />
                      </g>
                    )}
                  </g>
                )
              })}

              {/* Corner badge anchored at top-left of probe (always moves the whole ROI) */}
              <g transform={screen(bx0, -by1)} pointerEvents={allowInteract ? 'all' : 'none'}>
                <rect
                  x={0}
                  y={-22}
                  width={badgeW}
                  height={18}
                  rx={4}
                  fill={isDarkTheme ? 'rgba(15, 23, 42, 0.94)' : 'rgba(255, 255, 255, 0.96)'}
                  stroke={probe.color}
                  strokeWidth={isSelected ? 1.6 : 1.15}
                  style={allowInteract ? { cursor: 'move' } : undefined}
                  onMouseDown={startMove}
                  onContextMenu={e => openBadgeContextMenu(e, probe, pts)}
                />
                <text
                  x={7}
                  y={-9.5}
                  className="fp-util-badge-txt"
                  fill={isDarkTheme ? '#f8fafc' : '#0f172a'}
                  pointerEvents="none"
                >
                  {badgeText}
                </text>
              </g>

              {/* Dimension cue while transforming */}
              {isTransforming && (
                <g transform={screen((bx0 + bx1) * 0.5, -by0)} pointerEvents="none">
                  <rect x={-48} y={4} width={96} height={17} rx={4} fill="rgba(15, 23, 42, 0.88)" stroke={probe.color} strokeWidth={1} />
                  <text x={0} y={16} textAnchor="middle" className="fp-util-badge-txt" fill="#f8fafc">
                    {formatUm(bx1 - bx0)}×{formatUm(by1 - by0)}µm
                  </text>
                </g>
              )}

              {/* 8 resize handles for selected plain rectangular probe */}
              {showRectHandles && plainRect && (() => {
                const [rx0, ry0, rx1, ry1] = plainRect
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
                        data-util-handle={h.key}
                        onMouseDown={e => {
                          if (e.button === 2) {
                            e.preventDefault()
                            e.stopPropagation()
                            return
                          }
                          if (e.button !== 0 || spaceRef.current) return
                          e.preventDefault()
                          e.stopPropagation()
                          setContextMenu(null)
                          stopArrowPan()
                          setCanvasDrag({
                            kind: 'util-resize',
                            probeId: probe.id,
                            handle: h.key,
                            origBbox: plainRect,
                            moved: false,
                          })
                        }}
                        onContextMenu={e => openBadgeContextMenu(e, probe, pts)}
                      >
                        <rect x={-9} y={-9} width={18} height={18} fill="transparent" />
                        <rect
                          x={-3.5}
                          y={-3.5}
                          width={7}
                          height={7}
                          rx={1.5}
                          fill={isDarkTheme ? '#0f172a' : '#ffffff'}
                          stroke={probe.color}
                          strokeWidth={1.6}
                        />
                      </g>
                    ))}
                  </g>
                )
              })()}

              {/* Rectilinear polygon vertex handles (TOP Planning style: split diamond + draggable 90° corners/notches) */}
              {showPolyHandles && (
                <g className="fp-ubound-interactive-only">
                  {pts.map(([vx, vy], vi) => {
                    const collinear = isCollinearVertex(pts, vi)
                    const reflex = !collinear && isReflexVertex(pts, vi)
                    return (
                      <g
                        key={`v-${vi}`}
                        transform={screen(vx, -vy)}
                        pointerEvents="all"
                        data-util-vertex={vi}
                        data-util-vertex-split={collinear ? '1' : '0'}
                        data-util-vertex-notch={reflex ? '1' : '0'}
                        style={{ cursor: collinear ? 'context-menu' : 'move' }}
                        onMouseDown={e => {
                          if (e.button === 2) {
                            e.preventDefault()
                            e.stopPropagation()
                            return
                          }
                          if (collinear || e.button !== 0 || spaceRef.current) return
                          e.preventDefault()
                          e.stopPropagation()
                          setContextMenu(null)
                          onSelectUtilProbe(probe.id)
                          stopArrowPan()
                          setCanvasDrag({
                            kind: 'util-poly-vertex',
                            probeId: probe.id,
                            vertexIndex: vi,
                            origPoints: pts.map(([x, y]) => [x, y] as [number, number]),
                            origX: vx,
                            origY: vy,
                            moved: false,
                          })
                        }}
                        onContextMenu={e => openVertexContextMenu(e, probe, pts, vi)}
                      >
                        <title>
                          {collinear
                            ? t('분할 꼭짓점 — 양쪽 변을 드래그해 L자/계단형 조정 · 우클릭 제거')
                            : t('코너 꼭짓점 — 드래그해 인접 변 동시 조정 · 우클릭 제거')}
                        </title>
                        <rect x={-9} y={-9} width={18} height={18} fill="transparent" />
                        {collinear ? (
                          <rect
                            x={-4}
                            y={-4}
                            width={8}
                            height={8}
                            rx={1}
                            transform="rotate(45)"
                            fill="#f59e0b"
                            stroke={isDarkTheme ? '#0f172a' : '#ffffff'}
                            strokeWidth={1.5}
                          />
                        ) : (
                          <rect
                            x={-4}
                            y={-4}
                            width={8}
                            height={8}
                            rx={reflex ? 4 : 1.5}
                            fill={reflex ? '#f59e0b' : (isDarkTheme ? '#0f172a' : '#ffffff')}
                            stroke={reflex ? '#ffffff' : probe.color}
                            strokeWidth={1.6}
                          />
                        )}
                      </g>
                    )
                  })}
                </g>
              )}
            </g>
          )
        })}

        {/* 3. Live Rect Draw Draft */}
        {utilRectDraft && (() => {
          const [dx0, dy0, dx1, dy1] = utilRectDraft
          const dw = dx1 - dx0
          const dh = dy1 - dy0
          const utilTxt = liveRectPreview
            ? ` · STD ${fmtPct(liveRectPreview.effectiveUtilPct)}${liveRectPreview.grossUtilPct !== null ? ` (Gross ${liveRectPreview.grossUtilPct.toFixed(1)}%)` : ''}`
            : ''
          const lbl = `${formatUm(dw)}×${formatUm(dh)}µm${utilTxt}`
          const lblW = Math.max(110, lbl.length * 6.5 + 14)
          const rw = Math.max(px(1), dw)
          const rh = Math.max(px(1), dh)
          const clipDraftDash = k > 0 && (2 * (rw + rh)) / k > DASH_CLIP_THRESHOLD_PX
          return (
            <g pointerEvents="none" className="fp-ubound-interactive-only">
              <rect
                x={dx0}
                y={-dy1}
                width={rw}
                height={rh}
                fill="#06b6d4"
                fillOpacity={0.14}
                stroke={clipDraftDash ? 'none' : '#06b6d4'}
                strokeWidth={clipDraftDash ? undefined : px(2.2)}
                strokeDasharray={clipDraftDash ? undefined : `${px(6)} ${px(3.5)}`}
              />
              {clipDraftDash && renderClippedDashedPolyline({
                keyPrefix: 'util-rect-draft',
                svgPts: svgRectCorners(dx0, -dy1, dx0 + rw, -dy1 + rh),
                closed: true,
                clipRect: svgClipRect,
                stroke: '#06b6d4',
                strokeWidth: px(2.2),
                dashArray: `${px(6)} ${px(3.5)}`,
                dashPeriod: px(9.5),
              })}
              <g transform={screen(dx0, -dy1)}>
                <rect x={0} y={-23} width={lblW} height={19} rx={4} fill="#0f172a" stroke="#06b6d4" strokeWidth={1.2} />
                <text x={7} y={-10} className="fp-util-badge-txt" fill="#cffafe">
                  {lbl}
                </text>
              </g>
            </g>
          )
        })()}
      </svg>

      {/* Floating Compact ROI Utilization Card (left-top below subbar, never blocks right FloatingLegendPanel) */}
      {!isOffscreenCapture && visibleProbes.length > 0 && activeProbe && (
        <div
          className={`fp-util-probe-card${panelCollapsed ? ' is-collapsed' : ''}`}
          style={{ top: `${Math.max(10, topInset + 10)}px` }}
          role="region"
          aria-label={t('영역 STD Utilization 측정 결과')}
          onMouseDown={e => e.stopPropagation()}
        >
          <div className="fp-util-probe-card-head">
            <span className="fp-util-probe-card-title">
              <i className="fp-util-dot" style={{ background: activeProbe.color }} aria-hidden="true" />
              <strong>{t('영역 STD Util')}</strong>
              <span className="fp-util-count-badge">{visibleProbes.length}</span>
            </span>
            <div className="fp-util-probe-card-actions">
              <button
                type="button"
                className="fp-icon-btn"
                title={panelCollapsed ? t('상세 펼치기') : t('접기')}
                aria-label={panelCollapsed ? t('영역 Util 상세 펼치기') : t('영역 Util 접기')}
                onClick={() => setPanelCollapsed(v => !v)}
              >
                {panelCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
              </button>
              <button
                type="button"
                className="fp-icon-btn"
                title={t('모든 측정 영역 지우기')}
                aria-label={t('모든 측정 영역 지우기')}
                onClick={onClearUtilProbes}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>

          {/* Probe selector strip when multiple probes exist */}
          {visibleProbes.length > 1 && (
            <div className="fp-util-probe-tabs" role="tablist">
              {visibleProbes.map(p => {
                const r = utilProbeResults.get(p.id)
                const isAct = p.id === activeProbe.id
                return (
                  <div key={p.id} className={`fp-util-probe-tab${isAct ? ' is-active' : ''}`} style={isAct ? { borderColor: p.color } : undefined}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isAct}
                      className="fp-util-probe-tab-btn"
                      onClick={() => onSelectUtilProbe(p.id)}
                    >
                      <i className="fp-util-dot" style={{ background: p.color }} aria-hidden="true" />
                      <span>{p.label}</span>
                      <b>{r ? fmtPct(r.effectiveUtilPct) : '…'}</b>
                    </button>
                    <button
                      type="button"
                      className="fp-util-probe-tab-x"
                      aria-label={t('{{label}} 삭제', { label: p.label })}
                      title={t('삭제')}
                      onClick={() => onDeleteUtilProbe(p.id)}
                    >
                      <X size={10} />
                    </button>
                  </div>
                )
              })}
            </div>
          )}

          {!panelCollapsed && activeProbeResult && (() => {
            const r = activeProbeResult
            const tone = utilSeverityTone(r.effectiveUtilPct)
            const [bx0, by0, bx1, by1] = r.bbox
            const denom = Math.max(r.inDieAreaUm2, 1e-6)
            const stdBarPct = Math.min(100, (r.stdCellAreaUm2 / denom) * 100)
            const freeArea = Math.max(0, r.placeableAreaUm2 - r.stdCellAreaUm2)
            const freeBarPct = Math.min(100 - stdBarPct, (freeArea / denom) * 100)
            const macroBarPct = Math.min(100, ((r.macroAreaUm2 + r.haloAreaUm2) / denom) * 100)
            const blkBarPct = Math.min(100, (r.hardBlockageAreaUm2 / denom) * 100)

            return (
              <div className="fp-util-probe-body">
                <div className="fp-util-kpi-row">
                  <div className={`fp-util-kpi-main is-${tone}`}>
                    <span className="fp-util-kpi-lbl">
                      <UtilTermTip termKey="effective">Effective STD Util</UtilTermTip>
                    </span>
                    <strong className="fp-util-kpi-val">
                      {r.effectiveUtilPct !== null ? `${r.effectiveUtilPct.toFixed(1)}%` : t('배치 불가')}
                    </strong>
                  </div>
                  <div className="fp-util-kpi-subs">
                    <div>
                      <span><UtilTermTip termKey="gross">Gross</UtilTermTip></span>
                      <b>{fmtPct(r.grossUtilPct)}</b>
                    </div>
                    {r.peakLocalUtilPct !== null && (
                      <div>
                        <span><UtilTermTip termKey="localPeak">Local Peak</UtilTermTip></span>
                        <b>{r.peakLocalUtilPct.toFixed(1)}%</b>
                      </div>
                    )}
                  </div>
                  <div className="fp-util-kpi-btns">
                    <button
                      type="button"
                      className="fp-icon-btn"
                      title={t('영역 위치로 확대')}
                      aria-label={t('{{label}} 위치로 확대', { label: activeProbe.label })}
                      onClick={() => onFocusBbox(r.bbox)}
                    >
                      <Crosshair size={12} />
                    </button>
                    {visibleProbes.length === 1 && (
                      <button
                        type="button"
                        className="fp-icon-btn"
                        title={t('이 측정 영역 삭제')}
                        aria-label={t('{{label}} 삭제', { label: activeProbe.label })}
                        onClick={() => onDeleteUtilProbe(activeProbe.id)}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Area composition stacked bar */}
                <div className="fp-util-stack-bar" title={t('영역 면적 구성 (STD / 여유 / Macro+Halo / Hard Blockage)')}>
                  <span className={`fp-util-seg-std is-${tone}`} style={{ width: `${stdBarPct.toFixed(1)}%` }} />
                  <span className="fp-util-seg-free" style={{ width: `${freeBarPct.toFixed(1)}%` }} />
                  <span className="fp-util-seg-macro" style={{ width: `${macroBarPct.toFixed(1)}%` }} />
                  <span className="fp-util-seg-blk" style={{ width: `${blkBarPct.toFixed(1)}%` }} />
                </div>

                <div className="fp-util-area-grid">
                  <span title={t('선택 영역 안의 STD 셀 총 면적')}>STD <b>{fmtArea(r.stdCellAreaUm2)}</b></span>
                  <span><UtilTermTip termKey="placeable">Placeable</UtilTermTip> <b>{fmtArea(r.placeableAreaUm2)}</b></span>
                  <span><UtilTermTip termKey="grossArea">Gross</UtilTermTip> <b>{fmtArea(r.inDieAreaUm2)}</b></span>
                  <span>
                    {!isPlainRectRoi(activeProbe.points)
                      ? t('직교 {{points}}코너', { points: countCornerVertices(activeProbe.points) })
                      : `${formatUm(bx1 - bx0)}×${formatUm(by1 - by0)}µm`}
                  </span>
                </div>

                {hasRoiSplitVertices(activeProbe.points) && (
                  <div className="fp-util-split-hint">
                    {t('분할된 변을 드래그해 L자·계단형으로 조정하세요')}
                  </div>
                )}

                {(r.blockedAreaUm2 > 0.5 || r.softBlockageAreaUm2 > 0.5) && (
                  <div className="fp-util-excl-note">
                    {r.macroAreaUm2 > 0.5 && <span>Macro {fmtArea(r.macroAreaUm2)}</span>}
                    {r.haloAreaUm2 > 0.5 && <span>Halo {fmtArea(r.haloAreaUm2)}</span>}
                    {r.hardBlockageAreaUm2 > 0.5 && <span>Hard Blk {fmtArea(r.hardBlockageAreaUm2)}</span>}
                    {r.softBlockageAreaUm2 > 0.5 && <span className="is-soft">{t('Soft Blk {{softBlockageAreaUm2}} (포함)', { softBlockageAreaUm2: fmtArea(r.softBlockageAreaUm2) })}</span>}
                  </div>
                )}

                {r.topInstances.length > 0 && (
                  <div className="fp-util-top-insts">
                    <div className="fp-util-subhead">
                      <Layers size={11} aria-hidden="true" />
                      <span>{t('영역 내 주요 인스턴스 (기여 Util · 점유율)')}</span>
                    </div>
                    {r.topInstances.map(inst => (
                      <div key={inst.path} className="fp-util-top-row">
                        <button
                          type="button"
                          className="fp-util-top-name"
                          title={t('{{path}} — 클릭하여 이 Instance 영역 Util 분석', { path: inst.path })}
                          onClick={() => onInspectInstanceFromProbe?.(inst.path)}
                        >
                          {inst.name}
                        </button>
                        <div className="fp-util-mini-bar">
                          <span style={{ width: `${Math.min(100, inst.sharePct).toFixed(1)}%` }} />
                        </div>
                        <span className="fp-util-top-val">
                          {inst.utilPct.toFixed(1)}% <small>({inst.sharePct.toFixed(0)}%)</small>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })()}
        </div>
      )}

      {/* Right-click Context Menu for TOP-Planning-style ROI Edge/Vertex Editing */}
      {contextMenu && typeof document !== 'undefined' && (() => {
        const targetProbe = visibleProbes.find(p => p.id === contextMenu.probeId)
        if (!targetProbe) return null
        const normPts = isRectilinearRoiPolygon(targetProbe.points)
          ? ensureCcwRoi(targetProbe.points)
          : targetProbe.points
        return createPortal(
          <div
            className="fp-util-ctx-menu"
            role="menu"
            style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
            onContextMenu={e => e.preventDefault()}
          >
            <div className="fp-util-ctx-head">{targetProbe.label}</div>
            {contextMenu.kind === 'edge' && contextMenu.edgeIndex !== undefined && contextMenu.isRectilinear && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="fp-util-ctx-item"
                  onClick={() => {
                    const res = insertRoiEdgeVertex(
                      normPts,
                      contextMenu.edgeIndex!,
                      contextMenu.clickUmX ?? 0,
                      contextMenu.clickUmY ?? 0,
                    )
                    if (res) onUpdateUtilProbePoints(targetProbe.id, res.points)
                    setContextMenu(null)
                  }}
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>{t('여기에 꼭짓점 추가 (변 분할)')}</span>
                </button>
                {contextMenu.suggestedCorner && (
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-util-ctx-item"
                    onClick={() => {
                      const res = carveRoiCornerNotch(normPts, contextMenu.suggestedCorner!)
                      if (res.points) onUpdateUtilProbePoints(targetProbe.id, res.points)
                      setContextMenu(null)
                    }}
                  >
                    <Scissors size={13} aria-hidden="true" />
                    <span>{t('{{roiCornerLabels}} 코너 L자 깎기', { roiCornerLabels: ROI_CORNER_LABELS[contextMenu.suggestedCorner] })}</span>
                  </button>
                )}
              </>
            )}
            {contextMenu.kind === 'vertex' && contextMenu.vertexIndex !== undefined && contextMenu.isRectilinear && (
              <button
                type="button"
                role="menuitem"
                className="fp-util-ctx-item is-danger"
                disabled={!contextMenu.canRemoveVertex}
                title={contextMenu.canRemoveVertex ? t('선택한 꼭짓점을 제거하고 인접 변을 합칩니다') : t('사각형(4개 꼭짓점) 이하로는 제거할 수 없습니다')}
                onClick={() => {
                  const res = removeRoiVertex(normPts, contextMenu.vertexIndex!)
                  if (res.points) onUpdateUtilProbePoints(targetProbe.id, res.points)
                  setContextMenu(null)
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>{contextMenu.isCollinear ? t('분할 꼭짓점 제거') : t('꼭짓점 제거 (계단 합치기)')}</span>
              </button>
            )}
            {contextMenu.isPolygon && (
              <>
                <div className="fp-util-ctx-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="fp-util-ctx-item"
                  onClick={() => {
                    onUpdateUtilProbePoints(targetProbe.id, resetRoiToRect(normPts))
                    setContextMenu(null)
                  }}
                >
                  <Square size={13} aria-hidden="true" />
                  <span>{t('사각형으로 초기화')}</span>
                </button>
              </>
            )}
            <div className="fp-util-ctx-sep" />
            <button
              type="button"
              role="menuitem"
              className="fp-util-ctx-item is-danger"
              onClick={() => {
                onDeleteUtilProbe(targetProbe.id)
                setContextMenu(null)
              }}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{t('이 영역 삭제')}</span>
            </button>
          </div>,
          document.body,
        )
      })()}
    </>
  )
}
