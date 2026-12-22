import { useEffect, useMemo, useRef, useState } from 'react'
import { LocateFixed, Minus, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { layoutSchematic, type LaidOutNode, type RoutedEdge } from './schematicLayout'
import {
  buildSymbolicGateGeometry,
  GATE_BUBBLE_RADIUS,
  gateLeftCurveX,
  gateSymbolClass,
  isSymbolicLogicGate,
  resolveGateSymbolKind,
  type GateSymbolKind,
} from './schematicGateSymbols'
import type { SchematicEdge, SchematicNode, SchematicPin } from './schematicTypes'

type Props = {
  nodes: SchematicNode[]
  edges: SchematicEdge[]
  selectedNodeId: string | null
  selectedEdgeId?: string | null
  selectedNetName?: string | null
  hoveredNodeId?: string | null
  hoveredEdgeId?: string | null
  highlightedNodes: Set<string>
  highlightedEdges: Set<string>
  aiRootNodeId: string | null
  focusRequest: { nodeId: string; tick: number } | null
  focusBadgeLabel?: string
  showGcaLegend?: boolean
  onSelectNode: (nodeId: string) => void
  onDoubleClickNode?: (node: SchematicNode) => void
  onHoverNode?: (node: SchematicNode | null) => void
  onClickEdge?: (edge: SchematicEdge) => void
  onHoverEdge?: (edge: SchematicEdge | null) => void
  onClickPin?: (node: SchematicNode, pin: SchematicPin) => void
  onDoubleClickPin?: (node: SchematicNode, pin: SchematicPin) => void
}

function wireStroke(
  edge: SchematicEdge,
  highlighted: boolean,
  isSelectedNet: boolean,
  isHoveredEdge: boolean,
): { color: string; dash?: string; width: number } {
  if (isSelectedNet) {
    return { color: 'var(--sch-net-sel, #0ea5e9)', width: 3.4 }
  }
  if (isHoveredEdge) {
    return { color: 'var(--sch-net-hover, #f59e0b)', width: 3.0 }
  }
  if (edge.signal_state === 'blocked') {
    return { color: 'var(--sch-blocked)', dash: '6 4', width: highlighted ? 3.2 : 2.3 }
  }
  if (highlighted) {
    return { color: 'var(--sch-ai)', width: 3 }
  }
  if (edge.signal_state === 'clock') {
    return { color: 'var(--sch-clock)', width: 2.2 }
  }
  if (edge.signal_state === 'constant_0' || edge.signal_state === 'constant_1') {
    return { color: 'var(--sch-const)', width: 2.1 }
  }
  return { color: 'var(--sch-wire)', width: 1.7 }
}

const NODE_COLORS = {
  fill: 'var(--nk-fill)',
  stroke: 'var(--nk-stroke)',
  badgeBg: 'var(--nk-badge)',
  text: 'var(--nk-text)',
}

function renderGateShape(
  item: LaidOutNode,
  symKind: GateSymbolKind,
  colors: typeof NODE_COLORS,
  strokeColor: string,
  strokeWidth: number,
) {
  const { x, y, width: w, height: h } = item

  if (symKind === 'PORT_IN') {
    const tip = 12
    const pts = `${x},${y} ${x + w - tip},${y} ${x + w},${y + h / 2} ${x + w - tip},${y + h} ${x},${y + h}`
    return <polygon points={pts} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
  }
  if (symKind === 'PORT_OUT' || symKind === 'PORT_INOUT') {
    const tip = 12
    const pts = `${x},${y + h / 2} ${x + tip},${y} ${x + w},${y} ${x + w},${y + h} ${x + tip},${y + h}`
    return <polygon points={pts} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
  }
  if (symKind === 'MUX') {
    // Classic EDA trapezoid (wider left input side, narrower right output side)
    const inset = 11
    const pts = `${x},${y} ${x + w},${y + inset} ${x + w},${y + h - inset} ${x},${y + h}`
    return <polygon points={pts} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
  }
  if (symKind === 'BUF_CHAIN') {
    return (
      <g>
        <rect x={x} y={y} width={w} height={h} rx={10} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} strokeDasharray="5 3" />
        <polygon points={`${x + 10},${y + 13} ${x + 22},${y + h / 2} ${x + 10},${y + h - 13}`} fill="none" stroke={colors.stroke} strokeWidth={1.6} />
        <polygon points={`${x + 19},${y + 13} ${x + 31},${y + h / 2} ${x + 19},${y + h - 13}`} fill="none" stroke={colors.stroke} strokeWidth={1.6} />
      </g>
    )
  }

  // Authentic IEEE / Verdi symbolic logic gates (BUF, INV, AND, NAND, OR, NOR, XOR, XNOR, TIE_HI, TIE_LO)
  const symGeom = buildSymbolicGateGeometry(symKind, x, y, w, h)
  if (symGeom) {
    if (symKind === 'TIE_HI' || symKind === 'TIE_LO') {
      return (
        <g>
          <rect x={x} y={y} width={w} height={h} rx={6} fill={colors.fill} fillOpacity={0.35} stroke="none" />
          <path d={symGeom.bodyPath} fill="none" stroke={strokeColor} strokeWidth={Math.max(2, strokeWidth)} strokeLinecap="round" strokeLinejoin="round" />
          <text
            x={x + w * 0.68}
            y={symKind === 'TIE_HI' ? y + 13 : y + h - 10}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={10.5}
            fontWeight={800}
            fill={colors.text}
          >
            {symGeom.centerGlyph}
          </text>
        </g>
      )
    }
    return (
      <g>
        <path
          d={symGeom.bodyPath}
          fill={colors.fill}
          stroke={strokeColor}
          strokeWidth={strokeWidth}
          strokeLinejoin="round"
        />
        {symGeom.extraPaths?.map((ep, idx) => (
          <path
            key={idx}
            d={ep}
            fill="none"
            stroke={strokeColor}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
          />
        ))}
        {symGeom.bubble && (
          <circle
            cx={symGeom.bubble.cx}
            cy={symGeom.bubble.cy}
            r={symGeom.bubble.r}
            fill="var(--sch-inv-bubble)"
            stroke={strokeColor}
            strokeWidth={strokeWidth}
          />
        )}
        {symGeom.centerGlyph && (
          <text
            x={x + w / 2 + (symGeom.centerOffsetX ?? 0)}
            y={y + h / 2}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={11.5}
            fontWeight={800}
            fill={colors.text}
            opacity={0.78}
          >
            {symGeom.centerGlyph}
          </text>
        )}
      </g>
    )
  }

  // Compound inverted logic gates (AOI / OAI): chamfered body + output inversion bubble
  if (symKind === 'AOI' || symKind === 'OAI') {
    const r = GATE_BUBBLE_RADIUS
    const bodyW = w - r * 2
    const c = 8
    const pts = `${x},${y} ${x + bodyW - c},${y} ${x + bodyW},${y + c} ${x + bodyW},${y + h - c} ${x + bodyW - c},${y + h} ${x},${y + h}`
    return (
      <g>
        <polygon points={pts} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} strokeLinejoin="round" />
        <circle cx={x + w - r} cy={y + h / 2} r={r} fill="var(--sch-inv-bubble)" stroke={strokeColor} strokeWidth={strokeWidth} />
      </g>
    )
  }

  // ICG: two-zone latch + clock-gate divider box
  if (symKind === 'ICG') {
    return (
      <g>
        <rect x={x} y={y} width={w} height={h} rx={6} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
        <line x1={x + w * 0.64} y1={y + 4} x2={x + w * 0.64} y2={y + h - 4} stroke={colors.stroke} strokeWidth={1} strokeDasharray="3 2" opacity={0.5} />
      </g>
    )
  }

  return <rect x={x} y={y} width={w} height={h} rx={6} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
}

