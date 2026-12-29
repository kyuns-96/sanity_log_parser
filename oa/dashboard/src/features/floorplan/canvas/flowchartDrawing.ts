/** Shapes and highlight rules of the data-flow chart, shared by the dock and the captured image. */

import type { FlowchartLayout, FlowchartNodeBox } from '../flowchartLayout'
import type { DataFlowEdge, DataFlowStep } from '../mermaidDataPath'

export interface FlowchartHighlight { edgeIds: ReadonlySet<string>; keys: ReadonlySet<string> }

/** What stands out: the arrow pointed at, else the block with its arrows, else the current step. */
export function flowchartHighlight(
  edges: readonly DataFlowEdge[],
  at: { hoveredEdgeId: string; focusKey: string; step: DataFlowStep | null },
): FlowchartHighlight | null {
  const pick = (list: readonly DataFlowEdge[], ...more: string[]): FlowchartHighlight => ({
    edgeIds: new Set(list.map(e => e.id)),
    keys: new Set([...more, ...list.flatMap(e => [`grp:${e.fromGroupId}`, `grp:${e.toGroupId}`])]),
  })
  const hovered = edges.find(e => e.id === at.hoveredEdgeId)
  if (hovered) return pick([hovered])
  const own = edges.filter(e => `grp:${e.fromGroupId}` === at.focusKey || `grp:${e.toGroupId}` === at.focusKey)
  if (own.length) return pick(own, at.focusKey)
  return at.step ? pick(at.step.edges) : null
}

/** The Mermaid shape of a node: pins are pills, memories are cylinders, muxes are hexagons. */
export function nodeShapePath({ kind, x, y, w, h }: FlowchartNodeBox): string {
  const [r, b] = [x + w, y + h]
  if (kind === 'mux') return `M${x + 8} ${y}H${r - 8}L${r} ${y + h / 2}L${r - 8} ${b}H${x + 8}L${x} ${y + h / 2}Z`
  if (kind === 'sram') {
    const c = 3.5
    return `M${x} ${y + c}A${w / 2} ${c} 0 0 1 ${r} ${y + c}V${b - c}A${w / 2} ${c} 0 0 1 ${x} ${b - c}ZM${x} ${y + c}A${w / 2} ${c} 0 0 0 ${r} ${y + c}`
  }
  const q = kind === 'pin' ? h / 2 : 6
  return `M${x + q} ${y}H${r - q}A${q} ${q} 0 0 1 ${r} ${y + q}V${b - q}A${q} ${q} 0 0 1 ${r - q} ${b}H${x + q}A${q} ${q} 0 0 1 ${x} ${b - q}V${y + q}A${q} ${q} 0 0 1 ${x + q} ${y}Z`
}

export interface FlowchartDrawing {
  layout: FlowchartLayout
  colorByKey: ReadonlyMap<string, string>
  orderByKey: ReadonlyMap<string, number>
  lit: FlowchartHighlight | null
}

const FONT = 'Pretendard, ui-sans-serif, system-ui, sans-serif'

/** Draws the chart at the origin of `ctx`, in the size of its layout. */
export function drawFlowchart(ctx: CanvasRenderingContext2D, { layout, colorByKey, orderByKey, lit }: FlowchartDrawing, isDark: boolean) {
  const surface = isDark ? '#172437' : '#ffffff'
  const ink = isDark ? '#e7effb' : '#0f172a'
  const muted = isDark ? '#a3b6d0' : '#64748b'
  const line = isDark ? '#94a3b8' : '#475569'
  const frame = isDark ? '#1e2f47' : '#f1f5f9'
  ctx.save()
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  for (const g of layout.groups) {
    ctx.fillStyle = frame
    ctx.beginPath()
    ctx.roundRect(g.x, g.y, g.w, g.h, 8)
    ctx.fill()
    ctx.fillStyle = muted
    ctx.font = `600 11px ${FONT}`
    ctx.fillText(g.title, g.x + 11, g.y + 12)
  }
  const tip = (x: number, y: number, dx: number, dy: number) => {
    const len = Math.hypot(dx, dy) || 1
    const [ux, uy] = [dx / len, dy / len]
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x - ux * 8 - uy * 3.6, y - uy * 8 + ux * 3.6)
    ctx.lineTo(x - ux * 8 + uy * 3.6, y - uy * 8 - ux * 3.6)
    ctx.fill()
  }
  const edges = [...layout.edges, ...layout.controlEdges.filter(p => lit?.edgeIds.has(p.edge.id))]
  for (const p of edges) {
    ctx.globalAlpha = lit && !lit.edgeIds.has(p.edge.id) ? 0.2 : 1
    ctx.strokeStyle = ctx.fillStyle = line
    ctx.lineWidth = p.edge.style === 'thick' ? 2.4 : 1.3
    ctx.setLineDash(p.edge.style === 'dashed' ? [4, 3] : [])
    ctx.stroke(new Path2D(p.d))
    ctx.setLineDash([])
    const at = (p.d.match(/-?[\d.]+/g) || []).map(Number)
    const n = at.length
    tip(at[n - 2], at[n - 1], at[n - 2] - at[n - 4], at[n - 1] - at[n - 3])
    if (p.edge.bidirectional) tip(at[0], at[1], at[0] - at[2], at[1] - at[3])
  }
  for (const n of layout.nodes) {
    const key = `grp:${n.groupId}`
    const color = colorByKey.get(key)
    const shape = new Path2D(nodeShapePath(n))
    const alpha = lit && !lit.keys.has(key) ? 0.3 : 1
    ctx.globalAlpha = 1
    ctx.fillStyle = surface
    ctx.fill(shape)
    ctx.globalAlpha = 0.1 * alpha
    ctx.fillStyle = color || muted
    ctx.fill(shape)
    ctx.globalAlpha = alpha
    ctx.strokeStyle = color || muted
    ctx.lineWidth = 1.3
    ctx.setLineDash(color ? [] : [4, 3])
    ctx.stroke(shape)
    ctx.setLineDash([])
    ctx.beginPath()
    ctx.arc(n.x + 13, n.y + n.h / 2, 8, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.textAlign = 'center'
    ctx.font = `700 9.5px ${FONT}`
    ctx.fillText(String(orderByKey.get(key) ?? ''), n.x + 13, n.y + n.h / 2 + 0.5)
    ctx.textAlign = 'left'
    ctx.fillStyle = color ? ink : muted
    ctx.font = `600 12px ${FONT}`
    ctx.fillText(n.label, n.x + 24, n.y + n.h / 2 + 0.5, n.w - 28)
  }
  ctx.font = `500 10px ${FONT}`
  ctx.textAlign = 'center'
  for (const p of edges) {
    if (!p.text) continue
    ctx.globalAlpha = lit && !lit.edgeIds.has(p.edge.id) ? 0.2 : 1
    ctx.strokeStyle = surface
    ctx.lineWidth = 3
    ctx.strokeText(p.text, p.textX, p.textY - 7)
    ctx.fillStyle = muted
    ctx.fillText(p.text, p.textX, p.textY - 7)
  }
  ctx.restore()
}
