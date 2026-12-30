/**
 * Layout of a Mermaid Data-path as a left-to-right flowchart: blocks in columns by stage, subgraphs as boxes (nested as
 * they are written) that never overlap other blocks, and right-angled arrows. Arrows leaving one block share a trunk, an SRAM that serves a single
 * block hangs under it, and arrows going back run around the blocks in between.
 */

import type { DataFlowEdge, MermaidNodeKind, MermaidParseResult } from './mermaidDataPath'
import type { MermaidStyle } from './mermaidStyle'

export interface FlowchartNodeBox {
  groupId: string
  label: string
  kind: MermaidNodeKind
  style?: MermaidStyle
  virtual?: boolean
  undeclared?: boolean
  x: number
  y: number
  w: number
  h: number
}

export interface FlowchartEdgePath {
  edge: DataFlowEdge
  d: string
  /** Bus width, or the start of the written label. */
  text: string
  textX: number
  textY: number
}

export interface FlowchartGroupBox {
  id: string
  title: string
  style?: MermaidStyle
  /** Group ids of the nodes directly in it, not those of subgraphs inside. */
  memberIds: string[]
  x: number
  y: number
  w: number
  h: number
}

export interface FlowchartLayout {
  width: number
  height: number
  nodes: FlowchartNodeBox[]
  /** Data arrows, those of one block next to each other. */
  edges: FlowchartEdgePath[]
  /** Control arrows (`-.->`) take no room of their own: they are drawn only on request. */
  controlEdges: FlowchartEdgePath[]
  /** Outer boxes before the ones inside them. */
  groups: FlowchartGroupBox[]
}

const NODE_H = 32
const NODE_MIN_W = 76
const NODE_MAX_W = 168
const SIDE_GAP = 26
const BOX_PAD = 12
const BOX_HEAD = 20
const TRACK = 9
const MARGIN = 10
/** Work limit of the ordering search, so that a very large diagram still opens at once. */
const SEARCH_OPS = 5e6

