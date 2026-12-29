/**
 * Layout of a Mermaid Data-path as a left-to-right flowchart: blocks in columns by stage, subgraphs as boxes that never
 * overlap other blocks, and right-angled arrows. Arrows leaving one block share a trunk, an SRAM that serves a single
 * block hangs under it, and arrows going back run around the blocks in between.
 */

import type { DataFlowEdge, MermaidNodeKind, MermaidParseResult } from './mermaidDataPath'

export interface FlowchartNodeBox {
  groupId: string
  label: string
  kind: MermaidNodeKind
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
  title: string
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
interface Unit { id: string; served: string[]; box: string; col: number; h: number }
interface Box { id: string; title: string | null; units: Unit[]; c0: number; c1: number; h: number }
/** A level stretch of an arrow. `ch`: the gap between columns where it changes to the next stretch. */
interface Run { id: string; y: number; ch: number }

/** The outermost subgraph that holds blocks of its own, for each node: a wrapper around everything is left out. */
function boxTitles(parsed: Pick<MermaidParseResult, 'nodes' | 'subgraphs'>): Map<string, { id: string; title: string }> {
  const out = new Map<string, { id: string; title: string }>()
  const named = new Set(parsed.nodes.map(n => n.subgraph).filter(Boolean))
  parsed.subgraphs.forEach((sg, i) => {
    if (!named.has(sg.title) || sg.nodeIds.length === parsed.nodes.length) return
    for (const id of sg.nodeIds) if (!out.has(id)) out.set(id, { id: `box:${i}`, title: sg.title })
  })
  return out
}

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
    const r = Math.min(6, inLen / 2, outLen / 2)
    d += `L${(x - ((x - prev[0]) / inLen) * r).toFixed(1)} ${(y - ((y - prev[1]) / inLen) * r).toFixed(1)}`
    d += `Q${x.toFixed(1)} ${y.toFixed(1)} ${(x + ((next[0] - x) / outLen) * r).toFixed(1)} ${(y + ((next[1] - y) / outLen) * r).toFixed(1)}`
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
  const titles = boxTitles(parsed)
  const boxOf = new Map(nodes.map(n => [n.groupId, titles.get(n.id)?.id ?? `free:${n.groupId}`]))

  // 1. A memory that only trades data with one block belongs to that block.
  const hostOf = new Map<string, string>()
  for (const { groupId: id } of nodes) {
    const own = data.filter(e => e.fromGroupId === id || e.toGroupId === id)
    const others = new Set(own.map(e => (e.fromGroupId === id ? e.toGroupId : e.fromGroupId)))
    const [host] = others
    const bothWays = own.some(e => e.bidirectional) || (own.some(e => e.fromGroupId === id) && own.some(e => e.toGroupId === id))
    if (others.size !== 1 || !bothWays || hostOf.has(host) || boxOf.get(host) !== boxOf.get(id)) continue
    if (![...hostOf.values()].includes(id)) hostOf.set(id, host)
  }
  const isServed = (e: DataFlowEdge) => hostOf.get(e.fromGroupId) === e.toGroupId || hostOf.get(e.toGroupId) === e.fromGroupId
  const routed = data.filter(e => !isServed(e))

  // 2. Direction of every arrow on the page: forward, or back around the blocks in between.
  const unitIds = nodes.map(n => n.groupId).filter(id => !hostOf.has(id))
  const directed = routed.filter(e => !e.bidirectional).map(e => [e.fromGroupId, e.toGroupId] as const)
  const back = backPairs(unitIds, directed)
  const boxIds = [...new Set(unitIds.map(id => boxOf.get(id)!))]
  const acrossBoxes = (p: readonly [string, string]) => [boxOf.get(p[0])!, boxOf.get(p[1])!] as const
  const backBoxes = backPairs(boxIds, directed.filter(([a, b]) => !back.has(`${a}>${b}`)).map(acrossBoxes).filter(([a, b]) => a !== b))
  const isBack = ([a, b]: readonly [string, string]) => back.has(`${a}>${b}`) || backBoxes.has(acrossBoxes([a, b]).join('>'))
  const forward = directed.filter(p => !isBack(p)).map(p => [...p] as [string, string])
  const graph: Graph = { out: new Map() }
  const boxGraph: Graph = { out: new Map() }
  const connect = ([a, b]: readonly [string, string]) => {
    graph.out.set(a, (graph.out.get(a) || new Set()).add(b))
    const [ba, bb] = acrossBoxes([a, b])
    if (ba !== bb) boxGraph.out.set(ba, (boxGraph.out.get(ba) || new Set()).add(bb))
  }
  forward.forEach(connect)
  /** Ends of an arrow in drawing order, and whether it was turned around (only two-way arrows can be). */
  const endsOf = new Map<string, { a: string; b: string; flipped: boolean; back: boolean }>()
  for (const e of routed) {
    let [a, b] = [e.fromGroupId, e.toGroupId]
    let flipped = false
    if (e.bidirectional) {
      const [ba, bb] = acrossBoxes([a, b])
      if (ba === bb ? reaches(graph, b, a) : reaches(boxGraph, bb, ba)) [a, b, flipped] = [b, a, true]
      forward.push([a, b])
      connect([a, b])
    }
    endsOf.set(e.id, { a, b, flipped, back: !e.bidirectional && isBack([a, b]) })
  }

