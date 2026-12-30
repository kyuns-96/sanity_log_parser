/**
 * Sub-block Mermaid Data-path parser, block resolver, and placement geometry analyzer
 * (distance & 2-hop backtracking/detour checks).
 *
 * Supports standard Mermaid `flowchart LR|TD|TB|RL|BT` and `graph ...` syntax:
 *  - Node shapes: `[Label]` module, `[(Label)]` SRAM / hard macro, `((Label))` / `([Label])` IO pin group, `{Label}` mux
 *  - Labels: any line may name the block (`u_sub.u_dma`, `u_sub/u_dma`, `*u_dma*`), optionally with a `pin:`, `sram:`,
 *    `macro:`, `inst:` or `mod:` prefix. Descriptions, sizes and units are ignored.
 *  - `%% @map NODE = name1, name2` replaces what the label says; `%% @link A B = 128` replaces every link between the
 *    two (0 removes them). `%%` and `//` start a comment.
 *  - Edge styles: `==>` (thick/critical), `-->` (normal), `-.->` (dashed/control), bidirectional `<-->`,
 *    labels (`-->|128b|`, `-- 128b -->`), chains (`A --> B ==> C`), `&` groups, and arrows to a whole `subgraph`.
 *  - Nested subgraphs, each one colour on the drawing, and `classDef` / `class` / `:::name` / `style` for the chart.
 */

import { MODULE_PALETTE, type ModuleLayer } from './moduleContours'
import { matchDiagramNodes, splitHierPath, type ResolveMermaidContext } from './mermaidNodeMatcher'
import { MermaidStyles, type MermaidStyle } from './mermaidStyle'
import i18n from '@/lib/i18n'

export { resolvePinPattern, type ResolveMermaidContext } from './mermaidNodeMatcher'

export type DataFlowEdgeStyle = 'thick' | 'normal' | 'dashed'
/** Which arrows are drawn: the main ones, every data arrow, or the dashed control arrows too. */
export type FlowView = 'key' | 'data' | 'all'
export const FLOW_VIEW_LABEL: Record<FlowView, string> = { get key() { return i18n.t('핵심') }, get data() { return i18n.t('데이터') }, get all() { return i18n.t('전체') } }
export const isFlowView = (v: unknown): v is FlowView => v === 'key' || v === 'data' || v === 'all'
/** How Mermaid data flow is stepped through on the canvas: current step only, cumulative trail, or full overview. */
export type FlowStepMode = 'step' | 'trail' | 'all'
export const FLOW_STEP_MODE_LABEL: Record<FlowStepMode, string> = { get step() { return i18n.t('단계') }, get trail() { return i18n.t('누적') }, get all() { return i18n.t('전체') } }
/** A diagram opens whole; stepping through it is the user's choice. */
export const DEFAULT_FLOW_STEP_MODE: FlowStepMode = 'all'
export const isFlowStepMode = (v: unknown): v is FlowStepMode => v === 'step' || v === 'trail' || v === 'all'
/** Granularity of each step: topological pipeline stage or single edge hop. */
export type FlowStepUnit = 'stage' | 'edge'
export const FLOW_STEP_UNIT_LABEL: Record<FlowStepUnit, string> = { get stage() { return i18n.t('스테이지') }, get edge() { return i18n.t('연결씩') } }
export const isFlowStepUnit = (v: unknown): v is FlowStepUnit => v === 'stage' || v === 'edge'
export type MermaidNodeKind = 'module' | 'sram' | 'pin' | 'mux'
export type MermaidDirection = 'LR' | 'RL' | 'TD' | 'TB' | 'BT'
/** `sure`: the diagram gives the block's own name; `guess`: a similar name that the user still confirms. */
export type MermaidMatchConfidence = 'sure' | 'guess' | 'unmapped'

export interface DataFlowEdge {
  id: string
  fromGroupId: string
  toGroupId: string
  label?: string
  style: DataFlowEdgeStyle
  bidirectional?: boolean
  bitWidth?: number | null
}

export interface MermaidParsedNode {
  id: string
  groupId: string
  label: string
  kind: MermaidNodeKind
  /** Block names written in the diagram. */
  patterns: string[]
  /** The names come from `%% @map`, so the label no longer matters. */
  mapped?: boolean
  /** Index of the innermost subgraph around it. */
  subgraph: number | null
  style?: MermaidStyle
  /** Drawn for context only (`class E1 ghost`), so having no block in the floorplan is not a mistake. */
  virtual?: boolean
  /** Only arrows mention it, while other nodes are declared: possibly a misspelt id. */
  undeclared?: boolean
}

export interface MermaidParsedEdge {
  fromId: string
  toId: string
  label: string
  style: DataFlowEdgeStyle
  bidirectional: boolean
  bitWidth: number | null
}

export interface MermaidSubgraphInfo {
  id: string
  title: string
  nodeIds: string[]
  /** Index of the subgraph around it. */
  parent: number | null
  style?: MermaidStyle
}

export interface MermaidParseResult {
  direction: MermaidDirection
  nodes: MermaidParsedNode[]
  edges: MermaidParsedEdge[]
  subgraphs: MermaidSubgraphInfo[]
  warnings: string[]
}

export interface ResolvedMermaidNode {
  node: MermaidParsedNode
  color: string
  confidence: MermaidMatchConfidence
  layers: ModuleLayer[]
  /** Unmapped because this other node already stands for the block. */
  takenBy?: string
}

export interface MermaidResolveResult {
  parsed: MermaidParseResult
  nodes: ResolvedMermaidNode[]
  moduleLayers: ModuleLayer[]
  flowEdges: DataFlowEdge[]
  mappedCount: number
  guessedNodes: ResolvedMermaidNode[]
  unmappedNodes: ResolvedMermaidNode[]
  /** Nodes without a block that the diagram itself marks as not being in the design. */
  virtualNodes: ResolvedMermaidNode[]
}

export interface DataFlowEdgeAnalysis {
  edge: DataFlowEdge
  fromName: string
  toName: string
  resolved: boolean
  manhattanUm: number | null
  euclideanUm: number | null
  weightedScore: number | null
  dxUm: number | null
  dyUm: number | null
}

export interface DataFlowDetourWarning {
  id: string
  fromGroupId: string
  viaGroupId: string
  toGroupId: string
  edgeIds: [string, string]
  fromName: string
  viaName: string
  toName: string
  totalManhattanUm: number
  directManhattanUm: number
  extraUm: number
  detourRatio: number
  turnAngleDeg: number
}

export interface DataFlowAnalysisSummary {
  totalEdges: number
  resolvedEdges: number
  totalManhattanUm: number
  criticalManhattanUm: number
  maxEdgeUm: number
  edges: DataFlowEdgeAnalysis[]
  detours: DataFlowDetourWarning[]
  detourEdgeIds: Set<string>
}

export interface DataFlowStep {
  /** 1-based step index. */
  index: number
  /** Compact Korean/symbol label summarizing this step (e.g. "① IN ⇒ ② DMA_RD"). */
  title: string
  kind: 'data' | 'feedback' | 'control'
  fromGroupIds: string[]
  toGroupIds: string[]
  nodeGroupIds: string[]
  edges: DataFlowEdge[]
  maxBitWidth: number | null
  totalManhattanUm: number | null
  hasDetour: boolean
}

export interface DataFlowStepPlan {
  unit: FlowStepUnit
  steps: DataFlowStep[]
  /** Stable 1-based topological order for every groupId in the diagram. */
  nodeOrderByGroupId: Map<string, number>
  /** Maps edge ID -> 1-based step index. */
  edgeStepIndex: Map<string, number>
  /** Maps groupId -> first 1-based step index where the node participates. */
  nodeFirstStepIndex: Map<string, number>
}

export const MERMAID_MAX_SOURCE_LEN = 24_000
export const MERMAID_MAX_NODES = 120
export const MERMAID_MAX_EDGES = 320
/** An arrow between subgraphs with more end nodes than this has no clear meaning. */
const MAX_SUBGRAPH_FANOUT = 4

/** Build deterministic ModuleLayer groupId from a Mermaid node ID. */
export function mermaidNodeGroupId(nodeId: string): string {
  const safe = nodeId.trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
  return `mmd_${safe || 'node'}`
}

