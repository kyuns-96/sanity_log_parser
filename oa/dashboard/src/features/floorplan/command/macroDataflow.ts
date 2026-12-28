/**
 * Turns the netlist dataflow of macros into (1) macro groups and weighted links for placement and
 * (2) an editable Mermaid Data-path diagram, and reads such a diagram back as placement input.
 * Std-cell locations are never used.
 */
import { orientedSize, type EffectiveMacroBox, type FloorplanScene, type MacroDataflowResponse } from '../floorplanApi'
import { compileSearchPattern, scoreMatch } from '../checklistReuse'
import { MERMAID_MAX_SOURCE_LEN, resolvePinPattern, type MermaidResolveResult } from '../mermaidDataPath'
import { clusterKeyOf } from './macroPlacementSolver'

/** Pull of a logic module on the macros it feeds or reads, relative to a direct macro link. */
const MODULE_PULL = 0.25
/** Pull that keeps macros of one address bus / one module together, relative to their mean link weight. */
const BUS_PULL = 0.5
const CLUSTER_PULL = 0.15
const SIGNATURE_COS = 0.5
const MAX_DIAGRAM_GROUPS = 48
const MAX_DIAGRAM_EDGES = 100
const STYLE_BITS = { thick: 64, normal: 32, dashed: 8 } as const

export interface FlowGroup {
  label: string
  /** Same footprint, natural name order (bit order for sliced memories). */
  members: EffectiveMacroBox[]
}

/** Ends are `m:<macro>`, `p:<port bus>` (fixed point) or any other key (free point, settles between its links). */
export interface FlowLink {
  a: string
  b: string
  w: number
  /** Flop stages on the way; each one lets the link span a further cycle. */
  stages: number
  /** False for grouping aids, which are not real wires and stay out of the reported distance. */
  wire: boolean
}

export interface PlacementFlow {
  groups: FlowGroup[]
  links: FlowLink[]
  points: Map<string, [number, number]>
  /** Port buses that carry data but have no location yet. */
  unplacedPorts: number
  /** Diagram nodes left out because the user has not confirmed which block they are. */
  guessedNodes: number
}

const byName = (a: EffectiveMacroBox, b: EffectiveMacroBox) =>
  a.inst_name.localeCompare(b.inst_name, 'en', { numeric: true })

const footprint = (m: EffectiveMacroBox) => {
  const [w, h] = orientedSize(m.width, m.height, m.orient)
  return `${w.toFixed(3)}x${h.toFixed(3)}`
}

function groupBy<T>(items: readonly T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const it of items) {
    const k = key(it)
    const list = out.get(k)
    if (list) list.push(it)
    else out.set(k, [it])
  }
  return out
}

function commonPrefix(names: readonly string[]): string {
  let p = names[0] || ''
  for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1)
  return p
}

function groupLabel(members: readonly EffectiveMacroBox[]): string {
  const names = members.map(m => m.inst_name)
  const stem = names.length === 1 ? names[0] : commonPrefix(names).replace(/[^A-Za-z0-9]+$/, '')
  return stem.split('/').filter(Boolean).slice(-2).join('/') || members[0].master
}

interface RawGroup { bus: boolean; members: EffectiveMacroBox[] }

