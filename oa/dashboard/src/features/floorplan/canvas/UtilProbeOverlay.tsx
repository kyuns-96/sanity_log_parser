import { useMemo, useState, useSyncExternalStore, type MouseEvent, type MutableRefObject } from 'react'
import { ChevronDown, ChevronUp, Crosshair, Layers, Trash2, X } from 'lucide-react'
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
import type { CellPackStore } from '../cellPack'
import type { CanvasTool, DragState } from './types'
import { formatUm } from './helpers'

export interface UtilProbeTransformDraft {
  probeId: string
  points: [number, number][]
}

export interface UtilDraftSnapshot {
  rectDraft: [number, number, number, number] | null
  polyCursor: [number, number] | null
  transformDraft: UtilProbeTransformDraft | null
}

export interface UtilDraftStore {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => UtilDraftSnapshot
  setRectDraft: (next: [number, number, number, number] | null) => void
  setPolyCursor: (next: [number, number] | null) => void
  setTransformDraft: (next: UtilProbeTransformDraft | null) => void
  clearLiveDrafts: () => void
}

const EMPTY_UTIL_DRAFT_SNAPSHOT: UtilDraftSnapshot = {
  rectDraft: null,
  polyCursor: null,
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
    setPolyCursor: next => {
      const prev = snap.polyCursor
      if (prev === next || (prev && next && prev[0] === next[0] && prev[1] === next[1])) return
      emit({ ...snap, polyCursor: next })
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
      if (!snap.rectDraft && !snap.polyCursor && !snap.transformDraft) return
      emit(EMPTY_UTIL_DRAFT_SNAPSHOT)
    },
  }
}

const NOOP_UTIL_DRAFT_STORE: UtilDraftStore = {
  subscribe: () => () => {},
  getSnapshot: () => EMPTY_UTIL_DRAFT_SNAPSHOT,
  setRectDraft: () => {},
  setPolyCursor: () => {},
  setTransformDraft: () => {},
  clearLiveDrafts: () => {},
}

export interface UtilProbeOverlayProps {
  stdUtilContext: StdUtilRasterContext | null
  cellPackStore: CellPackStore | null
  utilProbes: UtilProbeRegion[]
  utilProbeResults: Map<string, RegionStdUtilResult>
  selectedUtilProbeId: string | null
  onSelectUtilProbe: (id: string | null) => void
  onDeleteUtilProbe: (id: string) => void
  onClearUtilProbes: () => void
  onFocusBbox: (bbox: [number, number, number, number]) => void
  onInspectInstanceFromProbe?: (path: string) => void
  utilDraftStore?: UtilDraftStore
  utilPolyDraft: [number, number][]
  instanceUtilResult: InstanceStdUtilResult | null
  instanceUtilColor?: string
  selectedInstanceClusterId?: number | null
  onSelectInstanceCluster?: (clusterId: number | null) => void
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
  cellPackStore,
  utilProbes,
  utilProbeResults,
  selectedUtilProbeId,
  onSelectUtilProbe,
  onDeleteUtilProbe,
  onClearUtilProbes,
  onFocusBbox,
  onInspectInstanceFromProbe,
  utilDraftStore = NOOP_UTIL_DRAFT_STORE,
  utilPolyDraft,
  instanceUtilResult,
  instanceUtilColor = '#0284c7',
  selectedInstanceClusterId,
  onSelectInstanceCluster,
  showInstanceOutliers = true,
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
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const {
    rectDraft: utilRectDraft,
    polyCursor: utilPolyCursor,
    transformDraft: utilTransformDraft,
  } = useSyncExternalStore(utilDraftStore.subscribe, utilDraftStore.getSnapshot)

  const visibleProbes = useMemo(
    () => utilProbes.filter(p => p.visible !== false),
    [utilProbes],
  )

  // Live preview STD Util while dragging a new Rect or closing a Polygon (>= 3 vertices)
  const liveRectPreview = useMemo(() => {
    if (!utilRectDraft || !stdUtilContext) return null
    const [x0, y0, x1, y1] = utilRectDraft
    if (x1 - x0 < 0.5 || y1 - y0 < 0.5) return null
    return computeRegionStdUtilization(stdUtilContext, [rectToPolygon(x0, y0, x1, y1)], {
      topN: 0,
      computePeak: false,
    })
  }, [utilRectDraft, stdUtilContext])