/** Bus width in bits written on an arrow: `256b`, `4x128b`, `64B` (bytes), or bit ranges such as `data[127:0]`. */
export function parseEdgeBitWidth(label: string | undefined | null): number | null {
  if (!label) return null
  let bits = 0
  // Adjacent ranges are the dimensions of one bus; separate ones are buses side by side.
  for (const [bus] of label.matchAll(/(?:\[\s*\d+\s*:\s*\d+\s*\])+/g)) {
    bits += Array.from(bus.matchAll(/(\d+)\s*:\s*(\d+)/g)).reduce((w, [, msb, lsb]) => w * (Math.abs(+msb - +lsb) + 1), 1)
  }
  if (!bits) {
    const m = /(?:^|[^\w.])(?:(\d{1,4})\s*[x×*]\s*)?(\d{1,5})\s*-?\s*(bits?|bytes?|b)(?:\s*[x×*]\s*(\d{1,4}))?(?!\w)/i.exec(label)
    if (m) bits = +(m[1] || 1) * +m[2] * +(m[4] || 1) * (m[3] === 'B' || /^byte/i.test(m[3]) ? 8 : 1)
  }
  return bits > 0 && bits <= 65536 ? bits : null
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

function unwrapMermaidSource(raw: string): string {
  const trimmed = raw.slice(0, MERMAID_MAX_SOURCE_LEN).trim().replace(/^---\s*\n[\s\S]*?\n---\s*\n/, '')
  if (!trimmed) return ''
  // 1. HTML `<pre class="mermaid">` or `<div class="mermaid">`
  const htmlMatch = /<(?:pre|div)\b[^>]*class\s*=\s*["'][^"']*mermaid[^"']*["'][^>]*>([\s\S]*?)<\/(?:pre|div)>/i.exec(trimmed)
  if (htmlMatch) {
    return decodeHtmlEntities(htmlMatch[1]).trim()
  }
  // 2. Markdown ```mermaid ... ``` fence
  const fenceMatch = /```(?:mermaid)?\s*\r?\n([\s\S]*?)```/i.exec(trimmed)
  if (fenceMatch) {
    return fenceMatch[1].trim()
  }
  return trimmed
}

/** Split raw Mermaid text into logical lines, joining quoted multi-line labels safely. */
function splitMermaidStatements(src: string): string[] {
  const normalized = src.replace(/\r\n?/g, '\n')
  const stmts: string[] = []
  let cur = ''
  let inQuote = false
  let inPipe = false
  let bracketDepth = 0

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    const prev = i > 0 ? normalized[i - 1] : ''
    if (!inQuote && !inPipe && bracketDepth === 0 && ch === '/' && normalized[i + 1] === '/' && prev !== ':') {
      const eol = normalized.indexOf('\n', i)
      i = (eol < 0 ? normalized.length : eol) - 1
      continue
    }
    if (!inQuote && ch === '%' && normalized[i + 1] === '%') {
      // Flush any statement before inline comment, then consume comment to EOL
      const before = cur.trim()
      if (before) stmts.push(before)
      cur = ''
      let j = i
      while (j < normalized.length && normalized[j] !== '\n') j += 1
      const cmt = normalized.slice(i, j).trim()
      if (cmt) stmts.push(cmt)
      i = j
      continue
    }
    if (ch === '"' && prev !== '\\') {
      inQuote = !inQuote
      cur += ch
      continue
    }
    if (!inQuote) {
      if (ch === '[' || ch === '(' || ch === '{') bracketDepth += 1
      else if ((ch === ']' || ch === ')' || ch === '}') && bracketDepth > 0) bracketDepth -= 1
      else if (ch === '|' && bracketDepth === 0) inPipe = !inPipe
      if (ch === '\n' || (ch === ';' && bracketDepth === 0)) {
        const s = cur.trim()
        if (s) stmts.push(s)
        cur = ''
        inPipe = false
        bracketDepth = 0
        continue
      }
    }
    cur += ch
  }
  const tail = cur.trim()
  if (tail) stmts.push(tail)
  return stmts
}

function stripOuterQuotes(s: string): string {
  const t = s.trim()
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
    return t.slice(1, -1).replace(/\\"/g, '"')
  }
  return t
}

const NAME_PREFIX = /^\s*(pin|sram|macro|inst|mod):\s*/i

/** Whether a word is an instance path, wildcard or RTL name. `alone`: it is all that its line says. */
function isBlockName(word: string, alone: boolean): boolean {
  if (!/^[\\/]?[A-Za-z_*?][\w$*?./\\[\]:<>-]*$/.test(word)) return false
  if (word.includes('*')) return /\w/.test(word)
  const levels = splitHierPath(word)
  if (levels.length > 1) return alone || (word.includes('_') && levels.every(l => /^[A-Za-z_]/.test(l)))
  return alone || /^(?:u|i|inst)_\w/i.test(word)
}

/** Block names in one label line. The title line needs to look like RTL; `dma` alone there is only a title. */
function namesInLine(line: string, isTitle: boolean): string[] {
  const text = line.replace(/(^|\s)(?:\([^)]*\)|\[[^\]]*\])/g, ' ')
  return text.split(/[,;]+/).flatMap(piece => {
    const prefix = NAME_PREFIX.exec(piece)
    const words = piece.slice(prefix?.[0].length ?? 0).trim().split(/\s+/).filter(Boolean)
    if (prefix) return words.length ? [`${prefix[1].toLowerCase()}:${words[0]}`] : []
    return words.filter(w => isBlockName(w, words.length === 1 && (!isTitle || (w.includes('_') && splitHierPath(w).length === 1))))
  })
}