/** Address-bus groups first; the rest by BIST/hierarchy cluster, split where the connections differ. */
function rawGroups(flow: MacroDataflowResponse, macros: readonly EffectiveMacroBox[]): RawGroup[] {
  const sorted = [...macros].sort(byName)
  const busOf = new Map(flow.macros.map(m => [m.name, m.bus_group]))
  const out: RawGroup[] = []
  const rest: EffectiveMacroBox[] = []
  for (const [key, list] of groupBy(sorted, m => String(busOf.get(m.inst_name) ?? ''))) {
    if (key && list.length > 1) out.push({ bus: true, members: list })
    else rest.push(...list)
  }

  const homeOf = new Map<string, string>()
  out.forEach((g, i) => g.members.forEach(m => homeOf.set(m.inst_name, `bus${i}`)))
  rest.forEach(m => homeOf.set(m.inst_name, clusterKeyOf(m)))
  const signature = new Map<string, Map<string, number>>()
  const note = (macro: string, peer: string, w: number) => {
    const sig = signature.get(macro) || new Map<string, number>()
    sig.set(peer, (sig.get(peer) || 0) + w)
    signature.set(macro, sig)
  }
  for (const e of flow.edges) {
    if (!e.dst_port) note(e.dst, `<${e.src_port ? 'port:' : ''}${homeOf.get(e.src) ?? e.src}`, e.weight)
    if (!e.src_port) note(e.src, `>${e.dst_port ? 'port:' : ''}${homeOf.get(e.dst) ?? e.dst}`, e.weight)
  }
  for (const m of flow.macros) {
    for (const [mod, bits] of m.modules_in) note(m.name, `<mod:${mod}`, bits * MODULE_PULL)
    for (const [mod, bits] of m.modules_out) note(m.name, `>mod:${mod}`, bits * MODULE_PULL)
  }
  const cos = (a?: Map<string, number>, b?: Map<string, number>) => {
    if (!a || !b) return a === b ? 1 : 0
    let dot = 0
    let na = 0
    let nb = 0
    for (const [k, v] of a) {
      na += v * v
      dot += v * (b.get(k) || 0)
    }
    for (const v of b.values()) nb += v * v
    return dot / Math.sqrt(na * nb)
  }
  for (const list of groupBy(rest, m => `${clusterKeyOf(m)}|${footprint(m)}`).values()) {
    const parts: EffectiveMacroBox[][] = []
    for (const m of list) {
      const sig = signature.get(m.inst_name)
      const home = parts.find(p => cos(signature.get(p[0].inst_name), sig) >= SIGNATURE_COS)
      if (home) home.push(m)
      else parts.push([m])
    }
    parts.forEach(members => out.push({ bus: false, members }))
  }
  return out
}

function splitByFootprint(groups: readonly RawGroup[]): FlowGroup[] {
  return groups.flatMap(g => Array.from(groupBy(g.members, footprint).values(),
    members => ({ label: groupLabel(members), members })))
}

/** Adds the weak pull that keeps related groups near each other after they were split into blocks. */
function addGrouping(links: FlowLink[], groups: readonly RawGroup[]) {
  const load = new Map<string, number>()
  for (const l of links) for (const k of [l.a, l.b]) load.set(k, (load.get(k) || 0) + l.w)
  const pull = (key: string, members: readonly EffectiveMacroBox[], share: number) => {
    if (members.length < 2) return
    const mean = members.reduce((s, m) => s + (load.get(`m:${m.inst_name}`) || 0), 0) / members.length
    for (const m of members) links.push({ a: `m:${m.inst_name}`, b: key, w: Math.max(1, mean) * share, stages: 0, wire: false })
  }
  groups.forEach((g, i) => g.bus && pull(`bus:${i}`, g.members, BUS_PULL))
  for (const [key, list] of groupBy(groups.flatMap(g => g.members), clusterKeyOf)) pull(`cluster:${key}`, list, CLUSTER_PULL)
}