  // 3. Columns: first inside each subgraph, then for the subgraphs as wholes.
  const servedBy = (id: string) => nodes.map(n => n.groupId).filter(s => hostOf.get(s) === id)
  const boxes = new Map<string, Box>()
  for (const id of boxIds) {
    const members = unitIds.filter(u => boxOf.get(u) === id)
    const inside = forward.filter(([a, b]) => members.includes(a) && members.includes(b))
    const col = columnsOf(members, inside, () => 1)
    for (const u of members) {
      if (routed.some(e => e.fromGroupId === u || e.toGroupId === u)) continue
      const peer = control.map(e => (e.fromGroupId === u ? e.toGroupId : e.toGroupId === u ? e.fromGroupId : '')).find(p => p && p !== u && members.includes(p))
      if (peer) col.set(u, col.get(peer)!)
    }
    const min = Math.min(...col.values())
    const units = members.map((u): Unit => {
      const served = servedBy(u)
      return { id: u, served, box: id, col: col.get(u)! - min, h: NODE_H + served.length * (NODE_H + SIDE_GAP) }
    })
    boxes.set(id, {
      id, units, h: 0, c0: 0,
      title: id.startsWith('box:') ? [...titles.values()].find(t => t.id === id)!.title : null,
      c1: Math.max(...units.map(u => u.col)),
    })
  }
  const boxPairs = forward.map(acrossBoxes).filter(([a, b]) => a !== b)
  const start = columnsOf(boxIds, boxPairs, id => boxes.get(id)!.c1 + 1)
  for (const id of boxIds) {
    if (boxPairs.some(p => p.includes(id))) continue
    const peer = control.map(e => acrossBoxes([e.fromGroupId, e.toGroupId])).find(p => p[0] !== p[1] && p.includes(id))?.find(b => b !== id)
    if (peer) start.set(id, start.get(peer)!)
  }
  const minStart = Math.min(...start.values())
  const unitOf = new Map<string, Unit>()
  for (const box of boxes.values()) {
    box.c0 = start.get(box.id)! - minStart
    box.c1 += box.c0
    for (const u of box.units) {
      u.col += box.c0
      unitOf.set(u.id, u)
    }
  }

  // 4. Stretches of every arrow: out of its subgraph, past the ones in between, and into the target's.
  const lanes = new Map<string, { box: string | null; r0: number; r1: number }>()
  const lane = (id: string, box: string | null, r0: number, r1: number) => {
    const l = lanes.get(id)
    if (l) { l.r0 = Math.min(l.r0, r0); l.r1 = Math.max(l.r1, r1) } else lanes.set(id, { box, r0, r1 })
    return id
  }
  const routes = routed.map(edge => {
    const ends = endsOf.get(edge.id)!
    const [ua, ub] = [unitOf.get(ends.a)!, unitOf.get(ends.b)!]
    const [ba, bb] = [boxes.get(ua.box)!, boxes.get(ub.box)!]
    const runs: { id: string; ch: number }[] = [{ id: ua.id, ch: ua.col }]
    if (ba === bb) {
      if (ends.back || ub.col <= ua.col) runs.push({ id: lane(`back:${ua.id}`, ba.id, ub.col, ua.col), ch: ub.col - 1 })
      else if (ub.col - ua.col > 1) runs.push({ id: lane(`on:${ua.id}`, ba.id, ua.col + 1, ub.col - 1), ch: ub.col - 1 })
    } else {
      if (ua.col < ba.c1) runs.push({ id: lane(`on:${ua.id}`, ba.id, ua.col + 1, ba.c1), ch: ba.c1 })
      if (ends.back || bb.c0 <= ba.c1) runs.push({ id: lane(`return:${ua.id}`, null, bb.c0, ba.c1), ch: bb.c0 - 1 })
      else if (bb.c0 - ba.c1 > 1) runs.push({ id: lane(`past:${ua.id}`, null, ba.c1 + 1, bb.c0 - 1), ch: bb.c0 - 1 })
      if (ub.col > bb.c0) runs.push({ id: lane(`in:${bb.id}:${ua.id}`, bb.id, bb.c0, ub.col - 1), ch: ub.col - 1 })
    }
    return { edge, ends, runs, target: ub.id, w: edge.style === 'thick' ? 2 : 1 }
  })