function splitLabelAndPatterns(rawLabel: string, fallbackId: string): { label: string; patterns: string[]; levels: string[] } {
  const lines = stripOuterQuotes(rawLabel).split(/<br\s*\/?>|\\n|\n/gi).map(s => s.trim()).filter(Boolean)
  if (!lines.length) return { label: fallbackId, patterns: [], levels: [] }
  const patterns = lines.slice(1).flatMap(l => namesInLine(l, false))
  if (patterns.length) return { label: lines[0], patterns, levels: [] }
  const own = namesInLine(lines[0], true)
  // A title that is nothing but the block's name reads better as its last level.
  const title = lines[0].replace(/\s+[([].*$/, '')
  const isName = own.length === 1 && !/\s/.test(title.replace(NAME_PREFIX, ''))
  const levels = isName ? splitHierPath(own[0].replace(NAME_PREFIX, '').replace(/^[*?/\s]+|[*?/\s]+$/g, '')) : []
  return { label: levels.at(-1) || lines[0], patterns: own, levels }
}

interface ParsedNodeToken {
  id: string
  hasDecl: boolean
  kind: MermaidNodeKind
  label: string
  patterns: string[]
  levels: string[]
  /** Class names after `:::`. */
  classes: string[]
}

const NODE_SHAPES: ReadonlyArray<{ open: string; close: string; kind: MermaidNodeKind }> = [
  { open: '(((', close: ')))', kind: 'pin' },
  { open: '((', close: '))', kind: 'pin' },
  { open: '([', close: '])', kind: 'pin' },
  { open: '[(', close: ')]', kind: 'sram' },
  { open: '[[', close: ']]', kind: 'module' },
  { open: '{{', close: '}}', kind: 'mux' },
  { open: '[/', close: '/]', kind: 'module' },
  { open: '[\\', close: '\\]', kind: 'module' },
  { open: '[', close: ']', kind: 'module' },
  { open: '(', close: ')', kind: 'module' },
  { open: '{', close: '}', kind: 'mux' },
  { open: '>', close: ']', kind: 'module' },
]

/** A prefix on every name says more about the block than the shape it is drawn in. */
function kindOf(patterns: readonly string[], shape: MermaidNodeKind): MermaidNodeKind {
  if (!patterns.length) return shape
  if (patterns.every(p => /^pin:/i.test(p))) return 'pin'
  return patterns.every(p => /^(?:sram|macro):/i.test(p)) ? 'sram' : shape
}

function parseNodeToken(rawToken: string): ParsedNodeToken | null {
  const suffix = /(?::::[\w-]+)+$/.exec(rawToken.trim())?.[0] ?? ''
  const classes = suffix.split(':::').filter(Boolean)
  const cleaned = rawToken.trim().slice(0, rawToken.trim().length - suffix.length).trim()
  if (!cleaned) return null
  const idMatch = /^([A-Za-z0-9_.-]+)(.*)$/s.exec(cleaned)
  if (!idMatch) return null
  const id = idMatch[1]
  const rest = idMatch[2].trim()
  if (!rest) {
    return { id, hasDecl: false, kind: 'module', classes, ...splitLabelAndPatterns(id, id) }
  }
  for (const sh of NODE_SHAPES) {
    if (rest.startsWith(sh.open) && rest.endsWith(sh.close) && rest.length >= sh.open.length + sh.close.length) {
      const inner = rest.slice(sh.open.length, rest.length - sh.close.length).trim()
      const parsed = splitLabelAndPatterns(inner, id)
      return { id, hasDecl: true, kind: kindOf(parsed.patterns, sh.kind), classes, ...parsed }
    }
  }
  return { id, hasDecl: false, kind: 'module', classes, ...splitLabelAndPatterns(id, id) }
}

interface ScannedArrow {
  start: number
  end: number
  style: DataFlowEdgeStyle
  bidirectional: boolean
  label: string
}

/**
 * Find the next top-level Mermaid arrow operator outside quotes and node label brackets.
 * Supports: `<==>`, `==>`, `== text ==>`, `<-.->`, `-.->`, `-. text .->`, `-.-`,
 * `<-->`, `-->`, `-- text -->`, `---`, plus trailing `|label|` syntax.
 */
function findNextArrow(line: string, fromIdx: number): ScannedArrow | null {
  let inQuote = false
  let sq = 0
  let paren = 0
  let brace = 0

  for (let i = fromIdx; i < line.length; i++) {
    const ch = line[i]
    const prev = i > 0 ? line[i - 1] : ''
    if (ch === '"' && prev !== '\\') {
      inQuote = !inQuote
      continue
    }
    if (inQuote) continue
    if (ch === '[') { sq += 1; continue }
    if (ch === ']' && sq > 0) { sq -= 1; continue }
    if (ch === '(') { paren += 1; continue }
    if (ch === ')' && paren > 0) { paren -= 1; continue }
    if (ch === '{') { brace += 1; continue }
    if (ch === '}' && brace > 0) { brace -= 1; continue }
    if (sq > 0 || paren > 0 || brace > 0) continue

    const sub = line.slice(i)
    let matched: { len: number; style: DataFlowEdgeStyle; bidir: boolean; inlineLabel: string } | null = null

    // 1. Thick inline label: `<== text ==>` or `== text ==>`
    let m = /^(<)?==\s+([^=\n]+?)\s+==>/.exec(sub)
    if (m) {
      matched = { len: m[0].length, style: 'thick', bidir: Boolean(m[1]), inlineLabel: m[2].trim() }
    }
    // 2. Thick simple: `<==>`, `==>`
    if (!matched) {
      m = /^(<)?={2,}>/.exec(sub)
      if (m) matched = { len: m[0].length, style: 'thick', bidir: Boolean(m[1]), inlineLabel: '' }
    }
    // 3. Dashed inline label: `<-. text .->` or `-. text .->`
    if (!matched) {
      m = /^(<)?-\.\s*([^.\n]+?)\s*\.->/.exec(sub)
      if (m) matched = { len: m[0].length, style: 'dashed', bidir: Boolean(m[1]), inlineLabel: m[2].trim() }
    }
    // 4. Dashed simple: `<-.->`, `-.->`, `-.-`
    if (!matched) {
      m = /^(<)?-\.+-(>)?/.exec(sub)
      if (m) matched = { len: m[0].length, style: 'dashed', bidir: Boolean(m[1]), inlineLabel: '' }
    }
    // 5. Normal inline label: `<-- text -->` or `-- text -->` or `-- text ---`
    if (!matched) {
      m = /^(<)?--\s+([^-\n]+?)\s+--(>|-)/.exec(sub)
      if (m) matched = { len: m[0].length, style: 'normal', bidir: Boolean(m[1]), inlineLabel: m[2].trim() }
    }
    // 6. Normal simple: `<-->`, `-->`, `---`
    if (!matched) {
      m = /^(<)?-{2,}(>|-)/.exec(sub)
      if (m) matched = { len: m[0].length, style: 'normal', bidir: Boolean(m[1]), inlineLabel: '' }
    }

    if (!matched) continue
    // Ensure we didn't match `--` inside a hyphenated identifier (require whitespace or bracket before/after, or unambiguous `>` / `=` / `.`)
    const before = i > 0 ? line[i - 1] : ' '
    if (matched.style === 'normal' && !matched.inlineLabel && sub[matched.len - 1] === '-' && /[A-Za-z0-9_]/.test(before)) {
      continue
    }

    let end = i + matched.len
    let label = stripOuterQuotes(matched.inlineLabel)

    // Optional trailing `|label|` immediately after arrow
    const afterSub = line.slice(end)
    const pipeMatch = /^\s*\|([^|\n]+)\|/.exec(afterSub)
    if (pipeMatch) {
      label = stripOuterQuotes(pipeMatch[1])
      end += pipeMatch[0].length
    }

    return {
      start: i,
      end,
      style: matched.style,
      bidirectional: matched.bidir,
      label,
    }
  }
  return null
}

/** Split an endpoint chunk by top-level `&` (e.g. `A & B["b"]`). */
function splitAmpersandGroup(chunk: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuote = false
  let depth = 0
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i]
    const prev = i > 0 ? chunk[i - 1] : ''
    if (ch === '"' && prev !== '\\') {
      inQuote = !inQuote
      cur += ch
      continue
    }
    if (!inQuote) {
      if (ch === '[' || ch === '(' || ch === '{') depth += 1
      else if ((ch === ']' || ch === ')' || ch === '}') && depth > 0) depth -= 1
      if (ch === '&' && depth === 0) {
        const s = cur.trim()
        if (s) out.push(s)
        cur = ''
        continue
      }
    }
    cur += ch
  }
  const tail = cur.trim()
  if (tail) out.push(tail)
  return out
}

/**
 * Rewrites arrows to or from a subgraph as arrows between the nodes where its own flow starts or ends.
 * Returns how many had too many such nodes to be drawn.
 */
function expandSubgraphLinks(
  subgraphs: readonly MermaidSubgraphInfo[],
  nodes: ReadonlyMap<string, MermaidParsedNode>,
  edges: MermaidParsedEdge[],
): number {
  const members = new Map(subgraphs.map(s => [s.id, s.nodeIds]))
  if (!edges.some(e => members.has(e.fromId) || members.has(e.toId))) return 0
  const flowEnds = (id: string, side: 'fromId' | 'toId'): string[] => {
    const own = members.get(id)?.filter(n => !members.has(n))
    if (!own) return [id]
    const inside = edges.filter(e => own.includes(e.fromId) && own.includes(e.toId) && e.style !== 'dashed' && !e.bidirectional)
    const onFlow = own.filter(n => inside.some(e => e.fromId === n || e.toId === n))
    const open = onFlow.filter(n => !inside.some(e => e[side] === n))
    if (onFlow.length) return open.length ? open : onFlow
    const active = own.filter(n => nodes.get(n)?.kind !== 'sram')
    return active.length ? active : own
  }
  let unclear = 0
  const out = edges.flatMap(e => {
    if (!members.has(e.fromId) && !members.has(e.toId)) return [e]
    const from = flowEnds(e.fromId, 'fromId')
    const to = flowEnds(e.toId, 'toId')
    const links = from.flatMap(f => to.filter(t => t !== f).map(t => ({ ...e, fromId: f, toId: t })))
    if (links.length <= MAX_SUBGRAPH_FANOUT) return links
    unclear += 1
    return []
  })
  edges.splice(0, edges.length, ...out)
  return unclear
}

