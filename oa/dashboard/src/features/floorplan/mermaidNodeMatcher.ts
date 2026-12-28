/**
 * Finds the placed blocks that the nodes of a design team's diagram stand for.
 *
 * A match is `sure` only when the written name is the block's own name: its full path, its path without the upper
 * levels, or its path below extra upper levels (a chip-level path in a sub-block floorplan). `u_a.u_b` and `u_a/u_b`,
 * and `gen[0].u_x` and `gen_0__u_x`, are the same name; `u_ram` without a number, or `u_ram[3:0]`, is the whole bank
 * `u_ram_0`, `u_ram_1`, ... Everything else is a guess that the user still confirms.
 */
import { compileSearchPattern, scoreMatch } from './checklistReuse'
import type { CellNamePackStore } from './cellNamePack'
import type { CellPackStore, CellTreeNode } from './cellPack'
import type { EffectiveMacroBox, FloorplanScene, PinMarker } from './floorplanApi'
import type { MermaidParsedNode } from './mermaidDataPath'

/** Resolve one or more comma-separated `pin:` patterns against `scene.pins`; `[7:0]` stands for every bit. */
export function resolvePinPattern(
  rawPathOrPattern: string,
  pins: readonly PinMarker[] | undefined,
): PinMarker[] {
  if (!pins || pins.length === 0) return []
  const stripped = rawPathOrPattern.replace(/^\s*pin:/i, '').replace(/\[\d+\s*:\s*\d+\]/g, '[*]').trim()
  if (!stripped) return []
  const parts = stripped.split(/[,;]+/).map(s => s.trim()).filter(Boolean)
  if (parts.length === 0) return []
  const compiled = parts
    .map(p => compileSearchPattern(p))
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
  if (compiled.length === 0) return []
  const hits: PinMarker[] = []
  const seen = new Set<string>()
  for (const pin of pins) {
    if (seen.has(pin.name)) continue
    for (const pat of compiled) {
      if (scoreMatch(pin.name, pin.name, pat) !== null) {
        seen.add(pin.name)
        hits.push(pin)
        break
      }
    }
  }
  return hits
}

export interface ResolveMermaidContext {
  scene: FloorplanScene | null
  cellPackStore?: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  macros: readonly EffectiveMacroBox[]
}

export interface BlockRef {
  kind: 'module' | 'macro' | 'pin'
  /** Instance path, or `pin:<pattern>`. */
  path: string
  /** Wildcard that finds the block again in another version of the design; absent for a guess. */
  pattern?: string
}

export interface NodeMatch {
  blocks: BlockRef[]
  sure: boolean
  /** Label of the node that already stands for the block this one names. */
  takenBy?: string
}

type Lookup = 'named' | 'glob' | 'same' | 'contains'

const MAX_BLOCKS = { module: 32, macro: 64 } as const
/** A guess that spreads over more blocks than this helps nobody. */
const MAX_GUESS = { module: 8, macro: 32 } as const
const MAX_CACHED_LOOKUPS = 500
/** Saved views keep 160 characters of a pattern; the end of a path is what identifies the block. */
const MAX_PATTERN_LEN = 150

/** Words for a kind of block; finding one inside an instance name proves nothing. */
const GENERIC_WORDS = new Set([
  'mem', 'memory', 'sram', 'ram', 'macro', 'buf', 'buffer', 'fifo', 'reg', 'mux', 'arb', 'arbiter', 'core', 'top', 'sub', 'block',
  'module', 'unit', 'inst', 'ctrl', 'control', 'data', 'path', 'logic', 'input', 'output', 'port', 'out', 'read', 'write', 'stage', 'bank',
])

const hasWord = (s: string) => /[a-z]{3}/i.test(s)
const canon = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
/** Name without its `u_`-style prefix and separators, so that "DMA Read" and `u_dma_read` agree. */
const tight = (s: string) => canon(s).replace(/^(?:u|i|inst|blk|sub|mod)_+/, '').replace(/_/g, '')

/** Hierarchy levels of a written name; a dot between digits belongs to a number. */
export function splitHierPath(name: string): string[] {
  return name.replace(/\\/g, '').split(/\/|(?<!\d)\.|\.(?!\d)/).filter(Boolean)
}

