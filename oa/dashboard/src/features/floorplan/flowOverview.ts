/** What the floorplan shows of a data flow: the few arrows between subgraphs, or the inside of the one pointed at. */

import type { CellLegendItem } from './canvas/types'
import type { MermaidStyle } from './mermaidStyle'
import { flowViewsOf, type DataFlowEdge, type MermaidParseResult } from './mermaidDataPath'

/** A subgraph, or a block outside any. */
export interface FlowUnit {
  title: string
  /** The subgraph's own style. */
  style?: MermaidStyle
  keys: string[]
  /** The block that carries the title: the one nearest to the middle of the unit. */
  rep: string
}

export interface FlowOverview {
  unitByKey: Map<string, FlowUnit>
  /** One arrow per pair of units, from title to title. */
  edges: DataFlowEdge[]
  /** Arrows between units that are left out because there are too many to read. */
  omitted: number
}

/** More arrows than this cross each other too much to follow. */
const MAX_ARROWS = 8

const keyOf = (groupId: string) => `grp:${groupId}`
const spotOf = (it: CellLegendItem) => it.mark ?? it.anchor!

function middleBlock(items: readonly CellLegendItem[]): string {
  const cells = items.filter(it => it.cellCount > 0)
  const pool = cells.length ? cells : items
  const weight = (it: CellLegendItem) => Math.max(1, it.areaUm2)
  const total = pool.reduce((sum, it) => sum + weight(it), 0)
  const x = pool.reduce((sum, it) => sum + spotOf(it).x * weight(it), 0) / total
  const y = pool.reduce((sum, it) => sum + spotOf(it).y * weight(it), 0) / total
  const far = (it: CellLegendItem) => Math.hypot(spotOf(it).x - x, spotOf(it).y - y)
  return pool.reduce((best, it) => (far(it) < far(best) ? it : best)).key
}

/** The longest run of arrows from a start to an end, ignoring the ones that loop back. */
function longestPath(edges: readonly DataFlowEdge[]): DataFlowEdge[] {
  const out = new Map<string, DataFlowEdge[]>()
  for (const e of edges) out.set(e.fromGroupId, [...(out.get(e.fromGroupId) || []), e])
  const best = new Map<string, DataFlowEdge[]>()
  const open = new Set<string>()
  const from = (id: string): DataFlowEdge[] => {
    const known = best.get(id)
    if (known) return known
    open.add(id)
    let longest: DataFlowEdge[] = []
    for (const e of out.get(id) || []) {
      if (open.has(e.toGroupId)) continue
      const rest = from(e.toGroupId)
      if (rest.length + 1 > longest.length) longest = [e, ...rest]
    }
    open.delete(id)
    best.set(id, longest)
    return longest
  }
  const targets = new Set(edges.map(e => e.toGroupId))
  // Starts first, so a loop is cut where it closes.
  const ids = [...out.keys()].sort((a, b) => Number(targets.has(a)) - Number(targets.has(b)))
  return ids.map(from).reduce((a, b) => (b.length > a.length ? b : a), [])
}

export function buildFlowOverview(
  diagram: Pick<MermaidParseResult, 'subgraphs'> & { nodes: readonly { groupId: string; subgraph: number | null }[] },
  flowEdges: readonly DataFlowEdge[],
  items: readonly CellLegendItem[],
): FlowOverview | null {
  const subgraphOf = new Map(diagram.nodes.map(n => [keyOf(n.groupId), n.subgraph]))
  const members = new Map<string, CellLegendItem[]>()
  for (const it of items) {
    if (!it.anchor || !subgraphOf.has(it.key)) continue
    const sg = subgraphOf.get(it.key) ?? null
    const id = sg === null ? it.key : `sg:${sg}`
    members.set(id, [...(members.get(id) || []), it])
  }
  const unitByKey = new Map<string, FlowUnit>()
  for (const [id, own] of members) {
    const title = id.startsWith('sg:') ? diagram.subgraphs[Number(id.slice(3))].title : own[0].groupName || own[0].layer.path
    const style = id.startsWith('sg:') ? diagram.subgraphs[Number(id.slice(3))].style : undefined
    const unit = { title, style, keys: own.map(it => it.key), rep: middleBlock(own) }
    for (const key of unit.keys) unitByKey.set(key, unit)
  }

  const between = (edges: readonly DataFlowEdge[]) => {
    const widest = new Map<string, DataFlowEdge>()
    for (const e of edges) {
      const a = unitByKey.get(keyOf(e.fromGroupId))
      const b = unitByKey.get(keyOf(e.toGroupId))
      if (!a || !b || a === b) continue
      const id = `flow:${a.rep}>${b.rep}`
      const seen = widest.get(id)
      if (seen && (seen.bitWidth ?? 0) >= (e.bitWidth ?? 0)) continue
      widest.set(id, { ...e, id, fromGroupId: a.rep.slice(4), toGroupId: b.rep.slice(4), style: 'normal' })
    }
    return [...widest.values()]
  }
  const main = between(flowViewsOf(flowEdges)[0]?.edges || [])
  const edges = main.length ? main : between(flowEdges.filter(e => e.style !== 'dashed'))
  if (!edges.length) return null
  const shown = edges.length > MAX_ARROWS ? longestPath(edges) : edges
  return { unitByKey, edges: shown, omitted: edges.length - shown.length }
}

/**
 * The arrows around a block. Pointing shows the inside of its subgraph and the main arrows in and out;
 * `alone` (a selected block) shows every arrow of that block only.
 */
export function flowAround(overview: FlowOverview, flowEdges: readonly DataFlowEdge[], key: string, alone: boolean): DataFlowEdge[] {
  const unit = overview.unitByKey.get(key)
  if (!unit) return []
  if (alone || unit.keys.length === 1) return flowEdges.filter(e => keyOf(e.fromGroupId) === key || keyOf(e.toGroupId) === key)
  const main = new Set((flowViewsOf(flowEdges)[0]?.edges || []).map(e => e.id))
  const inside = new Set(unit.keys)
  return flowEdges.filter(e => {
    const ends = Number(inside.has(keyOf(e.fromGroupId))) + Number(inside.has(keyOf(e.toGroupId)))
    return ends === 2 ? e.style !== 'dashed' : ends === 1 && main.has(e.id)
  })
}