/** Parse Mermaid `flowchart`/`graph` source text into a structured Data-path graph. */
export function parseMermaidDataPath(rawSource: string): MermaidParseResult {
  const src = unwrapMermaidSource(rawSource)
  const warnings: string[] = []
  let direction: MermaidDirection = 'LR'
  const nodeMap = new Map<string, MermaidParsedNode>()
  const nodeOrder: string[] = []
  const edges: MermaidParsedEdge[] = []
  const subgraphs: MermaidSubgraphInfo[] = []
  const subgraphStack: MermaidSubgraphInfo[] = []
  const styles = new MermaidStyles()
  const commentMaps = new Map<string, string[]>()
  const commentLinks: { a: string; b: string; bits: number }[] = []
  const declared = new Set<string>()
  const levelsOf = new Map<string, string[]>()
  const groupIds = new Set<string>()
  const overflowNodes = new Set<string>()
  let overflowEdges = 0

  if (!src) {
    return { direction, nodes: [], edges: [], subgraphs: [], warnings: [] }
  }

  const upsertNode = (tok: ParsedNodeToken) => {
    let node = nodeMap.get(tok.id)
    if (!node) {
      if (nodeOrder.length >= MERMAID_MAX_NODES) {
        overflowNodes.add(tok.id)
        return null
      }
      // Long or punctuated ids can shorten to the same group id, which would merge two nodes.
      const base = mermaidNodeGroupId(tok.id)
      let groupId = base
      for (let n = 2; groupIds.has(groupId); n++) groupId = `${base}_${n}`
      groupIds.add(groupId)
      node = { id: tok.id, groupId, label: tok.label, kind: tok.kind, patterns: tok.patterns, subgraph: null }
      nodeMap.set(tok.id, node)
      nodeOrder.push(tok.id)
      levelsOf.set(tok.id, tok.levels)
    } else if (tok.hasDecl) {
      node.label = tok.label
      node.kind = tok.kind
      node.patterns = declared.has(tok.id) ? Array.from(new Set([...node.patterns, ...tok.patterns])) : tok.patterns
      levelsOf.set(tok.id, tok.levels)
    }
    if (tok.hasDecl) declared.add(tok.id)
    for (const name of tok.classes) styles.addClass(tok.id, name)
    if (subgraphStack.length) node.subgraph ??= subgraphs.indexOf(subgraphStack.at(-1)!)
    for (const sg of subgraphStack) if (!sg.nodeIds.includes(tok.id)) sg.nodeIds.push(tok.id)
    return node
  }

  const stmts = splitMermaidStatements(src)
  let sawHeader = false

  for (const rawLine of stmts) {
    const line = rawLine.trim()
    if (!line) continue

    // Comments & `%% @map NODE_ID = pattern1, pattern2`
    if (line.startsWith('%%')) {
      const mapMatch = /^%%\s*@?map\s+([A-Za-z0-9_.-]+)\s*[:=]\s*(.+)$/i.exec(line)
      if (mapMatch) {
        const nid = mapMatch[1].trim()
        const pats = mapMatch[2].split(/[,;]+/).map(s => s.trim()).filter(Boolean)
        if (nid && pats.length > 0) {
          const arr = commentMaps.get(nid) || []
          arr.push(...pats)
          commentMaps.set(nid, arr)
        }
      }
      const linkMatch = /^%%\s*@?link\s+([A-Za-z0-9_.-]+)\s+([A-Za-z0-9_.-]+)\s*[:=]\s*(\d{1,5})\b/i.exec(line)
      if (linkMatch) commentLinks.push({ a: linkMatch[1], b: linkMatch[2], bits: Number(linkMatch[3]) })
      continue
    }

    // Header: `flowchart LR` / `graph TD`
    const hdr = /^(?:flowchart|graph)\s+(LR|RL|TD|TB|BT)\b/i.exec(line)
    if (hdr) {
      direction = hdr[1].toUpperCase() as MermaidDirection
      sawHeader = true
      continue
    }
    if (/^(?:flowchart|graph)\s*$/i.test(line)) {
      sawHeader = true
      continue
    }

    if (styles.read(line)) continue
    // Ignore layout / directive statements
    if (/^(?:direction|classDef|class|style|linkStyle|click|accTitle|accDescr)\b/i.test(line)) {
      continue
    }

    // Subgraph open/close
    const sgMatch = /^subgraph(?:\s+(.+))?$/i.exec(line)
    if (sgMatch) {
      const body = (sgMatch[1] || '').trim()
      let sgId = body
      let sgTitle = body
      const bracketTitle = /^([A-Za-z0-9_.-]+)\s*\[(.+)\]$/.exec(body)
      if (bracketTitle) {
        sgId = bracketTitle[1].trim()
        sgTitle = stripOuterQuotes(bracketTitle[2])
      } else {
        sgTitle = stripOuterQuotes(body)
        sgId = sgTitle.replace(/[^A-Za-z0-9_-]/g, '_') || `sg_${subgraphs.length + 1}`
      }
      const outer = subgraphStack.at(-1)
      const sg: MermaidSubgraphInfo = { id: sgId, title: sgTitle, nodeIds: [], parent: outer ? subgraphs.indexOf(outer) : null }
      subgraphs.push(sg)
      subgraphStack.push(sg)
      continue
    }
    if (/^end$/i.test(line)) {
      if (subgraphStack.length > 0) subgraphStack.pop()
      continue
    }

    // Scan chain of arrows on this statement
    const firstArrow = findNextArrow(line, 0)
    if (!firstArrow) {
      // Standalone node declaration(s)
      const tok = parseNodeToken(line)
      if (tok) upsertNode(tok)
      continue
    }

    const segments: string[] = []
    const arrows: ScannedArrow[] = []
    let cursor = 0
    let arr: ScannedArrow | null = firstArrow
    while (arr) {
      segments.push(line.slice(cursor, arr.start).trim())
      arrows.push(arr)
      cursor = arr.end
      arr = findNextArrow(line, cursor)
    }
    segments.push(line.slice(cursor).trim())

    const segmentNodeIds: string[][] = segments.map(seg => {
      const ids: string[] = []
      for (const piece of splitAmpersandGroup(seg)) {
        const tok = parseNodeToken(piece)
        if (!tok) continue
        const nd = upsertNode(tok)
        if (nd) ids.push(nd.id)
      }
      return ids
    })

    for (let ai = 0; ai < arrows.length; ai++) {
      const fromIds = segmentNodeIds[ai] || []
      const toIds = segmentNodeIds[ai + 1] || []
      const a = arrows[ai]
      for (const fid of fromIds) {
        for (const tid of toIds) {
          if (edges.length >= MERMAID_MAX_EDGES) {
            overflowEdges += 1
            continue
          }
          edges.push({
            fromId: fid,
            toId: tid,
            label: a.label,
            style: a.style,
            bidirectional: a.bidirectional,
            bitWidth: parseEdgeBitWidth(a.label),
          })
        }
      }
    }
  }

  const unclearLinks = expandSubgraphLinks(subgraphs.filter(sg => !declared.has(sg.id)), nodeMap, edges)
  for (const { id } of subgraphs) {
    if (declared.has(id) || !nodeMap.delete(id)) continue
    nodeOrder.splice(nodeOrder.indexOf(id), 1)
    for (const sg of subgraphs) sg.nodeIds = sg.nodeIds.filter(n => n !== id)
  }

  for (const sg of subgraphs) sg.style = styles.of(sg.id, false)
  const undeclared = declared.size ? nodeOrder.filter(id => !declared.has(id)) : []
  const styledOnly = styles.targets().filter(id => !nodeMap.has(id) && !overflowNodes.has(id) && !subgraphs.some(sg => sg.id === id))

  const sameLabel = new Map<string, MermaidParsedNode[]>()
  for (const [id, node] of nodeMap) {
    const mapped = commentMaps.get(id)
    node.style = styles.of(id, true)
    if (styles.isVirtual(id, Boolean(mapped || node.patterns.length))) node.virtual = true
    if (undeclared.includes(id)) node.undeclared = true
    if (mapped) {
      node.patterns = mapped
      node.mapped = true
      node.kind = kindOf(mapped, node.kind)
    } else if (!node.patterns.length) {
      node.patterns = namesInLine(id, true)
    }
    sameLabel.set(node.label, [...(sameLabel.get(node.label) || []), node])
  }
  for (const nodes of sameLabel.values()) {
    if (nodes.length > 1) for (const n of nodes) n.label = levelsOf.get(n.id)?.slice(-2).join('/') || n.label
  }

  for (const { a, b, bits } of commentLinks) {
    if (!nodeMap.has(a) || !nodeMap.has(b)) continue
    for (let i = edges.length - 1; i >= 0; i--) {
      const e = edges[i]
      if ((e.fromId === a && e.toId === b) || (e.fromId === b && e.toId === a)) edges.splice(i, 1)
    }
    if (bits > 0) {
      edges.push({ fromId: a, toId: b, label: `${bits}b`, style: bits >= 64 ? 'thick' : 'normal', bidirectional: false, bitWidth: bits })
    }
  }

  if (!sawHeader && nodeOrder.length > 0) {
    warnings.push(i18n.t('헤더(flowchart LR 등)가 생략되어 기본 LR 방향으로 해석했습니다.'))
  }
  if (nodeOrder.length === 0) {
    warnings.push(i18n.t('해석 가능한 Mermaid 노드나 화살표를 찾지 못했습니다.'))
  } else if (edges.length === 0) {
    warnings.push(i18n.t('연결 화살표(-->, ==>, -.->)가 없어 노드 색칠만 적용됩니다.'))
  }
  if (rawSource.trim().length > MERMAID_MAX_SOURCE_LEN) {
    warnings.push(i18n.t('원문이 {{mermaidMaxSourceLen}}자를 넘어 뒷부분은 읽지 않았습니다.', { mermaidMaxSourceLen: MERMAID_MAX_SOURCE_LEN.toLocaleString() }))
  }
  if (overflowNodes.size || overflowEdges) {
    warnings.push(i18n.t('한도(노드 {{mermaidMaxNodes}} · 연결 {{mermaidMaxEdges}})를 넘어 노드 {{overflowNodeCount}}개 · 연결 {{overflowEdges}}개를 뺐습니다.', { mermaidMaxNodes: MERMAID_MAX_NODES, mermaidMaxEdges: MERMAID_MAX_EDGES, overflowNodeCount: overflowNodes.size, overflowEdges }))
  }
  const listed = (ids: readonly string[]) => `${ids.slice(0, 6).join(', ')}${ids.length > 6 ? ` ${i18n.t('외 {{count}}개', { count: ids.length - 6 })}` : ''}`
  if (undeclared.length) {
    warnings.push(i18n.t('선언 없이 화살표에만 나온 노드 {{count}}개: {{undeclared}}. 오타가 아닌지 확인하세요.', { count: undeclared.length, undeclared: listed(undeclared) }))
  }
  if (styledOnly.length) {
    warnings.push(i18n.t('class·style에만 나오고 그림에 없는 이름 {{count}}개: {{styledOnly}}', { count: styledOnly.length, styledOnly: listed(styledOnly) }))
  }
  if (unclearLinks) {
    warnings.push(i18n.t('subgraph끼리 이은 화살표 {{count}}개는 시작·끝 노드가 많아 뺐습니다. 노드끼리 이어 주세요.', { count: unclearLinks }))
  }

  return {
    direction,
    nodes: nodeOrder.map(id => nodeMap.get(id)!),
    edges,
    subgraphs,
    warnings,
  }
}

