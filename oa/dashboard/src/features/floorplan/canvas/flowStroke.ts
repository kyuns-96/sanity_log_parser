/** How a data-flow line looks on the floorplan, shared by the screen and the captured image. */

import type { GroupFlowOverlayResult } from './flowLabelLayout'

type FlowSegment = GroupFlowOverlayResult['segments'][number]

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
  const { x1, y1, qx, qy, x2, y2 } = seg
  const towards = (x: number, y: number): [number, number] => {
    const len = Math.hypot(x - qx, y - qy) || 1
    return [(x - qx) / len, (y - qy) / len]
  }
  const head = (x: number, y: number) => {
    const [ux, uy] = towards(x, y)
    const [bx, by] = [x - ux * size, y - uy * size]
    const half = size * 0.44
    return `M${x} ${y}L${bx - uy * half} ${by + ux * half}L${bx + uy * half} ${by - ux * half}Z`
  }
  const back = (x: number, y: number): [number, number] => {
    const [ux, uy] = towards(x, y)
    return [x - ux * size * 0.8, y - uy * size * 0.8]
  }
  const [ex, ey] = back(x2, y2)
  const [sx, sy] = seg.bidirectional ? back(x1, y1) : [x1, y1]
  return {
    d: `M${sx} ${sy}Q${qx} ${qy} ${ex} ${ey}`,
    heads: head(x2, y2) + (seg.bidirectional ? head(x1, y1) : ''),
    width: seg.highlighted ? width + 0.6 : width,
    opacity: seg.dimmed ? 0.1 : seg.isTrail ? 0.35 : seg.highlighted || seg.showLabel || seg.main ? 1 : 0.32,
    dash: seg.style === 'dashed' ? '4 3' : '',
    // One colour from start to end lets the eye follow the whole flow across the subgraphs.
    color: seg.trunk ? ink : seg.color,
  }
}