/** Whether the levels below some upper level spell `key`. */
const endsWith = (levels: readonly string[], key: string) =>
  levels.some((_, i) => i > 0 && canon(levels.slice(i).join('_')) === key)

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

/** Drops blocks that lie inside another block of the list. */
function outermost(paths: readonly string[], sep: string): string[] {
  const all = new Set(paths)
  return paths.filter(p => {
    for (let i = p.lastIndexOf(sep); i > 0; i = p.lastIndexOf(sep, i - 1)) if (all.has(p.slice(0, i))) return false
    return true
  })
}

class NameIndex {
  private readonly byLeaf = new Map<string, string[]>()
  /** By leaf name without its trailing number. */
  private readonly byBank = new Map<string, string[]>()
  private readonly byTight = new Map<string, string[]>()
  private readonly cache = new Map<string, string[]>()

  constructor(private readonly paths: readonly string[], private readonly sep: string) {
    for (const p of paths) {
      const leaf = p.slice(p.lastIndexOf(sep) + 1)
      const name = canon(leaf)
      push(this.byLeaf, name, p)
      if (/_\d+$/.test(name)) push(this.byBank, name.replace(/_\d+$/, ''), p)
      push(this.byTight, tight(leaf), p)
    }
  }

  /** `outside` collects the chip-level paths above this floorplan, learned from names that matched below them. */
  find(how: Lookup, name: string, outside: Set<string>): string[] {
    if (how === 'named') return this.named(name, outside)
    const key = `${how}:${name}`
    let hits = this.cache.get(key)
    if (!hits) {
      hits = this[how](name)
      if (this.cache.size >= MAX_CACHED_LOOKUPS) this.cache.clear()
      this.cache.set(key, hits)
    }
    return hits
  }

  private named(name: string, outside: Set<string>): string[] {
    const levels = splitHierPath(name.replace(/\[\d+:\d+\]/g, ''))
    const single = this.below(this.byLeaf, levels, outside)
    return single.length ? single : this.below(this.byBank, levels, outside)
  }

  /** Blocks with this leaf name whose upper levels agree with the written ones; the closest reading wins. */
  private below(byLeaf: ReadonlyMap<string, string[]>, levels: readonly string[], outside: Set<string>): string[] {
    const exact: string[] = []
    const below: string[] = []
    const above: string[] = []
    // A generate block may be a level of its own or part of the instance name, so the leaf can span several levels.
    for (let k = 1; k <= Math.min(3, levels.length); k++) {
      const upper = levels.slice(0, -k)
      const upperKey = canon(upper.join('_'))
      for (const path of byLeaf.get(canon(levels.slice(-k).join('_'))) || []) {
        const parents = path.split(this.sep).slice(0, -1)
        const parentKey = canon(parents.join('_'))
        if (parentKey === upperKey) exact.push(path)
        else if (!upperKey || endsWith(parents, upperKey)) below.push(path)
        else if (parentKey ? endsWith(upper, parentKey) : outside.has(upperKey)) {
          above.push(path)
          if (parentKey) outside.add(upperKey.slice(0, -parentKey.length - 1))
        }
      }
    }
    return [exact, below, above].find(hits => hits.length) || []
  }

  private glob(pattern: string): string[] {
    for (const text of new Set([pattern, splitHierPath(pattern).join(this.sep)])) {
      const compiled = compileSearchPattern(text)
      if (!compiled) continue
      const hits: { path: string; score: number }[] = []
      for (const path of this.paths) {
        const score = scoreMatch(path, path.slice(path.lastIndexOf(this.sep) + 1), compiled)
        if (score !== null) hits.push({ path, score })
      }
      if (hits.length) {
        return hits.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path)).map(h => h.path)
      }
    }
    return []
  }

  /** Same leaf name up to prefix and spelling, preferring blocks that share the most upper levels. */
  private same(name: string): string[] {
    const levels = splitHierPath(name).map(tight)
    const leaf = levels.pop() || ''
    const hits = leaf.length >= 2 ? this.byTight.get(leaf) || [] : []
    if (hits.length < 2 || !levels.length) return hits
    const shared = hits.map(path => {
      const parents = path.split(this.sep).slice(0, -1).map(tight)
      let n = 0
      while (n < levels.length && n < parents.length && levels.at(-1 - n) === parents.at(-1 - n)) n++
      return n
    })
    const most = Math.max(...shared)
    return most ? hits.filter((_, i) => shared[i] === most) : []
  }

  /** The one family of instances (`u_ibuf_0`, `u_ibuf_1`, ...) whose name contains this one. */
  private contains(name: string): string[] {
    const key = tight(splitHierPath(name).at(-1) || '')
    if (!hasWord(key) || GENERIC_WORDS.has(key)) return []
    const families = new Map<string, string[]>()
    for (const [leaf, paths] of this.byTight) {
      if (leaf.includes(key)) for (const p of paths) push(families, leaf.replace(/\d+/g, ''), p)
    }
    const ranked = Array.from(families.keys()).sort((a, b) => a.length - b.length)
    const clear = ranked.length === 1 || (ranked.length > 1 && ranked[0].length < ranked[1].length && key.length * 2 >= ranked[0].length)
    return clear ? families.get(ranked[0])! : []
  }
}

