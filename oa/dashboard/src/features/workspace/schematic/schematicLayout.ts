/**
 * Zero-dependency layered schematic layout with channel-routed orthogonal wires.
 *
 * - Every net crossing a column gets its own lane between the cells of that column, so wires
 *   never pass through a symbol, its labels, or its SDC chips.
 * - Every net bending in a gap gets its own vertical track, and the gap widens to fit them, so
 *   two nets never share a segment. Fanout of one net is drawn as a single branching trunk.
 * - Feedback nets run in dedicated lanes above or below the whole drawing.
 */
import type { SchematicEdge, SchematicNode, SchematicPin } from './schematicTypes'
import { layoutCompound, resolveCompoundLogic, type CompoundGeometry } from './schematicCompoundGates'
import { isSymbolicLogicGate, resolveGateSymbolKind, type GateSymbolKind } from './schematicGateSymbols'

export type PinAnchor = {
  pin: SchematicPin
  side: 'left' | 'right' | 'bottom'
  x: number
  y: number
}

export type LaidOutNode = {
  node: SchematicNode
  kind: GateSymbolKind
  rank: number
  x: number
  y: number
  width: number
  height: number
  /** Distance from the body bottom to the first SDC chip (clears bottom-pin wires). */
  chipOffset: number
  /** AND/OR stages of an AOI/OAI-style cell; absent for every other symbol. */
  compound: CompoundGeometry | null
  anchors: Map<string, PinAnchor>
}

type Point = { x: number; y: number }

export type RoutedEdge = {
  edge: SchematicEdge
  points: Point[]
  pathD: string
  /** Same path without the parts already drawn by a sibling edge of the same net and state. */
  ownD: string
  /** Marker position (blocked / constant) on this sink's own last segment. */
  markX: number
  markY: number
  labelX: number
  labelY: number
}

export type SchematicLayout = {
  width: number
  height: number
  nodes: LaidOutNode[]
  nodeById: Map<string, LaidOutNode>
  edges: RoutedEdge[]
  /** Branch points of a net; crossings without a dot are not connected. */
  junctions: { x: number; y: number; edge: SchematicEdge }[]
}

const PAD = 28
const TRACK = 12
const GAP_MARGIN = 20
const CELL_GAP = 16
const LANE = 14
const PIN_PITCH = 18
const LABEL_TOP = 28
const STATUS_PILL = 20
const CHIP_PITCH = 18
const BOTTOM_LANE = 12
/** Horizontals of different nets closer than this read as one line. */
const NEAR = 6
const MAX_PINS_PER_SIDE = 32

export const NAME_CHARS = 20

/** Leaf name shortened in the middle, keeping the distinguishing index/suffix. */
export function shortLabel(name: string, max = NAME_CHARS): string {
  if (name.length <= max) return name
  const tail = Math.floor((max - 1) / 2)
  return `${name.slice(0, max - 1 - tail)}…${name.slice(-tail)}`
}

export function pinLabel(node: SchematicNode, pin: SchematicPin): string {
  if (resolveGateSymbolKind(node) !== 'HIER') return pin.name
  return shortLabel(pin.net.split('/').slice(-1)[0], 14)
}

export function sdcChipWidth(label: string): number {
  return Math.max(60, Math.min(150, Math.min(label.length, 22) * 6 + 12))
}

export function unloadedCount(pin: SchematicPin): number {
  if (pin.direction === 'OUTPUT') return pin.unloaded_fanout ?? 0
  if (pin.direction === 'INPUT') return pin.unloaded_fanin ?? 0
  return (pin.unloaded_fanin ?? 0) + (pin.unloaded_fanout ?? 0)
}

function isBottomPin(kind: GateSymbolKind, pin: SchematicPin): boolean {
  if (pin.direction === 'OUTPUT') return false
  if (kind === 'MUX') return pin.role === 'SELECT'
  if (kind === 'FF' || kind === 'LATCH') return pin.role === 'RESET' || pin.role === 'SET'
  return false
}

/** Relative geometry of one cell, plus the margins its labels need around the body. */
type Cell = {
  node: SchematicNode
  kind: GateSymbolKind
  width: number
  height: number
  top: number
  bottom: number
  halfWidth: number
  chipOffset: number
  compound: CompoundGeometry | null
  /** Pin key -> position relative to the body origin; `entry` is the y where its wire arrives. */
  pins: Map<string, { pin: SchematicPin; side: PinAnchor['side']; dx: number; dy: number; entry: number }>
}