export function flowFromNetlist(
  flow: MacroDataflowResponse,
  movable: readonly EffectiveMacroBox[],
  direction: 'fanin' | 'fanout' | 'both',
): PlacementFlow {
  const moving = new Set(movable.map(m => m.inst_name))
  const links: FlowLink[] = []
  const points = new Map<string, [number, number]>()
  for (const p of flow.ports) if (p.x_um !== null && p.y_um !== null) points.set(`p:${p.name}`, [p.x_um, p.y_um])
  const lostPorts = new Set<string>()
  for (const e of flow.edges) {
    const wanted = (direction !== 'fanout' && !e.dst_port && moving.has(e.dst))
      || (direction !== 'fanin' && !e.src_port && moving.has(e.src))
    if (!wanted) continue
    const a = `${e.src_port ? 'p' : 'm'}:${e.src}`
    const b = `${e.dst_port ? 'p' : 'm'}:${e.dst}`
    const lost = [a, b].find(k => k.startsWith('p:') && !points.has(k))
    if (lost) lostPorts.add(lost)
    else links.push({ a, b, w: e.weight, stages: e.ff_stages, wire: true })
  }

  // Logic modules only stand in for the bits that no macro or port link accounts for.
  const explained = { in: new Map<string, number>(), out: new Map<string, number>() }
  for (const e of flow.edges) {
    if (!e.dst_port) explained.in.set(e.dst, (explained.in.get(e.dst) || 0) + e.bits)
    if (!e.src_port) explained.out.set(e.src, (explained.out.get(e.src) || 0) + e.bits)
  }
  const modules = new Map<string, Map<string, number>>()
  for (const m of flow.macros) {
    if (!moving.has(m.name)) continue
    const sides: [[string, number][], number][] = []
    if (direction !== 'fanout') sides.push([m.modules_in, 1 - (explained.in.get(m.name) || 0) / Math.max(1, m.data_in_pins)])
    if (direction !== 'fanin') sides.push([m.modules_out, 1 - (explained.out.get(m.name) || 0) / Math.max(1, m.data_out_pins)])
    for (const [list, open] of sides) {
      if (open < 0.05) continue
      for (const [mod, bits] of list) {
        const users = modules.get(mod) || new Map<string, number>()
        users.set(m.name, (users.get(m.name) || 0) + bits * open)
        modules.set(mod, users)
      }
    }
  }
  for (const [mod, users] of modules) {
    // A module talking to nearly everything (test, debug, top glue) says nothing about who belongs together.
    if (users.size < 2 || users.size > Math.max(8, movable.length * 0.6)) continue
    for (const [name, bits] of users) links.push({ a: `m:${name}`, b: `mod:${mod}`, w: bits * MODULE_PULL, stages: 0, wire: false })
  }

  const raw = rawGroups(flow, movable)
  addGrouping(links, raw)
  return { groups: splitByFootprint(raw), links, points, unplacedPorts: lostPorts.size, guessedNodes: 0 }
}

/** Shortest wildcard pattern list that selects exactly `members` among all macros. */
function macroPatterns(members: readonly EffectiveMacroBox[], all: readonly EffectiveMacroBox[]): string[] {
  const names = members.map(m => m.inst_name)
  const want = new Set(names)
  const exact = (patterns: string[]) => {
    const compiled = patterns.map(p => compileSearchPattern(p)!)
    let hits = 0
    for (const m of all) {
      const leaf = m.inst_name.split('/').pop() || m.inst_name
      if (!compiled.some(c => scoreMatch(m.inst_name, leaf, c) !== null)) continue
      if (!want.has(m.inst_name)) return false
      hits++
    }
    return hits === want.size
  }
  const prefix = commonPrefix(names)
  if (names.length > 1 && prefix.length > 2 && exact([`${prefix}*`])) return [`${prefix}*`]
  const masked = Array.from(new Set(names.map(n => n.replace(/\d(?=[^/]*$)/g, '?')))).map(n => (n.includes('?') ? n : `*${n}`))
  if (names.length > 1 && exact(masked)) return masked
  // A leading wildcard switches the matcher from substring to whole-name comparison.
  return names.map(n => `*${n}`)
}

export interface FlowDiagram {
  mermaid: string
  groupCount: number
  edgeCount: number
  hiddenGroups: number
}