/** Hierarchy of the placed std cells: the coarse cell tree plus, when loaded, every deeper level. */
function modulePaths(ctx: ResolveMermaidContext): string[] {
  const paths = new Set<string>()
  const walk = (nodes: readonly CellTreeNode[]) => {
    for (const t of nodes) {
      paths.add(t.node.path)
      walk(t.children)
    }
  }
  if (ctx.cellPackStore) walk(ctx.cellPackStore.treeRoots)
  else for (const r of ctx.scene?.module_regions || []) paths.add(r.hier_path)
  const deep = ctx.cellNamePackStore?.hierTree
  if (deep) for (let id = 0; id < deep.nodeCount; id++) paths.add(deep.getPath(id))
  return Array.from(paths)
}

const moduleIndexes = new WeakMap<object, { deep: object | null; index: NameIndex }>()
const macroIndexes = new WeakMap<object, { own: NameIndex; wrappers: NameIndex }>()

function moduleIndexOf(ctx: ResolveMermaidContext, sep: string): NameIndex | null {
  const owner = ctx.cellPackStore || ctx.scene?.module_regions || ctx.cellNamePackStore
  if (!owner) return null
  const deep = ctx.cellNamePackStore?.hierTree || null
  const known = moduleIndexes.get(owner)
  if (known && known.deep === deep) return known.index
  const index = new NameIndex(modulePaths(ctx), sep)
  moduleIndexes.set(owner, { deep, index })
  return index
}

function macroIndexOf(macros: readonly EffectiveMacroBox[], sep: string) {
  let known = macroIndexes.get(macros)
  if (!known) {
    const wrappers = new Set<string>()
    for (const { inst_name: n } of macros) for (let i = n.indexOf(sep, 1); i > 0; i = n.indexOf(sep, i + 1)) wrappers.add(n.slice(0, i))
    known = { own: new NameIndex(macros.map(m => m.inst_name), sep), wrappers: new NameIndex(Array.from(wrappers), sep) }
    macroIndexes.set(macros, known)
  }
  return known
}

interface Pool {
  kind: BlockRef['kind']
  find(how: Lookup, name: string): string[]
}

