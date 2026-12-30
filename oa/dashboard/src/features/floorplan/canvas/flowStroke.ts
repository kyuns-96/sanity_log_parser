/** How data-flow lines and nodes look on the floorplan, in Mermaid's shapes; shared by the screen and the captured image. */

import { inkOn } from '../mermaidStyle'
import { nodeShapePath } from './flowchartDrawing'
import type { CellLabelLayoutResult, GroupFlowOverlayResult } from './flowLabelLayout'

type FlowSegment = GroupFlowOverlayResult['segments'][number]
type FlowTag = CellLabelLayoutResult['items'][number]

export interface FlowStroke {
  /** The line, stopping short of its arrowheads. */
  d: string
  /** Small triangles where the flow arrives. */
  heads: string
  width: number
  opacity: number
  dash: string
  color: string
}

export function flowStroke(seg: FlowSegment, ink: string): FlowStroke {
  const width = seg.style === 'dashed' || seg.isTrail ? 1.1 : seg.main ? 2 : 1.3
  const size = seg.trunk ? 8 : seg.main && !seg.isTrail ? 7 : 5.5
  const { x1, y1, c1x, c1y, c2x, c2y, x2, y2 } = seg
  const end = (x: number, y: number, cx: number, cy: number) => {
    const len = Math.hypot(x - cx, y - cy) || 1
    const [ux, uy] = [(x - cx) / len, (y - cy) / len]
    const [bx, by] = [x - ux * size, y - uy * size]
    const half = size * 0.44
    return {
      head: `M${x} ${y}L${bx - uy * half} ${by + ux * half}L${bx + uy * half} ${by - ux * half}Z`,
      stop: `${x - ux * size * 0.8} ${y - uy * size * 0.8}`,
    }
  }
  const to = end(x2, y2, c2x, c2y)
  const from = end(x1, y1, c1x, c1y)
  return {
    d: `M${seg.bidirectional ? from.stop : `${x1} ${y1}`}C${c1x} ${c1y} ${c2x} ${c2y} ${to.stop}`,
    heads: to.head + (seg.bidirectional ? from.head : ''),
    width: seg.highlighted ? width + 0.6 : width,
    opacity: seg.dimmed ? 0.1 : seg.isTrail ? 0.35 : seg.highlighted || seg.showLabel || seg.main ? 1 : 0.32,
    dash: seg.style === 'dashed' ? '4 3' : '',
    // One colour from start to end lets the eye follow the whole flow across the subgraphs.
    color: seg.trunk ? ink : seg.color,
  }
}

/** The Mermaid node standing for a block or a subgraph. Without a fill of its own it is tinted with the block's colour. */
export function flowNode({ look, isStack, layer, pillW, pillH }: FlowTag) {
  const { style } = look
  const x = 1
  const y = isStack ? 4 : 1
  const w = pillW - (isStack ? 5 : 2)
  const h = pillH - (isStack ? 5 : 2)
  return {
    path: nodeShapePath({ kind: look.kind, x, y, w, h }),
    /** The edge of a second sheet behind a subgraph: there is more inside. */
    behind: isStack ? `M${x + 4} ${y}V${y - 0.5}Q${x + 4} ${y - 3} ${x + 7} ${y - 3}H${x + w}Q${x + w + 3} ${y - 3} ${x + w + 3} ${y}V${y + h - 7}Q${x + w + 3} ${y + h - 4} ${x + w} ${y + h - 4}` : '',
    fill: style?.fill ?? layer.color,
    fillOpacity: style?.fill ? 1 : 0.14,
    stroke: style?.stroke ?? layer.color,
    strokeWidth: style?.strokeWidth ?? 1.4,
    dash: style?.dash ?? '',
    ink: style?.color ?? (style?.fill ? inkOn(style.fill) : undefined),
    textX: x + w / 2,
    textY: y + h / 2 + (look.kind === 'sram' ? 2 : 0),
  }
}
