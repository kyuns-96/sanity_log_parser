/** Shapes and highlight rules of the data-flow chart, shared by the dock and the captured image. */

import type { FlowchartGroupBox, FlowchartLayout, FlowchartNodeBox } from '../flowchartLayout'
import type { DataFlowEdge, DataFlowStep } from '../mermaidDataPath'
import { inkOn } from '../mermaidStyle'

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

/** Colour of a subgraph on the drawing, while its blocks still share one. */
export function groupColor(g: FlowchartGroupBox, colorByKey: ReadonlyMap<string, string>): string | undefined {
  const colors = new Set(g.memberIds.map(id => colorByKey.get(`grp:${id}`)).filter(Boolean))
  return colors.size === 1 ? [...colors][0] : undefined
}

/** A block the floorplan should have but does not: marked `?`, unlike one the diagram draws only for context. */
export const isLost = (n: FlowchartNodeBox, color: string | undefined) => !color && !n.virtual

/** Text colour for a node with the diagram's own style, if that decides it. */
export const nodeInk = ({ style }: FlowchartNodeBox) => style?.color ?? (style?.fill && style.fill !== 'none' && style.fill !== 'transparent' ? inkOn(style.fill) : undefined)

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

const dashOf = (dash: string | undefined) => (dash ? dash.split(' ').map(Number) : [])
const FONT = 'Pretendard, ui-sans-serif, system-ui, sans-serif'

/** Draws the chart at the origin of `ctx`, in the size of its layout. */
export function drawFlowchart(ctx: CanvasRenderingContext2D, { layout, colorByKey, orderByKey, lit }: FlowchartDrawing, isDark: boolean) {
  const surface = isDark ? '#172437' : '#ffffff'
  const ink = isDark ? '#e7effb' : '#0f172a'
  const muted = isDark ? '#a3b6d0' : '#64748b'
  const line = isDark ? '#94a3b8' : '#475569'
  const frame = isDark ? '#1b2a3f' : '#f8fafc'
  ctx.save()
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  for (const g of layout.groups) {
    const color = groupColor(g, colorByKey)
    const box = new Path2D()
    box.roundRect(g.x, g.y, g.w, g.h, 8)
    ctx.fillStyle = g.style?.fill || frame
    ctx.fill(box)
    if (color && !g.style?.fill) {
      ctx.globalAlpha = 0.05
      ctx.fillStyle = color
      ctx.fill(box)
    }
    ctx.globalAlpha = g.style?.stroke ? 1 : 0.45
    ctx.strokeStyle = g.style?.stroke || color || muted
    ctx.lineWidth = g.style?.strokeWidth ?? 1
    ctx.setLineDash(dashOf(g.style?.dash))
    ctx.stroke(box)
    ctx.setLineDash([])
    ctx.globalAlpha = 1
    ctx.fillStyle = g.style?.color || (g.style?.fill ? inkOn(g.style.fill) : muted)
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
    ctx.globalAlpha = n.style?.fill ? alpha : 0.1 * alpha
    ctx.fillStyle = n.style?.fill || color || muted
    ctx.fill(shape)
    ctx.globalAlpha = alpha
    ctx.strokeStyle = n.style?.stroke || color || muted
    ctx.lineWidth = n.style?.strokeWidth ?? 1.3
    ctx.setLineDash(dashOf(n.style?.dash))
    ctx.stroke(shape)
    ctx.setLineDash([])
    const lost = isLost(n, color)
    const dot = lost ? '#d97706' : color || muted
    ctx.beginPath()
    ctx.arc(n.x + 13, n.y + n.h / 2, color ? 8 : 7.4, 0, Math.PI * 2)
    ctx.fillStyle = color || surface
    ctx.fill()
    if (!color) {
      ctx.strokeStyle = dot
      ctx.lineWidth = 1.2
      ctx.stroke()
    }
    ctx.fillStyle = color ? '#ffffff' : dot
    ctx.textAlign = 'center'
    ctx.font = `700 9.5px ${FONT}`
    ctx.fillText(lost ? '?' : String(orderByKey.get(key) ?? ''), n.x + 13, n.y + n.h / 2 + 0.5)
    ctx.textAlign = 'left'
    ctx.fillStyle = nodeInk(n) || ink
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
