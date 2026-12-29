import {
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  DASH_CLIP_THRESHOLD_PX,
  renderClippedDashedPolyline,
  svgRectCorners,
  type SvgClipRect,
} from '../canvas/svgViewportPrimitives'
import type { TopCanvasTool } from '../topCanvasHelpers'
import {
  subblockWorldBbox,
  transformLocalToWorld,
  transformWorldToLocal,
  type TopSubblockEntry,
} from '../topFloorplan'
import {
  getSubblockLocalPolygon,
  isCollinearVertex,
  isReflexVertex,
  type ResizeHandleKey,
} from '../topFloorplanPolygon'

export function worldPointsToSvgPointsAttr(pts: readonly [number, number][], dieH: number): string {
  return pts.map(([x, y]) => `${x.toFixed(2)},${(dieH - y).toFixed(2)}`).join(' ')
}

export interface TopPolygonHandlesSvgProps {
  tool: TopCanvasTool
  activeSelectionCount: number
  selectedSb: TopSubblockEntry | null
  dieH: number
  effScale: number
  invS: number
  clipRect: SvgClipRect
  clientToWorld: (clientX: number, clientY: number) => [number, number]
  onStartResizeSubblock: (e: ReactPointerEvent, sb: TopSubblockEntry, handle: ResizeHandleKey) => void
  onStartDragPolyEdge: (e: ReactPointerEvent, sb: TopSubblockEntry, edgeIndex: number) => void
  onStartDragPolyVertex: (e: ReactPointerEvent, sb: TopSubblockEntry, vertexIndex: number) => void
  onInsertVertex: (sb: TopSubblockEntry, edgeIndex: number, clickU: number, clickV: number) => void
  onOpenEdgeContextMenu: (e: ReactMouseEvent, sb: TopSubblockEntry, edgeIndex: number) => void
  onOpenVertexContextMenu: (e: ReactMouseEvent, sb: TopSubblockEntry, vertexIndex: number) => void
}

export function TopPolygonHandlesSvg({
  tool,
  activeSelectionCount,
  selectedSb,
  dieH,
  effScale,
  invS,
  clipRect,
  clientToWorld,
  onStartResizeSubblock,
  onStartDragPolyEdge,
  onStartDragPolyVertex,
  onInsertVertex,
  onOpenEdgeContextMenu,
  onOpenVertexContextMenu,
}: TopPolygonHandlesSvgProps) {
  const [hoveredEdgeIdx, setHoveredEdgeIdx] = useState<number | null>(null)

  if ((tool !== 'place' && tool !== 'polygon') || activeSelectionCount !== 1 || !selectedSb || selectedSb.locked) {
    return null
  }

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

  const outerHandles = showPolyHandles
    ? rawOuterHandles.filter(
        h =>
          h.key.length === 2 ||
          !worldPolyPts.some(([px, py]) => Math.hypot(px - h.x, py - h.y) < 12 * invS),
      )
    : rawOuterHandles

  const isOuterBboxCorner = (px: number, py: number) =>
    (Math.abs(px - wx0) < 0.5 || Math.abs(px - wx1) < 0.5) &&
    (Math.abs(py - wy0) < 0.5 || Math.abs(py - wy1) < 0.5)

  const handleHalf = 5.5 * invS
  const vRadius = 5.4 * invS
  const barLenHalf = 10 * invS
  const barThick = 4.6 * invS

  return (
    <g>
      {/* Selection outline */}
      {tool === 'polygon' && canResizeSelected ? (
        <polygon
          points={worldPointsToSvgPointsAttr(worldPolyPts, dieH)}
          fill="none"
          stroke="#0ea5e9"
          strokeWidth={2.2 * invS}
          pointerEvents="none"
        />
      ) : (() => {
        const isDashedSel = !(canResizeSelected && !isPolygonShape)
        const selPerim = 2 * ((wx1 - wx0) + (wy1 - wy0))
        if (isDashedSel && selPerim * effScale > DASH_CLIP_THRESHOLD_PX) {
          return renderClippedDashedPolyline({
            keyPrefix: 'sel-frame',
            svgPts: svgRectCorners(wx0, dieH - wy1, wx1, dieH - wy0),
            closed: true,
            clipRect,
            stroke: '#2563eb',
            strokeWidth: 1.8 * invS,
            dashArray: `${5 * invS} ${3 * invS}`,
            dashPeriod: 8 * invS,
          })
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
      {canResizeSelected &&
        worldPolyPts
          .map((wA, ei) => {
            const nextIdx = (ei + 1) % worldPolyPts.length
            const wB = worldPolyPts[nextIdx]
            const edgeLen = Math.hypot(wB[0] - wA[0], wB[1] - wA[1])
            const isCollinearSeg = isCollinearVertex(localPoly, ei) || isCollinearVertex(localPoly, nextIdx)
            return { wA, wB, ei, edgeLen, isCollinearSeg }
          })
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
                      onStartDragPolyEdge(e, selectedSb, ei)
                    }
                  }}
                  onDoubleClick={e => {
                    e.stopPropagation()
                    const [wx, wy] = clientToWorld(e.clientX, e.clientY)
                    const [lu, lv] = transformWorldToLocal(wx, wy, selectedSb.width, selectedSb.height, selectedSb.orient, selectedSb.llx, selectedSb.lly)
                    onInsertVertex(selectedSb, ei, lu, lv)
                  }}
                  onContextMenu={e => onOpenEdgeContextMenu(e, selectedSb, ei)}
                />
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
                      onStartDragPolyEdge(e, selectedSb, ei)
                    }}
                    onContextMenu={e => onOpenEdgeContextMenu(e, selectedSb, ei)}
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
          onPointerDown={e => onStartResizeSubblock(e, selectedSb, h.key)}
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
        const ordered = items
          .filter(
            it =>
              !it.isSplit ||
              !cornerPts.some(c => Math.hypot(c.px - it.px, c.py - it.py) <= 0.5),
          )
          .sort((a, b) => Number(b.isSplit) - Number(a.isSplit))
        return ordered.map(({ px, py, vi, isSplit }) => {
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
                onContextMenu={e => onOpenVertexContextMenu(e, selectedSb, vi)}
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
                onStartDragPolyVertex(e, selectedSb, vi)
              }}
              onContextMenu={e => onOpenVertexContextMenu(e, selectedSb, vi)}
            />
          )
        })
      })()}
    </g>
  )
}
