/**
 * Zero-dependency Layered EDA Schematic Layout & Orthogonal Manhattan Wire Router.
 *
 * Assigns left-to-right signal-flow ranks (handling feedback cycles like clock dividers),
 * minimizes edge crossings with barycenter sweeps, computes true EDA pin anchor positions
 * (inputs left, outputs right, MUX select / FF reset / ICG enable on bottom/left), and
 * routes orthogonal Manhattan wires with non-overlapping routing channels.
 */
import type { SchematicEdge, SchematicNode, SchematicPin } from './schematicTypes'
import { isSymbolicLogicGate, resolveGateSymbolKind } from './schematicGateSymbols'

export type PinAnchor = {
  pin: SchematicPin
  side: 'left' | 'right' | 'bottom'
  x: number
  y: number
}

export type LaidOutNode = {
  node: SchematicNode
  rank: number
  x: number
  y: number
  width: number
  height: number
  anchors: Map<string, PinAnchor>
}

export type RoutedEdge = {
  edge: SchematicEdge
  points: { x: number; y: number }[]
  pathD: string
  labelX: number
  labelY: number
  midX: number
  midY: number
  isBackEdge: boolean
}

export type SchematicLayout = {
  width: number
  height: number
  nodes: LaidOutNode[]
  nodeById: Map<string, LaidOutNode>
  edges: RoutedEdge[]
}

const PAD_X = 64
const PAD_Y = 56
const RANK_GAP_X = 118
const NODE_GAP_Y = 66
const MAX_RENDERED_PINS_PER_SIDE = 32

function hasHiddenPinBadge(node: SchematicNode): boolean {
  return (node.hidden_pin_count ?? 0) > 0 || node.pins.length > MAX_RENDERED_PINS_PER_SIDE * 2
}

function nodeSize(node: SchematicNode): { width: number; height: number } {
  const k = resolveGateSymbolKind(node)
  if (k === 'PORT_IN' || k === 'PORT_OUT' || k === 'PORT_INOUT') {
    const w = Math.max(118, Math.min(188, 34 + node.short_name.length * 7.2))
    return { width: w, height: 34 }
  }
  if (k === 'BUF_CHAIN') {
    return { width: 148, height: 46 }
  }
  if (k === 'TIE_HI' || k === 'TIE_LO') {
    return { width: 64, height: 42 }
  }
  if (k === 'BUF' || k === 'INV') {
    return { width: k === 'INV' ? 78 : 70, height: 48 }
  }
  const leftCount = Math.min(
    MAX_RENDERED_PINS_PER_SIDE,
    node.pins.filter(p => p.direction !== 'OUTPUT' && !isBottomPin(node, p)).length,
  )
  const rightCount = Math.min(
    MAX_RENDERED_PINS_PER_SIDE,
    node.pins.filter(p => p.direction === 'OUTPUT').length,
  )
  if (isSymbolicLogicGate(k)) {
    const w = k === 'XOR' || k === 'XNOR' ? 96 : (k === 'NAND' || k === 'NOR' ? 90 : 84)
    const rows = Math.max(2, leftCount, rightCount)
    const h = Math.max(52, 16 + rows * 18)
    return { width: w, height: h }
  }
  const hasBottom = node.pins.some(p => isBottomPin(node, p))
  const hasHidden = hasHiddenPinBadge(node)
  const rows = Math.max(2, leftCount, rightCount)
  const baseH = Math.max(hasBottom ? 82 : 66, (hasBottom ? 38 : 26) + rows * 20)
  const h = hasHidden ? baseH + 24 : baseH
  const baseW = k === 'FF' || k === 'LATCH' || k === 'ICG' ? 174 : k === 'MUX' ? 148 : k === 'MACRO' ? 186 : 158
  const w = hasHidden ? Math.max(196, baseW) : baseW
  return { width: w, height: h }
}

function isBottomPin(node: SchematicNode, pin: SchematicPin): boolean {
  if (pin.direction === 'OUTPUT') return false
  const k = resolveGateSymbolKind(node)
  if (k === 'MUX' && pin.role === 'SELECT') return true
  if (k === 'ICG' && pin.role === 'ENABLE') return true
  if ((k === 'FF' || k === 'LATCH') && (pin.role === 'RESET' || pin.role === 'SET')) return true
  return false
}