/**
 * Auto-map parsed Mermaid nodes onto actual Floorplan std-cell hierarchies,
 * Hard Macros/SRAMs, and boundary IO pins.
 */
export function resolveMermaidToFloorplan(
  rawSourceOrParsed: string | MermaidParseResult,
  ctx: ResolveMermaidContext,
): MermaidResolveResult {
  const parsed = typeof rawSourceOrParsed === 'string'
    ? parseMermaidDataPath(rawSourceOrParsed)
    : rawSourceOrParsed

  const matches = matchDiagramNodes(parsed.nodes, ctx)
  // A subgraph is one colour on the drawing; a node outside of them has its own.
  const colorOf = new Map<string, string>()
  const nodes = parsed.nodes.map((node, i): ResolvedMermaidNode => {
    const { blocks, sure, takenBy } = matches[i]
    const colorKey = node.subgraph === null ? node.groupId : `subgraph:${node.subgraph}`
    const color = colorOf.get(colorKey) ?? MODULE_PALETTE[colorOf.size % MODULE_PALETTE.length]
    colorOf.set(colorKey, color)
    const group = { color, groupId: node.groupId, groupName: node.label }
    const layers: ModuleLayer[] = blocks.filter(b => b.kind !== 'pin').map(b => ({
      path: b.path,
      ...group,
      ...(b.kind === 'macro' ? { isMacro: true } : {}),
      ...(b.pattern ? { matchPattern: b.pattern } : {}),
    }))
    const pins = blocks.filter(b => b.kind === 'pin').map(b => b.path.replace(/^pin:/, ''))
    if (pins.length) {
      const path = `pin:${pins.join(',')}`
      layers.push({ path, ...group, isPin: true, matchPattern: path })
    }
    return {
      node,
      color,
      confidence: !layers.length ? 'unmapped' : sure ? 'sure' : 'guess',
      layers,
      ...(takenBy ? { takenBy } : {}),
    }
  })

  // Build deterministic DataFlowEdges using resolved groupIds
  const nodeById = new Map(parsed.nodes.map(n => [n.id, n]))
  const pairCounter = new Map<string, number>()
  const flowEdges: DataFlowEdge[] = []
  for (const e of parsed.edges) {
    const fn = nodeById.get(e.fromId)
    const tn = nodeById.get(e.toId)
    if (!fn || !tn || fn.groupId === tn.groupId) continue
    const baseKey = `grp:${fn.groupId}->grp:${tn.groupId}`
    const dupIdx = pairCounter.get(baseKey) || 0
    pairCounter.set(baseKey, dupIdx + 1)
    const id = dupIdx === 0 ? baseKey : `${baseKey}#${dupIdx}`
    flowEdges.push({
      id,
      fromGroupId: fn.groupId,
      toGroupId: tn.groupId,
      ...(e.label ? { label: e.label } : {}),
      style: e.style,
      ...(e.bidirectional ? { bidirectional: true } : {}),
      ...(e.bitWidth ? { bitWidth: e.bitWidth } : {}),
    })
  }

  const without = nodes.filter(n => n.confidence === 'unmapped')
  return {
    parsed,
    nodes,
    moduleLayers: nodes.flatMap(n => n.layers),
    flowEdges,
    mappedCount: nodes.length - without.length,
    guessedNodes: nodes.filter(n => n.confidence === 'guess'),
    unmappedNodes: without.filter(n => !n.node.virtual),
    virtualNodes: without.filter(n => n.node.virtual),
  }
}

/** Replaces the `%% @<head> = ...` line of the diagram, or appends it. */
export function withMermaidDirective(source: string, head: string, value: string): string {
  const name = head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')
  const line = new RegExp(`^\\s*%%\\s*@?${name}\\s*[:=].*$`, 'im')
  const directive = `  %% @${head} = ${value}`
  return line.test(source) ? source.replace(line, () => directive) : `${source.trimEnd()}\n${directive}`
}

/** Writes guessed blocks into the diagram as `%% @map` lines, which makes them the user's own choice. */
export function confirmGuesses(source: string, guesses: readonly ResolvedMermaidNode[]): string {
  return guesses.reduce((src, g) => withMermaidDirective(src, `map ${g.node.id}`,
    g.layers.map(l => (l.isPin ? l.path : `${l.isMacro ? 'macro' : 'mod'}:${l.path}`)).join(', ')), source)
}

/** Subgraphs that hold nodes of their own, with the group ids of those nodes. */
export function subgraphGroups(parsed: Pick<MermaidParseResult, 'nodes' | 'subgraphs'>): { index: number; title: string; groupIds: string[] }[] {
  return parsed.subgraphs
    .map(({ title }, index) => ({ index, title, groupIds: parsed.nodes.filter(n => n.subgraph === index).map(n => n.groupId) }))
    .filter(sg => sg.groupIds.length)
}

/** Swaps in the layers of these nodes, keeping the user's colours, order and other layers. */
export function replaceNodeLayers(
  layers: readonly ModuleLayer[],
  nodes: readonly ResolvedMermaidNode[],
  parsed: Pick<MermaidParseResult, 'nodes' | 'subgraphs'>,
): ModuleLayer[] {
  const families = subgraphGroups(parsed)
  let out = [...layers]
  for (const { node, layers: next } of nodes) {
    const at = out.findIndex(l => l.groupId === node.groupId)
    const family = families.find(f => f.index === node.subgraph)?.groupIds
    const color = (at < 0 ? out.find(l => l.groupId && family?.includes(l.groupId)) : out[at])?.color
    out = out.filter(l => l.groupId !== node.groupId)
    out.splice(at < 0 ? out.length : at, 0, ...next.map(l => (color ? { ...l, color } : l)))
  }
  return out
}

/** The main arrows: the ones drawn thick (`==>`), or the widest connections of a diagram without any. */
function mainEdges(edges: readonly DataFlowEdge[]): DataFlowEdge[] {
  const thick = edges.filter(e => e.style === 'thick')
  if (thick.length) return thick
  const data = edges.filter(e => e.style !== 'dashed')
  const widest = Math.max(0, ...data.map(e => e.bitWidth ?? 0))
  return widest > 0 ? data.filter(e => (e.bitWidth ?? 0) >= widest / 2) : data
}

/** The views that differ for this diagram, fewest arrows first; the last one holds every arrow. */
export function flowViewsOf(edges: readonly DataFlowEdge[]): { view: FlowView; edges: DataFlowEdge[] }[] {
  const views: { view: FlowView; edges: DataFlowEdge[] }[] = [
    { view: 'key', edges: mainEdges(edges) },
    { view: 'data', edges: edges.filter(e => e.style !== 'dashed') },
    { view: 'all', edges: [...edges] },
  ]
  return views.filter((v, i) => v.edges.length > 0 && v.edges.length !== views[i + 1]?.edges.length)
}

/** The view to draw: the user's choice, or every data arrow. */
export function currentFlowView(edges: readonly DataFlowEdge[], chosen: FlowView | null | undefined) {
  const order: FlowView[] = ['key', 'data', 'all']
  const wanted = order.indexOf(chosen ?? 'data')
  return flowViewsOf(edges).find(v => order.indexOf(v.view) >= wanted)
}

const CIRCLED_NUMS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'

/** Format a 1-based topological order as a compact circled badge (①..⑳, or [N]). */
export function formatFlowOrderBadge(order: number | undefined): string {
  if (!order || order < 1) return ''
  return order <= CIRCLED_NUMS.length ? CIRCLED_NUMS[order - 1] : `[${order}]`
}

/** Clamp a 1-based step index into `1..stepCount` (or `0` when there are no steps). */
export function clampFlowStep(step: number | null | undefined, stepCount: number): number {
  if (stepCount <= 0) return 0
  if (typeof step !== 'number' || !Number.isFinite(step) || step < 1) return 1
  return Math.min(stepCount, Math.trunc(step))
}