function buildCell(node: SchematicNode, driven: Set<string>, driving: Set<string>, sortKey?: Map<string, number>): Cell {
  const kind = resolveGateSymbolKind(node)
  const port = kind.startsWith('PORT_')
  const left: SchematicPin[] = []
  const right: SchematicPin[] = []
  const bottom: SchematicPin[] = []
  for (const p of node.pins) {
    const drives = driving.has(p.name)
    const out = kind === 'PORT_IN' || (kind !== 'PORT_OUT' && p.direction === 'OUTPUT')
    if (out || drives) right.push(p)
    if ((!out && !drives) || driven.has(p.name)) (isBottomPin(kind, p) ? bottom : left).push(p)
  }
  const connectedFirst = (list: SchematicPin[], used: Set<string>) =>
    list.length <= MAX_PINS_PER_SIDE
      ? list
      : [...list].sort((a, b) => Number(used.has(b.name)) - Number(used.has(a.name))).slice(0, MAX_PINS_PER_SIDE)
  const l = kind === 'HIER' ? left : connectedFirst(left, driven)
  const r = kind === 'HIER' ? right : connectedFirst(right, driving)

  const roleOrder = (p: SchematicPin) => (p.role === 'DATA_IN' ? 0 : p.role === 'ENABLE' ? 1 : p.role === 'CLOCK' ? 2 : 3)
  // Input order carries no meaning on symmetric gates and blocks, so follow the wires there.
  const free = sortKey && (kind === 'HIER' || kind === 'MACRO' || /^(N?AND|X?N?OR|XOR)$/.test(kind))
  const byWire = (side: string) => (a: SchematicPin, b: SchematicPin) =>
    (sortKey?.get(`${side}:${a.name}`) ?? 1e9) - (sortKey?.get(`${side}:${b.name}`) ?? 1e9) || a.name.localeCompare(b.name)
  l.sort(free ? byWire('l') : (a, b) => roleOrder(a) - roleOrder(b) || a.name.localeCompare(b.name))
  if (free) r.sort(byWire('r'))

  const canCompound = /^(AOI|OAI|COMBO|UNKNOWN|N?AND|N?OR)$/.test(kind) && r.length === 1 && !bottom.length
  const logic = canCompound ? resolveCompoundLogic(node, left) : null
  const compound = logic && layoutCompound(logic, sortKey && (p => sortKey.get(`l:${p.name}`) ?? 1e9))

  const rows = Math.max(1, l.length, r.length)
  const hidden = (node.hidden_pin_count ?? 0) > 0 || left.length > l.length || right.length > r.length
  let width: number
  let height: number
  let pinTop = 0
  let pinSpan: number
  if (compound) {
    width = compound.width
    height = compound.height
  } else if (port) {
    width = Math.max(56, shortLabel(node.short_name).length * 6.6 + 26)
    height = 24
  } else if (kind === 'BUF_CHAIN') {
    width = 46
    height = 28
  } else if (kind === 'TIE_HI' || kind === 'TIE_LO') {
    width = 34
    height = 34
  } else if (kind === 'BUF' || kind === 'INV') {
    height = 28
    width = kind === 'INV' ? 35 : 26
  } else if (isSymbolicLogicGate(kind)) {
    height = Math.max(36, rows * PIN_PITCH)
    width = 44 + (kind === 'NAND' || kind === 'NOR' || kind === 'XNOR' ? 9 : 0) + (kind === 'XOR' || kind === 'XNOR' ? 7 : 0)
  } else {
    const chars = (list: SchematicPin[]) => Math.max(0, ...list.map(p => pinLabel(node, p).length))
    const pinText = (chars(l) + chars(r)) * 5.8 + 16
    if (kind === 'HIER') {
      pinTop = 34
      width = Math.max(120, shortLabel(node.short_name).length * 7 + 24, pinText + 20)
    } else if (kind === 'MUX') {
      width = Math.max(46, pinText + 12)
    } else {
      // Kind text sits centred between the two pin-label columns.
      width = Math.max(kind === 'MACRO' ? 110 : 60, Math.max(chars(l), chars(r)) * 11.6 + kind.length * 6 + 26)
    }
    if (hidden) width = Math.max(width, 130)
    height = pinTop + Math.max(bottom.length ? 58 : 48, rows * PIN_PITCH + 10) + (hidden ? 22 : 0)
  }
  width = Math.round(width / 2) * 2
  pinSpan = height - pinTop - (hidden && !port && !isSymbolicLogicGate(kind) ? 22 : 0)

  const pins: Cell['pins'] = new Map()
  const place = (list: SchematicPin[], side: 'left' | 'right') => {
    list.forEach((pin, i) => {
      const dy = Math.round(pinTop + ((i + 0.5) * pinSpan) / list.length)
      // An INOUT pin that both drives and loads appears once per side.
      const key = side === 'right' && pins.has(pin.name) ? `${pin.name}>` : pin.name
      pins.set(key, { pin, side, dx: side === 'left' ? 0 : width, dy, entry: dy })
    })
  }
  if (compound) for (const { pin, y } of compound.inputs) pins.set(pin.name, { pin, side: 'left', dx: 0, dy: y, entry: y })
  else place(l, 'left')
  const wiredBottom = bottom.filter(p => driven.has(p.name)).length
  bottom.forEach((pin, i) => {
    pins.set(pin.name, {
      pin,
      side: 'bottom',
      dx: Math.round(((i + 1) * width) / (bottom.length + 1)),
      dy: kind === 'MUX' ? height - 6 : height,
      entry: height + BOTTOM_LANE * (i + 1),
    })
  })
  if (compound) pins.set(pins.has(r[0].name) ? `${r[0].name}>` : r[0].name, { pin: r[0], side: 'right', dx: width, dy: compound.outY, entry: compound.outY })
  else place(r, 'right')

  const chips = node.sdc_badges.slice(0, 2)
  const chipOffset = wiredBottom ? bottom.length * BOTTOM_LANE + 8 : 7
  const labelW = port || kind === 'HIER' ? 0 : Math.max(shortLabel(node.short_name).length * 6.2, shortLabel(node.master).length * 5)
  const badge = [...pins.values()].some(p => p.side !== 'bottom' && unloadedCount(p.pin) > 0) ? 34 : 0
  return {
    node,
    kind,
    width,
    height,
    top: (port || kind === 'HIER' ? 4 : LABEL_TOP) + (node.is_focus || node.is_root_cause ? STATUS_PILL : 0),
    bottom: chips.length ? chipOffset + chips.length * CHIP_PITCH : bottom.length ? Math.max(18, chipOffset) : 4,
    halfWidth: Math.ceil(Math.max(width / 2 + badge, labelW / 2, ...chips.map(b => sdcChipWidth(b.label) / 2)) + 4),
    chipOffset,
    compound,
    pins,
  }
}

