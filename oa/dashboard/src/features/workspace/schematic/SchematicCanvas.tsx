import { useEffect, useMemo, useRef, useState } from 'react'
import { LocateFixed, Minus, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { foldHierarchy } from './schematicHierarchy'
import {
  layoutSchematic,
  pinLabel,
  sdcChipWidth,
  shortLabel,
  unloadedCount,
  type LaidOutNode,
  type RoutedEdge,
} from './schematicLayout'
import {
  buildSymbolicGateGeometry,
  GATE_BUBBLE_RADIUS,
  gateLeftCurveX,
  gateSymbolClass,
  isSymbolicLogicGate,
  type GateSymbolKind,
} from './schematicGateSymbols'
import type { SchematicEdge, SchematicNode, SchematicPin } from './schematicTypes'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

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
  /** Merge cells outside the traced module into one block per module. */
  foldModules?: boolean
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
    return { color: 'var(--sch-net-sel, #0ea5e9)', width: 2.8 }
  }
  if (isHoveredEdge) {
    return { color: 'var(--sch-net-hover, #f59e0b)', width: 2.6 }
  }
  if (edge.signal_state === 'blocked') {
    return { color: 'var(--sch-blocked)', dash: '6 4', width: highlighted ? 2.8 : 2 }
  }
  if (highlighted) {
    return { color: 'var(--sch-ai)', width: 2.6 }
  }
  if (edge.signal_state === 'clock') {
    return { color: 'var(--sch-clock)', width: 1.8 }
  }
  if (edge.signal_state === 'constant_0' || edge.signal_state === 'constant_1') {
    return { color: 'var(--sch-const)', width: 1.6 }
  }
  return { color: 'var(--sch-wire)', width: 1.3 }
}