export interface BuildDataFlowStepPlanOptions {
  unit?: FlowStepUnit
  /** Full unfiltered edge set so node topological numbers remain stable across view filters. */
  allEdges?: readonly DataFlowEdge[]
  /** All diagram groupIds in declaration order (including nodes without active edges). */
  allGroupIds?: readonly string[]
  nameByGroupId?: ReadonlyMap<string, string>
  anchorByGroupId?: ReadonlyMap<string, { x: number; y: number; name: string }>
  detourEdgeIds?: ReadonlySet<string>
}

/**
 * Partition Mermaid Data-path edges into ordered sequential steps (pipeline stages or individual hops)
 * and assign deterministic 1-based topological order numbers to every node.
 */
export function buildDataFlowStepPlan(
  activeEdges: readonly DataFlowEdge[],
  opts: BuildDataFlowStepPlanOptions = {},
): DataFlowStepPlan {
  const unit: FlowStepUnit = opts.unit ?? 'stage'
  const refEdges = opts.allEdges && opts.allEdges.length > 0 ? opts.allEdges : activeEdges
  const declIdx = new Map<string, number>()
  const noteNode = (gid: string) => {
    if (gid && !declIdx.has(gid)) declIdx.set(gid, declIdx.size)
  }
  if (opts.allGroupIds) {
    for (const gid of opts.allGroupIds) noteNode(gid)
  }
  for (const e of refEdges) {
    noteNode(e.fromGroupId)
    noteNode(e.toGroupId)
  }
  for (const e of activeEdges) {
    noteNode(e.fromGroupId)
    noteNode(e.toGroupId)
  }
  const allNodes = Array.from(declIdx.keys())
  if (allNodes.length === 0) {
    return {
      unit,
      steps: [],
      nodeOrderByGroupId: new Map(),
      edgeStepIndex: new Map(),
      nodeFirstStepIndex: new Map(),
    }
  }

  // 1. Separate directed non-control edges for DAG topological leveling; detect back-edges via deterministic DFS.
  const directedRef = refEdges.filter(e => e.style !== 'dashed' && !e.bidirectional)
  const bidirRef = refEdges.filter(e => e.style !== 'dashed' && Boolean(e.bidirectional))
  const outRef = new Map<string, DataFlowEdge[]>()
  const inDegRef = new Map<string, number>()
  const directedNodes = new Set<string>()
  for (const e of directedRef) {
    directedNodes.add(e.fromGroupId)
    directedNodes.add(e.toGroupId)
    const list = outRef.get(e.fromGroupId) || []
    list.push(e)
    outRef.set(e.fromGroupId, list)
    inDegRef.set(e.toGroupId, (inDegRef.get(e.toGroupId) || 0) + 1)
  }
  const dfsState = new Map<string, 0 | 1 | 2>()
  const backEdgeIds = new Set<string>()
  const visit = (u: string) => {
    dfsState.set(u, 1)
    for (const e of outRef.get(u) || []) {
      const v = e.toGroupId
      const st = dfsState.get(v) ?? 0
      if (st === 1) {
        backEdgeIds.add(e.id)
      } else if (st === 0) {
        visit(v)
      }
    }
    dfsState.set(u, 2)
  }
  const rootsFirst = [...directedNodes].sort((a, b) => {
    const da = (inDegRef.get(a) || 0) === 0 ? 0 : 1
    const db = (inDegRef.get(b) || 0) === 0 ? 0 : 1
    return da - db || (declIdx.get(a) ?? 0) - (declIdx.get(b) ?? 0)
  })
  for (const n of rootsFirst) {
    if ((dfsState.get(n) ?? 0) === 0) visit(n)
  }

  // 2. Longest-path DAG level via Kahn's topological sort (excluding back-edges).
  const dagOut = new Map<string, string[]>()
  const dagInDeg = new Map<string, number>()
  for (const n of directedNodes) dagInDeg.set(n, 0)
  for (const e of directedRef) {
    if (backEdgeIds.has(e.id)) continue
    const list = dagOut.get(e.fromGroupId) || []
    list.push(e.toGroupId)
    dagOut.set(e.fromGroupId, list)
    dagInDeg.set(e.toGroupId, (dagInDeg.get(e.toGroupId) || 0) + 1)
  }
  const levelByGroup = new Map<string, number>()
  const queue = [...directedNodes]
    .filter(n => (dagInDeg.get(n) || 0) === 0)
    .sort((a, b) => (declIdx.get(a) ?? 0) - (declIdx.get(b) ?? 0))
  for (const n of queue) levelByGroup.set(n, 0)
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi]
    const lu = levelByGroup.get(u) ?? 0
    for (const v of dagOut.get(u) || []) {
      const nextLv = lu + 1
      if (nextLv > (levelByGroup.get(v) ?? -1)) levelByGroup.set(v, nextLv)
      const rem = (dagInDeg.get(v) || 1) - 1
      dagInDeg.set(v, rem)
      if (rem === 0) queue.push(v)
    }
  }

  // 3. Place bidirectional-only side tabs (e.g. Weight SRAM <--> PE) right alongside the pipeline node they serve.
  const bidirAdj = new Map<string, string[]>()
  for (const e of bidirRef) {
    const la = bidirAdj.get(e.fromGroupId) || []
    la.push(e.toGroupId)
    bidirAdj.set(e.fromGroupId, la)
    const lb = bidirAdj.get(e.toGroupId) || []
    lb.push(e.fromGroupId)
    bidirAdj.set(e.toGroupId, lb)
  }
  for (const n of allNodes) {
    if (levelByGroup.has(n)) continue
    const neighbors = bidirAdj.get(n) || []
    const dagNeighbors = neighbors.filter(nb => levelByGroup.has(nb))
    if (dagNeighbors.length > 0) {
      const minLv = Math.min(...dagNeighbors.map(nb => levelByGroup.get(nb)!))
      levelByGroup.set(n, Math.max(0, minLv - 1))
    }
  }
  // BFS fallback for purely bidirectional sub-components with no directed anchor.
  for (const n of allNodes) {
    if (levelByGroup.has(n) || !(bidirAdj.get(n)?.length)) continue
    const bfsQ = [n]
    levelByGroup.set(n, 0)
    for (let i = 0; i < bfsQ.length; i++) {
      const u = bfsQ[i]
      const lu = levelByGroup.get(u) ?? 0
      for (const v of bidirAdj.get(u) || []) {
        if (!levelByGroup.has(v)) {
          levelByGroup.set(v, lu + 1)
          bfsQ.push(v)
        }
      }
    }
  }
  const maxAssignedLv = Math.max(0, ...levelByGroup.values())
  for (const n of allNodes) {
    if (!levelByGroup.has(n)) levelByGroup.set(n, maxAssignedLv + 1)
  }

  // 4. Assign stable 1-based topological order numbers to every node.
  const orderedNodes = [...allNodes].sort((a, b) => {
    const la = levelByGroup.get(a) ?? 0
    const lb = levelByGroup.get(b) ?? 0
    if (la !== lb) return la - lb
    return (declIdx.get(a) ?? 0) - (declIdx.get(b) ?? 0)
  })
  const nodeOrderByGroupId = new Map<string, number>()
  orderedNodes.forEach((gid, idx) => nodeOrderByGroupId.set(gid, idx + 1))

  // 5. Bucket active edges into ordered pipeline stages, feedback loops, and control signals.
  type Bucket = { key: string; sortKey: number; kind: 'data' | 'feedback' | 'control'; edges: DataFlowEdge[] }
  const bucketMap = new Map<string, Bucket>()
  const pushToBucket = (key: string, sortKey: number, kind: 'data' | 'feedback' | 'control', edge: DataFlowEdge) => {
    let b = bucketMap.get(key)
    if (!b) {
      b = { key, sortKey, kind, edges: [] }
      bucketMap.set(key, b)
    }
    b.edges.push(edge)
  }

  for (const e of activeEdges) {
    const lf = levelByGroup.get(e.fromGroupId) ?? 0
    const lt = levelByGroup.get(e.toGroupId) ?? 0
    if (e.style === 'dashed') {
      pushToBucket('control', 2_000_000, 'control', e)
    } else if (e.bidirectional) {
      const fInDag = directedNodes.has(e.fromGroupId)
      const tInDag = directedNodes.has(e.toGroupId)
      const stage = fInDag && !tInDag
        ? Math.max(0, lf - 1)
        : tInDag && !fInDag
          ? Math.max(0, lt - 1)
          : Math.min(lf, lt)
      pushToBucket(`stage:${stage}`, stage, 'data', e)
    } else if (backEdgeIds.has(e.id) || lf >= lt) {
      pushToBucket(`feedback:${lf}`, 1_000_000 + lf, 'feedback', e)
    } else {
      pushToBucket(`stage:${lf}`, lf, 'data', e)
    }
  }

  const sortedBuckets = [...bucketMap.values()].sort((a, b) => a.sortKey - b.sortKey)
  for (const b of sortedBuckets) {
    b.edges.sort((a, c) => {
      const fa = nodeOrderByGroupId.get(a.fromGroupId) ?? 0
      const fc = nodeOrderByGroupId.get(c.fromGroupId) ?? 0
      if (fa !== fc) return fa - fc
      const ta = nodeOrderByGroupId.get(a.toGroupId) ?? 0
      const tc = nodeOrderByGroupId.get(c.toGroupId) ?? 0
      if (ta !== tc) return ta - tc
      return (c.bitWidth ?? 0) - (a.bitWidth ?? 0) || a.id.localeCompare(c.id)
    })
  }

  const labelOf = (gid: string) => {
    const raw = opts.nameByGroupId?.get(gid) || opts.anchorByGroupId?.get(gid)?.name || gid.replace(/^mmd_/, '')
    const ord = nodeOrderByGroupId.get(gid)
    const badge = formatFlowOrderBadge(ord)
    return badge ? `${badge} ${raw}` : raw
  }

  const summarizeNodes = (gids: readonly string[]) => {
    if (gids.length === 0) return ''
    if (gids.length <= 2) return gids.map(labelOf).join(', ')
    return i18n.t('{{gids}}, {{gids2}} 외 {{gidCount}}', { gids: labelOf(gids[0]), gids2: labelOf(gids[1]), gidCount: gids.length - 2 })
  }

  const makeStep = (index: number, kind: 'data' | 'feedback' | 'control', edges: DataFlowEdge[]): DataFlowStep => {
    const fromSet = new Set<string>()
    const toSet = new Set<string>()
    const nodeSet = new Set<string>()
    let maxBitWidth: number | null = null
    let totalManhattan = 0
    let hasResolvedDist = false
    let hasDetour = false
    for (const e of edges) {
      fromSet.add(e.fromGroupId)
      toSet.add(e.toGroupId)
      nodeSet.add(e.fromGroupId)
      nodeSet.add(e.toGroupId)
      if (e.bitWidth && (maxBitWidth === null || e.bitWidth > maxBitWidth)) {
        maxBitWidth = e.bitWidth
      }
      if (opts.detourEdgeIds?.has(e.id)) hasDetour = true
      const a = opts.anchorByGroupId?.get(e.fromGroupId)
      const b = opts.anchorByGroupId?.get(e.toGroupId)
      if (a && b) {
        totalManhattan += Math.abs(b.x - a.x) + Math.abs(b.y - a.y)
        hasResolvedDist = true
      }
    }
    const fromGroupIds = [...fromSet]
    const toGroupIds = [...toSet]
    const arrow = edges.length === 1
      ? (edges[0].bidirectional ? '↔' : edges[0].style === 'thick' ? '⇒' : edges[0].style === 'dashed' ? '⇢' : '→')
      : kind === 'control' ? '⇢' : '→'
    const prefix = kind === 'feedback' ? `${i18n.t('피드백 ·')} ` : kind === 'control' ? `${i18n.t('제어 ·')} ` : ''
    const title = `${prefix}${summarizeNodes(fromGroupIds)} ${arrow} ${summarizeNodes(toGroupIds)}`
    return {
      index,
      title,
      kind,
      fromGroupIds,
      toGroupIds,
      nodeGroupIds: [...nodeSet],
      edges,
      maxBitWidth,
      totalManhattanUm: hasResolvedDist ? Math.round(totalManhattan) : null,
      hasDetour,
    }
  }

  const steps: DataFlowStep[] = []
  if (unit === 'edge') {
    for (const b of sortedBuckets) {
      for (const e of b.edges) {
        steps.push(makeStep(steps.length + 1, b.kind, [e]))
      }
    }
  } else {
    for (const b of sortedBuckets) {
      steps.push(makeStep(steps.length + 1, b.kind, b.edges))
    }
  }

  const edgeStepIndex = new Map<string, number>()
  const nodeFirstStepIndex = new Map<string, number>()
  for (const st of steps) {
    for (const e of st.edges) edgeStepIndex.set(e.id, st.index)
    for (const gid of st.nodeGroupIds) {
      if (!nodeFirstStepIndex.has(gid)) nodeFirstStepIndex.set(gid, st.index)
    }
  }

  return {
    unit,
    steps,
    nodeOrderByGroupId,
    edgeStepIndex,
    nodeFirstStepIndex,
  }
}