type Net = { key: string; source: string; sourcePin: string; edges: SchematicEdge[]; forward: SchematicEdge[]; back: SchematicEdge[] }

/** One vertical slot in a column: a cell, or the lane of a net passing through. */
type Slot = { id: string; cell?: Cell; net?: Net; up: number; down: number; y: number }

/** Least-squares placement under ordering/separation constraints (pool adjacent violators). */
function placeColumn(col: Slot[], desired: number[], weight: number[]) {
  const offset: number[] = []
  let acc = 0
  col.forEach((s, i) => {
    if (i) acc += col[i - 1].down + s.up + (col[i - 1].cell && s.cell ? CELL_GAP : 4)
    offset.push(acc)
  })
  const blocks: { sum: number; w: number; n: number }[] = []
  col.forEach((_, i) => {
    blocks.push({ sum: (desired[i] - offset[i]) * weight[i], w: weight[i], n: 1 })
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1]
      const a = blocks[blocks.length - 2]
      if (a.sum / a.w <= b.sum / b.w) break
      blocks.pop()
      a.sum += b.sum
      a.w += b.w
      a.n += b.n
    }
  })
  let i = 0
  for (const b of blocks) {
    const base = Math.round(b.sum / b.w)
    for (let k = 0; k < b.n; k++, i++) col[i].y = base + Math.ceil(offset[i])
  }
}

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b)
  const m = v.length >> 1
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}

type Trunk = { net: Net; left: number[]; right: number[]; lo: number; hi: number; track: number }