/** Approximate width of a label in the 12px UI font; Hangul is about twice as wide as Latin. */
export function textWidth(text: string, size = 12): number {
  let w = 0
  for (const ch of text) w += ch.charCodeAt(0) > 0x2e80 ? 0.92 : /[A-Z0-9_mw%@]/.test(ch) ? 0.68 : /[ .,:;'|iltfrj()[\]/]/.test(ch) ? 0.36 : 0.6
  return w * size
}

export function fitText(text: string, maxW: number, size = 12): string {
  if (textWidth(text, size) <= maxW) return text
  let out = text
  while (out.length > 1 && textWidth(`${out}…`, size) > maxW) out = out.slice(0, -1)
  return `${out}…`
}

/** Something that takes vertical room over a range of columns: a block, a subgraph box, or a passing arrow. */
interface Item { r0: number; r1: number; h: number; gap: number }
/** Two points that should be level, in the space right of column `ch`. Offsets are from the top of the item. */
interface Link { a: number; ao: number; b: number; bo: number; ch: number; w: number }

/** Vertical positions with few crossings and mostly straight arrows. Items never overlap in a shared column. */
function arrange(items: readonly Item[], links: readonly Link[]): number[] {
  const n = items.length
  if (n < 2) return items.map(() => 0)
  const meet = items.map(a => items.map(b => a !== b && a.r0 <= b.r1 && b.r0 <= a.r1))
  const near: { o: number; own: number; other: number; w: number }[][] = items.map(() => [])
  for (const l of links) {
    if (l.a === l.b) continue
    near[l.a].push({ o: l.b, own: l.ao, other: l.bo, w: l.w })
    near[l.b].push({ o: l.a, own: l.bo, other: l.ao, w: l.w })
  }
  // Whatever stays in place across a gap between columns is crossed by arrows changing height there.
  const byChannel = new Map<number, Link[]>()
  const put = (l: Link) => byChannel.set(l.ch, [...(byChannel.get(l.ch) || []), l])
  links.forEach(put)
  items.forEach((it, i) => {
    for (let ch = it.r0; ch < it.r1; ch++) {
      for (const off of it.h > 1 ? [0, it.h] : [0]) put({ a: i, ao: off, b: i, bo: off, ch, w: it.h > 1 ? 3 : 1 })
    }
  })
  const channels = [...byChannel.values()]
  const gapOf = (a: number, b: number) => Math.max(items[a].gap, items[b].gap)

  const solve = (order: readonly number[]): { top: number[]; cost: number } => {
    const top = new Array<number>(n).fill(0)
    order.forEach((i, at) => {
      for (let p = 0; p < at; p++) {
        const j = order[p]
        if (meet[i][j]) top[i] = Math.max(top[i], top[j] + items[j].h + gapOf(i, j))
      }
    })
    for (let sweep = 0; sweep < 10; sweep++) {
      for (let s = 0; s < n; s++) {
        const at = sweep % 2 ? s : n - 1 - s
        const i = order[at]
        if (!near[i].length) continue
        let lo = -Infinity
        let hi = Infinity
        for (let p = 0; p < n; p++) {
          const j = order[p]
          if (!meet[i][j]) continue
          if (p < at) lo = Math.max(lo, top[j] + items[j].h + gapOf(i, j))
          else hi = Math.min(hi, top[j] - items[i].h - gapOf(i, j))
        }
        const want = near[i].map(e => ({ y: top[e.o] + e.other - e.own, w: e.w })).sort((a, b) => a.y - b.y)
        const half = want.reduce((sum, e) => sum + e.w, 0) / 2
        let acc = 0
        let k = 0
        while (k < want.length - 1 && acc + want[k].w < half) acc += want[k++].w
        top[i] = Math.max(lo, Math.min(hi, want[k].y))
      }
    }
    const min = Math.min(...top)
    for (let i = 0; i < n; i++) top[i] -= min
    let cost = 0.6 * Math.max(...top.map((t, i) => t + items[i].h))
    for (const l of links) {
      const dy = Math.abs(top[l.a] + l.ao - top[l.b] - l.bo)
      cost += l.w * (dy + (dy > 1 ? 12 : 0))
    }
    for (const ls of channels) {
      for (let p = 0; p < ls.length; p++) {
        for (let q = p + 1; q < ls.length; q++) {
          const a = top[ls[p].a] + ls[p].ao - top[ls[q].a] - ls[q].ao
          const b = top[ls[p].b] + ls[p].bo - top[ls[q].b] - ls[q].bo
          if (a * b < -1) cost += 30 * Math.max(ls[p].w, ls[q].w)
        }
      }
    }
    return { top, cost }
  }

  let order = items.map((_, i) => i)
  let best = solve(order)
  for (let pass = 0, cur = best; pass < 6; pass++) {
    const mid = (i: number) => near[i].length
      ? near[i].reduce((s, e) => s + cur.top[e.o] + e.other, 0) / near[i].length
      : cur.top[i] + items[i].h / 2
    const next = items.map((_, i) => i).sort((a, b) => mid(a) - mid(b) || a - b)
    cur = solve(next)
    if (cur.cost < best.cost - 0.01) [order, best] = [next, cur]
  }
  const pairs = channels.reduce((s, ls) => s + ls.length * ls.length, 0)
  let budget = SEARCH_OPS / (12 * n * n + pairs)
  for (let improved = true; improved && budget > 0;) {
    improved = false
    for (let i = 0; i < n && budget > 0; i++) {
      const rest = order.filter(o => o !== i)
      for (let at = 0; at <= rest.length && budget > 0; at++, budget--) {
        const next = [...rest.slice(0, at), i, ...rest.slice(at)]
        const res = solve(next)
        if (res.cost < best.cost - 0.01) {
          order = next
          best = res
          improved = true
        }
      }
    }
  }
  return best.top
}

interface Graph { out: Map<string, Set<string>> }
const reaches = (g: Graph, from: string, to: string): boolean => {
  const seen = new Set([from])
  const stack = [from]
  while (stack.length) {
    const u = stack.pop()!
    if (u === to) return true
    for (const v of g.out.get(u) || []) if (!seen.has(v)) { seen.add(v); stack.push(v) }
  }
  return false
}

/** Pairs that point back in a depth-first walk from the blocks nothing flows into. */
function backPairs(ids: readonly string[], pairs: readonly (readonly [string, string])[]): Set<string> {
  const out = new Map<string, string[]>()
  const hasIn = new Set<string>()
  for (const [a, b] of pairs) {
    out.set(a, [...(out.get(a) || []), b])
    hasIn.add(b)
  }
  const state = new Map<string, 1 | 2>()
  const back = new Set<string>()
  const visit = (u: string) => {
    state.set(u, 1)
    for (const v of out.get(u) || []) {
      if (state.get(v) === 1) back.add(`${u}>${v}`)
      else if (!state.has(v)) visit(v)
    }
    state.set(u, 2)
  }
  for (const id of [...ids.filter(i => !hasIn.has(i)), ...ids]) if (!state.has(id)) visit(id)
  return back
}

/** First column of each id so that every pair goes right; ids that nothing flows into move next to what they feed. */
function columnsOf(ids: readonly string[], pairs: readonly (readonly [string, string])[], width: (id: string) => number): Map<string, number> {
  const col = new Map(ids.map(id => [id, 0]))
  for (let pass = 0, moved = true; moved && pass <= ids.length; pass++) {
    moved = false
    for (const [a, b] of pairs) {
      const need = col.get(a)! + width(a)
      if (need > col.get(b)!) { col.set(b, need); moved = true }
    }
  }
  for (const id of ids) {
    const next = pairs.filter(([a]) => a === id).map(([, b]) => col.get(b)!)
    if (next.length && !pairs.some(([, b]) => b === id)) col.set(id, Math.min(...next) - width(id))
  }
  return col
}

/** A block, with the memories that serve only this block stacked under it. */
interface Unit { id: string; served: string[]; col: number; h: number }
/** A subgraph, or the whole page: its blocks and the subgraphs inside it, over columns `c0`..`c1`. */
interface Box { id: string; children: string[]; c0: number; c1: number; h: number }
/** A level stretch of an arrow. `ch`: the gap between columns where it changes to the next stretch. */
interface Run { id: string; y: number; ch: number }

const PAGE = 'page'
const BEND = 30

function roundedPath(points: readonly (readonly [number, number])[]): string {
  const pts = points.filter((p, i) => {
    const prev = points[i - 1]
    return !prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.5
  }).filter((p, i, all) => {
    const [a, b] = [all[i - 1], all[i + 1]]
    return !a || !b || !((a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1]))
  })
  let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`
  for (let i = 1; i < pts.length; i++) {
    const [x, y] = pts[i]
    const next = pts[i + 1]
    if (!next) { d += `L${x.toFixed(1)} ${y.toFixed(1)}`; continue }
    const prev = pts[i - 1]
    const inLen = Math.hypot(x - prev[0], y - prev[1])
    const outLen = Math.hypot(next[0] - x, next[1] - y)
    // Bends as wide as the room allows, for flowing lines like Mermaid's; the last bit stays straight for the arrowhead.
    const rIn = Math.min(BEND, i === 1 ? inLen - 4 : inLen / 2)
    const rOut = Math.min(BEND, i === pts.length - 2 ? outLen - 10 : outLen / 2)
    d += `L${(x - ((x - prev[0]) / inLen) * Math.max(0, rIn)).toFixed(1)} ${(y - ((y - prev[1]) / inLen) * Math.max(0, rIn)).toFixed(1)}`
    d += `Q${x.toFixed(1)} ${y.toFixed(1)} ${(x + ((next[0] - x) / outLen) * Math.max(0, rOut)).toFixed(1)} ${(y + ((next[1] - y) / outLen) * Math.max(0, rOut)).toFixed(1)}`
  }
  return d
}

export function layoutFlowchart(
  parsed: Pick<MermaidParseResult, 'nodes' | 'subgraphs'>,
  flowEdges: readonly DataFlowEdge[],
): FlowchartLayout {
  const nodes = parsed.nodes
  if (!nodes.length) return { width: 0, height: 0, nodes: [], edges: [], controlEdges: [], groups: [] }
  const byId = new Map(nodes.map(n => [n.groupId, n]))
  const known = flowEdges.filter(e => byId.has(e.fromGroupId) && byId.has(e.toGroupId) && e.fromGroupId !== e.toGroupId)
  const data = known.filter(e => e.style !== 'dashed')
  const control = known.filter(e => e.style === 'dashed')
  // What directly holds each block, subgraph box and, later, arrow stretch.
  const parentOf = new Map<string, string>()
  for (const n of nodes) {
    parentOf.set(n.groupId, n.subgraph === null ? PAGE : `box:${n.subgraph}`)
    for (let i = n.subgraph; i !== null; i = parsed.subgraphs[i].parent) {
      const outer = parsed.subgraphs[i].parent
      parentOf.set(`box:${i}`, outer === null ? PAGE : `box:${outer}`)
    }
  }

  // 1. A memory that only trades data with one block belongs to that block.
  const hostOf = new Map<string, string>()
  for (const { groupId: id } of nodes) {
    const own = data.filter(e => e.fromGroupId === id || e.toGroupId === id)
    const others = new Set(own.map(e => (e.fromGroupId === id ? e.toGroupId : e.fromGroupId)))
    const [host] = others
    const bothWays = own.some(e => e.bidirectional) || (own.some(e => e.fromGroupId === id) && own.some(e => e.toGroupId === id))
    if (others.size !== 1 || !bothWays || hostOf.has(host) || parentOf.get(host) !== parentOf.get(id)) continue
    if (![...hostOf.values()].includes(id)) hostOf.set(id, host)
  }
  const isServed = (e: DataFlowEdge) => hostOf.get(e.fromGroupId) === e.toGroupId || hostOf.get(e.toGroupId) === e.fromGroupId
  const routed = data.filter(e => !isServed(e))

  // 2. Direction of every arrow on the page: forward, or back around the blocks in between.
  const unitIds = nodes.map(n => n.groupId).filter(id => !hostOf.has(id))
  const directed = routed.filter(e => !e.bidirectional).map(e => [e.fromGroupId, e.toGroupId] as const)
  const back = backPairs(unitIds, directed)
  const boxes = new Map<string, Box>([[PAGE, { id: PAGE, children: [], c0: 0, c1: 0, h: 0 }]])
  /** The boxes around something, innermost first. */
  const around = (id: string): string[] => {
    const out: string[] = []
    for (let p = parentOf.get(id); p; p = parentOf.get(p)) out.push(p)
    return out
  }
  for (const id of unitIds) {
    let child = id
    for (const b of around(id)) {
      const box = boxes.get(b) || { id: b, children: [], c0: 0, c1: 0, h: 0 }
      boxes.set(b, box)
      if (!box.children.includes(child)) box.children.push(child)
      child = b
    }
  }
  const outerFirst = [...boxes.values()].sort((a, b) => around(a.id).length - around(b.id).length)
  const innerFirst = [...outerFirst].reverse()
  /** The part of `box` that is or holds `id`. */
  const partOf = (id: string, box: string): string | null => {
    let at = id
    while (parentOf.has(at) && parentOf.get(at) !== box) at = parentOf.get(at)!
    return parentOf.has(at) ? at : null
  }
  /** The innermost box around both ends of an arrow, and the two parts of it that the arrow joins. */
  const joint = (a: string, b: string) => {
    const other = new Set(around(b))
    const box = around(a).find(x => other.has(x))!
    return { box, a: partOf(a, box)!, b: partOf(b, box)! }
  }
  const backParts = new Map(outerFirst.map(box => [box.id, backPairs(box.children, directed
    .filter(([a, b]) => !back.has(`${a}>${b}`)).map(([a, b]) => joint(a, b))
    .filter(j => j.box === box.id).map(j => [j.a, j.b] as const))]))
  const isBack = (a: string, b: string) => {
    const j = joint(a, b)
    return back.has(`${a}>${b}`) || backParts.get(j.box)!.has(`${j.a}>${j.b}`)
  }
  /** Forward arrows between the parts of each box. */
  const graphs = new Map(outerFirst.map(box => [box.id, { pairs: [] as [string, string][], out: new Map<string, Set<string>>() }]))
  const connect = (a: string, b: string) => {
    const j = joint(a, b)
    const g = graphs.get(j.box)!
    g.pairs.push([j.a, j.b])
    g.out.set(j.a, (g.out.get(j.a) || new Set()).add(j.b))
  }
  for (const [a, b] of directed) if (!isBack(a, b)) connect(a, b)
  /** Ends of an arrow in drawing order, and whether it was turned around (only two-way arrows can be). */
  const endsOf = new Map<string, { a: string; b: string; flipped: boolean; back: boolean }>()
  for (const e of routed) {
    let [a, b] = [e.fromGroupId, e.toGroupId]
    let flipped = false
    if (e.bidirectional) {
      const j = joint(a, b)
      if (reaches(graphs.get(j.box)!, j.b, j.a)) [a, b, flipped] = [b, a, true]
      connect(a, b)
    }
    endsOf.set(e.id, { a, b, flipped, back: !e.bidirectional && isBack(a, b) })
  }

  // 3. Columns: inside the innermost subgraphs first, then for each box around them.
  const unitOf = new Map(unitIds.map((id): [string, Unit] => {
    const served = nodes.map(n => n.groupId).filter(s => hostOf.get(s) === id)
    return [id, { id, served, col: 0, h: NODE_H + served.length * (NODE_H + SIDE_GAP) }]
  }))
  const span = new Map<string, number>()
  const colIn = new Map<string, number>()
  const spanOf = (id: string) => span.get(id) ?? 1
  for (const box of innerFirst) {
    const { pairs } = graphs.get(box.id)!
    const col = columnsOf(box.children, pairs, spanOf)
    for (const id of box.children) {
      if (pairs.some(p => p.includes(id)) || (unitOf.has(id) && routed.some(e => e.fromGroupId === id || e.toGroupId === id))) continue
      const peer = control.map(e => joint(hostOf.get(e.fromGroupId) ?? e.fromGroupId, hostOf.get(e.toGroupId) ?? e.toGroupId))
        .find(j => j.box === box.id && j.a !== j.b && (j.a === id || j.b === id))
      if (peer) col.set(id, col.get(peer.a === id ? peer.b : peer.a)!)
    }
    const min = Math.min(...col.values())
    const last = Math.max(...box.children.map(id => col.get(id)! + spanOf(id))) - 1
    // An arrow going back inside a subgraph turns inside its frame: an empty column at that side makes room.
    const loops = box.id === PAGE ? [] : routed.map(e => endsOf.get(e.id)!).filter(e => e.back).map(e => joint(e.a, e.b)).filter(j => j.box === box.id)
    const left = loops.some(j => col.get(j.b) === min) ? 1 : 0
    const right = loops.some(j => col.get(j.a)! + spanOf(j.a) - 1 === last) ? 1 : 0
    for (const id of box.children) colIn.set(id, col.get(id)! - min + left)
    span.set(box.id, last - min + 1 + left + right)
  }
  for (const box of outerFirst) {
    box.c0 = box.id === PAGE ? 0 : boxes.get(parentOf.get(box.id)!)!.c0 + colIn.get(box.id)!
    box.c1 = box.c0 + spanOf(box.id) - 1
  }
  for (const u of unitOf.values()) u.col = boxes.get(parentOf.get(u.id)!)!.c0 + colIn.get(u.id)!

  // 4. Stretches of every arrow: out of the subgraphs around its start, past the ones in between, and into the target's.
  const lanes = new Map<string, { r0: number; r1: number }>()
  const lane = (kind: string, box: string, from: string, r0: number, r1: number) => {
    const id = `${kind}:${box}:${from}`
    const l = lanes.get(id)
    if (l) { l.r0 = Math.min(l.r0, r0); l.r1 = Math.max(l.r1, r1) } else lanes.set(id, { r0, r1 })
    parentOf.set(id, box)
    return id
  }
  const startOf = (id: string) => unitOf.get(id)?.col ?? boxes.get(id)!.c0
  const routes = routed.map(edge => {
    const ends = endsOf.get(edge.id)!
    const { a, b } = ends
    const { box, b: into } = joint(a, b)
    let col = unitOf.get(a)!.col
    const runs: { id: string; ch: number }[] = [{ id: a, ch: col }]
    for (const x of around(a)) {
      if (x === box) break
      const { c1 } = boxes.get(x)!
      if (col < c1) runs.push({ id: lane('on', x, a, col + 1, c1), ch: c1 })
      col = c1
    }
    const start = startOf(into)
    if (ends.back || start <= col) runs.push({ id: lane('return', box, a, start, col), ch: start - 1 })
    else if (start - col > 1) runs.push({ id: lane('on', box, a, col + 1, start - 1), ch: start - 1 })
    const inside = around(b)
    for (let i = inside.indexOf(box) - 1; i >= 0; i--) {
      const { c0 } = boxes.get(inside[i])!
      const next = startOf(i ? inside[i - 1] : b)
      if (next > c0) runs.push({ id: lane('in', inside[i], a, c0, next - 1), ch: next - 1 })
    }
    return { edge, ends, runs, target: b, w: edge.style === 'thick' ? 2 : 1 }
  })

  // 5. Heights: inside the innermost subgraphs first, then for each box around them. The later rounds know where the
  // arrows enter each block and where they come from.
  const top = new Map<string, number>([[PAGE, 0]])
  const port = new Map<string, number>()
  const absTop = (id: string): number => top.get(id)! + (parentOf.has(id) ? absTop(parentOf.get(id)!) : 0)
  const midOf = (id: string) => (unitOf.has(id) ? NODE_H / 2 : 0)
  const absY = (id: string): number => absTop(id) + midOf(id)
  const portKey = (r: { target: string; runs: { id: string }[] }) => `${r.target}<${r.runs.at(-1)!.id}`
  const portOff = (r: (typeof routes)[number]) => port.get(portKey(r)) ?? 0

  for (let round = 0; round < 3; round++) {
    for (const box of innerFirst) {
      const isPage = box.id === PAGE
      const ids = [...box.children, ...[...lanes.keys()].filter(id => parentOf.get(id) === box.id)]
      const at = new Map(ids.map((id, i) => [id, i]))
      const items = ids.map((id): Item => {
        const [u, b] = [unitOf.get(id), boxes.get(id)]
        if (u) return { r0: u.col, r1: u.col, h: u.h, gap: 14 }
        return b ? { r0: b.c0, r1: b.c1, h: b.h, gap: 16 } : { ...lanes.get(id)!, h: 0, gap: isPage ? 12 : 10 }
      })
      /** The item that holds a stretch or block, and how far below its top that lies. */
      const place = (id: string): { i: number; off: number } | null => {
        const part = partOf(id, box.id)
        if (!part) return null
        let off = midOf(id)
        for (let x = id; x !== part; x = parentOf.get(x)!) off += top.get(x)!
        return { i: at.get(part)!, off }
      }
      const links: Link[] = []
      const outside: { link: number; end: 'a' | 'b'; y: number }[] = []
      const seen = new Set<string>()
      for (const r of routes) {
        const stops = [...r.runs.map(run => ({ ...run, extra: 0 })), { id: r.target, ch: 0, extra: portOff(r) }]
        for (let i = 0; i + 1 < stops.length; i++) {
          const [p, q] = [stops[i], stops[i + 1]]
          const key = `${p.id}>${q.id}`
          if (seen.has(key)) continue
          seen.add(key)
          const [a, b] = [place(p.id), place(q.id)]
          if (a && b) {
            if (a.i !== b.i) links.push({ a: a.i, ao: a.off, b: b.i, bo: b.off + q.extra, ch: p.ch, w: r.w })
          } else if ((a || b) && round > 0) {
            // The far end is outside: a fixed point at the height it has now.
            const y = (a ? absY(q.id) + q.extra : absY(p.id)) - absTop(box.id)
            outside.push({ link: links.length, end: a ? 'b' : 'a', y })
            links.push({ a: a?.i ?? 0, ao: a?.off ?? 0, b: b?.i ?? 0, bo: b ? b.off + q.extra : 0, ch: p.ch, w: r.w * 0.5 })
          }
        }
      }
      // Fixed points are marks on one ruler beside the box.
      if (outside.length) {
        const base = Math.min(...outside.map(o => o.y))
        items.push({ r0: -1000, r1: -1000, h: 0, gap: 0 })
        for (const { link, end, y } of outside) {
          if (end === 'a') Object.assign(links[link], { a: ids.length, ao: y - base })
          else Object.assign(links[link], { b: ids.length, bo: y - base })
        }
      }
      const ys = arrange(items, links)
      const lo = Math.min(...ids.map((_, i) => ys[i]))
      const head = isPage ? 0 : BOX_HEAD + BOX_PAD
      ids.forEach((id, i) => top.set(id, ys[i] - lo + head))
      box.h = Math.max(...ids.map((_, i) => ys[i] - lo + items[i].h)) + head + (isPage ? 0 : BOX_PAD)
    }

    // Arrows arriving at one block spread over its side in the order they come in.
    for (const id of unitIds) {
      const arriving = [...new Map(routes.filter(r => r.target === id).map(r => [portKey(r), r.runs.at(-1)!.id])).entries()]
        .map(([key, run]) => ({ key, y: absY(run) })).sort((a, b) => a.y - b.y)
      const step = Math.min(11, (NODE_H - 10) / Math.max(1, arriving.length - 1))
      arriving.forEach(({ key }, i) => port.set(key, (i - (arriving.length - 1) / 2) * step))
    }
  }
  // Small steps read as mistakes: enter level with the arrow where the block's side allows it.
  for (const id of unitIds) {
    const mine = [...new Map(routes.filter(r => r.target === id).map(r => [portKey(r), absY(r.runs.at(-1)!.id) - absY(id)])).entries()]
    for (const [key, dy] of mine) {
      const clear = mine.every(([k]) => k === key || (Math.abs(port.get(k)! - dy) >= 8 && Math.sign(port.get(k)! - port.get(key)!) === Math.sign(port.get(k)! - dy)))
      if (Math.abs(dy) <= NODE_H / 2 - 5 && clear) port.set(key, dy)
    }
  }

  // 6. Vertical parts of the arrows: one track per trunk in the gap where it turns, ordered to cross least.
  const paths = routes.map(r => ({
    ...r,
    stops: [
      ...r.runs.map((run): Run => ({ ...run, y: absY(run.id) })),
      { id: portKey(r), ch: Infinity, y: absY(r.target) + portOff(r) },
    ],
  }))
  interface Trunk { key: string; lo: number; hi: number; left: Set<number>; right: Set<number>; track: number }
  const gaps = new Map<number, Map<string, Trunk>>()
  const isReverse = (id: string) => id.startsWith('return:') && lanes.has(id)
  for (const p of paths) {
    for (let i = 0; i + 1 < p.stops.length; i++) {
      const [a, b] = [p.stops[i], p.stops[i + 1]]
      if (Math.abs(a.y - b.y) < 0.5 && !isReverse(a.id) && !isReverse(b.id)) continue
      const gap = gaps.get(a.ch) || new Map<string, Trunk>()
      gaps.set(a.ch, gap)
      const t = gap.get(a.id) || { key: a.id, lo: a.y, hi: a.y, left: new Set<number>(), right: new Set<number>(), track: 0 }
      gap.set(a.id, t)
      t.lo = Math.min(t.lo, a.y, b.y)
      t.hi = Math.max(t.hi, a.y, b.y)
      ;(isReverse(a.id) ? t.right : t.left).add(a.y)
      ;(isReverse(b.id) ? t.left : t.right).add(b.y)
    }
  }
  const costLeft = (a: Trunk, b: Trunk) => {
    let c = 0
    for (const y of a.right) {
      if (y > b.lo && y < b.hi) c += 1
      for (const z of b.left) if (Math.abs(y - z) < 5) c += 10
    }
    for (const y of b.left) if (y > a.lo && y < a.hi) c += 1
    return c
  }
  const trackCount = new Map<number, number>()
  for (const [ch, gap] of gaps) {
    const order = [...gap.values()].sort((a, b) => a.lo - b.lo)
    for (let pass = 0, moved = true; moved && pass < order.length; pass++) {
      moved = false
      for (let i = 0; i + 1 < order.length; i++) {
        if (costLeft(order[i + 1], order[i]) < costLeft(order[i], order[i + 1])) {
          ;[order[i], order[i + 1]] = [order[i + 1], order[i]]
          moved = true
        }
      }
    }
    order.forEach((t, i) => {
      for (let j = 0; j < i; j++) {
        const o = order[j]
        const apart = t.lo > o.hi + 7 || o.lo > t.hi + 7
        if (!apart || costLeft(t, o) !== costLeft(o, t)) t.track = Math.max(t.track, o.track + 1)
      }
    })
    trackCount.set(ch, Math.max(...order.map(t => t.track)) + 1)
  }

  // 7. Column positions: room for the turns, the bus widths and the subgraph frames.
  const shortText = (e: DataFlowEdge) => (e.bitWidth ? `${e.bitWidth}b` : fitText(e.label || '', 58, 10))
  const cols = boxes.get(PAGE)!.c1 + 1
  const colW = Array.from({ length: cols }, (_, c) => {
    const labels = nodes.filter(n => unitOf.get(hostOf.get(n.groupId) ?? n.groupId)!.col === c).map(n => textWidth(n.label) + 33)
    return labels.length ? Math.min(NODE_MAX_W, Math.max(NODE_MIN_W, ...labels)) : 0
  })
  // A frame stands clear of the frames inside it that start or end at the same column.
  const frames = outerFirst.filter(b => b.id !== PAGE)
  const padAt = (b: Box, side: 'c0' | 'c1'): number =>
    BOX_PAD + Math.max(0, ...b.children.map(id => boxes.get(id)).map(k => (k && k[side] === b[side] ? padAt(k, side) : 0)))
  const room = (side: 'c0' | 'c1', c: number) => Math.max(0, ...frames.filter(b => b[side] === c).map(b => padAt(b, side)))
  const colX: number[] = []
  const trackX = new Map<number, number>()
  let x = MARGIN
  for (let c = 0; c <= cols; c++) {
    const ch = c - 1
    const tracks = trackCount.get(ch) || 0
    if (c > 0 || tracks) x += room('c1', ch) ? room('c1', ch) + 7 : 8
    trackX.set(ch, x)
    x += tracks * TRACK
    const texts = paths.filter(p => unitOf.get(p.target)!.col === c).map(p => shortText(p.edge)).filter(Boolean)
    if (c < cols) {
      if (texts.length) x += Math.max(...texts.map(t => textWidth(t, 10))) + 5
      x += room('c0', c) + (c > 0 || tracks ? 9 : 0)
      colX.push(x)
      x += colW[c]
    }
  }

  const nodeBoxes: FlowchartNodeBox[] = []
  const boxAt = new Map<string, FlowchartNodeBox>()
  for (const u of unitOf.values()) {
    [u.id, ...u.served].forEach((id, i) => {
      const n = byId.get(id)!
      const nb = { groupId: id, label: fitText(n.label, colW[u.col] - 32), kind: n.kind, style: n.style, virtual: n.virtual, undeclared: n.undeclared, x: colX[u.col], y: absY(u.id) - NODE_H / 2 + i * (NODE_H + SIDE_GAP), w: colW[u.col], h: NODE_H }
      nodeBoxes.push(nb)
      boxAt.set(id, nb)
    })
  }

  const edges = paths.map((p): FlowchartEdgePath => {
    const from = boxAt.get(p.ends.a)!
    const to = boxAt.get(p.ends.b)!
    const pts: [number, number][] = [[from.x + from.w, p.stops[0].y]]
    for (let i = 0; i + 1 < p.stops.length; i++) {
      const [a, b] = [p.stops[i], p.stops[i + 1]]
      const t = gaps.get(a.ch)?.get(a.id)
      if (!t) continue
      const tx = trackX.get(a.ch)! + t.track * TRACK
      pts.push([tx, a.y], [tx, b.y])
    }
    const last = p.stops.at(-1)!
    pts.push([to.x, last.y])
    const text = shortText(p.edge)
    const { col } = unitOf.get(p.target)!
    const framed = Math.max(0, ...around(p.target).map(id => boxes.get(id)!).map(b => (b.id !== PAGE && b.c0 === col ? padAt(b, 'c0') : 0)))
    return {
      edge: p.edge,
      d: roundedPath(p.ends.flipped ? pts.reverse() : pts),
      text,
      textX: to.x - 10 - framed - textWidth(text, 10) / 2,
      textY: last.y,
    }
  }).sort((a, b) => a.edge.fromGroupId.localeCompare(b.edge.fromGroupId))

  // Arrows between a block and the memories under it run straight down; two of them stand side by side.
  for (const e of data.filter(isServed)) {
    const [a, b] = [boxAt.get(e.fromGroupId)!, boxAt.get(e.toGroupId)!]
    const twins = data.filter(o => isServed(o) && [o.fromGroupId, o.toGroupId].sort().join() === [e.fromGroupId, e.toGroupId].sort().join())
    const px = a.x + a.w / 2 + (twins.indexOf(e) - (twins.length - 1) / 2) * 34 - 8
    const down = b.y > a.y
    const [y0, y1] = down ? [a.y + a.h, b.y] : [a.y, b.y + b.h]
    const text = shortText(e)
    edges.push({ edge: e, d: `M${px} ${y0}L${px} ${y1}`, text, textX: px + 6 + textWidth(text, 10) / 2, textY: (y0 + y1) / 2 })
  }

  const groups = frames.map((b): FlowchartGroupBox => {
    const index = Number(b.id.slice(4))
    const sg = parsed.subgraphs[index]
    const gx = colX[b.c0] - padAt(b, 'c0')
    const w = colX[b.c1] + colW[b.c1] + padAt(b, 'c1') - gx
    return {
      id: b.id, title: fitText(sg.title, w - 22, 11), style: sg.style,
      memberIds: nodes.filter(n => n.subgraph === index).map(n => n.groupId),
      x: gx, y: absTop(b.id), w, h: b.h,
    }
  })
  const lineYs = [...lanes.keys()].map(absY)
  const minY = Math.min(...nodeBoxes.map(n => n.y), ...groups.map(g => g.y), ...lineYs) - MARGIN
  const maxY = Math.max(...nodeBoxes.map(n => n.y + n.h), ...groups.map(g => g.y + g.h), ...lineYs) + MARGIN

  const controlEdges = control.map((e): FlowchartEdgePath => {
    const [a, b] = [boxAt.get(e.fromGroupId)!, boxAt.get(e.toGroupId)!]
    const [ax, bx] = [a.x + a.w / 2, b.x + b.w / 2]
    const level = Math.abs(a.y - b.y) < NODE_H
    const down = b.y > a.y
    const y0 = level || !down ? a.y : a.y + a.h
    const y1 = level || down ? b.y : b.y + b.h
    // Between blocks of about the same height the arrow arches over them, as far as there is room above.
    const arch = -Math.min(20 + Math.abs(ax - bx) * 0.06, Math.max(0, Math.min(y0, y1) - minY - 12) / 0.75)
    const bend = level ? arch : (y1 - y0) / 2
    const c1 = y0 + bend
    const c2 = level ? y1 + bend : y1 - bend
    return {
      edge: e, d: `M${ax} ${y0}C${ax} ${c1} ${bx} ${c2} ${bx} ${y1}`, text: fitText(e.label || '', 70, 10),
      textX: (ax + bx) / 2, textY: (y0 + 3 * c1 + 3 * c2 + y1) / 8,
    }
  })

  const shift = -minY
  const move = (list: FlowchartEdgePath[]) => list.map(e => ({
    ...e,
    textY: e.textY + shift,
    // Coordinates come in x y pairs, so every second number is a height.
    d: e.d.replace(/(-?[\d.]+) (-?[\d.]+)/g, (_, px: string, py: string) => `${px} ${(Number(py) + shift).toFixed(1)}`),
  }))
  return {
    width: Math.max(x, colX[cols - 1] + colW[cols - 1]) + MARGIN,
    height: maxY - minY,
    nodes: nodeBoxes.map(n => ({ ...n, y: n.y + shift })),
    edges: move(edges),
    controlEdges: move(controlEdges),
    groups: groups.map(g => ({ ...g, y: g.y + shift })),
  }
}