  const livePolyPreview = useMemo(() => {
    if (!stdUtilContext || utilPolyDraft.length < 2) return null
    const pts = utilPolyCursor ? [...utilPolyDraft, utilPolyCursor] : utilPolyDraft
    if (pts.length < 3) return null
    return computeRegionStdUtilization(stdUtilContext, [pts], {
      topN: 0,
      computePeak: false,
    })
  }, [utilPolyDraft, utilPolyCursor, stdUtilContext])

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

  const hasInstanceClusters = Boolean(instanceUtilResult && instanceUtilResult.clusters.length > 0)
  const hasInstanceOutliers = Boolean(showInstanceOutliers && instanceUtilResult && instanceUtilResult.outliers.length > 0)
  const hasAnySvg =
    visibleProbes.length > 0
    || Boolean(utilRectDraft)
    || utilPolyDraft.length > 0
    || hasInstanceClusters
    || hasInstanceOutliers

  if (!hasAnySvg) return null

  const allowInteract = !isOffscreenCapture && (tool === 'inspect' || tool === 'util') && utilPolyDraft.length === 0
  const closeSnapDistUm = 12 * k
  const canClosePoly =
    utilPolyDraft.length >= 3
    && utilPolyCursor !== null
    && Math.hypot(utilPolyCursor[0] - utilPolyDraft[0][0], utilPolyCursor[1] - utilPolyDraft[0][1]) <= closeSnapDistUm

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
        {/* 1. Active Instance Territory Clusters & Outlier Markers */}
        {instanceUtilResult && includedClusters.length > 0 && (
          <g className="fp-util-inst-layer">
            {includedClusters.map((cl) => {
              const pathD = polygonsToSvgPath(cl.outlinePolygons)
              if (!pathD) return null
              const isSelected = selectedInstanceClusterId === cl.clusterId
              const isBboxMode = instanceUtilResult.options.territoryMode === 'bbox'
              const [cx0, , cx1, cy1] = cl.bbox
              const labelX = (cx0 + cx1) * 0.5
              const labelY = cy1
              const utilStr = cl.effectiveTotalUtilPct !== null ? `${cl.effectiveTotalUtilPct.toFixed(1)}%` : '—'
              const selfStr = cl.effectiveSelfUtilPct !== null ? `자체 ${cl.effectiveSelfUtilPct.toFixed(1)}%` : ''
              const badgeText = `#${cl.rank} (${cl.sharePct.toFixed(0)}%) · STD ${utilStr}${selfStr ? ` · ${selfStr}` : ''}`
              const badgeW = Math.max(96, badgeText.length * 6.3 + 14)

              return (
                <g key={`inst-cl-${cl.clusterId}`} data-util-cluster-id={cl.clusterId}>
                  <path
                    d={pathD}
                    fillRule="evenodd"
                    fill={instanceUtilColor}
                    fillOpacity={isSelected ? (isDarkTheme ? 0.24 : 0.18) : (isDarkTheme ? 0.14 : 0.10)}
                    stroke={instanceUtilColor}
                    strokeWidth={px(isSelected ? 2.4 : 1.7)}
                    strokeOpacity={isSelected ? 0.98 : 0.85}
                    strokeDasharray={isBboxMode ? `${px(6)} ${px(3.5)}` : `${px(4)} ${px(2.5)}`}
                    pointerEvents="none"
                  />
                  {!isOffscreenCapture && onSelectInstanceCluster && (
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

            {/* Excluded Outlier Markers */}
            {showInstanceOutliers && !instanceUtilResult.options.includeOutliers && instanceUtilResult.outliers.map(out => {
              const [ox, oy] = out.centroid
              return (
                <g key={`inst-out-${out.id}`} transform={screen(ox, -oy)} pointerEvents="none" className="fp-util-outlier-marker">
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
          const pts = isTransforming && utilTransformDraft ? utilTransformDraft.points : probe.points
          if (pts.length < 3) return null
          const isSelected = activeProbe?.id === probe.id
          const res = isTransforming && liveTransformPreview ? liveTransformPreview : utilProbeResults.get(probe.id)
          const [bx0, by0, bx1, by1] = pointsBbox(pts)
          const rect = isAxisAlignedRect(pts)
          const ptsStr = pts.map(([x, y]) => `${x},${-y}`).join(' ')
          const showHandles = allowInteract && isSelected && rect !== null

          const effLabel = res ? fmtPct(res.effectiveUtilPct) : '…'
          const grossLabel = res && res.grossUtilPct !== null && res.effectiveUtilPct !== null && Math.abs(res.effectiveUtilPct - res.grossUtilPct) >= 0.5
            ? ` (전체 ${res.grossUtilPct.toFixed(1)}%)`
            : ''
          const badgeText = `${probe.label} · STD ${effLabel}${grossLabel}`
          const badgeW = Math.max(92, badgeText.length * 6.4 + 14)

          const startMove = (e: MouseEvent<SVGElement>) => {
            if (!allowInteract || e.button !== 0 || spaceRef.current) return
            e.preventDefault()
            e.stopPropagation()
            onSelectUtilProbe(probe.id)
            const [ux, uy] = clientToUm(e.clientX, e.clientY)
            stopArrowPan()
            setCanvasDrag({
              kind: 'util-move',
              probeId: probe.id,
              startUmX: ux,
              startUmY: uy,
              origPoints: probe.points.map(([x, y]) => [x, y] as [number, number]),
              moved: false,
            })
          }

          return (
            <g key={probe.id} data-util-probe-id={probe.id}>
              <polygon
                points={ptsStr}
                fill={probe.color}
                fillOpacity={isSelected ? (isDarkTheme ? 0.18 : 0.13) : (isDarkTheme ? 0.11 : 0.08)}
                stroke={probe.color}
                strokeWidth={px(isSelected ? 2.2 : 1.6)}
                strokeOpacity={isSelected ? 0.96 : 0.85}
                strokeDasharray={`${px(6)} ${px(3)}`}
                pointerEvents="none"
              />
              {allowInteract && (
                <polygon
                  points={ptsStr}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={px(12)}
                  pointerEvents="stroke"
                  style={{ cursor: 'move' }}
                  onMouseDown={startMove}
                />
              )}

              {/* Corner badge anchored at top-left of probe */}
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

              {/* 8 resize handles for selected rectangular probe */}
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
                        data-util-handle={h.key}
                        onMouseDown={e => {
                          if (e.button !== 0 || spaceRef.current) return
                          e.preventDefault()
                          e.stopPropagation()
                          stopArrowPan()
                          setCanvasDrag({
                            kind: 'util-resize',
                            probeId: probe.id,
                            handle: h.key,
                            origBbox: rect,
                            moved: false,
                          })
                        }}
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
            </g>
          )
        })}

        {/* 3. Live Rect Draw Draft */}
        {utilRectDraft && (() => {
          const [dx0, dy0, dx1, dy1] = utilRectDraft
          const dw = dx1 - dx0
          const dh = dy1 - dy0
          const utilTxt = liveRectPreview
            ? ` · STD ${fmtPct(liveRectPreview.effectiveUtilPct)}${liveRectPreview.grossUtilPct !== null ? ` (전체 ${liveRectPreview.grossUtilPct.toFixed(1)}%)` : ''}`
            : ''
          const lbl = `${formatUm(dw)}×${formatUm(dh)}µm${utilTxt}`
          const lblW = Math.max(110, lbl.length * 6.5 + 14)
          return (
            <g pointerEvents="none" className="fp-ubound-interactive-only">
              <rect
                x={dx0}
                y={-dy1}
                width={Math.max(px(1), dw)}
                height={Math.max(px(1), dh)}
                fill="#06b6d4"
                fillOpacity={0.14}
                stroke="#06b6d4"
                strokeWidth={px(2.2)}
                strokeDasharray={`${px(6)} ${px(3.5)}`}
              />
              <g transform={screen(dx0, -dy1)}>
                <rect x={0} y={-23} width={lblW} height={19} rx={4} fill="#0f172a" stroke="#06b6d4" strokeWidth={1.2} />
                <text x={7} y={-10} className="fp-util-badge-txt" fill="#cffafe">
                  {lbl}
                </text>
              </g>
            </g>
          )
        })()}

        {/* 4. Live Polygon Draw Draft */}
        {utilPolyDraft.length > 0 && (() => {
          const previewPts = utilPolyCursor ? [...utilPolyDraft, utilPolyCursor] : utilPolyDraft
          const polyStr = previewPts.map(([x, y]) => `${x},${-y}`).join(' ')
          const fixedStr = utilPolyDraft.map(([x, y]) => `${x},${-y}`).join(' ')
          const [bx0, , , by1] = pointsBbox(previewPts)
          const utilTxt = livePolyPreview
            ? ` · STD ${fmtPct(livePolyPreview.effectiveUtilPct)}${livePolyPreview.grossUtilPct !== null ? ` (전체 ${livePolyPreview.grossUtilPct.toFixed(1)}%)` : ''}`
            : ''
          const lbl = `다각형 ${utilPolyDraft.length}점${utilTxt}${canClosePoly ? ' · 클릭하여 완료' : ''}`
          const lblW = Math.max(118, lbl.length * 6.5 + 14)
          return (
            <g pointerEvents="none" className="fp-ubound-interactive-only">
              {previewPts.length >= 3 && (
                <polygon
                  points={polyStr}
                  fill="#06b6d4"
                  fillOpacity={0.14}
                  stroke="#06b6d4"
                  strokeWidth={px(1.5)}
                  strokeDasharray={`${px(4)} ${px(4)}`}
                  strokeOpacity={0.65}
                />
              )}
              {utilPolyDraft.length >= 2 && (
                <polyline
                  points={fixedStr}
                  fill="none"
                  stroke="#06b6d4"
                  strokeWidth={px(2.2)}
                />
              )}
              {utilPolyCursor && (
                <line
                  x1={utilPolyDraft[utilPolyDraft.length - 1][0]}
                  y1={-utilPolyDraft[utilPolyDraft.length - 1][1]}
                  x2={canClosePoly ? utilPolyDraft[0][0] : utilPolyCursor[0]}
                  y2={-(canClosePoly ? utilPolyDraft[0][1] : utilPolyCursor[1])}
                  stroke={canClosePoly ? '#10b981' : '#06b6d4'}
                  strokeWidth={px(1.8)}
                  strokeDasharray={`${px(5)} ${px(3)}`}
                />
              )}
              {utilPolyDraft.map(([vx, vy], idx) => (
                <g key={`v-${idx}`} transform={screen(vx, -vy)}>
                  {idx === 0 && canClosePoly && (
                    <circle cx={0} cy={0} r={9} fill="rgba(16, 185, 129, 0.25)" stroke="#10b981" strokeWidth={1.8} />
                  )}
                  <circle
                    cx={0}
                    cy={0}
                    r={idx === 0 ? 4.5 : 3.5}
                    fill={idx === 0 && canClosePoly ? '#10b981' : '#ffffff'}
                    stroke="#06b6d4"
                    strokeWidth={1.6}
                  />
                </g>
              ))}
              <g transform={screen(bx0, -by1)}>
                <rect x={0} y={-23} width={lblW} height={19} rx={4} fill="#0f172a" stroke={canClosePoly ? '#10b981' : '#06b6d4'} strokeWidth={1.2} />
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
          aria-label="영역 STD Utilization 측정 결과"
          onMouseDown={e => e.stopPropagation()}
        >
          <div className="fp-util-probe-card-head">
            <span className="fp-util-probe-card-title">
              <i className="fp-util-dot" style={{ background: activeProbe.color }} aria-hidden="true" />
              <strong>영역 STD Util</strong>
              <span className="fp-util-count-badge">{visibleProbes.length}</span>
            </span>
            <div className="fp-util-probe-card-actions">
              <button
                type="button"
                className="fp-icon-btn"
                title={panelCollapsed ? '상세 펼치기' : '접기'}
                aria-label={panelCollapsed ? '영역 Util 상세 펼치기' : '영역 Util 접기'}
                onClick={() => setPanelCollapsed(v => !v)}
              >
                {panelCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
              </button>
              <button
                type="button"
                className="fp-icon-btn"
                title="모든 측정 영역 지우기"
                aria-label="모든 측정 영역 지우기"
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
                      aria-label={`${p.label} 삭제`}
                      title="삭제"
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
                  <div
                    className={`fp-util-kpi-main is-${tone}`}
                    title="Effective Util — STD 셀 면적 ÷ 배치가능 면적 (Macro·Halo·Hard Blockage 제외)"
                  >
                    <span className="fp-util-kpi-lbl">실효 STD Util</span>
                    <strong className="fp-util-kpi-val">
                      {r.effectiveUtilPct !== null ? `${r.effectiveUtilPct.toFixed(1)}%` : '배치 불가'}
                    </strong>
                  </div>
                  <div className="fp-util-kpi-subs">
                    <div title="Gross Util — STD 셀 면적 ÷ 선택한 전체 영역 면적 (Macro·Blockage 포함)">
                      <span>전체 기준</span>
                      <b>{fmtPct(r.grossUtilPct)}</b>
                    </div>
                    {r.peakLocalUtilPct !== null && (
                      <div title="Local Peak — 영역 내 국소 밀집 구간의 최대 STD Util">
                        <span>구간 최대</span>
                        <b>{r.peakLocalUtilPct.toFixed(1)}%</b>
                      </div>
                    )}
                  </div>
                  <div className="fp-util-kpi-btns">
                    <button
                      type="button"
                      className="fp-icon-btn"
                      title="영역 위치로 확대"
                      aria-label={`${activeProbe.label} 위치로 확대`}
                      onClick={() => onFocusBbox(r.bbox)}
                    >
                      <Crosshair size={12} />
                    </button>
                    {visibleProbes.length === 1 && (
                      <button
                        type="button"
                        className="fp-icon-btn"
                        title="이 측정 영역 삭제"
                        aria-label={`${activeProbe.label} 삭제`}
                        onClick={() => onDeleteUtilProbe(activeProbe.id)}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Area composition stacked bar */}
                <div className="fp-util-stack-bar" title="영역 면적 구성 (STD / 여유 / Macro+Halo / Hard Blockage)">
                  <span className={`fp-util-seg-std is-${tone}`} style={{ width: `${stdBarPct.toFixed(1)}%` }} />
                  <span className="fp-util-seg-free" style={{ width: `${freeBarPct.toFixed(1)}%` }} />
                  <span className="fp-util-seg-macro" style={{ width: `${macroBarPct.toFixed(1)}%` }} />
                  <span className="fp-util-seg-blk" style={{ width: `${blkBarPct.toFixed(1)}%` }} />
                </div>

                <div className="fp-util-area-grid">
                  <span title="선택 영역 안의 STD 셀 총 면적">STD <b>{fmtArea(r.stdCellAreaUm2)}</b></span>
                  <span title="Placeable — Macro·Halo·Hard Blockage를 제외한 실제 배치 가능 면적">배치가능 <b>{fmtArea(r.placeableAreaUm2)}</b></span>
                  <span title="Gross — 다이 내 선택한 전체 영역 면적 (Macro·Blockage 포함)">전체 <b>{fmtArea(r.inDieAreaUm2)}</b></span>
                  <span>
                    {activeProbe.shape === 'polygon' ? `다각형 ${activeProbe.points.length}점` : `${formatUm(bx1 - bx0)}×${formatUm(by1 - by0)}µm`}
                  </span>
                </div>

                {(r.blockedAreaUm2 > 0.5 || r.softBlockageAreaUm2 > 0.5) && (
                  <div className="fp-util-excl-note">
                    {r.macroAreaUm2 > 0.5 && <span>Macro {fmtArea(r.macroAreaUm2)}</span>}
                    {r.haloAreaUm2 > 0.5 && <span>Halo {fmtArea(r.haloAreaUm2)}</span>}
                    {r.hardBlockageAreaUm2 > 0.5 && <span>Hard Blk {fmtArea(r.hardBlockageAreaUm2)}</span>}
                    {r.softBlockageAreaUm2 > 0.5 && <span className="is-soft">Soft Blk {fmtArea(r.softBlockageAreaUm2)} (포함)</span>}
                  </div>
                )}

                {r.topInstances.length > 0 && (
                  <div className="fp-util-top-insts">
                    <div className="fp-util-subhead">
                      <Layers size={11} aria-hidden="true" />
                      <span>영역 내 주요 인스턴스 (기여 Util · 점유율)</span>
                    </div>
                    {r.topInstances.map(inst => (
                      <div key={inst.path} className="fp-util-top-row">
                        <button
                          type="button"
                          className="fp-util-top-name"
                          title={`${inst.path} — 클릭하여 이 Instance 영역 Util 분석`}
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
    </>
  )
}