/** Order trunks in one gap to minimise crossings and forbid collinear overlap, then pack tracks. */
function assignTracks(trunks: Trunk[]): { tracks: number; clash: { net: Net; y: number } | null } {
  const n = trunks.length
  const inside = (y: number, t: Trunk) => y > t.lo - NEAR && y < t.hi + NEAR
  // Cost of placing `a` left of `b`: a's right-going wires cross b, b's left-coming wires cross a.
  const cost = (a: Trunk, b: Trunk) => {
    let c = 0
    for (const y of a.right) if (inside(y, b)) c++
    for (const y of b.left) if (inside(y, a)) c++
    for (const y of a.right) for (const z of b.left) if (Math.abs(y - z) < NEAR) c += 1000
    return c
  }
  const mat = trunks.map(a => trunks.map(b => (a === b ? 0 : cost(a, b))))
  const order = trunks.map((_, i) => i).sort((a, b) => trunks[a].lo - trunks[b].lo)
  for (let pass = 0; pass < 12; pass++) {
    let improved = false
    for (let from = 0; from < n; from++) {
      const item = order[from]
      let best = 0
      let bestAt = from
      let delta = 0
      for (let i = from - 1; i >= 0; i--) {
        delta += mat[item][order[i]] - mat[order[i]][item]
        if (delta < best) { best = delta; bestAt = i }
      }
      delta = 0
      for (let i = from + 1; i < n; i++) {
        delta += mat[order[i]][item] - mat[item][order[i]]
        if (delta < best) { best = delta; bestAt = i }
      }
      if (bestAt !== from) {
        order.splice(from, 1)
        order.splice(bestAt, 0, item)
        improved = true
      }
    }
    if (!improved) break
  }
  let tracks = 0
  // Nets swapping rows can demand each other's side; report one so the caller can nudge its row.
  let clash: { net: Net; y: number } | null = null
  order.forEach((idx, pos) => {
    const t = trunks[idx]
    let track = 0
    for (let i = 0; i < pos; i++) {
      const o = order[i]
      if (mat[o][idx] >= 1000) {
        const y = trunks[o].right.find(v => trunks[idx].left.some(z => Math.abs(v - z) < NEAR))!
        clash = { net: trunks[o].net, y }
      }
      const overlap = trunks[o].lo < t.hi + NEAR && t.lo < trunks[o].hi + NEAR
      if (overlap || mat[o][idx] !== mat[idx][o]) track = Math.max(track, trunks[o].track + 1)
    }
    t.track = track
    tracks = Math.max(tracks, track + 1)
  })
  return { tracks, clash }
}

/** Path pieces of `pts` beyond what earlier edges covered from the same corner in the same direction. */
function uncovered(pts: Point[], state: string, covered: Map<string, number>): string {
  let d = ''
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const len = Math.abs(b.x - a.x) + Math.abs(b.y - a.y)
    const dir = b.x !== a.x ? (b.x > a.x ? 'R' : 'L') : b.y > a.y ? 'D' : 'U'
    const key = `${state} ${a.x} ${a.y} ${dir}`
    const from = covered.get(key) ?? 0
    if (len <= from) continue
    covered.set(key, len)
    const t = from / len
    d += `M${a.x + (b.x - a.x) * t} ${a.y + (b.y - a.y) * t}L${b.x} ${b.y}`
  }
  return d
}

