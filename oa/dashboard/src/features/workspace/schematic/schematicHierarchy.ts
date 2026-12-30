/**
 * Client-side hierarchy folding for the schematic view.
 *
 * Cells outside the traced module are merged into one block per neighbouring module, so the
 * canvas shows the module being reviewed instead of every hierarchy level at once.
 */
import type { SchematicEdge, SchematicNode, SchematicPin } from './schematicTypes'
import i18n from '@/lib/i18n'

export const HIER_BLOCK_KIND = 'HIER'

export type FoldedSchematic = {
  nodes: SchematicNode[]
  edges: SchematicEdge[]
  /** Original node id -> block id, only for cells hidden inside a block. */
  blockByNodeId: Map<string, string>
}

const isPort = (n: SchematicNode) => n.logic_kind.startsWith('PORT_')
const segments = (path: string) => (path ? path.split('/') : [])

function commonPrefix(paths: string[][]): string[] {
  if (!paths.length) return []
  let len = paths[0].length
  for (const p of paths) {
    let i = 0
    while (i < len && i < p.length && p[i] === paths[0][i]) i++
    len = i
  }
  return paths[0].slice(0, len)
}

export function foldHierarchy(
  nodes: SchematicNode[],
  edges: SchematicEdge[],
  openedBlocks: Set<string>,
  keepVisible: Set<string>,
): FoldedSchematic {
  const focusPaths = nodes.filter(n => n.is_focus && !isPort(n)).map(n => segments(n.hierarchy))
  const base = commonPrefix(focusPaths)
  const blockedTargets = new Set(edges.filter(e => e.signal_state === 'blocked').map(e => e.target))

  const members = new Map<string, SchematicNode[]>()
  for (const n of nodes) {
    if (isPort(n) || n.is_focus || n.is_root_cause || keepVisible.has(n.id) || blockedTargets.has(n.id)) continue
    const path = segments(n.hierarchy)
    let common = 0
    while (common < base.length && common < path.length && base[common] === path[common]) common++
    // The first module level that leaves the traced module's own ancestry; opened blocks go one deeper.
    let depth = common + 1
    while (depth <= path.length && openedBlocks.has(path.slice(0, depth).join('/'))) depth++
    if (depth > path.length) continue
    const key = path.slice(0, depth).join('/')
    const list = members.get(key)
    if (list) list.push(n)
    else members.set(key, [n])
  }

  const blockByNodeId = new Map<string, string>()
  const blocks = new Map<string, SchematicNode>()
  for (const [path, list] of members) {
    if (list.length < 2) continue
    const id = `H:${path}`
    for (const n of list) blockByNodeId.set(n.id, id)
    const cellCount = list.reduce((sum, n) => sum + Math.max(1, n.collapsed_count ?? 1), 0)
    blocks.set(id, {
      id,
      name: path,
      short_name: path.split('/').slice(-1)[0],
      master: i18n.t('셀 {{count}}개', { count: cellCount.toLocaleString() }),
      logic_kind: HIER_BLOCK_KIND,
      hierarchy: path.split('/').slice(0, -1).join('/'),
      is_focus: false,
      is_root_cause: false,
      clocks: [],
      sdc_badges: [],
      pins: [],
      can_expand_fanin: false,
      can_expand_fanout: false,
    })
  }
  if (!blocks.size) return { nodes, edges, blockByNodeId }

  const boundaryPin = (block: SchematicNode, net: string, direction: 'INPUT' | 'OUTPUT', edge: SchematicEdge) => {
    const name = `${direction === 'INPUT' ? 'in' : 'out'}:${net}`
    if (!block.pins.some(p => p.name === name)) {
      const pin: SchematicPin = {
        name,
        direction,
        role: edge.signal_state === 'clock' ? 'CLOCK' : direction === 'INPUT' ? 'DATA_IN' : 'DATA_OUT',
        net,
        const_val: edge.const_val,
        blocked_reason: null,
        sdc_badges: [],
      }
      block.pins.push(pin)
    }
    return name
  }

  const outEdges: SchematicEdge[] = []
  const seen = new Set<string>()
  for (const e of edges) {
    const src = blocks.get(blockByNodeId.get(e.source) ?? '')
    const dst = blocks.get(blockByNodeId.get(e.target) ?? '')
    if (!src && !dst) {
      outEdges.push(e)
      continue
    }
    if (src === dst) continue
    const mapped: SchematicEdge = {
      ...e,
      source: src?.id ?? e.source,
      source_pin: src ? boundaryPin(src, e.net, 'OUTPUT', e) : e.source_pin,
      target: dst?.id ?? e.target,
      target_pin: dst ? boundaryPin(dst, e.net, 'INPUT', e) : e.target_pin,
    }
    const key = [mapped.source, mapped.source_pin, mapped.target, mapped.target_pin].join('\u0000')
    if (seen.has(key)) continue
    seen.add(key)
    outEdges.push(mapped)
  }

  return {
    nodes: [...nodes.filter(n => !blockByNodeId.has(n.id)), ...blocks.values()],
    edges: outEdges,
    blockByNodeId,
  }
}