function computePinAnchors(node: SchematicNode, x: number, y: number, w: number, h: number): Map<string, PinAnchor> {
  const map = new Map<string, PinAnchor>()
  const k = resolveGateSymbolKind(node)
  if (k === 'PORT_IN') {
    const p = node.pins[0]
    if (p) map.set(p.name, { pin: p, side: 'right', x: x + w, y: y + h / 2 })
    return map
  }
  if (k === 'PORT_OUT') {
    const p = node.pins[0]
    if (p) map.set(p.name, { pin: p, side: 'left', x, y: y + h / 2 })
    return map
  }

  const leftPins = node.pins
    .filter(p => p.direction !== 'OUTPUT' && !isBottomPin(node, p))
    .slice(0, MAX_RENDERED_PINS_PER_SIDE)
  const rightPins = node.pins
    .filter(p => p.direction === 'OUTPUT')
    .slice(0, MAX_RENDERED_PINS_PER_SIDE)
  const bottomPins = node.pins
    .filter(p => isBottomPin(node, p))
    .slice(0, 8)
  const isSym = isSymbolicLogicGate(k)
  const pinZoneH = !isSym && hasHiddenPinBadge(node) ? Math.max(42, h - 24) : h

  // Order FF left pins so D is top and CK is bottom-left
  leftPins.sort((a, b) => {
    const ord = (r: string) => (r === 'DATA_IN' ? 0 : r === 'ENABLE' ? 1 : r === 'CLOCK' ? 2 : 3)
    return ord(a.role) - ord(b.role) || a.name.localeCompare(b.name)
  })

  if (isSym) {
    // Keep inputs cleanly inside curved/slanted vertical span (16%..84%) and output centered on tip/bubble
    const padTop = leftPins.length <= 1 ? 0 : h * 0.16
    const span = Math.max(12, h - padTop * 2)
    leftPins.forEach((p, idx) => {
      const py =
        leftPins.length <= 1
          ? y + h / 2
          : y + padTop + (idx * span) / Math.max(1, leftPins.length - 1)
      map.set(p.name, { pin: p, side: 'left', x, y: py })
    })
    rightPins.forEach((p, idx) => {
      const py =
        rightPins.length <= 1
          ? y + h / 2
          : y + h * 0.25 + (idx * h * 0.5) / Math.max(1, rightPins.length - 1)
      map.set(p.name, { pin: p, side: 'right', x: x + w, y: py })
    })
    return map
  }

  leftPins.forEach((p, idx) => {
    const py = y + ((idx + 1) * pinZoneH) / (leftPins.length + 1)
    map.set(p.name, { pin: p, side: 'left', x, y: py })
  })
  rightPins.forEach((p, idx) => {
    const py = y + ((idx + 1) * pinZoneH) / (rightPins.length + 1)
    map.set(p.name, { pin: p, side: 'right', x: x + w, y: py })
  })
  bottomPins.forEach((p, idx) => {
    const px = x + ((idx + 1) * w) / (bottomPins.length + 1)
    map.set(p.name, { pin: p, side: 'bottom', x: px, y: y + h })
  })
  return map
}