/**
 * Analyze physical Manhattan distances and detect 2-hop backtracking / detour chains
 * across active `flowEdges` using actual placed group anchors.
 */
export function analyzeDataFlowPlacement(
  flowEdges: readonly DataFlowEdge[],
  anchorByGroupId: ReadonlyMap<string, { x: number; y: number; name: string }>,
): DataFlowAnalysisSummary {
  const main = new Set(mainEdges(flowEdges))

  const edgeAnalyses: DataFlowEdgeAnalysis[] = []
  let resolvedEdges = 0
  let totalManhattanUm = 0
  let criticalManhattanUm = 0
  let maxEdgeUm = 0

  for (const edge of flowEdges) {
    const a = anchorByGroupId.get(edge.fromGroupId)
    const b = anchorByGroupId.get(edge.toGroupId)
    if (a && b) {
      const dx = b.x - a.x
      const dy = b.y - a.y
      const manhattan = Math.abs(dx) + Math.abs(dy)
      const euclidean = Math.hypot(dx, dy)
      resolvedEdges += 1
      totalManhattanUm += manhattan
      if (main.has(edge)) criticalManhattanUm += manhattan
      if (manhattan > maxEdgeUm) maxEdgeUm = manhattan
      edgeAnalyses.push({
        edge,
        fromName: a.name,
        toName: b.name,
        resolved: true,
        manhattanUm: Math.round(manhattan * 10) / 10,
        euclideanUm: Math.round(euclidean * 10) / 10,
        weightedScore: edge.bitWidth ? Math.round(manhattan * edge.bitWidth) : null,
        dxUm: Math.round(dx * 10) / 10,
        dyUm: Math.round(dy * 10) / 10,
      })
    } else {
      edgeAnalyses.push({
        edge,
        fromName: a?.name || edge.fromGroupId.replace(/^mmd_/, ''),
        toName: b?.name || edge.toGroupId.replace(/^mmd_/, ''),
        resolved: false,
        manhattanUm: null,
        euclideanUm: null,
        weightedScore: null,
        dxUm: null,
        dyUm: null,
      })
    }
  }

  // Detect 2-hop backtracking/detour on directed pipeline data edges (exclude control/dashed & local bidirectional SRAM taps)
  const dataOnly = edgeAnalyses.filter(
    ea => ea.resolved && ea.edge.style !== 'dashed' && !ea.edge.bidirectional,
  )
  const outByGroup = new Map<string, DataFlowEdgeAnalysis[]>()
  for (const ea of dataOnly) {
    const list = outByGroup.get(ea.edge.fromGroupId) || []
    list.push(ea)
    outByGroup.set(ea.edge.fromGroupId, list)
  }

  const detours: DataFlowDetourWarning[] = []
  const detourEdgeIds = new Set<string>()
  const seenTriples = new Set<string>()

  for (const e1 of dataOnly) {
    const nextEdges = outByGroup.get(e1.edge.toGroupId) || []
    for (const e2 of nextEdges) {
      if (e2.edge.toGroupId === e1.edge.fromGroupId) continue
      const tripleKey = `${e1.edge.fromGroupId}->${e1.edge.toGroupId}->${e2.edge.toGroupId}`
      if (seenTriples.has(tripleKey)) continue
      const a = anchorByGroupId.get(e1.edge.fromGroupId)
      const b = anchorByGroupId.get(e1.edge.toGroupId)
      const c = anchorByGroupId.get(e2.edge.toGroupId)
      if (!a || !b || !c) continue
      const vx1 = b.x - a.x
      const vy1 = b.y - a.y
      const vx2 = c.x - b.x
      const vy2 = c.y - b.y
      const len1 = Math.hypot(vx1, vy1)
      const len2 = Math.hypot(vx2, vy2)
      if (len1 < 25 || len2 < 25) continue
      const cosTheta = Math.max(-1, Math.min(1, (vx1 * vx2 + vy1 * vy2) / (len1 * len2)))
      const turnAngleDeg = Math.round((Math.acos(cosTheta) * 180) / Math.PI)
      const m1 = Math.abs(vx1) + Math.abs(vy1)
      const m2 = Math.abs(vx2) + Math.abs(vy2)
      const mDirect = Math.abs(c.x - a.x) + Math.abs(c.y - a.y)
      const totalM = m1 + m2
      const extraUm = Math.max(0, totalM - mDirect)
      const detourRatio = totalM / Math.max(mDirect, 20)
      const isBacktrack = (turnAngleDeg >= 130 && extraUm >= 100) || (detourRatio >= 2.5 && extraUm >= 150)
      if (!isBacktrack) continue
      seenTriples.add(tripleKey)
      detourEdgeIds.add(e1.edge.id)
      detourEdgeIds.add(e2.edge.id)
      detours.push({
        id: tripleKey,
        fromGroupId: e1.edge.fromGroupId,
        viaGroupId: e1.edge.toGroupId,
        toGroupId: e2.edge.toGroupId,
        edgeIds: [e1.edge.id, e2.edge.id],
        fromName: a.name,
        viaName: b.name,
        toName: c.name,
        totalManhattanUm: Math.round(totalM),
        directManhattanUm: Math.round(mDirect),
        extraUm: Math.round(extraUm),
        detourRatio: Math.round(detourRatio * 100) / 100,
        turnAngleDeg,
      })
    }
  }

  detours.sort((a, b) => (b.extraUm - a.extraUm) || (b.detourRatio - a.detourRatio))

  return {
    totalEdges: flowEdges.length,
    resolvedEdges,
    totalManhattanUm: Math.round(totalManhattanUm),
    criticalManhattanUm: Math.round(criticalManhattanUm),
    maxEdgeUm: Math.round(maxEdgeUm),
    edges: edgeAnalyses,
    detours,
    detourEdgeIds,
  }
}