/** Mermaid flowchart of memory groups, port buses and, where no macro/port link was found, logic modules. */
export function dataflowToMermaid(flow: MacroDataflowResponse, macros: readonly EffectiveMacroBox[]): FlowDiagram {
  const groups = rawGroups(flow, macros)
  const homeOf = new Map<string, number>()
  groups.forEach((g, i) => g.members.forEach(m => homeOf.set(m.inst_name, i)))
  interface Acc { from: string; to: string; bits: number; hopBits: number; weight: number }
  const acc = new Map<string, Acc>()
  const add = (from: string, to: string, bits: number, stages: number, weight: number) => {
    const key = `${from}>${to}`
    const e = acc.get(key) || { from, to, bits: 0, hopBits: 0, weight: 0 }
    e.bits += bits
    e.hopBits += bits * stages
    e.weight += weight
    acc.set(key, e)
  }
  for (const e of flow.edges) {
    const from = e.src_port ? `p:${e.src}` : homeOf.has(e.src) ? `g:${homeOf.get(e.src)}` : null
    const to = e.dst_port ? `p:${e.dst}` : homeOf.has(e.dst) ? `g:${homeOf.get(e.dst)}` : null
    if (from && to && from !== to) add(from, to, e.bits, e.ff_stages, e.weight)
  }
  // Links below 2% of the strongest one are mux/ECC leakage rather than a path worth drawing.
  const floor = Math.max(1, 0.02 * Math.max(0, ...Array.from(acc.values(), e => e.bits)))
  for (const [k, e] of acc) if (e.bits < floor) acc.delete(k)

  const infoOf = new Map(flow.macros.map(m => [m.name, m]))
  const strongest = (i: number, pick: 'modules_in' | 'modules_out') => {
    const sum = new Map<string, number>()
    for (const m of groups[i].members) {
      for (const [mod, bits] of infoOf.get(m.inst_name)?.[pick] || []) sum.set(mod, (sum.get(mod) || 0) + bits)
    }
    return Array.from(sum).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
  }
  const linked = Array.from(acc.values())
  groups.forEach((_, i) => {
    const src = linked.some(e => e.to === `g:${i}`) ? undefined : strongest(i, 'modules_in')
    const dst = linked.some(e => e.from === `g:${i}`) ? undefined : strongest(i, 'modules_out')
    if (src) add(`mod:${src[0]}`, `g:${i}`, src[1], 0, src[1] * MODULE_PULL)
    if (dst) add(`g:${i}`, `mod:${dst[0]}`, dst[1], 0, dst[1] * MODULE_PULL)
  })

  const load = groups.map((_, i) => Array.from(acc.values()).reduce((s, e) => (e.from === `g:${i}` || e.to === `g:${i}` ? s + e.weight : s), 0))
  const ranked = groups.map((_, i) => i).sort((a, b) => load[b] - load[a] || a - b)
  const portOf = new Map(flow.ports.map(p => [p.name, p]))

  const render = (keep: number): FlowDiagram => {
    const shown = new Set(ranked.slice(0, keep).map(i => `g:${i}`))
    const edges = Array.from(acc.values())
      .filter(e => [e.from, e.to].every(k => !k.startsWith('g:') || shown.has(k)) && [e.from, e.to].some(k => shown.has(k)))
      .sort((a, b) => b.weight - a.weight || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
      .slice(0, MAX_DIAGRAM_EDGES)
    const ids = new Map<string, string>()
    const lines = ['flowchart LR']
    const declare = (key: string) => {
      if (ids.has(key)) return
      const [kind, name] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]
      const id = `${kind === 'g' ? 'M' : kind === 'p' ? 'P' : 'L'}${ids.size + 1}`
      ids.set(key, id)
      if (kind === 'g') {
        const { members } = groups[Number(name)]
        const pats = macroPatterns(members, macros).map(p => `macro:${p}`).join(', ')
        lines.push(`  ${id}[("${groupLabel(members)}${members.length > 1 ? ` x${members.length}` : ''}<br/>${pats}")]`)
      } else if (kind === 'p') {
        const port = portOf.get(name)
        const sample = port?.sample || name
        const cut = sample.search(/[[<]/)
        const stem = cut > 0 ? sample.slice(0, cut) : sample.replace(/_?\d+$/, '')
        const pat = (port?.pins ?? 1) === 1 ? `*${sample}` : cut > 0 ? `${sample.slice(0, cut + 1)}*` : `${stem}*`
        lines.push(`  ${id}(["${stem}<br/>pin:${pat}"])`)
      } else {
        lines.push(`  ${id}["${name.split('/').slice(-2).join('/')}<br/>mod:*${name}"]`)
      }
    }
    // Declaration order drives colours and the reading order of the source text.
    for (const e of edges) if (e.from.startsWith('p:')) declare(e.from)
    ranked.slice(0, keep).sort((a, b) => a - b).forEach(i => declare(`g:${i}`))
    for (const e of edges) [e.from, e.to].forEach(declare)
    const top = edges[0]?.weight || 1
    for (const e of edges) {
      const arrow = e.weight >= top * 0.4 ? '==>' : e.weight >= top * 0.08 ? '-->' : '-.->'
      const stages = Math.round(e.hopBits / e.bits)
      lines.push(`  ${ids.get(e.from)} ${arrow}|${Math.max(1, Math.round(e.bits))}b${stages ? ` · FF ${stages}` : ''}| ${ids.get(e.to)}`)
    }
    return { mermaid: lines.join('\n'), groupCount: shown.size, edgeCount: edges.length, hiddenGroups: groups.length - shown.size }
  }
  let keep = Math.min(groups.length, MAX_DIAGRAM_GROUPS)
  let out = render(keep)
  while (out.mermaid.length > MERMAID_MAX_SOURCE_LEN && keep > 1) out = render(keep = Math.floor(keep * 0.7))
  return out
}

/** Placement input from the Data-path diagram on screen, so that manual edits of the flow take effect. */
export function flowFromDiagram(
  res: MermaidResolveResult,
  scene: FloorplanScene,
  allMacros: readonly EffectiveMacroBox[],
  movable: readonly EffectiveMacroBox[],
): PlacementFlow {
  const macroOf = new Map(allMacros.map(m => [m.inst_name, m]))
  const moving = new Set(movable.map(m => m.inst_name))
  const points = new Map<string, [number, number]>()
  const ends = new Map<string, string[]>()
  const raw: RawGroup[] = []
  const taken = new Set<string>()
  let unplacedPorts = 0
  for (const n of res.nodes) {
    // A wrong guess would move the wrong macros.
    if (n.confidence === 'guess') continue
    const members = n.layers.filter(l => l.isMacro).map(l => macroOf.get(l.path)).filter((m): m is EffectiveMacroBox => Boolean(m))
    const { groupId } = n.node
    if (members.length) {
      ends.set(groupId, members.map(m => `m:${m.inst_name}`))
      const own = members.filter(m => moving.has(m.inst_name) && !taken.has(m.inst_name)).sort(byName)
      own.forEach(m => taken.add(m.inst_name))
      if (own.length) raw.push({ bus: true, members: own })
      continue
    }
    const pin = n.layers.find(l => l.isPin)
    if (pin) {
      const hits = resolvePinPattern(pin.path, scene.pins).filter(p => p.x !== 0 || p.y !== 0)
      if (!hits.length) {
        unplacedPorts++
        continue
      }
      points.set(`p:${groupId}`, [
        hits.reduce((s, p) => s + p.x, 0) / hits.length, hits.reduce((s, p) => s + p.y, 0) / hits.length,
      ])
      ends.set(groupId, [`p:${groupId}`])
    } else {
      ends.set(groupId, [`mod:${groupId}`])
    }
  }
  const links: FlowLink[] = []
  res.flowEdges.forEach((e, i) => {
    const from = ends.get(e.fromGroupId)
    const to = ends.get(e.toGroupId)
    if (!from || !to) return
    const stages = Number(/FF\s*(\d)/i.exec(e.label || '')?.[1] ?? 0)
    const w = (e.bitWidth ?? STYLE_BITS[e.style]) / 2 ** stages
    // A single end is linked directly; two groups meet in a free point, which costs the same distance.
    const [hub, sides] = from.length === 1 ? [from[0], [to]] : to.length === 1 ? [to[0], [from]] : [`edge:${i}`, [from, to]]
    for (const side of sides) {
      for (const k of side) {
        links.push({ a: k, b: hub, w: w / side.length, stages, wire: !hub.startsWith('mod:') && !k.startsWith('mod:') })
      }
    }
  })
  const rest = movable.filter(m => !taken.has(m.inst_name)).sort(byName)
  for (const members of groupBy(rest, clusterKeyOf).values()) raw.push({ bus: false, members })
  addGrouping(links, raw)
  return { groups: splitByFootprint(raw), links, points, unplacedPorts, guessedNodes: res.guessedNodes.length }
}