  // 5. Heights: inside each subgraph, then for subgraphs, free blocks and passing arrows together. The second round
  // knows where the arrows enter each block and where they come from.
  const top = new Map<string, number>()
  const boxTop = new Map<string, number>()
  const port = new Map<string, number>()
  const headOf = (b: Box) => (b.title ? BOX_HEAD : 0)
  const padOf = (b: Box) => (b.title ? BOX_PAD : 0)
  const absY = (id: string): number => {
    const u = unitOf.get(id)
    const boxId = u ? u.box : lanes.get(id)!.box
    const base = boxId ? boxTop.get(boxId)! : 0
    return base + top.get(id)! + (u ? NODE_H / 2 : 0)
  }
  const portKey = (r: { target: string; runs: { id: string }[] }) => `${r.target}<${r.runs.at(-1)!.id}`
  const portOff = (r: (typeof routes)[number]) => port.get(portKey(r)) ?? 0

  for (let round = 0; round < 3; round++) {
    for (const box of boxes.values()) {
      const ids = [...box.units.map(u => u.id), ...[...lanes].filter(([, l]) => l.box === box.id).map(([id]) => id)]
      const at = new Map(ids.map((id, i) => [id, i]))
      const items = ids.map((id): Item => {
        const u = unitOf.get(id)
        return u ? { r0: u.col, r1: u.col, h: u.h, gap: 14 } : { ...lanes.get(id)!, h: 0, gap: 10 }
      })
      const links: Link[] = []
      const mid = (id: string) => (unitOf.has(id) ? NODE_H / 2 : 0)
      const seen = new Set<string>()
      for (const r of routes) {
        const stops = [...r.runs.map(run => ({ ...run, off: mid(run.id) })), { id: r.target, ch: 0, off: NODE_H / 2 + portOff(r) }]
        for (let i = 0; i + 1 < stops.length; i++) {
          const [p, q] = [stops[i], stops[i + 1]]
          const [a, b] = [at.get(p.id), at.get(q.id)]
          const key = `${p.id}>${q.id}`
          if (seen.has(key)) continue
          seen.add(key)
          if (a !== undefined && b !== undefined) links.push({ a, ao: p.off, b, bo: q.off, ch: p.ch, w: r.w })
          else if (round > 0 && box.title && (a !== undefined || b !== undefined)) {
            // The far end is outside: a fixed point at the height it has now.
            const outside = a === undefined ? p : q
            const y = absY(outside.id) + (outside.id === r.target ? portOff(r) : 0) - boxTop.get(box.id)!
            items.push({ r0: -1000 - items.length, r1: -1000 - items.length, h: 0, gap: 0 })
            const fixed = items.length - 1
            ids.push(`fixed:${y}`)
            if (a === undefined) links.push({ a: fixed, ao: 0, b: b!, bo: q.off, ch: p.ch, w: r.w * 0.5 })
            else links.push({ a, ao: p.off, b: fixed, bo: 0, ch: p.ch, w: r.w * 0.5 })
          }
        }
      }
      // Fixed points become one tall ruler that everything outside is measured on.
      const rulers = ids.map((id, i) => ({ id, i })).filter(({ id }) => id.startsWith('fixed:'))
      if (rulers.length) {
        const first = rulers[0].i
        const ys = rulers.map(({ id }) => Number(id.slice(6)))
        const base = Math.min(...ys)
        const offBy = new Map(rulers.map(({ i }, k) => [i, ys[k] - base]))
        for (const l of links) {
          if (offBy.has(l.a)) { l.ao = offBy.get(l.a)!; l.a = first }
          if (offBy.has(l.b)) { l.bo = offBy.get(l.b)!; l.b = first }
        }
        items.length = first + 1
        ids.length = first + 1
      }
      const ys = arrange(items, links)
      const real = ids.map((id, i) => ({ id, y: ys[i], h: items[i].h })).filter(({ id }) => !id.startsWith('fixed:'))
      const lo = Math.min(...real.map(r => r.y))
      const head = headOf(box) + padOf(box)
      for (const r of real) top.set(r.id, r.y - lo + head)
      box.h = Math.max(...real.map(r => r.y - lo + r.h)) + head + padOf(box)
    }

    const outer = [...boxIds, ...[...lanes].filter(([, l]) => l.box === null).map(([id]) => id)]
    const at = new Map(outer.map((id, i) => [id, i]))
    const items = outer.map((id): Item => {
      const b = boxes.get(id)
      return b ? { r0: b.c0, r1: b.c1, h: b.h, gap: 16 } : { ...lanes.get(id)!, h: 0, gap: 12 }
    })
    const place = (id: string): { i: number; off: number } => {
      const u = unitOf.get(id)
      const l = lanes.get(id)
      const boxId = u ? u.box : l!.box
      return boxId ? { i: at.get(boxId)!, off: top.get(id)! + (u ? NODE_H / 2 : 0) } : { i: at.get(id)!, off: 0 }
    }
    const links: Link[] = []
    const seen = new Set<string>()
    for (const r of routes) {
      const stops = [...r.runs.map(run => ({ ...run, extra: 0 })), { id: r.target, ch: 0, extra: portOff(r) }]
      for (let i = 0; i + 1 < stops.length; i++) {
        const [a, b] = [place(stops[i].id), place(stops[i + 1].id)]
        const key = `${stops[i].id}>${stops[i + 1].id}`
        if (a.i === b.i || seen.has(key)) continue
        seen.add(key)
        links.push({ a: a.i, ao: a.off, b: b.i, bo: b.off + stops[i + 1].extra, ch: stops[i].ch, w: r.w })
      }
    }
    const ys = arrange(items, links)
    outer.forEach((id, i) => (boxes.has(id) ? boxTop : top).set(id, ys[i]))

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
  const isReverse = (id: string) => id.startsWith('back:') || id.startsWith('return:')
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
  const cols = Math.max(...[...boxes.values()].map(b => b.c1)) + 1
  const colW = Array.from({ length: cols }, (_, c) => Math.min(NODE_MAX_W, Math.max(NODE_MIN_W, ...nodes
    .filter(n => unitOf.get(hostOf.get(n.groupId) ?? n.groupId)!.col === c)
    .map(n => textWidth(n.label) + 33))))
  const colX: number[] = []
  const trackX = new Map<number, number>()
  let x = MARGIN
  for (let c = 0; c <= cols; c++) {
    const ch = c - 1
    const list = [...boxes.values()].filter(b => b.title)
    const tracks = trackCount.get(ch) || 0
    if (c > 0 || tracks) x += list.some(b => b.c1 === ch) ? BOX_PAD + 7 : 8
    trackX.set(ch, x)
    x += tracks * TRACK
    const texts = paths.filter(p => unitOf.get(p.target)!.col === c).map(p => shortText(p.edge)).filter(Boolean)
    if (c < cols) {
      if (texts.length) x += Math.max(...texts.map(t => textWidth(t, 10))) + 5
      x += (list.some(b => b.c0 === c) ? BOX_PAD : 0) + (c > 0 || tracks ? 9 : 0)
      colX.push(x)
      x += colW[c]
    }
  }

  const nodeBoxes: FlowchartNodeBox[] = []
  const boxAt = new Map<string, FlowchartNodeBox>()
  for (const u of unitOf.values()) {
    [u.id, ...u.served].forEach((id, i) => {
      const n = byId.get(id)!
      const nb = { groupId: id, label: fitText(n.label, colW[u.col] - 32), kind: n.kind, x: colX[u.col], y: absY(u.id) - NODE_H / 2 + i * (NODE_H + SIDE_GAP), w: colW[u.col], h: NODE_H }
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
    const framed = boxes.get(unitOf.get(p.target)!.box)!.title && unitOf.get(p.target)!.col === boxes.get(unitOf.get(p.target)!.box)!.c0
    return {
      edge: p.edge,
      d: roundedPath(p.ends.flipped ? pts.reverse() : pts),
      text,
      textX: to.x - 10 - (framed ? BOX_PAD : 0) - textWidth(text, 10) / 2,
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

  const groups = [...boxes.values()].filter(b => b.title).map((b): FlowchartGroupBox => {
    const gx = colX[b.c0] - BOX_PAD
    return { title: b.title!, x: gx, y: boxTop.get(b.id)!, w: colX[b.c1] + colW[b.c1] + BOX_PAD - gx, h: b.h }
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