function pinPool(pins: readonly PinMarker[]): Pool {
  return {
    kind: 'pin',
    find(how, name) {
      if (how === 'same') return []
      const pattern = how === 'contains' ? `*${name}*` : name
      const hits = resolvePinPattern(pattern, pins)
      if (how === 'contains' && (!hasWord(name) || GENERIC_WORDS.has(name.toLowerCase()) || hits.length > Math.max(20, pins.length * 0.6))) return []
      const stem = name.replace(/\[.*$/, '').toLowerCase()
      return hits.length && (how !== 'named' || hits.every(p => p.name.toLowerCase().startsWith(stem))) ? [`pin:${pattern}`] : []
    },
  }
}

export function matchDiagramNodes(nodes: readonly MermaidParsedNode[], ctx: ResolveMermaidContext): NodeMatch[] {
  const sep = ctx.cellPackStore?.index.hier_separator || '/'
  const pins = ctx.scene?.pins || []
  const moduleIndex = moduleIndexOf(ctx, sep)
  const macroIndex = macroIndexOf(ctx.macros, sep)
  const outside = new Set<string>()
  const sramNames = new Set(ctx.macros.filter(m => m.kind === 'sram').map(m => m.inst_name))

  const modules: Pool = {
    kind: 'module',
    find: (how, name) => outermost(moduleIndex?.find(how, name, outside) || [], sep),
  }
  const macros: Pool = {
    kind: 'macro',
    find(how, name) {
      const own = macroIndex.own.find(how, name, outside)
      if (own.length || how === 'glob') return own
      const wrappers = macroIndex.wrappers.find(how, name, outside)
      return wrappers.length ? ctx.macros.map(m => m.inst_name).filter(n => wrappers.some(w => n.startsWith(w + sep))) : []
    },
  }
  const srams: Pool = {
    kind: 'macro',
    find(how, name) {
      const hits = macros.find(how, name)
      const only = hits.filter(n => sramNames.has(n))
      return only.length ? only : hits
    },
  }
  const ports = pinPool(pins)
  const explicitPorts: Pool = { kind: 'pin', find: (_, name) => (resolvePinPattern(name, pins).length ? [`pin:${name}`] : []) }
  const byPrefix: Record<string, Pool[]> = { pin: [explicitPorts], sram: [srams], macro: [macros], inst: [modules], mod: [modules] }
  const byShape = { pin: [ports, modules, macros], sram: [srams, modules, ports], module: [modules, macros, ports], mux: [modules, macros, ports] }

  const read = (pattern: string, node: MermaidParsedNode) => {
    const m = /^(pin|sram|macro|inst|mod):\s*(.*)$/i.exec(pattern)
    const name = m ? m[2] : pattern
    return { name, glob: /[*?]/.test(name), pools: m ? byPrefix[m[1].toLowerCase()] : byShape[node.kind] }
  }
  const names = nodes.map(n => n.patterns.map(p => read(p, n)))

  const out: NodeMatch[] = nodes.map(() => ({ blocks: [], sure: false }))
  const owner = new Map<string, number>()
  const claim = (i: number, kind: BlockRef['kind'], paths: readonly string[], patternOf?: (path: string) => string) => {
    for (const path of paths) {
      const key = `${kind}:${path}`
      const by = owner.get(key)
      if (by === undefined) {
        owner.set(key, i)
        out[i].blocks.push({ kind, path, ...(patternOf ? { pattern: patternOf(path) } : {}) })
      } else if (by !== i) {
        out[i].takenBy = nodes[by].label
      }
    }
  }

  // Longer names teach which upper levels lie outside this floorplan, so all are read once before any is claimed.
  for (const list of names) for (const n of list) if (!n.glob) n.pools.forEach(p => p.find('named', n.name))
  for (const how of ['named', 'glob'] as const) {
    names.forEach((list, i) => {
      for (const n of list) {
        if (n.glob !== (how === 'glob')) continue
        for (const pool of n.pools) {
          const hits = pool.find(how, n.name)
          if (!hits.length) continue
          claim(i, pool.kind, pool.kind === 'pin' ? hits : hits.slice(0, MAX_BLOCKS[pool.kind]), p => (n.glob ? n.name : `*${p.slice(-MAX_PATTERN_LEN)}`))
          break
        }
      }
      out[i].sure = out[i].blocks.length > 0
    })
  }

  nodes.forEach((node, i) => {
    if (out[i].blocks.length || out[i].takenBy) return
    const hints = [...names[i].map(n => n.name.replace(/[*?]+|\[\d+:\d+\]/g, '')), ...(node.mapped ? [] : [node.label, ...(hasWord(node.id) ? [node.id] : [])])].filter(Boolean)
    for (const how of ['same', 'contains'] as const) {
      for (const hint of hints) {
        for (const pool of byShape[node.kind]) {
          if (pool.kind === 'pin' && node.kind !== 'pin') continue
          const hits = pool.find(how, hint)
          const free = hits.filter(p => !owner.has(`${pool.kind}:${p}`))
          if (!free.length || (pool.kind !== 'pin' && free.length > MAX_GUESS[pool.kind])) continue
          claim(i, pool.kind, free)
          return
        }
      }
    }
  })
  for (const m of out) if (m.blocks.length) delete m.takenBy
  return out
}