/** Draw order: a blocked/constant branch must not repaint the trunk it shares with live sinks. */
const STATE_ORDER: Record<SchematicEdge['signal_state'], number> = {
  blocked: 0,
  constant_0: 1,
  constant_1: 1,
  active: 2,
  clock: 3,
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
  const { x, y, width: w, height: h, compound } = item

  if (compound) {
    return (
      <g transform={`translate(${x}, ${y})`} strokeLinejoin="round" strokeLinecap="round">
        {/* The body has gaps between its stages; keep the whole cell clickable. */}
        <rect width={w} height={h} fill="transparent" />
        {compound.wires.map((l, i) => (
          <line key={i} x1={l.x1} y1={l.y} x2={l.x2} y2={l.y} stroke={strokeColor} strokeWidth={1.3} />
        ))}
        {compound.stages.map((s, i) => {
          const geom = buildSymbolicGateGeometry(s.kind, s.x, s.y, s.width, s.height)!
          return (
            <g key={i} className={gateSymbolClass(s.kind)}>
              {s.back && <path d={`M${s.x} ${s.back.y1}V${s.y}M${s.x} ${s.y + s.height}V${s.back.y2}`} stroke={strokeColor} strokeWidth={strokeWidth} />}
              <path d={geom.bodyPath} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
              {geom.bubble && <circle {...geom.bubble} fill="var(--sch-inv-bubble)" stroke={strokeColor} strokeWidth={strokeWidth} />}
            </g>
          )
        })}
        {compound.bubbles.map((b, i) => (
          <circle key={i} {...b} fill="var(--sch-inv-bubble)" stroke={strokeColor} strokeWidth={1.3} />
        ))}
      </g>
    )
  }

  if (symKind === 'PORT_IN') {
    const tip = 9
    const pts = `${x},${y} ${x + w - tip},${y} ${x + w},${y + h / 2} ${x + w - tip},${y + h} ${x},${y + h}`
    return <polygon points={pts} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
  }
  if (symKind === 'PORT_OUT' || symKind === 'PORT_INOUT') {
    const tip = 9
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
    // Two stacked buffer triangles; the wire leaves from the front one's tip.
    const tri = (tx: number) => `${tx},${y} ${tx + 26},${y + h / 2} ${tx},${y + h}`
    return (
      <g strokeLinejoin="round">
        <polygon points={tri(x)} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
        <polygon points={tri(x + w - 26)} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
      </g>
    )
  }
  if (symKind === 'HIER') {
    return (
      <g>
        <rect x={x} y={y} width={w} height={h} rx={4} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
        <line x1={x} y1={y + 32} x2={x + w} y2={y + 32} stroke={colors.stroke} strokeWidth={0.8} opacity={0.5} />
      </g>
    )
  }

  // Authentic IEEE / Verdi symbolic logic gates (BUF, INV, AND, NAND, OR, NOR, XOR, XNOR, TIE_HI, TIE_LO)
  const symGeom = buildSymbolicGateGeometry(symKind, x, y, w, h)
  if (symGeom) {
    if (symKind === 'TIE_HI' || symKind === 'TIE_LO') {
      return (
        <g>
          <path d={symGeom.bodyPath} fill="none" stroke={strokeColor} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
          <text
            x={x + w * 0.84}
            y={symKind === 'TIE_HI' ? y + 8 : y + h - 7}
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
      </g>
    )
  }

  // AOI / OAI whose pins do not match the name: chamfered body + output inversion bubble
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

  return <rect x={x} y={y} width={w} height={h} rx={3} fill={colors.fill} stroke={strokeColor} strokeWidth={strokeWidth} />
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
  focusBadgeLabel = i18n.t('위반 대상'),
  showGcaLegend = true,
  foldModules = true,
  onSelectNode,
  onDoubleClickNode,
  onHoverNode,
  onClickEdge,
  onHoverEdge,
  onClickPin,
  onDoubleClickPin,
}: Props) {
  const { t } = useTranslation()
  const [openedModules, setOpenedModules] = useState<Set<string>>(() => new Set())
  const [localHoverNet, setLocalHoverNet] = useState<string | null>(null)
  const focusKey = nodes.filter(n => n.is_focus).map(n => n.id).join(' ')
  useEffect(() => setOpenedModules(new Set()), [focusKey])
  const folded = useMemo(() => {
    if (!foldModules) return { nodes, edges, blockByNodeId: new Map<string, string>() }
    const keep = new Set(highlightedNodes)
    if (aiRootNodeId) keep.add(aiRootNodeId)
    return foldHierarchy(nodes, edges, openedModules, keep)
  }, [nodes, edges, foldModules, openedModules, highlightedNodes, aiRootNodeId, t])
  const layout = useMemo(() => layoutSchematic(folded.nodes, folded.edges), [folded])
  const drawnEdges = useMemo(
    () => [...layout.edges].sort((a, b) => STATE_ORDER[a.edge.signal_state] - STATE_ORDER[b.edge.signal_state]),
    [layout],
  )
  const shownSelectedId = selectedNodeId && (folded.blockByNodeId.get(selectedNodeId) ?? selectedNodeId)
  const shownHoveredId = hoveredNodeId && (folded.blockByNodeId.get(hoveredNodeId) ?? hoveredNodeId)
  const netOfEdge = (id: string | null) => (id ? edges.find(e => e.id === id)?.net ?? null : null)
  const selectedNet = selectedNetName ?? netOfEdge(selectedEdgeId)
  const hoveredNet = localHoverNet ?? netOfEdge(hoveredEdgeId)
  const activeNets = new Set([selectedNet, hoveredNet].filter(net => net && layout.edges.some(r => r.edge.net === net)))
  const wrapRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const [camera, setCamera] = useState({ scale: 1, x: 16, y: 16 })
  const { scale } = camera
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
    setCamera({ scale: nextScale, x: Math.round(nx), y: Math.round(ny) })
  }

  useEffect(() => {
    const raf = requestAnimationFrame(() => fitView())
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout])

  useEffect(() => {
    if (!focusRequest?.nodeId) return
    const item = layout.nodeById.get(folded.blockByNodeId.get(focusRequest.nodeId) ?? focusRequest.nodeId)
    const el = wrapRef.current
    if (!item || !el) return
    const rect = el.getBoundingClientRect()
    // If the entire schematic fits comfortably at current scale, keep all nodes visible; only pan if node is near/outside edge
    const screenX = camera.x + (item.x + item.width / 2) * scale
    const screenY = camera.y + (item.y + item.height / 2) * scale
    const inSafeBox =
      screenX > 120 && screenX < rect.width - 120 && screenY > 80 && screenY < rect.height - 80
    if (inSafeBox) return
    const targetScale = Math.max(scale, 0.85)
    setCamera({
      scale: targetScale,
      x: Math.round(rect.width / 2 - (item.x + item.width / 2) * targetScale),
      y: Math.round(rect.height / 2 - (item.y + item.height / 2) * targetScale),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest?.tick])

  function handlePointerDown(e: React.PointerEvent<SVGSVGElement>) {
    if ((e.target as Element).closest('[data-sch-node], [data-sch-edge], [data-sch-pin]')) return
    setDragging(true)
    dragOrigin.current = { mx: e.clientX, my: e.clientY, px: camera.x, py: camera.y }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function handlePointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (!dragging) return
    const x = dragOrigin.current.px + (e.clientX - dragOrigin.current.mx)
    const y = dragOrigin.current.py + (e.clientY - dragOrigin.current.my)
    setCamera(prev => ({ ...prev, x, y }))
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

  /** Zoom while keeping the schematic point under `(px, py)` (canvas-local px, default: center) in place. */
  function zoomAt(factor: number, px?: number, py?: number) {
    const rect = wrapRef.current?.getBoundingClientRect()
    const ax = px ?? (rect?.width ?? 0) / 2
    const ay = py ?? (rect?.height ?? 0) / 2
    setCamera(prev => {
      const next = Math.max(0.28, Math.min(2.4, prev.scale * factor))
      const ratio = next / prev.scale
      return { scale: next, x: ax - (ax - prev.x) * ratio, y: ay - (ay - prev.y) * ratio }
    })
  }

  // React attaches wheel listeners as passive, so preventDefault only works from a native listener.
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (e.deltaY === 0) return
      const rect = svg.getBoundingClientRect()
      zoomAt(e.deltaY < 0 ? 1.12 : 0.89, e.clientX - rect.left, e.clientY - rect.top)
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [])

  return (
    <div ref={wrapRef} className="sch-canvas-wrap">
      <div className="sch-canvas-controls" role="toolbar" aria-label={t('회로도 확대 및 맞춤')}>
        <Button variant="outline" size="icon-sm" aria-label={t('확대')} onClick={() => zoomAt(1.18)}>
          <Plus size={14} />
        </Button>
        <Button variant="outline" size="icon-sm" aria-label={t('축소')} onClick={() => zoomAt(0.85)}>
          <Minus size={14} />
        </Button>
        <Button variant="outline" size="sm" aria-label={t('화면에 맞추기')} onClick={fitView}>
          <LocateFixed size={13} />{t('맞춤')}
        </Button>
        {openedModules.size > 0 && foldModules && (
          <Button variant="outline" size="sm" onClick={() => setOpenedModules(new Set())}>
            {t('모듈 다시 접기')}
          </Button>
        )}
        <span className="sch-zoom-readout">{Math.round(scale * 100)}%</span>
      </div>

      <svg
        ref={svgRef}
        className={`sch-svg${dragging ? ' sch-svg-dragging' : ''}`}
        role="img"
        aria-label={t('GCA 게이트 레벨 인터랙티브 회로도')}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <defs>
          <pattern id="sch-grid-dots" width="24" height="24" patternUnits="userSpaceOnUse">
            <circle cx="1.5" cy="1.5" r="1" fill="var(--sch-grid-dot)" />
          </pattern>
        </defs>

        <rect width="100%" height="100%" fill="url(#sch-grid-dots)" />

        <g transform={`translate(${camera.x}, ${camera.y}) scale(${scale})`}>
          {/* Wires layer */}
          <g className="sch-edges-layer">
            {drawnEdges.map((routed: RoutedEdge) => {
              const e = routed.edge
              const isSel = selectedNet === e.net
              const isHov = hoveredNet === e.net
              const st = wireStroke(e, highlightedEdges.has(e.id), isSel, isHov)
              const dimmed = activeNets.size > 0 && !isSel && !isHov
              return (
                <g
                  key={`${e.id}:${e.source}:${e.target}`}
                  data-sch-edge={e.id}
                  className={`sch-edge sch-edge-${e.signal_state}${isSel ? ' is-selected-net' : ''}${dimmed ? ' is-dimmed' : ''}`}
                  style={onClickEdge ? { cursor: 'pointer' } : undefined}
                  onClick={onClickEdge ? ev => { ev.stopPropagation(); onClickEdge(e) } : undefined}
                  onMouseEnter={() => { setLocalHoverNet(e.net); onHoverEdge?.(e) }}
                  onMouseLeave={() => { setLocalHoverNet(null); onHoverEdge?.(null) }}
                >
                  <title>
                    {e.net} ({e.source_pin} → {e.target_pin})
                    {e.block_reason ? ` ${t('· 차단: {{blockReason}}', { blockReason: dataText(e.block_reason) })}` : ''}
                    {e.clocks.length ? ` ${t('· 클럭: {{clocks}}', { clocks: e.clocks.join(', ') })}` : ''}
                    {onClickEdge ? ` ${t('· 클릭하여 도면 배선 선택')}` : ''}
                  </title>
                  <path
                    d={highlightedEdges.has(e.id) || st.dash ? routed.pathD : routed.ownD}
                    fill="none"
                    stroke={st.color}
                    strokeWidth={st.width}
                    strokeDasharray={st.dash}
                    strokeLinejoin="round"
                    strokeLinecap={st.dash ? undefined : 'round'}
                  />
                  <path d={routed.pathD} fill="none" stroke="transparent" strokeWidth={10} />
                </g>
              )
            })}
            {layout.junctions.map((j, i) => {
              const active = activeNets.has(j.edge.net)
              return (
                <circle
                  key={i}
                  className={`sch-junction${activeNets.size > 0 && !active ? ' is-dimmed' : ''}`}
                  cx={j.x}
                  cy={j.y}
                  r={3}
                  fill={wireStroke(j.edge, false, selectedNet === j.edge.net, hoveredNet === j.edge.net).color}
                />
              )
            })}
            {drawnEdges.map(({ edge: e, markX, markY }) =>
              e.signal_state === 'blocked' ? (
                <g key={`${e.id}:${e.target}`} transform={`translate(${markX}, ${markY})`} pointerEvents="none">
                  <circle r={6.5} fill="var(--sch-red-bg)" stroke="var(--sch-blocked)" strokeWidth={1.4} />
                  <path d="M-2.6 -2.6L2.6 2.6M-2.6 2.6L2.6 -2.6" stroke="var(--sch-blocked)" strokeWidth={1.6} />
                </g>
              ) : e.signal_state === 'constant_0' || e.signal_state === 'constant_1' ? (
                <g key={`${e.id}:${e.target}`} transform={`translate(${markX}, ${markY})`} pointerEvents="none">
                  <rect x={-9} y={-6.5} width={18} height={13} rx={3} fill="var(--sch-const-bg)" stroke="var(--sch-const)" strokeWidth={1} />
                  <text textAnchor="middle" dominantBaseline="central" fontSize={9} fontWeight={700} fill="var(--sch-const-text)">
                    {e.const_val}
                  </text>
                </g>
              ) : null,
            )}
          </g>

          {/* Nodes layer */}
          <g className="sch-nodes-layer">
            {layout.nodes.map(item => {
              const { node, kind: symKind, x, y, width: w, height: h, anchors } = item
              const colors = NODE_COLORS
              const isSelected = shownSelectedId === node.id
              const isHovered = shownHoveredId === node.id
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
              const strokeWidth = isAiRoot || isAiHl || isSelected ? 2.4 : isHovered || node.is_focus ? 2 : 1.3
              const isPort = symKind.startsWith('PORT_')
              const isBlock = symKind === 'HIER'
              const bodyOnly = symKind === 'BUF' || symKind === 'INV' || symKind === 'BUF_CHAIN' || symKind.startsWith('TIE_')
              const isSymGate = isSymbolicLogicGate(symKind) || !!item.compound

              return (
                <g
                  key={node.id}
                  data-sch-node={node.id}
                  className={`sch-node ${gateSymbolClass(symKind)}${isSelected ? ' sch-node-selected' : ''}${isHovered ? ' sch-node-hovered' : ''}${isAiRoot || isAiHl ? ' sch-node-ai-hl' : ''}`}
                  style={{ cursor: 'pointer' }}
                  onClick={isBlock ? undefined : () => onSelectNode(node.id)}
                  onDoubleClick={isBlock ? () => setOpenedModules(prev => new Set(prev).add(node.name)) : () => onDoubleClickNode?.(node)}
                  onMouseEnter={onHoverNode && !isBlock ? () => onHoverNode(node) : undefined}
                  onMouseLeave={onHoverNode ? () => onHoverNode(null) : undefined}
                >
                  <title>
                    {node.name} · {node.master}
                    {isBlock ? ` ${t('· 더블클릭하여 모듈 펼치기')}` : symKind === 'BUF_CHAIN' ? ` ${t('· 더블클릭하여 체인 펼치기')}` : ''}
                  </title>
                  {(isAiRoot || isAiHl || node.is_focus) && (
                    <rect
                      x={x - 4}
                      y={y - 4}
                      width={w + 8}
                      height={h + 8}
                      rx={6}
                      fill="none"
                      stroke={isAiRoot || isAiHl ? 'var(--sch-ai-halo)' : 'var(--sch-focus-halo)'}
                      strokeWidth={1.4}
                      strokeDasharray={isAiRoot ? undefined : '4 3'}
                    />
                  )}

                  {renderGateShape(item, symKind, colors, strokeColor, strokeWidth)}

                  {/* Top status pills: AI Root / Common Root / Focus */}
                  <g transform={`translate(${x + w / 2 - (node.is_focus && (isAiRoot || node.is_root_cause) ? 62 : 32)}, ${y - (isPort ? 6 : 31)})`}>
                    {isAiRoot && (
                      <g transform="translate(0, -14)">
                        <rect x={0} y={0} width={66} height={16} rx={4} fill="var(--sch-ai)" />
                        <text x={33} y={8} textAnchor="middle" dominantBaseline="central" fontSize={9.5} fontWeight={700} fill="var(--sch-on-accent)">
                          {t('AI 핵심원인')}
                        </text>
                      </g>
                    )}
                    {!isAiRoot && node.is_root_cause && (
                      <g transform="translate(0, -14)">
                        <rect x={0} y={0} width={64} height={16} rx={4} fill="var(--sch-root)" />
                        <text x={32} y={8} textAnchor="middle" dominantBaseline="central" fontSize={9.5} fontWeight={700} fill="var(--sch-on-accent)">
                          {t('공통 원인')}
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

                  {isPort ? (
                    <text
                      x={x + (symKind === 'PORT_IN' ? (w - 7) / 2 : (w + 7) / 2)}
                      y={y + h / 2}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={10.5}
                      fontWeight={600}
                      fill={colors.text}
                    >
                      {shortLabel(node.short_name)}
                    </text>
                  ) : isBlock ? (
                    <g>
                      <text x={x + w / 2} y={y + 11} textAnchor="middle" dominantBaseline="central" fontSize={11} fontWeight={700} fill={colors.text}>
                        {shortLabel(node.short_name)}
                      </text>
                      <text x={x + w / 2} y={y + 24} textAnchor="middle" dominantBaseline="central" fontSize={9} fill="var(--sch-text-muted)">
                        {node.master}
                      </text>
                    </g>
                  ) : (
                    <g>
                      <text x={x + w / 2} y={y - 18} textAnchor="middle" fontSize={10.5} fontWeight={600} fill="var(--sch-text)" className="sch-node-label">
                        {shortLabel(node.short_name)}
                      </text>
                      {symKind !== 'BUF_CHAIN' && (
                        <text x={x + w / 2} y={y - 7} textAnchor="middle" fontSize={8.5} fill="var(--sch-text-muted)" className="sch-node-label">
                          {shortLabel(node.master)}
                        </text>
                      )}
                      {!isSymGate && symKind !== 'BUF_CHAIN' && symKind !== 'MUX' && (
                        <text
                          x={x + w / 2}
                          y={y + 9}
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontSize={8.5}
                          fontWeight={700}
                          fill={colors.text}
                        >
                          {symKind !== 'UNKNOWN' ? symKind : node.logic_kind}
                        </text>
                      )}
                      {(node.hidden_pin_count ?? 0) > 0 && !isSymGate && symKind !== 'BUF_CHAIN' && (
                        <text x={x + w / 2} y={y + h - 11} textAnchor="middle" dominantBaseline="central" fontSize={8.5} fill="var(--sch-sky-fg)">
                          {t('표시 {{pinCount}} / 총 {{totalPinCount}}핀', { pinCount: anchors.size, totalPinCount: (node.total_pin_count ?? node.pins.length).toLocaleString() })}
                        </text>
                      )}
                    </g>
                  )}

                  {/* Pin stubs & labels */}
                  {!isPort &&
                    [...anchors].map(([anchorKey, anc]) => {
                      const isClock = anc.pin.role === 'CLOCK'
                      const isBlocked = !!anc.pin.blocked_reason
                      const isSelPinNet = Boolean(selectedNet && anc.pin.net === selectedNet)
                      const unloadedCnt = unloadedCount(anc.pin)
                      const dotColor = isSelPinNet
                        ? 'var(--sch-net-sel, #0ea5e9)'
                        : isBlocked
                          ? 'var(--sch-blocked)'
                          : isClock
                            ? 'var(--sch-clock)'
                            : 'var(--sch-pin-dot)'
                      const pinInteractive = !isBlock && Boolean(onClickPin || onDoubleClickPin)
                      const badgeText = unloadedCnt > 99 ? '+99' : `+${unloadedCnt}`
                      const badgeW = Math.max(18, badgeText.length * 5.6 + 6)
                      const badgeX = anc.side === 'left' ? anc.x - badgeW - (isSymGate ? 12 : 5) : anc.side === 'right' ? anc.x + (isSymGate ? 12 : 5) : anc.x - badgeW / 2
                      const badgeY = anc.side === 'bottom' ? anc.y + 4 : anc.y - 7
                      const curveHitX = isSymGate && !item.compound && anc.side === 'left' ? gateLeftCurveX(symKind, x, y, w, h, anc.y) : anc.x
                      const showPinLeadIn = isSymGate && anc.side === 'left' && curveHitX > anc.x + 0.5
                      const labelX = isSymGate
                        ? (anc.side === 'left' ? anc.x - 4 : anc.side === 'right' ? anc.x + 4 : anc.x)
                        : (anc.side === 'left' ? anc.x + (isClock ? 11 : 6) : anc.side === 'right' ? anc.x - 6 : anc.x)
                      const labelY = isSymGate || anc.side === 'bottom' ? anc.y - 6 : anc.y
                      const labelAnchor = isSymGate
                        ? (anc.side === 'left' ? 'end' : anc.side === 'right' ? 'start' : 'middle')
                        : (anc.side === 'left' ? 'start' : anc.side === 'right' ? 'end' : 'middle')
                      return (
                        <g
                          key={anchorKey}
                          data-sch-pin={pinInteractive ? `${node.id}:${anc.pin.name}` : undefined}
                          className={`sch-pin-group${pinInteractive ? ' is-interactive' : ''}${isSelPinNet ? ' is-selected-net' : ''}`}
                          style={pinInteractive ? { cursor: 'pointer' } : undefined}
                          onClick={onClickPin && !isBlock ? ev => { ev.stopPropagation(); onClickPin(node, anc.pin) } : undefined}
                          onDoubleClick={onDoubleClickPin && !isBlock ? ev => { ev.stopPropagation(); onDoubleClickPin(node, anc.pin) } : undefined}
                        >
                          <title>
                            {anc.pin.name} ({anc.pin.direction}) · net: {anc.pin.net}
                            {anc.pin.fanout_count ? ` · FO=${anc.pin.fanout_count}` : ''}
                            {unloadedCnt > 0 ? ` ${t('· 미표시 +{{unloadedCnt}} (더블클릭 확장)', { unloadedCnt })}` : ''}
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
                              strokeWidth={1.3}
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
                            <circle cx={anc.x} cy={anc.y} r={isSelPinNet ? 3.4 : 2} fill={dotColor} />
                          )}
                          {!bodyOnly && <text
                            x={labelX}
                            y={labelY}
                            textAnchor={labelAnchor}
                            dominantBaseline="central"
                            fontSize={isSymGate ? 8.2 : 9}
                            fontWeight={isSelPinNet || isBlocked || isClock ? 700 : 500}
                            fill={isSelPinNet ? 'var(--sch-net-sel, #0ea5e9)' : isBlocked ? 'var(--sch-blocked)' : isClock ? 'var(--sch-clock-text)' : 'var(--sch-pin-text)'}
                          >
                            {pinLabel(node, anc.pin)}
                          </text>}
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
                    const bw = sdcChipWidth(badge.label)
                    return (
                      <g key={`${badge.kind}-${idx}`} transform={`translate(${x + (w - bw) / 2}, ${y + h + item.chipOffset + idx * 18})`}>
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

          {/* Net names appear only for the hovered / selected net */}
          {drawnEdges
            .filter((r, i) => activeNets.has(r.edge.net) && drawnEdges.findIndex(o => o.edge.net === r.edge.net) === i)
            .map(r => (
              <text key={r.edge.net} x={r.labelX} y={r.labelY} fontSize={10.5} fontWeight={600} fill="var(--sch-text)" className="sch-net-label">
                {shortLabel(r.edge.net.split('/').slice(-1)[0], 28)}
              </text>
            ))}
        </g>
      </svg>

      <div className="sch-legend" aria-label={t('회로도 범례')}>
        {showGcaLegend ? (
          <>
            <span><i className="sch-swatch sch-swatch-clock" />{t('클럭 경로')}</span>
            <span><i className="sch-swatch sch-swatch-blocked" />{t('상수/Disable 차단')}</span>
            <span><i className="sch-swatch sch-swatch-const" />{t('상수 전파(0/1)')}</span>
            <span><i className="sch-swatch sch-swatch-ai" />{t('AI 원인 강조')}</span>
            <span className="sch-legend-tip">{t('모듈 더블클릭: 펼치기')}</span>
          </>
        ) : (
          <>
            <span><i className="sch-swatch sch-swatch-net-sel" />{t('선택 넷(도면 연동)')}</span>
            <span><i className="sch-swatch sch-swatch-clock" />{t('클럭')}</span>
            <span><i className="sch-swatch sch-swatch-const" />{t('상수(0/1)')}</span>
            <span className="sch-legend-tip">{t('핀 더블클릭: 1-Hop 확장 · 모듈 더블클릭: 펼치기 · 와이어 클릭: 배선 선택')}</span>
          </>
        )}
      </div>
    </div>
  )
}