export function layoutSchematic(nodes: SchematicNode[], edges: SchematicEdge[]): SchematicLayout {
  if (!nodes.length) {
    return { width: 640, height: 320, nodes: [], nodeById: new Map(), edges: [] }
  }

  const idSet = new Set(nodes.map(n => n.id))
  const outAdj = new Map<string, string[]>()
  const inAdj = new Map<string, string[]>()
  for (const n of nodes) {
    outAdj.set(n.id, [])
    inAdj.set(n.id, [])
  }
  const validEdges = edges.filter(e => idSet.has(e.source) && idSet.has(e.target) && e.source !== e.target)

  // Detect cycle back-edges via DFS so dividers (FF Q -> INV -> FF D) lay out cleanly
  const adjAll = new Map<string, SchematicEdge[]>()
  for (const n of nodes) adjAll.set(n.id, [])
  for (const e of validEdges) adjAll.get(e.source)!.push(e)

  const color = new Map<string, number>() // 0 unvisited, 1 visiting, 2 done
  const backEdgeIds = new Set<string>()
  const orderedStarts = [...nodes].sort((a, b) => {
    const srcScore = (n: SchematicNode) => (n.logic_kind === 'PORT_IN' ? 0 : n.logic_kind === 'TIE_HI' || n.logic_kind === 'TIE_LO' ? 1 : 2)
    return srcScore(a) - srcScore(b) || a.id.localeCompare(b.id)
  })
  function dfs(u: string) {
    color.set(u, 1)
    for (const e of adjAll.get(u) || []) {
      const c = color.get(e.target) || 0
      if (c === 1) {
        backEdgeIds.add(e.id)
      } else if (c === 0) {
        dfs(e.target)
      }
    }
    color.set(u, 2)
  }
  for (const n of orderedStarts) {
    if ((color.get(n.id) || 0) === 0) dfs(n.id)
  }

  for (const e of validEdges) {
    if (backEdgeIds.has(e.id)) continue
    outAdj.get(e.source)!.push(e.target)
    inAdj.get(e.target)!.push(e.source)
  }

  // Longest-path topological rank assignment
  const rank = new Map<string, number>()
  const indeg = new Map<string, number>()
  for (const n of nodes) indeg.set(n.id, inAdj.get(n.id)!.length)
  const queue: string[] = nodes.filter(n => (indeg.get(n.id) || 0) === 0).map(n => n.id)
  for (const id of queue) rank.set(id, 0)

  let head = 0
  while (head < queue.length) {
    const u = queue[head++]
    const ru = rank.get(u) || 0
    for (const v of outAdj.get(u) || []) {
      rank.set(v, Math.max(rank.get(v) || 0, ru + 1))
      const nextDeg = (indeg.get(v) || 1) - 1
      indeg.set(v, nextDeg)
      if (nextDeg === 0) queue.push(v)
    }
  }
  for (const n of nodes) {
    if (!rank.has(n.id)) rank.set(n.id, 0)
  }

  // Pull pure input ports close to their consumer rank - 1 so wires stay short
  for (const n of nodes) {
    if ((n.logic_kind === 'PORT_IN' || n.logic_kind === 'TIE_HI' || n.logic_kind === 'TIE_LO') && (outAdj.get(n.id)?.length || 0) > 0) {
      const minOut = Math.min(...outAdj.get(n.id)!.map(v => rank.get(v) || 1))
      rank.set(n.id, Math.max(0, minOut - 1))
    }
  }

  const maxRank = Math.max(0, ...rank.values())
  const layers: SchematicNode[][] = Array.from({ length: maxRank + 1 }, () => [])
  for (const n of nodes) {
    layers[rank.get(n.id) || 0].push(n)
  }
  for (const layer of layers) {
    layer.sort((a, b) => Number(b.is_focus) - Number(a.is_focus) || a.name.localeCompare(b.name))
  }

  // Barycenter crossing reduction (3 passes)
  for (let pass = 0; pass < 3; pass++) {
    for (let r = 1; r <= maxRank; r++) {
      const prevIdx = new Map(layers[r - 1].map((n, i) => [n.id, i]))
      layers[r].sort((a, b) => {
        const score = (n: SchematicNode) => {
          const ins = (inAdj.get(n.id) || []).map(p => prevIdx.get(p)).filter((v): v is number => v !== undefined)
          return ins.length ? ins.reduce((s, v) => s + v, 0) / ins.length : 999
        }
        return score(a) - score(b)
      })
    }
    for (let r = maxRank - 1; r >= 0; r--) {
      const nextIdx = new Map(layers[r + 1].map((n, i) => [n.id, i]))
      layers[r].sort((a, b) => {
        const score = (n: SchematicNode) => {
          const outs = (outAdj.get(n.id) || []).map(p => nextIdx.get(p)).filter((v): v is number => v !== undefined)
          return outs.length ? outs.reduce((s, v) => s + v, 0) / outs.length : 999
        }
        return score(a) - score(b)
      })
    }
  }

  // Assign pixel X/Y per layer
  const colWidths = layers.map(layer => Math.max(120, ...layer.map(n => nodeSize(n).width)))
  const colX: number[] = []
  let curX = PAD_X
  for (let r = 0; r <= maxRank; r++) {
    colX.push(curX)
    curX += colWidths[r] + RANK_GAP_X
  }

  const colHeights = layers.map(layer =>
    layer.reduce((sum, n) => sum + nodeSize(n).height, 0) + Math.max(0, layer.length - 1) * NODE_GAP_Y
  )
  const maxColHeight = Math.max(240, ...colHeights)

  const laidOut: LaidOutNode[] = []
  const nodeById = new Map<string, LaidOutNode>()
  for (let r = 0; r <= maxRank; r++) {
    const layer = layers[r]
    const totalH = colHeights[r]
    let curY = PAD_Y + Math.max(0, (maxColHeight - totalH) / 2)
    for (const n of layer) {
      const sz = nodeSize(n)
      const x = colX[r] + (colWidths[r] - sz.width) / 2
      const y = curY
      const anchors = computePinAnchors(n, x, y, sz.width, sz.height)
      const item: LaidOutNode = { node: n, rank: r, x, y, width: sz.width, height: sz.height, anchors }
      laidOut.push(item)
      nodeById.set(n.id, item)
      curY += sz.height + NODE_GAP_Y
    }
  }

  // Orthogonal Manhattan wire routing with staggered vertical trunks per column gap
  const channelCounts = new Map<string, number>()
  const routed: RoutedEdge[] = []
  const totalHeight = maxColHeight + PAD_Y * 2 + 44
  const totalWidth = curX - RANK_GAP_X + PAD_X

  for (const e of validEdges) {
    const srcNode = nodeById.get(e.source)
    const dstNode = nodeById.get(e.target)
    if (!srcNode || !dstNode) continue
    const srcPin = srcNode.anchors.get(e.source_pin) || {
      x: srcNode.x + srcNode.width,
      y: srcNode.y + srcNode.height / 2,
      side: 'right' as const,
    }
    const dstPin = dstNode.anchors.get(e.target_pin) || {
      x: dstNode.x,
      y: dstNode.y + dstNode.height / 2,
      side: 'left' as const,
    }

    const isBack = backEdgeIds.has(e.id) || dstNode.rank <= srcNode.rank
    let points: { x: number; y: number }[]

    if (isBack) {
      // Loop back cleanly over the top of both nodes
      const topY = Math.min(srcNode.y, dstNode.y) - 26 - ((channelCounts.get('back') || 0) * 14)
      channelCounts.set('back', (channelCounts.get('back') || 0) + 1)
      points = [
        { x: srcPin.x, y: srcPin.y },
        { x: srcPin.x + 18, y: srcPin.y },
        { x: srcPin.x + 18, y: Math.max(16, topY) },
        { x: dstPin.x - 18, y: Math.max(16, topY) },
        { x: dstPin.x - 18, y: dstPin.y },
        { x: dstPin.x, y: dstPin.y },
      ]
    } else if (dstPin.side === 'bottom') {
      // Route down below target node and enter bottom select/enable/reset pin cleanly
      const chKey = `bot:${dstNode.node.id}`
      const slot = channelCounts.get(chKey) || 0
      channelCounts.set(chKey, slot + 1)
      const dropY = Math.max(srcPin.y, dstNode.y + dstNode.height + 20 + slot * 14)
      const turnX = srcPin.x + 22 + slot * 10
      points = [
        { x: srcPin.x, y: srcPin.y },
        { x: turnX, y: srcPin.y },
        { x: turnX, y: dropY },
        { x: dstPin.x, y: dropY },
        { x: dstPin.x, y: dstPin.y },
      ]
    } else {
      const gapKey = `${srcNode.rank}->${dstNode.rank}`
      const slot = channelCounts.get(gapKey) || 0
      channelCounts.set(gapKey, slot + 1)
      const span = dstPin.x - srcPin.x
      const ratio = 0.36 + ((slot % 5) * 0.08)
      const midX = srcPin.x + Math.max(18, Math.min(span - 18, span * ratio))
      points = [
        { x: srcPin.x, y: srcPin.y },
        { x: midX, y: srcPin.y },
        { x: midX, y: dstPin.y },
        { x: dstPin.x, y: dstPin.y },
      ]
    }

    const pathD = points.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ')
    const midIdx = points.length >= 4 ? Math.floor(points.length / 2) : 1
    const midPt = points[midIdx]
    const prevPt = points[Math.max(0, midIdx - 1)]
    routed.push({
      edge: e,
      points,
      pathD,
      midX: (midPt.x + prevPt.x) / 2,
      midY: (midPt.y + prevPt.y) / 2,
      labelX: (points[0].x + points[1].x) / 2 + 4,
      labelY: points[0].y - 7,
      isBackEdge: isBack,
    })
  }

  return {
    width: Math.max(720, totalWidth),
    height: Math.max(360, totalHeight),
    nodes: laidOut,
    nodeById,
    edges: routed,
  }
}
