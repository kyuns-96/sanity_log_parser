import { useEffect, useMemo, useRef, useState } from 'react'
import { LocateFixed, Minus, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { layoutSchematic, type LaidOutNode, type RoutedEdge } from './schematicLayout'
import type { SchematicEdge, SchematicNode } from './schematicTypes'

type Props = {
  nodes: SchematicNode[]
  edges: SchematicEdge[]
  selectedNodeId: string | null
  highlightedNodes: Set<string>
  highlightedEdges: Set<string>
  aiRootNodeId: string | null
  focusRequest: { nodeId: string; tick: number } | null
  onSelectNode: (nodeId: string) => void
  onDoubleClickNode?: (node: SchematicNode) => void
}

function wireStroke(edge: SchematicEdge, highlighted: boolean): { color: string; dash?: string; width: number } {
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

/** 노드 종류 → 팔레트 클래스(schematic.css의 .sch-k-*). 라이트/다크 색은 CSS가 결정한다. */
function nodeKindClass(kind: string): string {
  switch (kind) {
    case 'PORT_IN':
      return 'sch-k-portin'
    case 'PORT_OUT':
    case 'PORT_INOUT':
      return 'sch-k-portout'
    case 'MUX':
      return 'sch-k-mux'
    case 'ICG':
      return 'sch-k-icg'
    case 'FF':
    case 'LATCH':
      return 'sch-k-ff'
    case 'BUF_CHAIN':
      return 'sch-k-chain'
    case 'TIE_HI':
    case 'TIE_LO':
      return 'sch-k-tie'
    case 'MACRO':
      return 'sch-k-macro'
    default:
      return 'sch-k-default'
  }
}

function renderGateShape(item: LaidOutNode, colors: typeof NODE_COLORS, strokeColor: string, strokeWidth: number) {
  const { node, x, y, width: w, height: h } = item
  const k = node.logic_kind

  if (k === 'PORT_IN') {
    const tip = 12
    const pts = `${x},${y} ${x + w - tip},${y} ${x + w},${y + h / 2} ${x + w - tip},${y + h} ${x},${y + h}`
    return <polygon points={pts} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
  }
  if (k === 'PORT_OUT' || k === 'PORT_INOUT') {
    const tip = 12
    const pts = `${x},${y + h / 2} ${x + tip},${y} ${x + w},${y} ${x + w},${y + h} ${x + tip},${y + h}`
    return <polygon points={pts} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
  }
  if (k === 'MUX') {
    // Classic EDA trapezoid (wider left input side, narrower right output side)
    const inset = 11
    const pts = `${x},${y} ${x + w},${y + inset} ${x + w},${y + h - inset} ${x},${y + h}`
    return <polygon points={pts} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
  }
  if (k === 'BUF_CHAIN') {
    return (
      <g>
        <rect x={x} y={y} width={w} height={h} rx={10} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} strokeDasharray="5 3" />
        <polygon points={`${x + 10},${y + 13} ${x + 22},${y + h / 2} ${x + 10},${y + h - 13}`} fill="none" stroke={colors.stroke} strokeWidth={1.6} />
        <polygon points={`${x + 19},${y + 13} ${x + 31},${y + h / 2} ${x + 19},${y + h - 13}`} fill="none" stroke={colors.stroke} strokeWidth={1.6} />
      </g>
    )
  }
  if (k === 'BUF' || k === 'INV') {
    const r = k === 'INV' ? 5 : 0
    const bodyW = w - r * 2
    return (
      <g>
        <rect x={x} y={y} width={bodyW} height={h} rx={6} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
        {k === 'INV' && <circle cx={x + w - r} cy={y + h / 2} r={r} fill="var(--sch-inv-bubble)" stroke={strokeColor} strokeWidth={strokeWidth} />}
      </g>
    )
  }
  return <rect x={x} y={y} width={w} height={h} rx={6} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
}

export function SchematicCanvas({
  nodes,
  edges,
  selectedNodeId,
  highlightedNodes,
  highlightedEdges,
  aiRootNodeId,
  focusRequest,
  onSelectNode,
  onDoubleClickNode,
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
    if ((e.target as Element).closest('[data-sch-node]')) return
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
        </defs>

        <rect width="100%" height="100%" fill="url(#sch-grid-dots)" />

        <g transform={`translate(${pan.x}, ${pan.y}) scale(${scale})`}>
          {/* Wires layer */}
          <g className="sch-edges-layer">
            {layout.edges.map((routed: RoutedEdge) => {
              const e = routed.edge
              const isHl = highlightedEdges.has(e.id)
              const st = wireStroke(e, isHl)
              const marker =
                e.signal_state === 'blocked'
                  ? 'url(#sch-arrow-blocked)'
                  : isHl
                    ? 'url(#sch-arrow-ai)'
                    : e.signal_state === 'clock'
                      ? 'url(#sch-arrow-clock)'
                      : e.signal_state === 'constant_0' || e.signal_state === 'constant_1'
                        ? 'url(#sch-arrow-const)'
                        : 'url(#sch-arrow-active)'
              const shortNet = e.net.includes('/') ? e.net.split('/').slice(-1)[0] : e.net
              return (
                <g key={e.id} className={`sch-edge sch-edge-${e.signal_state}`}>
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
                    </title>
                  </path>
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
              const isAiRoot = aiRootNodeId === node.id
              const isAiHl = highlightedNodes.has(node.id)
              const strokeColor = isAiRoot || isAiHl ? 'var(--sch-ai)' : isSelected ? 'var(--sch-sel)' : node.is_focus ? 'var(--sch-focus)' : colors.stroke
              const strokeWidth = isAiRoot || isAiHl || isSelected ? 2.8 : node.is_focus ? 2.4 : 1.6
              const isPort = node.logic_kind.startsWith('PORT_')
              const isChain = node.logic_kind === 'BUF_CHAIN'

              return (
                <g
                  key={node.id}
                  data-sch-node={node.id}
                  className={`sch-node ${nodeKindClass(node.logic_kind)}${isSelected ? ' sch-node-selected' : ''}${isAiRoot || isAiHl ? ' sch-node-ai-hl' : ''}`}
                  style={{ cursor: 'pointer' }}
                  onClick={() => onSelectNode(node.id)}
                  onDoubleClick={() => onDoubleClickNode?.(node)}
                >
                  {(isAiRoot || isAiHl || node.is_focus) && (
                    <rect
                      x={x - 5}
                      y={y - 5}
                      width={w + 10}
                      height={h + 10}
                      rx={10}
                      fill="none"
                      stroke={isAiRoot || isAiHl ? 'var(--sch-ai-halo)' : 'var(--sch-focus-halo)'}
                      strokeWidth={2}
                      strokeDasharray={isAiRoot ? undefined : '4 3'}
                      opacity={0.9}
                    />
                  )}

                  {renderGateShape(item, colors, strokeColor, strokeWidth)}

                  {/* Top status pills: AI Root / Common Root / Focus / SDC badges */}
                  <g transform={`translate(${x}, ${y - 9})`}>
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
                          위반 대상
                        </text>
                      </g>
                    )}
                  </g>

                  {/* Node body label */}
                  {isPort ? (
                    <text
                      x={x + (node.logic_kind === 'PORT_IN' ? (w - 10) / 2 : (w + 10) / 2)}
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
                  ) : (
                    <g>
                      <rect x={x + 8} y={y + 6} width={Math.min(w - 16, 48)} height={15} rx={3} fill={colors.badgeBg} />
                      <text x={x + 12} y={y + 13.5} dominantBaseline="central" fontSize={9} fontWeight={700} fill={colors.text}>
                        {node.logic_kind}
                      </text>
                      <text x={x + w / 2} y={y + h / 2 - 2} textAnchor="middle" dominantBaseline="central" fontSize={11} fontWeight={700} fill="var(--sch-text)">
                        {node.short_name.length > 16 ? `${node.short_name.slice(0, 15)}…` : node.short_name}
                      </text>
                      <text x={x + w / 2} y={y + h / 2 + 12} textAnchor="middle" fontSize={9} fill="var(--sch-text-muted)">
                        {node.master.length > 18 ? `${node.master.slice(0, 17)}…` : node.master}
                      </text>
                    </g>
                  )}

                  {/* Pin stubs & labels */}
                  {!isPort &&
                    !isChain &&
                    [...anchors.values()].map(anc => {
                      const isClock = anc.pin.role === 'CLOCK'
                      const isBlocked = !!anc.pin.blocked_reason
                      const dotColor = isBlocked ? 'var(--sch-blocked)' : isClock ? 'var(--sch-clock)' : 'var(--sch-pin-dot)'
                      return (
                        <g key={anc.pin.name}>
                          {isClock && anc.side === 'left' ? (
                            <polygon
                              points={`${anc.x},${anc.y - 5} ${anc.x + 8},${anc.y} ${anc.x},${anc.y + 5}`}
                              fill="var(--sch-sky-bg)"
                              stroke="var(--sch-clock)"
                              strokeWidth={1.3}
                            />
                          ) : (
                            <circle cx={anc.x} cy={anc.y} r={3.2} fill={dotColor} />
                          )}
                          <text
                            x={anc.side === 'left' ? anc.x + (isClock ? 11 : 6) : anc.side === 'right' ? anc.x - 6 : anc.x}
                            y={anc.side === 'bottom' ? anc.y - 6 : anc.y}
                            textAnchor={anc.side === 'left' ? 'start' : anc.side === 'right' ? 'end' : 'middle'}
                            dominantBaseline="central"
                            fontSize={9}
                            fontWeight={isBlocked || isClock ? 700 : 500}
                            fill={isBlocked ? 'var(--sch-blocked)' : isClock ? 'var(--sch-clock-text)' : 'var(--sch-pin-text)'}
                          >
                            {anc.pin.name}
                          </text>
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
                    return (
                      <g key={`${badge.kind}-${idx}`} transform={`translate(${x}, ${y + h + 5 + idx * 18})`}>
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
        <span><i className="sch-swatch sch-swatch-clock" />클럭 경로</span>
        <span><i className="sch-swatch sch-swatch-blocked" />상수/Disable 차단</span>
        <span><i className="sch-swatch sch-swatch-const" />상수 전파(0/1)</span>
        <span><i className="sch-swatch sch-swatch-ai" />AI 원인 강조</span>
      </div>
    </div>
  )
}