export interface DetourPlace {
  viaGroupId: string
  viaName: string
  /** Detours through this block, worst first. */
  paths: DataFlowDetourWarning[]
}

/** Detours by the block they pass through, worst first: they share the one block to look at. */
export function detourPlaces(detours: readonly DataFlowDetourWarning[]): DetourPlace[] {
  const places = new Map<string, DetourPlace>()
  for (const d of detours) {
    const place = places.get(d.viaGroupId)
    if (place) place.paths.push(d)
    else places.set(d.viaGroupId, { viaGroupId: d.viaGroupId, viaName: d.viaName, paths: [d] })
  }
  return [...places.values()]
}

/** Arrows to mark on the drawing: the detours at least half as long as the worst one, so that the mark stays rare. */
export function worstDetourEdgeIds(detours: readonly DataFlowDetourWarning[]): Set<string> {
  const worst = Math.max(0, ...detours.map(d => d.extraUm))
  return new Set(detours.filter(d => d.extraUm >= worst / 2).flatMap(d => d.edgeIds))
}

/** Normalize raw `flowEdges` from API / saved view config safely. */
export function normalizeDataFlowEdges(raw: unknown): DataFlowEdge[] {
  if (!Array.isArray(raw)) return []
  const out: DataFlowEdge[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= MERMAID_MAX_EDGES || !item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const fromGroupId = typeof rec.fromGroupId === 'string' ? rec.fromGroupId.trim().slice(0, 80) : ''
    const toGroupId = typeof rec.toGroupId === 'string' ? rec.toGroupId.trim().slice(0, 80) : ''
    if (!fromGroupId || !toGroupId || fromGroupId === toGroupId) continue
    const style: DataFlowEdgeStyle = rec.style === 'thick' || rec.style === 'dashed' ? rec.style : 'normal'
    const baseId = typeof rec.id === 'string' && rec.id.trim()
      ? rec.id.trim().slice(0, 180)
      : `grp:${fromGroupId}->grp:${toGroupId}`
    let id = baseId
    let n = 1
    while (seen.has(id)) {
      id = `${baseId}#${n++}`
    }
    seen.add(id)
    const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 80) : ''
    const bitWidthRaw = typeof rec.bitWidth === 'number' && Number.isFinite(rec.bitWidth) && rec.bitWidth > 0
      ? Math.round(rec.bitWidth)
      : parseEdgeBitWidth(label)
    out.push({
      id,
      fromGroupId,
      toGroupId,
      ...(label ? { label } : {}),
      style,
      ...(rec.bidirectional ? { bidirectional: true } : {}),
      ...(bitWidthRaw ? { bitWidth: bitWidthRaw } : {}),
    })
  }
  return out
}

/**
 * Generate a ready-to-apply Mermaid starter template from the currently loaded
 * Sub-block scene's real top modules, SRAMs, and IO pin prefixes (or clean generic sample).
 */
export function buildStarterMermaidFromScene(ctx: ResolveMermaidContext): string {
  const sep = ctx.cellPackStore?.index.hier_separator || '/'
  const topModules: { name: string; path: string }[] = []
  if (ctx.cellPackStore) {
    const sorted = [...ctx.cellPackStore.treeRoots]
      .filter(t => t.node.name && t.node.name !== '(top)')
      .sort((a, b) => b.subtreeCellCount - a.subtreeCellCount)
    for (const t of sorted.slice(0, 4)) {
      topModules.push({ name: t.node.name, path: t.node.path })
    }
  } else if (ctx.scene?.module_regions?.length) {
    const sorted = [...ctx.scene.module_regions].sort((a, b) => b.cell_count - a.cell_count)
    for (const mr of sorted.slice(0, 4)) {
      topModules.push({ name: mr.hier_path.split(sep).pop() || mr.hier_path, path: mr.hier_path })
    }
  }

  const srams = (ctx.macros || []).filter(m => m.kind === 'sram')
  const sramPrefix = (() => {
    if (!srams.length) return ''
    const leaf = srams[0].inst_name.split(sep).pop() || srams[0].inst_name
    const m = /^([A-Za-z_]+[A-Za-z0-9_]{2,18})/.exec(leaf)
    return m ? `*${m[1]}*` : `*${leaf}*`
  })()

  const pins = ctx.scene?.pins || []
  const pickPinPrefix = (dir: 'INPUT' | 'OUTPUT'): string => {
    const dirPins = pins.filter(p => p.direction === dir)
    if (!dirPins.length) return ''
    const counts = new Map<string, number>()
    for (const p of dirPins) {
      const tok = p.name.replace(/\[\d+\]$/, '').split('_')[0]
      if (tok && tok.length >= 2) counts.set(tok, (counts.get(tok) || 0) + 1)
    }
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
    return best ? `pin:${best[0]}*` : `pin:${dirPins[0].name.replace(/\[\d+\]$/, '')}*`
  }

  const inPin = pickPinPrefix('INPUT')
  const outPin = pickPinPrefix('OUTPUT')

  if (topModules.length >= 2) {
    const lines: string[] = ['flowchart LR']
    if (inPin) lines.push(`  IN(("Input Port<br/>${inPin}"))`)
    const modIds: string[] = []
    topModules.forEach((m, idx) => {
      const id = `M${idx + 1}`
      modIds.push(id)
      lines.push(`  ${id}["${m.name}<br/>${m.path}"]`)
    })
    if (sramPrefix) {
      lines.push(`  MEM[("SRAM Bank<br/>sram:${sramPrefix}")]`)
    }
    if (outPin) lines.push(`  OUT(("Output Port<br/>${outPin}"))`)
    lines.push('')
    if (inPin) lines.push(`  IN ==>|in| ${modIds[0]}`)
    for (let i = 0; i < modIds.length - 1; i++) {
      lines.push(`  ${modIds[i]} ==> ${modIds[i + 1]}`)
    }
    if (sramPrefix) {
      const midId = modIds[Math.floor(modIds.length / 2)]
      lines.push(`  MEM <-->|mem| ${midId}`)
    }
    if (outPin) lines.push(`  ${modIds[modIds.length - 1]} ==>|out| OUT`)
    if (modIds.length >= 3) {
      lines.push(`  ${modIds[modIds.length - 1]} -.->|ctrl| ${modIds[0]}`)
    }
    return lines.join('\n')
  }

  return [
    'flowchart LR',
    '  IN(("AXI In<br/>pin:axi_r*"))',
    '  OUT(("AXI Out<br/>pin:axi_w*"))',
    '',
    '  subgraph Input_Stage',
    '    DMA_RD["DMA Read<br/>*u_dma_rd*"]',
    '    IBUF[("Input SRAM<br/>*u_sram_ibuf_*")]',
    '  end',
    '',
    '  subgraph Core_Stage',
    '    PE["Compute Core<br/>*u_pe_core*"]',
    '    WBUF[("Weight SRAM<br/>*u_sram_wbuf_*")]',
    '  end',
    '',
    '  DMA_WR["DMA Write<br/>*u_dma_wr*"]',
    '',
    '  IN ==>|256b| DMA_RD',
    '  DMA_RD ==>|256b| IBUF',
    '  IBUF ==>|128b| PE',
    '  WBUF <-->|256b| PE',
    '  PE ==>|128b| DMA_WR',
    '  DMA_WR ==>|256b| OUT',
    '  DMA_WR -.->|done| DMA_RD',
  ].join('\n')
}
