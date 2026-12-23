/**
 * Sub-block Mermaid Data-path parser, physical auto-mapper, pin-group resolver,
 * and placement geometry analyzer (distance & 2-hop backtracking/detour checks).
 *
 * Supports standard Mermaid `flowchart LR|TD|TB|RL|BT` and `graph ...` syntax:
 *  - Node shapes:
 *      [Label]               -> std-cell hierarchy module
 *      [(Label)]             -> SRAM / Hard Macro
 *      ((Label)) / ([Label]) -> block boundary IO pin group
 *      {Label}               -> mux / arbiter / branch point
 *  - Multi-line labels (`<br/>`, `<br>`, `\n`, or literal newline):
 *      line 1 = display label, lines 2..N = comma/semicolon-separated match patterns
 *      optional prefixes: `pin:`, `sram:`, `macro:`, `inst:`, `mod:`
 *  - Comment map directives: `%% @map NODE_ID = pattern1, pattern2`
 *  - Comment link directives: `%% @link NODE_A NODE_B = 128` replaces every link between the two (0 removes them)
 *  - Edge styles: `==>` (thick/critical), `-->` (normal), `-.->` (dashed/control),
 *    bidirectional `<-->` / `<==>` / `<-.->`, pipe & inline labels (`-->|128b|`, `-- 128b -->`),
 *    chained edges (`A --> B ==> C`), and `&` fan-out/fan-in (`A & B --> C`).
 *  - `subgraph ... end` blocks (for domain grouping / palette hints).
 */

import { compileSearchPattern, scoreMatch } from './checklistReuse'
import type { CellPackStore, CellTreeNode } from './cellPack'
import type { CellNamePackStore } from './cellNamePack'
import { MODULE_PALETTE, type ModuleLayer } from './moduleContours'
import type { EffectiveMacroBox, FloorplanScene, PinMarker } from './floorplanApi'

export type DataFlowEdgeStyle = 'thick' | 'normal' | 'dashed'
export type MermaidNodeKind = 'module' | 'sram' | 'pin' | 'mux'
export type MermaidDirection = 'LR' | 'RL' | 'TD' | 'TB' | 'BT'
export type MermaidMatchConfidence = 'pattern' | 'fuzzy' | 'unmapped'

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
  rawLabel: string
  kind: MermaidNodeKind
  patterns: string[]
  subgraph: string | null
  order: number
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
  matchedKind: 'module' | 'sram' | 'pin' | 'mixed' | 'none'
  matchedPaths: string[]
  matchedMacroCount: number
  matchedModuleCount: number
  matchedPinCount: number
  layers: ModuleLayer[]
}