export function layoutSchematic(nodes: SchematicNode[], edges: SchematicEdge[]): SchematicLayout {
  if (!nodes.length) return { width: 640, height: 320, nodes: [], nodeById: new Map(), edges: [], junctions: [] }

  const nodeMap = new Map(nodes.map(n => [n.id, n]))
  const valid = edges.filter(e => nodeMap.has(e.source) && nodeMap.has(e.target) && e.source !== e.target)

  // 1. Ranks: break cycles by DFS, then longest path; sources sit next to their first consumer.
  const outEdges = new Map<string, SchematicEdge[]>(nodes.map(n => [n.id, []]))
  for (const e of valid) outEdges.get(e.source)!.push(e)
  const backIds = new Set<string>()
  const state = new Map<string, number>()
  const visit = (id: string) => {
    state.set(id, 1)
    for (const e of outEdges.get(id)!) {
      const s = state.get(e.target) ?? 0
      if (s === 1) backIds.add(e.id)
      else if (s === 0) visit(e.target)
    }
    state.set(id, 2)
  }
  const isSource = (n: SchematicNode) => /^(PORT_IN|TIE_HI|TIE_LO)$/.test(resolveGateSymbolKind(n))
  const starts = [...nodes].sort((a, b) => Number(isSource(b)) - Number(isSource(a)) || a.id.localeCompare(b.id))
  for (const n of starts) if (!state.has(n.id)) visit(n.id)

  const indeg = new Map<string, number>(nodes.map(n => [n.id, 0]))
  for (const e of valid) if (!backIds.has(e.id)) indeg.set(e.target, indeg.get(e.target)! + 1)
  const rank = new Map<string, number>(nodes.map(n => [n.id, 0]))
  const queue = nodes.filter(n => !indeg.get(n.id)).map(n => n.id)
  for (let i = 0; i < queue.length; i++) {
    for (const e of outEdges.get(queue[i])!) {
      if (backIds.has(e.id)) continue
      rank.set(e.target, Math.max(rank.get(e.target)!, rank.get(queue[i])! + 1))
      indeg.set(e.target, indeg.get(e.target)! - 1)
      if (!indeg.get(e.target)) queue.push(e.target)
    }
  }
  const hasInput = new Set(valid.filter(e => !backIds.has(e.id)).map(e => e.target))
  for (const n of nodes) {
    const outs = outEdges.get(n.id)!.filter(e => !backIds.has(e.id))
    if (!hasInput.has(n.id) && outs.length) {
      rank.set(n.id, Math.max(0, Math.min(...outs.map(e => rank.get(e.target)!)) - 1))
    }
  }
  const maxRank = Math.max(...rank.values())

  // 2. Nets (one per driving pin) and columns, with a lane slot in every column a net crosses.
  const driven = new Map<string, Set<string>>(nodes.map(n => [n.id, new Set()]))
  const driving = new Map<string, Set<string>>(nodes.map(n => [n.id, new Set()]))
  const nets = new Map<string, Net>()
  for (const e of valid) {
    driving.get(e.source)!.add(e.source_pin)
    driven.get(e.target)!.add(e.target_pin)
    const key = `${e.source}\u0000${e.source_pin}`
    let net = nets.get(key)
    if (!net) nets.set(key, (net = { key, source: e.source, sourcePin: e.source_pin, edges: [], forward: [], back: [] }))
    net.edges.push(e)
    ;(rank.get(e.target)! > rank.get(e.source)! ? net.forward : net.back).push(e)
  }

  const slotOf = new Map<string, Slot>()
  const columns: Slot[][] = Array.from({ length: maxRank + 1 }, () => [])
  const setCell = (slot: Slot, cell: Cell) => {
    slot.cell = cell
    slot.up = cell.top
    slot.down = cell.height + cell.bottom
  }
  for (const n of nodes) {
    const slot: Slot = { id: n.id, up: 0, down: 0, y: 0 }
    setCell(slot, buildCell(n, driven.get(n.id)!, driving.get(n.id)!))
    slotOf.set(n.id, slot)
    columns[rank.get(n.id)!].push(slot)
  }
  const laneId = (net: Net, col: number) => `${net.key}\u0000${col}`
  for (const net of nets.values()) {
    const from = rank.get(net.source)!
    const to = Math.max(from, ...net.forward.map(e => rank.get(e.target)!))
    for (let c = from + 1; c < to; c++) {
      const slot: Slot = { id: laneId(net, c), net, up: LANE / 2, down: LANE / 2, y: 0 }
      slotOf.set(slot.id, slot)
      columns[c].push(slot)
    }
  }

  // Links between adjacent columns: [left slot, left pin, right slot, right pin].
  type Link = { a: Slot; aPin?: string; b: Slot; bPin?: string }
  const links: Link[] = []
  const prevOf = new Map<Slot, Link[]>()
  const nextOf = new Map<Slot, Link[]>()
  const addLink = (link: Link) => {
    links.push(link)
    prevOf.set(link.b, [...(prevOf.get(link.b) ?? []), link])
    nextOf.set(link.a, [...(nextOf.get(link.a) ?? []), link])
  }
  for (const net of nets.values()) {
    const from = rank.get(net.source)!
    const hop = (col: number): { slot: Slot; pin?: string } =>
      col === from ? { slot: slotOf.get(net.source)!, pin: net.sourcePin } : { slot: slotOf.get(laneId(net, col))! }
    for (let c = from + 1; slotOf.has(laneId(net, c)); c++) {
      const h = hop(c - 1)
      addLink({ a: h.slot, aPin: h.pin, b: slotOf.get(laneId(net, c))! })
    }
    for (const e of net.forward) {
      const h = hop(rank.get(e.target)! - 1)
      addLink({ a: h.slot, aPin: h.pin, b: slotOf.get(e.target)!, bPin: e.target_pin })
    }
  }
  const outOffset = (s: Slot, pin?: string) => {
    if (!s.cell || pin === undefined) return 0
    return (s.cell.pins.get(`${pin}>`) ?? s.cell.pins.get(pin))?.dy ?? s.cell.height / 2
  }
  const inOffset = (s: Slot, pin?: string) => {
    if (!s.cell || pin === undefined) return 0
    return s.cell.pins.get(pin)?.entry ?? s.cell.height / 2
  }

  // 3. Crossing reduction: barycenter sweeps at pin resolution, keeping the best ordering seen.
  const pos = new Map<Slot, number>()
  const index = (col: Slot[]) => col.forEach((s, i) => pos.set(s, i))
  columns.forEach(col => {
    col.sort((a, b) => a.id.localeCompare(b.id))
    index(col)
  })
  const aKey = (l: Link) => pos.get(l.a)! + outOffset(l.a, l.aPin) / 1e4
  const bKey = (l: Link) => pos.get(l.b)! + inOffset(l.b, l.bPin) / 1e4
  const linksByCol: Link[][] = Array.from({ length: maxRank + 2 }, () => [])
  columns.forEach((col, c) => col.forEach(s => linksByCol[c].push(...(prevOf.get(s) ?? []))))
  const crossings = () => {
    let total = 0
    for (const list of linksByCol) {
      const ks = list.map(l => [aKey(l), bKey(l)])
      for (let i = 0; i < ks.length; i++)
        for (let j = i + 1; j < ks.length; j++) if ((ks[i][0] - ks[j][0]) * (ks[i][1] - ks[j][1]) < 0) total++
    }
    return total
  }
  let best = columns.map(c => [...c])
  let bestCount = crossings()
  for (let pass = 0; pass < 10 && bestCount > 0; pass++) {
    const down = pass % 2 === 0
    for (let k = 1; k <= maxRank; k++) {
      const col = columns[down ? k : maxRank - k]
      const score = new Map(
        col.map(s => {
          const ls = (down ? prevOf : nextOf).get(s) ?? []
          return [s, ls.length ? ls.reduce((sum, l) => sum + (down ? aKey(l) : bKey(l)), 0) / ls.length : pos.get(s)!]
        }),
      )
      col.sort((a, b) => score.get(a)! - score.get(b)!)
      index(col)
    }
    const count = crossings()
    if (count < bestCount) {
      bestCount = count
      best = columns.map(c => [...c])
    }
  }
  best.forEach((col, c) => {
    columns[c] = col
    index(col)
  })

  // Re-order interchangeable pins to follow the final row order.
  for (const s of slotOf.values()) {
    if (!s.cell) continue
    const key = new Map<string, number>()
    for (const l of prevOf.get(s) ?? []) key.set(`l:${l.bPin}`, aKey(l))
    for (const l of nextOf.get(s) ?? []) key.set(`r:${l.aPin}`, Math.min(key.get(`r:${l.aPin}`) ?? 1e9, bKey(l)))
    setCell(s, buildCell(s.cell.node, driven.get(s.id)!, driving.get(s.id)!, key))
  }

  // 4. Rows: pull each slot onto the wire it continues so most nets run straight.
  for (const col of columns) placeColumn(col, col.map(() => 0), col.map(() => 1))
  for (let pass = 0; pass < 14; pass++) {
    const fromLeft = pass % 2 === 1
    for (let k = 0; k <= maxRank; k++) {
      const col = columns[fromLeft ? k : maxRank - k]
      const want = col.map(s => {
        const left = (prevOf.get(s) ?? []).map(l => l.a.y + outOffset(l.a, l.aPin) - inOffset(s, l.bPin))
        const right = (nextOf.get(s) ?? []).map(l => l.b.y + inOffset(l.b, l.bPin) - outOffset(s, l.aPin))
        const main = fromLeft ? left : right
        const use = main.length ? main : fromLeft ? right : left
        return use.length ? median(use) : s.y
      })
      placeColumn(col, want, col.map(s => (s.cell ? 1 : 3)))
    }
  }

  // Straighten jogs too small to read as a real bend.
  for (const col of columns) {
    col.forEach((s, i) => {
      const ls = prevOf.get(s) ?? []
      const jogs = ls.map(l => l.a.y + outOffset(l.a, l.aPin) - s.y - inOffset(s, l.bPin)).filter(d => d && Math.abs(d) <= 10)
      if (jogs.length !== 1) return
      const y = s.y + jogs[0]
      const prev = col[i - 1]
      const next = col[i + 1]
      if ((!prev || prev.y + prev.down <= y - s.up) && (!next || y + s.down <= next.y - next.up)) s.y = y
    })
  }

  const extent = () => {
    let minY = Infinity
    let maxY = -Infinity
    for (const s of slotOf.values()) {
      minY = Math.min(minY, s.y - s.up)
      maxY = Math.max(maxY, s.y + s.down)
    }
    return { minY, maxY }
  }
  const backNets = [...nets.values()].filter(net => net.back.length)
  const { minY: roughTop, maxY: roughBottom } = extent()
  const upper = backNets.filter(net => slotOf.get(net.source)!.y <= (roughTop + roughBottom) / 2)
  const lower = backNets.filter(net => !upper.includes(net))
  // Provisional lanes outside the drawing; the final ones are set once the rows are fixed.
  const loopY = new Map<Net, number>([...upper.map(n => [n, -1e6] as const), ...lower.map(n => [n, 1e6] as const)])

  // 5. Channels: gap g lies left of column g; the last gap is right of the final column.
  const netOfLink = (l: Link) => l.a.net ?? nets.get(`${l.a.id}\u0000${l.aPin}`)!
  const gaps: Map<Net, Trunk>[] = Array.from({ length: maxRank + 2 }, () => new Map())
  const joint = (g: number, net: Net, side: 'left' | 'right' | null, y: number) => {
    let t = gaps[g].get(net)
    if (!t) gaps[g].set(net, (t = { net, left: [], right: [], lo: y, hi: y, track: 0 }))
    if (side && !t[side].includes(y)) t[side].push(y)
    t.lo = Math.min(t.lo, y)
    t.hi = Math.max(t.hi, y)
  }
  const joinColumn = (g: number) => {
    gaps[g].clear()
    for (const l of linksByCol[g]) {
      joint(g, netOfLink(l), 'left', l.a.y + outOffset(l.a, l.aPin))
      joint(g, netOfLink(l), 'right', l.b.y + inOffset(l.b, l.bPin))
    }
    for (const net of backNets) {
      if (rank.get(net.source)! + 1 === g) {
        const src = slotOf.get(net.source)!
        joint(g, net, 'left', src.y + outOffset(src, net.sourcePin))
        joint(g, net, null, loopY.get(net)!)
      }
      for (const e of net.back) {
        if (rank.get(e.target)! !== g) continue
        const dst = slotOf.get(e.target)!
        joint(g, net, 'right', dst.y + inOffset(dst, e.target_pin))
        joint(g, net, null, loopY.get(net)!)
      }
    }
  }
  /** Move one row down a step; a packed column shifts as a whole. Never up, so this terminates. */
  const nudge = (col: Slot[], slot: Slot) => {
    const i = col.indexOf(slot)
    const next = col[i + 1]
    const roomy = !next || slot.y + NEAR + 1 + slot.down <= next.y - next.up
    for (const s of roomy ? [slot] : col.slice(i)) s.y += NEAR + 1
  }
  for (let g = 0; g <= maxRank; g++) {
    for (let attempt = 0; attempt < 40; attempt++) {
      joinColumn(g)
      const { clash } = assignTracks([...gaps[g].values()].filter(t => t.hi > t.lo))
      if (!clash) break
      const { net, y } = clash
      const link = linksByCol[g].find(l => netOfLink(l) === net && l.b.y + inOffset(l.b, l.bPin) === y)
      const slot = link?.b ?? columns[g]?.find(s => net.back.some(e => e.target === s.id && s.y + inOffset(s, e.target_pin) === y))
      if (!slot) break
      nudge(columns[g], slot)
    }
  }

  // Shift so the drawing starts below the feedback lanes.
  const { minY, maxY: contentBottom } = extent()
  let maxY = contentBottom
  const shift = Math.round(PAD + upper.length * TRACK + (upper.length ? 8 : 0) - minY)
  for (const s of slotOf.values()) s.y += shift
  maxY += shift
  upper.forEach((net, i) => loopY.set(net, PAD + i * TRACK))
  lower.forEach((net, i) => loopY.set(net, Math.round(maxY + 8 + i * TRACK)))

  for (let g = 0; g <= maxRank + 1; g++) joinColumn(g)

  const colX: number[] = []
  const colW = columns.map(col => 2 * Math.max(20, ...col.map(s => s.cell?.halfWidth ?? 0)))
  const trunkX = (g: number, net: Net) => gapX[g] + gaps[g].get(net)!.track * TRACK
  const gapX: number[] = []
  let cursor = PAD
  for (let g = 0; g <= maxRank + 1; g++) {
    const { tracks } = assignTracks([...gaps[g].values()].filter(t => t.hi > t.lo))
    const outer = g === 0 || g === maxRank + 1
    const width = tracks ? GAP_MARGIN * 2 + (tracks - 1) * TRACK : outer ? 0 : GAP_MARGIN * 2
    gapX.push(cursor + GAP_MARGIN)
    cursor += width
    if (g <= maxRank) {
      colX.push(cursor)
      cursor += colW[g]
    }
  }

  // 6. Absolute geometry.
  const nodeById = new Map<string, LaidOutNode>()
  for (const n of nodes) {
    const s = slotOf.get(n.id)!
    const cell = s.cell!
    const r = rank.get(n.id)!
    const x = Math.round(colX[r] + (colW[r] - cell.width) / 2)
    const anchors = new Map<string, PinAnchor>()
    for (const [key, p] of cell.pins) anchors.set(key, { pin: p.pin, side: p.side, x: x + p.dx, y: s.y + p.dy })
    nodeById.set(n.id, {
      node: n, kind: cell.kind, rank: r, x, y: s.y, width: cell.width, height: cell.height, chipOffset: cell.chipOffset, compound: cell.compound, anchors,
    })
  }

  const routed: RoutedEdge[] = []
  const junctions: SchematicLayout['junctions'] = []
  for (const net of nets.values()) {
    const src = slotOf.get(net.source)!
    const srcItem = nodeById.get(net.source)!
    const from = rank.get(net.source)!
    const y0 = src.y + outOffset(src, net.sourcePin)
    const start = { x: srcItem.x + srcItem.width, y: y0 }
    const covered = new Map<string, number>()
    for (const e of net.edges) {
      const dst = slotOf.get(e.target)!
      const dstItem = nodeById.get(e.target)!
      const to = rank.get(e.target)!
      const anchor = dst.cell!.pins.get(e.target_pin)
      const entry = dst.y + inOffset(dst, e.target_pin)
      const pts: Point[] = [start]
      const turn = (g: number, y: number) => {
        const last = pts[pts.length - 1]
        if (last.y === y) return
        const x = trunkX(g, net)
        pts.push({ x, y: last.y }, { x, y })
      }
      if (to > from) {
        for (let c = from + 1; c < to; c++) turn(c, slotOf.get(laneId(net, c))!.y)
      } else {
        turn(from + 1, loopY.get(net)!)
      }
      turn(to, entry)
      const endX = dstItem.x + (anchor?.dx ?? 0)
      const mark = { x: Math.max(pts[pts.length - 1].x + 8, colX[to] - 4), y: entry }
      pts.push({ x: endX, y: entry })
      if (anchor?.side === 'bottom') pts.push({ x: endX, y: dst.y + anchor.dy })
      routed.push({
        edge: e,
        points: pts,
        pathD: pts.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' '),
        ownD: uncovered(pts, e.signal_state, covered),
        markX: mark.x,
        markY: mark.y,
        labelX: start.x + 8,
        labelY: start.y - 5,
      })
    }
    gaps.forEach((gap, g) => {
      const t = gap.get(net)
      if (!t || t.hi === t.lo) return
      const x = trunkX(g, net)
      const loop = loopY.get(net)
      const ends = new Set([...t.left, ...t.right, ...(loop !== undefined && (t.lo === loop || t.hi === loop) ? [loop] : [])])
      for (const y of ends) {
        const arms =
          Number(y > t.lo) + Number(y < t.hi) + Number(t.left.includes(y)) + Number(t.right.includes(y))
        if (arms >= 3) junctions.push({ x, y, edge: net.edges[0] })
      }
    })
  }

  return {
    width: cursor + PAD,
    height: Math.round(maxY + (lower.length ? lower.length * TRACK + 8 : 0) + PAD),
    nodes: [...nodeById.values()],
    nodeById,
    edges: routed,
    junctions,
  }
}