export function SchematicCanvas({
  nodes,
  edges,
  selectedNodeId,
  selectedEdgeId = null,
  selectedNetName = null,
  hoveredNodeId = null,
  hoveredEdgeId = null,
  highlightedNodes,
  highlightedEdges,
  aiRootNodeId,
  focusRequest,
  focusBadgeLabel = '위반 대상',
  showGcaLegend = true,
  onSelectNode,
  onDoubleClickNode,
  onHoverNode,
  onClickEdge,
  onHoverEdge,
  onClickPin,
  onDoubleClickPin,
}: Props) {
  const layout = useMemo(() => layoutSchematic(nodes, edges), [nodes, edges])
  const wrapRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  const [pan, setPan] = useState({ x: 16, y: 16 })
  const [dragging, setDragging] = useState(false)
  const dragOrigin = useRef({ mx: 0, my: 0, px: 0, py: 0 })

  function fitView() {
    const el = wrapRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const sx = (rect.width - 28) / layout.width
    const sy = (rect.height - 28) / layout.height
    const nextScale = Math.max(0.35, Math.min(1.18, Math.min(sx, sy)))
    const nx = (rect.width - layout.width * nextScale) / 2
    const ny = (rect.height - layout.height * nextScale) / 2
    setScale(nextScale)
    setPan({ x: Math.round(nx), y: Math.round(ny) })
  }

  useEffect(() => {
    const raf = requestAnimationFrame(() => fitView())
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout])

  useEffect(() => {
    if (!focusRequest?.nodeId) return
    const item = layout.nodeById.get(focusRequest.nodeId)
    const el = wrapRef.current
    if (!item || !el) return
    const rect = el.getBoundingClientRect()
    // If the entire schematic fits comfortably at current scale, keep all nodes visible; only pan if node is near/outside edge
    const screenX = pan.x + (item.x + item.width / 2) * scale
    const screenY = pan.y + (item.y + item.height / 2) * scale
    const inSafeBox =
      screenX > 120 && screenX < rect.width - 120 && screenY > 80 && screenY < rect.height - 80
    if (inSafeBox) return
    const targetScale = Math.max(scale, 0.85)
    setScale(targetScale)
    setPan({
      x: Math.round(rect.width / 2 - (item.x + item.width / 2) * targetScale),
      y: Math.round(rect.height / 2 - (item.y + item.height / 2) * targetScale),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest?.tick])

  function handlePointerDown(e: React.PointerEvent<SVGSVGElement>) {
    if ((e.target as Element).closest('[data-sch-node], [data-sch-edge], [data-sch-pin]')) return
    setDragging(true)
    dragOrigin.current = { mx: e.clientX, my: e.clientY, px: pan.x, py: pan.y }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function handlePointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (!dragging) return
    setPan({
      x: dragOrigin.current.px + (e.clientX - dragOrigin.current.mx),
      y: dragOrigin.current.py + (e.clientY - dragOrigin.current.my),
    })
  }

  function handlePointerUp(e: React.PointerEvent<SVGSVGElement>) {
    if (!dragging) return
    setDragging(false)
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // ignore if capture released
    }
  }

  function handleWheel(e: React.WheelEvent<SVGSVGElement>) {
    e.preventDefault()
    const factor = e.deltaY < 0 ? 1.12 : 0.89
    setScale(prev => Math.max(0.28, Math.min(2.4, prev * factor)))
  }

  return (
    <div ref={wrapRef} className="sch-canvas-wrap">
      <div className="sch-canvas-controls" role="toolbar" aria-label="회로도 확대 및 맞춤">
        <Button variant="outline" size="icon-sm" aria-label="확대" onClick={() => setScale(s => Math.min(2.4, s * 1.18))}>
          <Plus size={14} />
        </Button>
        <Button variant="outline" size="icon-sm" aria-label="축소" onClick={() => setScale(s => Math.max(0.28, s * 0.85))}>
          <Minus size={14} />
        </Button>
        <Button variant="outline" size="sm" aria-label="화면에 맞추기" onClick={fitView}>
          <LocateFixed size={13} />맞춤
        </Button>
        <span className="sch-zoom-readout">{Math.round(scale * 100)}%</span>
      </div>

      <svg
        className={`sch-svg${dragging ? ' sch-svg-dragging' : ''}`}
        role="img"
        aria-label="GCA 게이트 레벨 인터랙티브 회로도"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onWheel={handleWheel}
      >
        <defs>
          <pattern id="sch-grid-dots" width="24" height="24" patternUnits="userSpaceOnUse">
            <circle cx="1.5" cy="1.5" r="1" fill="var(--sch-grid-dot)" />
          </pattern>
          <marker id="sch-arrow-active" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--sch-wire)" />
          </marker>
          <marker id="sch-arrow-clock" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--sch-clock)" />
          </marker>
          <marker id="sch-arrow-const" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--sch-const)" />
          </marker>
          <marker id="sch-arrow-blocked" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--sch-blocked)" />
          </marker>
          <marker id="sch-arrow-ai" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--sch-ai)" />
          </marker>
          <marker id="sch-arrow-selnet" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--sch-net-sel, #0ea5e9)" />
          </marker>
          <marker id="sch-arrow-hovernet" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--sch-net-hover, #f59e0b)" />
          </marker>
        </defs>

        <rect width="100%" height="100%" fill="url(#sch-grid-dots)" />

        <g transform={`translate(${pan.x}, ${pan.y}) scale(${scale})`}>
          {/* Wires layer */}
          <g className="sch-edges-layer">
            {layout.edges.map((routed: RoutedEdge) => {
              const e = routed.edge
              const isHl = highlightedEdges.has(e.id)
              const isSelNet = Boolean(
                (selectedEdgeId && selectedEdgeId === e.id) ||
                (selectedNetName && e.net === selectedNetName),
              )
              const isHovEdge = Boolean(hoveredEdgeId && hoveredEdgeId === e.id)
              const st = wireStroke(e, isHl, isSelNet, isHovEdge)
              const marker = isSelNet
                ? 'url(#sch-arrow-selnet)'
                : isHovEdge
                  ? 'url(#sch-arrow-hovernet)'
                  : e.signal_state === 'blocked'
                    ? 'url(#sch-arrow-blocked)'
                    : isHl
                      ? 'url(#sch-arrow-ai)'
                      : e.signal_state === 'clock'
                        ? 'url(#sch-arrow-clock)'
                        : e.signal_state === 'constant_0' || e.signal_state === 'constant_1'
                          ? 'url(#sch-arrow-const)'
                          : 'url(#sch-arrow-active)'
              const shortNet = e.net.includes('/') ? e.net.split('/').slice(-1)[0] : e.net
              const clickable = Boolean(onClickEdge)
              return (
                <g
                  key={e.id}
                  data-sch-edge={clickable ? e.id : undefined}
                  className={`sch-edge sch-edge-${e.signal_state}${isSelNet ? ' is-selected-net' : ''}${isHovEdge ? ' is-hovered-net' : ''}`}
                  style={clickable ? { cursor: 'pointer' } : undefined}
                  onClick={clickable ? ev => { ev.stopPropagation(); onClickEdge?.(e) } : undefined}
                  onMouseEnter={onHoverEdge ? () => onHoverEdge(e) : undefined}
                  onMouseLeave={onHoverEdge ? () => onHoverEdge(null) : undefined}
                >
                  {isSelNet && (
                    <path
                      d={routed.pathD}
                      fill="none"
                      stroke="var(--sch-net-sel, #0ea5e9)"
                      strokeWidth={7.5}
                      strokeOpacity={0.22}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                  <path
                    d={routed.pathD}
                    fill="none"
                    stroke={st.color}
                    strokeWidth={st.width}
                    strokeDasharray={st.dash}
                    markerEnd={marker}
                  >
                    <title>
                      {e.net} ({e.source_pin} → {e.target_pin})
                      {e.block_reason ? ` · 차단: ${e.block_reason}` : ''}
                      {e.clocks.length ? ` · 클럭: ${e.clocks.join(', ')}` : ''}
                      {clickable ? ' · 클릭하여 도면 배선 선택' : ''}
                    </title>
                  </path>
                  {clickable && (
                    <path
                      d={routed.pathD}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={12}
                    />
                  )}
                  {e.signal_state === 'blocked' && (
                    <g transform={`translate(${routed.midX}, ${routed.midY})`}>
                      <circle r={9} fill="var(--sch-red-bg)" stroke="var(--sch-blocked)" strokeWidth={1.8} />
                      <text textAnchor="middle" dominantBaseline="central" fontSize={11} fontWeight={700} fill="var(--sch-blocked)">
                        ✕
                      </text>
                    </g>
                  )}
                  {(e.signal_state === 'constant_0' || e.signal_state === 'constant_1') && (
                    <g transform={`translate(${routed.midX}, ${routed.midY})`}>
                      <rect x={-12} y={-8} width={24} height={15} rx={4} fill="var(--sch-const-bg)" stroke="var(--sch-const)" strokeWidth={1.1} />
                      <text textAnchor="middle" dominantBaseline="central" fontSize={9.5} fontWeight={700} fill="var(--sch-const-text)">
                        ={e.const_val}
                      </text>
                    </g>
                  )}
                  {!shortNet.startsWith('__CONST_') && (
                    <text x={routed.labelX} y={routed.labelY} fontSize={9.5} fill="var(--sch-text-muted)" className="sch-net-label">
                      {shortNet.length > 18 ? `${shortNet.slice(0, 17)}…` : shortNet}
                    </text>
                  )}
                </g>
              )
            })}
          </g>

          {/* Nodes layer */}
          <g className="sch-nodes-layer">
            {layout.nodes.map(item => {
              const { node, x, y, width: w, height: h, anchors } = item
              const colors = NODE_COLORS
              const isSelected = selectedNodeId === node.id
              const isHovered = hoveredNodeId === node.id
              const isAiRoot = aiRootNodeId === node.id
              const isAiHl = highlightedNodes.has(node.id)
              const strokeColor = isAiRoot || isAiHl
                ? 'var(--sch-ai)'
                : isSelected
                  ? 'var(--sch-sel)'
                  : isHovered
                    ? 'var(--sch-net-hover, #f59e0b)'
                    : node.is_focus
                      ? 'var(--sch-focus)'
                      : colors.stroke
              const strokeWidth = isAiRoot || isAiHl || isSelected ? 2.8 : isHovered || node.is_focus ? 2.4 : 1.6
              const symKind = resolveGateSymbolKind(node)
              const isPort = symKind.startsWith('PORT_')
              const isChain = symKind === 'BUF_CHAIN'
              const isSymGate = isSymbolicLogicGate(symKind)

              return (
                <g
                  key={node.id}
                  data-sch-node={node.id}
                  className={`sch-node ${gateSymbolClass(symKind)}${isSelected ? ' sch-node-selected' : ''}${isHovered ? ' sch-node-hovered' : ''}${isAiRoot || isAiHl ? ' sch-node-ai-hl' : ''}`}
                  style={{ cursor: 'pointer' }}
                  onClick={() => onSelectNode(node.id)}
                  onDoubleClick={() => onDoubleClickNode?.(node)}
                  onMouseEnter={onHoverNode ? () => onHoverNode(node) : undefined}
                  onMouseLeave={onHoverNode ? () => onHoverNode(null) : undefined}
                >
                  {(isAiRoot || isAiHl || node.is_focus || isHovered) && (
                    <rect
                      x={x - 5}
                      y={y - 5}
                      width={w + 10}
                      height={h + 10}
                      rx={10}
                      fill="none"
                      stroke={isAiRoot || isAiHl ? 'var(--sch-ai-halo)' : isHovered ? 'var(--sch-net-hover, #f59e0b)' : 'var(--sch-focus-halo)'}
                      strokeWidth={2}
                      strokeDasharray={isAiRoot || isHovered ? undefined : '4 3'}
                      opacity={0.9}
                    />
                  )}

                  {renderGateShape(item, symKind, colors, strokeColor, strokeWidth)}

                  {/* Top status pills: AI Root / Common Root / Focus */}
                  <g transform={`translate(${x}, ${y - (isSymGate ? 22 : 9)})`}>
                    {isAiRoot && (
                      <g transform="translate(0, -14)">
                        <rect x={0} y={0} width={66} height={16} rx={4} fill="var(--sch-ai)" />
                        <text x={33} y={8} textAnchor="middle" dominantBaseline="central" fontSize={9.5} fontWeight={700} fill="var(--sch-on-accent)">
                          AI 핵심원인
                        </text>
                      </g>
                    )}
                    {!isAiRoot && node.is_root_cause && (
                      <g transform="translate(0, -14)">
                        <rect x={0} y={0} width={64} height={16} rx={4} fill="var(--sch-root)" />
                        <text x={32} y={8} textAnchor="middle" dominantBaseline="central" fontSize={9.5} fontWeight={700} fill="var(--sch-on-accent)">
                          공통 원인
                        </text>
                      </g>
                    )}
                    {node.is_focus && (
                      <g transform={`translate(${isAiRoot || node.is_root_cause ? 70 : 0}, -14)`}>
                        <rect x={0} y={0} width={54} height={16} rx={4} fill="var(--sch-focus)" />
                        <text x={27} y={8} textAnchor="middle" dominantBaseline="central" fontSize={9.5} fontWeight={700} fill="var(--sch-on-accent)">
                          {focusBadgeLabel}
                        </text>
                      </g>
                    )}
                  </g>

                  {/* Node body label (Verdi external top/bottom labels for IEEE gate symbols) */}
                  {isPort ? (
                    <text
                      x={x + (symKind === 'PORT_IN' ? (w - 10) / 2 : (w + 10) / 2)}
                      y={y + h / 2}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={11}
                      fontWeight={700}
                      fill={colors.text}
                    >
                      {node.short_name.length > 20 ? `${node.short_name.slice(0, 19)}…` : node.short_name}
                    </text>
                  ) : isChain ? (
                    <g>
                      <text x={x + 38} y={y + 18} fontSize={11} fontWeight={700} fill={colors.text}>
                        {node.short_name}
                      </text>
                      <text x={x + 38} y={y + 33} fontSize={9.5} fill="var(--sch-text-muted)">
                        더블클릭으로 펼치기
                      </text>
                    </g>
                  ) : isSymGate ? (
                    <g>
                      <text
                        x={x + w / 2}
                        y={y - 7}
                        textAnchor="middle"
                        fontSize={10}
                        fontWeight={700}
                        fill="var(--sch-text)"
                      >
                        {node.short_name.length > 18 ? `${node.short_name.slice(0, 17)}…` : node.short_name}
                      </text>
                      <text
                        x={x + w / 2}
                        y={y + h + 11}
                        textAnchor="middle"
                        fontSize={8.5}
                        fill="var(--sch-text-muted)"
                      >
                        {symKind} · {node.master.length > 14 ? `${node.master.slice(0, 13)}…` : node.master}
                      </text>
                    </g>
                  ) : (
                    (() => {
                      const hiddenCount = node.hidden_pin_count ?? Math.max(0, node.pins.length - anchors.size)
                      const totalPinCount = node.total_pin_count ?? node.pins.length
                      const hasHidden = hiddenCount > 0
                      const bodyCenterY = y + (hasHidden ? (h - 22) / 2 : h / 2)
                      const shownCount = anchors.size
                      const pillLabel =
                        shownCount > 0
                          ? `표시 ${shownCount} / 총 ${totalPinCount.toLocaleString()}핀`
                          : `총 ${totalPinCount.toLocaleString()}핀 · 핀 검색`
                      const kindBadgeLabel = symKind !== 'UNKNOWN' ? symKind : node.logic_kind
                      return (
                        <g>
                          <rect x={x + 8} y={y + 6} width={Math.min(w - 16, Math.max(42, kindBadgeLabel.length * 6.5 + 10))} height={15} rx={3} fill={colors.badgeBg} />
                          <text x={x + 12} y={y + 13.5} dominantBaseline="central" fontSize={9} fontWeight={700} fill={colors.text}>
                            {kindBadgeLabel}
                          </text>
                          <text x={x + w / 2} y={bodyCenterY - 2} textAnchor="middle" dominantBaseline="central" fontSize={11} fontWeight={700} fill="var(--sch-text)">
                            {node.short_name.length > 18 ? `${node.short_name.slice(0, 17)}…` : node.short_name}
                          </text>
                          <text x={x + w / 2} y={bodyCenterY + 12} textAnchor="middle" fontSize={9} fill="var(--sch-text-muted)">
                            {node.master.length > 20 ? `${node.master.slice(0, 19)}…` : node.master}
                          </text>
                          {hasHidden && (
                            <g transform={`translate(${x + 8}, ${y + h - 22})`}>
                              <rect
                                x={0}
                                y={0}
                                width={Math.max(80, w - 16)}
                                height={16}
                                rx={8}
                                fill="var(--sch-sky-bg)"
                                stroke="var(--sch-sky-line)"
                                strokeWidth={0.9}
                              />
                              <text
                                x={Math.max(80, w - 16) / 2}
                                y={8}
                                textAnchor="middle"
                                dominantBaseline="central"
                                fontSize={8.5}
                                fontWeight={700}
                                fill="var(--sch-sky-fg)"
                              >
                                {pillLabel}
                              </text>
                            </g>
                          )}
                        </g>
                      )
                    })()
                  )}

                  {/* Pin stubs & labels */}
                  {!isPort &&
                    !isChain &&
                    [...anchors.values()].map(anc => {
                      const isClock = anc.pin.role === 'CLOCK'
                      const isBlocked = !!anc.pin.blocked_reason
                      const isSelPinNet = Boolean(selectedNetName && anc.pin.net === selectedNetName)
                      const unloadedCnt =
                        anc.pin.direction === 'OUTPUT'
                          ? (anc.pin.unloaded_fanout ?? 0)
                          : anc.pin.direction === 'INPUT'
                            ? (anc.pin.unloaded_fanin ?? 0)
                            : ((anc.pin.unloaded_fanin ?? 0) + (anc.pin.unloaded_fanout ?? 0))
                      const dotColor = isSelPinNet
                        ? 'var(--sch-net-sel, #0ea5e9)'
                        : isBlocked
                          ? 'var(--sch-blocked)'
                          : isClock
                            ? 'var(--sch-clock)'
                            : 'var(--sch-pin-dot)'
                      const pinInteractive = Boolean(onClickPin || onDoubleClickPin)
                      const badgeText = unloadedCnt > 99 ? '+99' : `+${unloadedCnt}`
                      const badgeW = Math.max(18, badgeText.length * 5.6 + 6)
                      const badgeX = anc.side === 'left' ? anc.x - badgeW - (isSymGate ? 14 : 4) : anc.side === 'right' ? anc.x + (isSymGate ? 14 : 4) : anc.x - badgeW / 2
                      const badgeY = anc.side === 'bottom' ? anc.y + 4 : anc.y - 7
                      const curveHitX = isSymGate && anc.side === 'left' ? gateLeftCurveX(symKind, x, y, w, h, anc.y) : anc.x
                      const showPinLeadIn = isSymGate && anc.side === 'left' && curveHitX > anc.x + 0.5
                      const labelX = isSymGate
                        ? (anc.side === 'left' ? anc.x - 4 : anc.side === 'right' ? anc.x + 4 : anc.x)
                        : (anc.side === 'left' ? anc.x + (isClock ? 11 : 6) : anc.side === 'right' ? anc.x - 6 : anc.x)
                      const labelY = isSymGate && anc.side !== 'bottom' ? anc.y - 6 : (anc.side === 'bottom' ? anc.y - 6 : anc.y)
                      const labelAnchor = isSymGate
                        ? (anc.side === 'left' ? 'end' : anc.side === 'right' ? 'start' : 'middle')
                        : (anc.side === 'left' ? 'start' : anc.side === 'right' ? 'end' : 'middle')
                      return (
                        <g
                          key={anc.pin.name}
                          data-sch-pin={pinInteractive ? `${node.id}:${anc.pin.name}` : undefined}
                          className={`sch-pin-group${pinInteractive ? ' is-interactive' : ''}${isSelPinNet ? ' is-selected-net' : ''}`}
                          style={pinInteractive ? { cursor: 'pointer' } : undefined}
                          onClick={onClickPin ? ev => { ev.stopPropagation(); onClickPin(node, anc.pin) } : undefined}
                          onDoubleClick={onDoubleClickPin ? ev => { ev.stopPropagation(); onDoubleClickPin(node, anc.pin) } : undefined}
                        >
                          <title>
                            {anc.pin.name} ({anc.pin.direction}) · net: {anc.pin.net}
                            {anc.pin.fanout_count ? ` · FO=${anc.pin.fanout_count}` : ''}
                            {unloadedCnt > 0 ? ` · 미표시 +${unloadedCnt} (더블클릭 확장)` : ''}
                          </title>
                          {pinInteractive && (
                            <rect
                              x={anc.side === 'left' ? anc.x - 16 : anc.side === 'right' ? anc.x - 16 : anc.x - 16}
                              y={anc.y - 8}
                              width={isSymGate ? 32 : (anc.side === 'bottom' ? 32 : 46)}
                              height={16}
                              fill="transparent"
                            />
                          )}
                          {showPinLeadIn && (
                            <line
                              x1={anc.x}
                              y1={anc.y}
                              x2={curveHitX}
                              y2={anc.y}
                              stroke={isSelPinNet ? 'var(--sch-net-sel, #0ea5e9)' : strokeColor}
                              strokeWidth={isSelPinNet ? 2.2 : 1.5}
                            />
                          )}
                          {isClock && anc.side === 'left' && !isSymGate ? (
                            <polygon
                              points={`${anc.x},${anc.y - 5} ${anc.x + 8},${anc.y} ${anc.x},${anc.y + 5}`}
                              fill="var(--sch-sky-bg)"
                              stroke="var(--sch-clock)"
                              strokeWidth={1.3}
                            />
                          ) : (
                            <circle cx={anc.x} cy={anc.y} r={isSelPinNet ? 4.2 : (isSymGate ? 2.6 : 3.2)} fill={dotColor} />
                          )}
                          <text
                            x={labelX}
                            y={labelY}
                            textAnchor={labelAnchor}
                            dominantBaseline="central"
                            fontSize={isSymGate ? 8.2 : 9}
                            fontWeight={isSelPinNet || isBlocked || isClock ? 700 : 500}
                            fill={isSelPinNet ? 'var(--sch-net-sel, #0ea5e9)' : isBlocked ? 'var(--sch-blocked)' : isClock ? 'var(--sch-clock-text)' : 'var(--sch-pin-text)'}
                          >
                            {anc.pin.name}
                          </text>
                          {pinInteractive && unloadedCnt > 0 && (
                            <g transform={`translate(${badgeX}, ${badgeY})`}>
                              <rect
                                x={0}
                                y={0}
                                width={badgeW}
                                height={14}
                                rx={7}
                                fill="var(--sch-sky-bg)"
                                stroke="var(--sch-sky-line)"
                                strokeWidth={0.9}
                              />
                              <text
                                x={badgeW / 2}
                                y={7}
                                textAnchor="middle"
                                dominantBaseline="central"
                                fontSize={8}
                                fontWeight={700}
                                fill="var(--sch-sky-fg)"
                              >
                                {badgeText}
                              </text>
                            </g>
                          )}
                        </g>
                      )
                    })}

                  {/* SDC constraint overlay chips below node */}
                  {node.sdc_badges.slice(0, 2).map((badge, idx) => {
                    const bg =
                      badge.kind === 'case_analysis' || badge.kind === 'disable_timing'
                        ? 'var(--sch-red-chip-bg)'
                        : badge.kind === 'clock' || badge.kind === 'generated_clock'
                          ? 'var(--sch-sky-bg)'
                          : 'var(--sch-hover)'
                    const fg =
                      badge.kind === 'case_analysis' || badge.kind === 'disable_timing'
                        ? 'var(--sch-red-text)'
                        : badge.kind === 'clock' || badge.kind === 'generated_clock'
                          ? 'var(--sch-sky-fg)'
                          : 'var(--sch-text-2)'
                    const label = badge.label.length > 22 ? `${badge.label.slice(0, 21)}…` : badge.label
                    const bw = Math.max(66, Math.min(156, label.length * 6.2 + 12))
                    const chipTopOffset = isSymGate ? 18 : 5
                    return (
                      <g key={`${badge.kind}-${idx}`} transform={`translate(${x}, ${y + h + chipTopOffset + idx * 18})`}>
                        <rect x={0} y={0} width={bw} height={16} rx={4} fill={bg} stroke={fg} strokeWidth={0.8} />
                        <text x={6} y={8} dominantBaseline="central" fontSize={9} fontWeight={700} fill={fg}>
                          {label}
                        </text>
                        <title>{badge.detail}{badge.line_ref ? ` (${badge.line_ref})` : ''}</title>
                      </g>
                    )
                  })}
                </g>
              )
            })}
          </g>
        </g>
      </svg>

      <div className="sch-legend" aria-label="회로도 범례">
        {showGcaLegend ? (
          <>
            <span><i className="sch-swatch sch-swatch-clock" />클럭 경로</span>
            <span><i className="sch-swatch sch-swatch-blocked" />상수/Disable 차단</span>
            <span><i className="sch-swatch sch-swatch-const" />상수 전파(0/1)</span>
            <span><i className="sch-swatch sch-swatch-ai" />AI 원인 강조</span>
          </>
        ) : (
          <>
            <span><i className="sch-swatch sch-swatch-net-sel" />선택 넷(도면 연동)</span>
            <span><i className="sch-swatch sch-swatch-clock" />클럭</span>
            <span><i className="sch-swatch sch-swatch-const" />상수(0/1)</span>
            <span className="sch-legend-tip">핀 더블클릭: 1-Hop 확장 · 와이어 클릭: 배선 선택</span>
          </>
        )}
      </div>
    </div>
  )
}