export interface MermaidResolveResult {
  parsed: MermaidParseResult
  nodes: ResolvedMermaidNode[]
  moduleLayers: ModuleLayer[]
  flowEdges: DataFlowEdge[]
  mappedCount: number
  unmappedNodes: ResolvedMermaidNode[]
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

export const MERMAID_MAX_SOURCE_LEN = 24_000
export const MERMAID_MAX_NODES = 80
export const MERMAID_MAX_EDGES = 160

/** Build deterministic ModuleLayer groupId from a Mermaid node ID. */
export function mermaidNodeGroupId(nodeId: string): string {
  const safe = nodeId.trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
  return `mmd_${safe || 'node'}`
}

/** Extract bit-width integer (e.g. `256b`, `128-bit`, `AXI 64bit`) from an edge label. */
export function parseEdgeBitWidth(label: string | undefined | null): number | null {
  if (!label) return null
  const m = /(?:^|[^\w])(\d{1,5})\s*(?:-?\s*bits?|-?b)(?:$|[^\w])/i.exec(label)
  if (!m) return null
  const n = Number.parseInt(m[1], 10)
  return Number.isFinite(n) && n > 0 && n <= 65536 ? n : null
}

/** Resolve one or more comma-separated `pin:` patterns against `scene.pins`. */
export function resolvePinPattern(
  rawPathOrPattern: string,
  pins: readonly PinMarker[] | undefined,
): PinMarker[] {
  if (!pins || pins.length === 0) return []
  const stripped = rawPathOrPattern.trim().replace(/^pin:/i, '').trim()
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

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

function unwrapMermaidSource(raw: string): string {
  const trimmed = raw.slice(0, MERMAID_MAX_SOURCE_LEN).trim()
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
  let bracketDepth = 0

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    const prev = i > 0 ? normalized[i - 1] : ''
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
      if (ch === '\n' || (ch === ';' && bracketDepth === 0)) {
        const s = cur.trim()
        if (s) stmts.push(s)
        cur = ''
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

function splitLabelAndPatterns(rawLabel: string, fallbackId: string): { label: string; patterns: string[]; inferredPin?: boolean; inferredSram?: boolean } {
  const unquoted = stripOuterQuotes(rawLabel)
  const lines = unquoted
    .split(/(?:<br\s*\/?>|\\n|\n)/gi)
    .map(s => s.trim())
    .filter(Boolean)

  if (lines.length === 0) {
    return { label: fallbackId, patterns: [] }
  }
  if (lines.length >= 2) {
    const label = lines[0]
    const patterns = lines
      .slice(1)
      .flatMap(l => l.split(/[,;]+/))
      .map(s => s.trim())
      .filter(Boolean)
    const inferredPin = patterns.length > 0 && patterns.every(p => /^pin:/i.test(p))
    const inferredSram = patterns.length > 0 && patterns.every(p => /^(?:sram|macro):/i.test(p))
    return { label, patterns, inferredPin, inferredSram }
  }

  const single = lines[0]
  if (/^(?:pin|sram|macro|inst|mod):/i.test(single) || /[*?/]/.test(single)) {
    const cleanLbl = single
      .replace(/^(?:pin|sram|macro|inst|mod):/i, '')
      .replace(/^[*?/\s]+|[*?/\s]+$/g, '')
      .split('/')
      .pop() || single
    return {
      label: cleanLbl || fallbackId,
      patterns: single.split(/[,;]+/).map(s => s.trim()).filter(Boolean),
      inferredPin: /^pin:/i.test(single),
      inferredSram: /^(?:sram|macro):/i.test(single),
    }
  }
  return { label: single, patterns: [] }
}

interface ParsedNodeToken {
  id: string
  hasDecl: boolean
  kind: MermaidNodeKind
  rawLabel: string
  label: string
  patterns: string[]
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

function parseNodeToken(rawToken: string): ParsedNodeToken | null {
  // Strip trailing Mermaid class shorthand (`:::myClass`)
  const cleaned = rawToken.trim().replace(/:::[A-Za-z0-9_-]+$/g, '').trim()
  if (!cleaned) return null
  const idMatch = /^([A-Za-z0-9_.-]+)(.*)$/s.exec(cleaned)
  if (!idMatch) return null
  const id = idMatch[1]
  const rest = idMatch[2].trim()
  if (!rest) {
    return { id, hasDecl: false, kind: 'module', rawLabel: id, label: id, patterns: [] }
  }
  for (const sh of NODE_SHAPES) {
    if (rest.startsWith(sh.open) && rest.endsWith(sh.close) && rest.length >= sh.open.length + sh.close.length) {
      const inner = rest.slice(sh.open.length, rest.length - sh.close.length).trim()
      const parsed = splitLabelAndPatterns(inner, id)
      let kind = sh.kind
      if (parsed.inferredPin) kind = 'pin'
      else if (parsed.inferredSram) kind = 'sram'
      return {
        id,
        hasDecl: true,
        kind,
        rawLabel: inner,
        label: parsed.label,
        patterns: parsed.patterns,
      }
    }
  }
  return { id, hasDecl: false, kind: 'module', rawLabel: id, label: id, patterns: [] }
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
  const commentMaps = new Map<string, string[]>()
  const commentLinks: { a: string; b: string; bits: number }[] = []

  if (!src) {
    return { direction, nodes: [], edges: [], subgraphs: [], warnings: [] }
  }

  const upsertNode = (tok: ParsedNodeToken) => {
    const curSg = subgraphStack.length > 0 ? subgraphStack[subgraphStack.length - 1] : null
    let existing = nodeMap.get(tok.id)
    if (!existing) {
      if (nodeOrder.length >= MERMAID_MAX_NODES) return null
      existing = {
        id: tok.id,
        groupId: mermaidNodeGroupId(tok.id),
        label: tok.label,
        rawLabel: tok.rawLabel,
        kind: tok.kind,
        patterns: [...tok.patterns],
        subgraph: curSg ? curSg.title : null,
        order: nodeOrder.length,
      }
      nodeMap.set(tok.id, existing)
      nodeOrder.push(tok.id)
    } else if (tok.hasDecl) {
      existing.label = tok.label
      existing.rawLabel = tok.rawLabel
      existing.kind = tok.kind
      if (tok.patterns.length > 0) {
        const seen = new Set(existing.patterns)
        for (const p of tok.patterns) {
          if (!seen.has(p)) {
            existing.patterns.push(p)
            seen.add(p)
          }
        }
      }
    }
    if (curSg && !existing.subgraph) existing.subgraph = curSg.title
    if (curSg && !curSg.nodeIds.includes(tok.id)) curSg.nodeIds.push(tok.id)
    return existing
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

    // Ignore styling / layout / directive statements
    if (/^(?:direction|classDef|class|style|linkStyle|click|accTitle|accDescr)\b/i.test(line)) {
      continue
    }

    // Subgraph open/close
    const sgMatch = /^subgraph\s+(.+)$/i.exec(line)
    if (sgMatch) {
      const body = sgMatch[1].trim()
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
      const sg: MermaidSubgraphInfo = { id: sgId, title: sgTitle, nodeIds: [] }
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
          if (edges.length >= MERMAID_MAX_EDGES) break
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

  // Merge any `%% @map` comment patterns into nodes
  for (const [nid, pats] of commentMaps.entries()) {
    const nd = nodeMap.get(nid)
    if (!nd) continue
    const seen = new Set(nd.patterns)
    for (const p of pats) {
      if (!seen.has(p)) {
        nd.patterns.push(p)
        seen.add(p)
      }
    }
    if (nd.patterns.every(p => /^pin:/i.test(p))) nd.kind = 'pin'
    else if (nd.patterns.every(p => /^(?:sram|macro):/i.test(p))) nd.kind = 'sram'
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
    warnings.push('헤더(flowchart LR 등)가 생략되어 기본 LR 방향으로 해석했습니다.')
  }
  if (nodeOrder.length === 0) {
    warnings.push('해석 가능한 Mermaid 노드나 화살표를 찾지 못했습니다.')
  } else if (edges.length === 0) {
    warnings.push('연결 화살표(-->, ==>, -.->)가 없어 노드 색칠만 적용됩니다.')
  }

  return {
    direction,
    nodes: nodeOrder.map(id => nodeMap.get(id)!),
    edges,
    subgraphs,
    warnings,
  }
}

interface FlatHierEntry {
  path: string
  leafName: string
  cellCount: number
}

function stripCommonInstPrefix(s: string): string {
  return s.toLowerCase().replace(/^(?:u|i|inst|blk|sub|mod)_+/i, '')
}

function normAlphaNum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Drop descendant hierarchy paths when an ancestor path is already selected, preventing double counting. */
function collapseRedundantDescendants(paths: string[], sep: string): string[] {
  if (paths.length <= 1) return paths
  const sorted = [...new Set(paths)].sort((a, b) => a.length - b.length || a.localeCompare(b))
  const kept: string[] = []
  for (const p of sorted) {
    const covered = kept.some(anc => p === anc || p.startsWith(anc + sep))
    if (!covered) kept.push(p)
  }
  return kept
}

function pickNodeColor(node: MermaidParsedNode, idx: number, subgraphColorMap: Map<string, string>): string {
  // Distinct per-node color from MODULE_PALETTE keeps adjacent blocks visually separable on the floorplan.
  // Subgraphs still have stable palette offsets when desired, while avoiding identical adjacent colors.
  void subgraphColorMap
  return MODULE_PALETTE[idx % MODULE_PALETTE.length]
}

export interface ResolveMermaidContext {
  scene: FloorplanScene | null
  cellPackStore?: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  macros: readonly EffectiveMacroBox[]
}

/**
 * Auto-map parsed Mermaid nodes onto actual Floorplan std-cell hierarchies,
 * Hard Macros/SRAMs, and boundary IO pins.
 */
export function resolveMermaidToFloorplan(
  rawSourceOrParsed: string | MermaidParseResult,
  ctx: ResolveMermaidContext,
  overridePatternsByNodeId?: Readonly<Record<string, string>>,
): MermaidResolveResult {
  const parsed = typeof rawSourceOrParsed === 'string'
    ? parseMermaidDataPath(rawSourceOrParsed)
    : rawSourceOrParsed

  const sep = ctx.cellPackStore?.index.hier_separator || '/'
  const pins = ctx.scene?.pins || []
  const macros = ctx.macros || []
  const sramMacros = macros.filter(m => m.kind === 'sram')

  // Build flat std-cell hierarchy list from CellPackStore (or module_regions fallback)
  const flatModules: FlatHierEntry[] = []
  const flatModuleSet = new Set<string>()
  if (ctx.cellPackStore) {
    const walk = (nodes: CellTreeNode[]) => {
      for (const t of nodes) {
        if (!flatModuleSet.has(t.node.path)) {
          flatModuleSet.add(t.node.path)
          flatModules.push({ path: t.node.path, leafName: t.node.name, cellCount: t.subtreeCellCount })
        }
        if (t.children.length) walk(t.children)
      }
    }
    walk(ctx.cellPackStore.treeRoots)
  } else {
    for (const mr of (ctx.scene?.module_regions || [])) {
      if (!flatModuleSet.has(mr.hier_path)) {
        flatModuleSet.add(mr.hier_path)
        flatModules.push({
          path: mr.hier_path,
          leafName: mr.hier_path.split(sep).pop() || mr.hier_path,
          cellCount: mr.cell_count,
        })
      }
    }
  }

  const hierTree = ctx.cellNamePackStore?.hierTree || null

  const matchModulesByPattern = (rawPat: string, cap = 32): string[] => {
    const pat = compileSearchPattern(rawPat)
    if (!pat) return []
    const hits: { path: string; score: number }[] = []
    for (const inst of flatModules) {
      const sc = scoreMatch(inst.path, inst.leafName, pat)
      if (sc !== null) hits.push({ path: inst.path, score: sc })
    }
    if (hits.length === 0 && hierTree) {
      const deep = hierTree.searchNodes(rawPat, { limit: cap })
      for (const it of deep.items) {
        hits.push({ path: it.path, score: it.score })
      }
    }
    hits.sort((a, b) => (b.score - a.score) || (a.path.length - b.path.length) || a.path.localeCompare(b.path))
    return collapseRedundantDescendants(hits.slice(0, cap).map(h => h.path), sep)
  }

  const matchMacrosByPattern = (rawPat: string, preferSramOnly: boolean, cap = 64): string[] => {
    const pat = compileSearchPattern(rawPat)
    if (!pat) return []
    const runPool = (pool: readonly EffectiveMacroBox[]) => {
      const hits: { path: string; score: number }[] = []
      for (const m of pool) {
        const leaf = m.inst_name.split(sep).pop() || m.inst_name
        const sc = scoreMatch(m.inst_name, leaf, pat)
        if (sc !== null) hits.push({ path: m.inst_name, score: sc })
      }
      hits.sort((a, b) => (b.score - a.score) || (a.path.length - b.path.length) || a.path.localeCompare(b.path))
      return hits.slice(0, cap).map(h => h.path)
    }
    if (preferSramOnly && sramMacros.length > 0) {
      const sramHits = runPool(sramMacros)
      if (sramHits.length > 0) return sramHits
    }
    return runPool(macros)
  }

  const fuzzyMatchBest = (node: MermaidParsedNode): {
    kind: 'module' | 'sram' | 'pin' | 'none'
    paths: string[]
    pinPattern?: string
    pinCount?: number
  } => {
    const cands = [node.id, node.label]
      .map(s => s.trim())
      .filter(s => s.length >= 2)
    const tokens: string[] = []
    const seenTok = new Set<string>()
    for (const c of cands) {
      for (const t of [c, stripCommonInstPrefix(c), normAlphaNum(c)]) {
        if (t.length >= 2 && !seenTok.has(t)) {
          seenTok.add(t)
          tokens.push(t)
        }
      }
    }
    if (tokens.length === 0) return { kind: 'none', paths: [] }

    const tryPins = () => {
      for (const tok of tokens) {
        const matched = resolvePinPattern(`*${tok}*`, pins)
        if (matched.length > 0 && matched.length < Math.max(20, pins.length * 0.6)) {
          return { kind: 'pin' as const, paths: [`pin:*${tok}*`], pinPattern: `pin:*${tok}*`, pinCount: matched.length }
        }
      }
      return null
    }
    const tryMacros = (preferSram: boolean) => {
      const pool = preferSram && sramMacros.length > 0 ? sramMacros : macros
      for (const tok of tokens) {
        const hits: { path: string; score: number }[] = []
        for (const m of pool) {
          const leaf = m.inst_name.split(sep).pop() || m.inst_name
          const normLeaf = normAlphaNum(stripCommonInstPrefix(leaf))
          const normFull = normAlphaNum(m.inst_name)
          const tokNorm = normAlphaNum(tok)
          if (!tokNorm) continue
          if (normLeaf === tokNorm) hits.push({ path: m.inst_name, score: 1000 })
          else if (normLeaf.includes(tokNorm)) hits.push({ path: m.inst_name, score: 650 })
          else if (tokNorm.length >= 3 && normFull.includes(tokNorm)) hits.push({ path: m.inst_name, score: 420 })
        }
        if (hits.length > 0) {
          hits.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path))
          const topScore = hits[0].score
          const best = hits.filter(h => h.score >= topScore - 50).slice(0, 32).map(h => h.path)
          return { kind: 'sram' as const, paths: best }
        }
      }
      return null
    }
    const tryModules = () => {
      for (const tok of tokens) {
        const tokNorm = normAlphaNum(tok)
        if (tokNorm.length < 2) continue
        const hits: { path: string; score: number }[] = []
        for (const inst of flatModules) {
          const leafNorm = normAlphaNum(stripCommonInstPrefix(inst.leafName))
          if (leafNorm === tokNorm) hits.push({ path: inst.path, score: 1000 })
          else if (tokNorm.length >= 3 && leafNorm.includes(tokNorm)) hits.push({ path: inst.path, score: 650 })
        }
        if (hits.length === 0 && hierTree && tokNorm.length >= 3) {
          const deep = hierTree.searchNodes(`*${tok}*`, { limit: 12 })
          for (const it of deep.items) hits.push({ path: it.path, score: it.score })
        }
        if (hits.length > 0) {
          hits.sort((a, b) => (b.score - a.score) || (a.path.length - b.path.length) || a.path.localeCompare(b.path))
          const topScore = hits[0].score
          const collapsed = collapseRedundantDescendants(
            hits.filter(h => h.score >= topScore - 60).slice(0, 16).map(h => h.path),
            sep,
          )
          return { kind: 'module' as const, paths: collapsed }
        }
      }
      return null
    }

    if (node.kind === 'pin') return tryPins() || tryModules() || tryMacros(false) || { kind: 'none', paths: [] }
    if (node.kind === 'sram') return tryMacros(true) || tryModules() || { kind: 'none', paths: [] }
    return tryModules() || tryMacros(false) || tryPins() || { kind: 'none', paths: [] }
  }

  const subgraphColorMap = new Map<string, string>()
  const resolvedNodes: ResolvedMermaidNode[] = []
  const allLayers: ModuleLayer[] = []
  const claimedLayerKey = new Set<string>()

  parsed.nodes.forEach((node, idx) => {
    const color = pickNodeColor(node, idx, subgraphColorMap)
    const overridePat = overridePatternsByNodeId?.[node.id]?.trim()
    const explicitPatterns = overridePat
      ? overridePat.split(/[,;]+/).map(s => s.trim()).filter(Boolean)
      : node.patterns

    const layers: ModuleLayer[] = []
    let matchedMacroCount = 0
    let matchedModuleCount = 0
    let matchedPinCount = 0
    const pinPatternsCollected: string[] = []
    let confidence: MermaidMatchConfidence = 'unmapped'

    const pushLayer = (layer: ModuleLayer) => {
      const dedupKey = `${layer.isPin ? 'P' : layer.isMacro ? 'M' : 'I'}:${layer.path}`
      if (claimedLayerKey.has(dedupKey)) return
      claimedLayerKey.add(dedupKey)
      layers.push(layer)
    }

    if (explicitPatterns.length > 0) {
      for (const rawPat of explicitPatterns) {
        const lower = rawPat.toLowerCase()
        if (lower.startsWith('pin:')) {
          const cleanPinPat = rawPat.slice(4).trim()
          const matchedPins = resolvePinPattern(cleanPinPat, pins)
          if (matchedPins.length > 0) {
            pinPatternsCollected.push(cleanPinPat)
            matchedPinCount += matchedPins.length
          }
          continue
        }
        if (lower.startsWith('sram:') || lower.startsWith('macro:')) {
          const clean = rawPat.slice(rawPat.indexOf(':') + 1).trim()
          const hits = matchMacrosByPattern(clean, lower.startsWith('sram:'))
          for (const h of hits) {
            pushLayer({
              path: h,
              color,
              groupId: node.groupId,
              groupName: node.label,
              isMacro: true,
              matchPattern: rawPat,
            })
            matchedMacroCount += 1
          }
          continue
        }
        if (lower.startsWith('inst:') || lower.startsWith('mod:')) {
          const clean = rawPat.slice(rawPat.indexOf(':') + 1).trim()
          const hits = matchModulesByPattern(clean)
          for (const h of hits) {
            pushLayer({
              path: h,
              color,
              groupId: node.groupId,
              groupName: node.label,
              matchPattern: rawPat,
            })
            matchedModuleCount += 1
          }
          continue
        }

        // Unprefixed explicit pattern: order search by node shape hint
        if (node.kind === 'pin') {
          const matchedPins = resolvePinPattern(rawPat, pins)
          if (matchedPins.length > 0) {
            pinPatternsCollected.push(rawPat)
            matchedPinCount += matchedPins.length
            continue
          }
        }
        if (node.kind === 'sram') {
          const mHits = matchMacrosByPattern(rawPat, true)
          if (mHits.length > 0) {
            for (const h of mHits) {
              pushLayer({
                path: h,
                color,
                groupId: node.groupId,
                groupName: node.label,
                isMacro: true,
                matchPattern: rawPat,
              })
              matchedMacroCount += 1
            }
            continue
          }
        }
        const modHits = matchModulesByPattern(rawPat)
        if (modHits.length > 0) {
          for (const h of modHits) {
            pushLayer({
              path: h,
              color,
              groupId: node.groupId,
              groupName: node.label,
              matchPattern: rawPat,
            })
            matchedModuleCount += 1
          }
          continue
        }
        const macFallback = matchMacrosByPattern(rawPat, false)
        if (macFallback.length > 0) {
          for (const h of macFallback) {
            pushLayer({
              path: h,
              color,
              groupId: node.groupId,
              groupName: node.label,
              isMacro: true,
              matchPattern: rawPat,
            })
            matchedMacroCount += 1
          }
          continue
        }
        const pinFallback = resolvePinPattern(rawPat, pins)
        if (pinFallback.length > 0) {
          pinPatternsCollected.push(rawPat)
          matchedPinCount += pinFallback.length
        }
      }

      if (pinPatternsCollected.length > 0) {
        const combined = `pin:${pinPatternsCollected.join(',')}`
        pushLayer({
          path: combined,
          color,
          groupId: node.groupId,
          groupName: node.label,
          isPin: true,
          matchPattern: combined,
        })
      }
      if (layers.length > 0) confidence = 'pattern'
    } else {
      const fz = fuzzyMatchBest(node)
      if (fz.kind === 'pin' && fz.pinPattern) {
        pushLayer({
          path: fz.pinPattern,
          color,
          groupId: node.groupId,
          groupName: node.label,
          isPin: true,
          matchPattern: fz.pinPattern,
        })
        matchedPinCount = fz.pinCount || 0
        confidence = 'fuzzy'
      } else if (fz.kind === 'sram' && fz.paths.length > 0) {
        for (const h of fz.paths) {
          pushLayer({
            path: h,
            color,
            groupId: node.groupId,
            groupName: node.label,
            isMacro: true,
          })
          matchedMacroCount += 1
        }
        confidence = 'fuzzy'
      } else if (fz.kind === 'module' && fz.paths.length > 0) {
        for (const h of fz.paths) {
          pushLayer({
            path: h,
            color,
            groupId: node.groupId,
            groupName: node.label,
          })
          matchedModuleCount += 1
        }
        confidence = 'fuzzy'
      }
    }

    const kindFlags = [matchedModuleCount > 0, matchedMacroCount > 0, matchedPinCount > 0].filter(Boolean).length
    const matchedKind: ResolvedMermaidNode['matchedKind'] =
      kindFlags === 0
        ? 'none'
        : kindFlags > 1
          ? 'mixed'
          : matchedPinCount > 0
            ? 'pin'
            : matchedMacroCount > 0
              ? 'sram'
              : 'module'

    allLayers.push(...layers)
    resolvedNodes.push({
      node,
      color,
      confidence,
      matchedKind,
      matchedPaths: layers.map(l => l.path),
      matchedMacroCount,
      matchedModuleCount,
      matchedPinCount,
      layers,
    })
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

  const unmappedNodes = resolvedNodes.filter(r => r.layers.length === 0)
  return {
    parsed,
    nodes: resolvedNodes,
    moduleLayers: allLayers,
    flowEdges,
    mappedCount: resolvedNodes.length - unmappedNodes.length,
    unmappedNodes,
  }
}

/**
 * Analyze physical Manhattan distances and detect 2-hop backtracking / detour chains
 * across active `flowEdges` using actual placed group anchors.
 */
export function analyzeDataFlowPlacement(
  flowEdges: readonly DataFlowEdge[],
  anchorByGroupId: ReadonlyMap<string, { x: number; y: number; name: string }>,
  opts?: { includeControlEdges?: boolean },
): DataFlowAnalysisSummary {
  const includeControl = opts?.includeControlEdges !== false
  const activeEdges = includeControl ? flowEdges : flowEdges.filter(e => e.style !== 'dashed')

  const edgeAnalyses: DataFlowEdgeAnalysis[] = []
  let resolvedEdges = 0
  let totalManhattanUm = 0
  let criticalManhattanUm = 0
  let maxEdgeUm = 0

  for (const edge of activeEdges) {
    const a = anchorByGroupId.get(edge.fromGroupId)
    const b = anchorByGroupId.get(edge.toGroupId)
    if (a && b) {
      const dx = b.x - a.x
      const dy = b.y - a.y
      const manhattan = Math.abs(dx) + Math.abs(dy)
      const euclidean = Math.hypot(dx, dy)
      resolvedEdges += 1
      totalManhattanUm += manhattan
      if (edge.style === 'thick') criticalManhattanUm += manhattan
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
    totalEdges: activeEdges.length,
    resolvedEdges,
    totalManhattanUm: Math.round(totalManhattanUm),
    criticalManhattanUm: Math.round(criticalManhattanUm),
    maxEdgeUm: Math.round(maxEdgeUm),
    edges: edgeAnalyses,
    detours,
    detourEdgeIds,
  }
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
