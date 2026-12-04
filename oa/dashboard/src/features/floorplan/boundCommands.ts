/**
 * Fusion Compiler (ICC2/FC) & Cadence Innovus (Legacy + Stylus CUI) Floorplan Bound
 * Tcl command parser, coordinate-sync serializer, and target cell/macro containment analyzer.
 */

import {
  macroWorldPolygon,
  pointInPolygon,
  type EffectiveMacroBox,
  type FloorplanScene,
} from './floorplanApi'
import {
  CELL_PACK_KIND_SHIFT,
  CELL_PACK_SIZE_MASK,
  type CellPackStore,
  type CellTreeNode,
  type ChunkBlockMeta,
} from './cellPack'

export type BoundSourceTool = 'fusion_compiler' | 'innovus'
export type UserBoundType = 'fence' | 'guide' | 'soft' | 'exclusive' | 'movebound' | 'region'

export interface UserFloorplanBound {
  id: string
  name: string
  source_tool: BoundSourceTool
  bound_type: UserBoundType
  points: [number, number][]
  extra_polygons?: [number, number][][]
  member_patterns: string[]
  /** When true, bound targets only sequential cells (FF + Latch), excluding combinational std-cells and hard macros. */
  ff_only?: boolean
  command: string
  color?: string
  visible?: boolean
  note?: string
}

export interface BoundCommandDiagnostic {
  line: number
  severity: 'error' | 'warning'
  message: string
}

export interface ParseBoundCommandsResult {
  bounds: UserFloorplanBound[]
  diagnostics: BoundCommandDiagnostic[]
  detectedTool: BoundSourceTool | null
  commandCount: number
}

export interface OutOfBoundZone {
  x0: number
  y0: number
  x1: number
  y1: number
  intensity: number
}

export interface BoundContainmentSummary {
  boundId: string
  matchedNodePaths: string[]
  matchedMacroNames: string[]
  totalCells: number
  insidePct: number | null
  outsidePct: number | null
  estimatedInsideCells: number
  estimatedOutsideCells: number
  outsideMacros: string[]
  outsideZones: OutOfBoundZone[]
  boundBbox: [number, number, number, number]
  boundAreaUm2: number
  targetCentroid: [number, number] | null
  status: 'ok' | 'warn' | 'fail' | 'unmatched'
  inferredFromName: boolean
  isApproximate: boolean
  needsCoverageNodeIds: number[]
  needsChunks: ChunkBlockMeta[]
  ffOnly: boolean
  ffDataUnavailable: boolean
}

export type BoundResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

export const USER_BOUND_PALETTE = [
  '#f59e0b', // amber
  '#06b6d4', // cyan
  '#a855f7', // purple
  '#10b981', // emerald
  '#ec4899', // pink
  '#3b82f6', // blue
  '#f97316', // orange
  '#14b8a6', // teal
] as const

export const USER_BOUND_TYPE_LABELS: Record<UserBoundType, string> = {
  fence: 'HARD/FENCE',
  exclusive: 'EXCLUSIVE',
  guide: 'GUIDE',
  soft: 'SOFT',
  movebound: 'MOVEBOUND',
  region: 'REGION',
}

export function userBoundToolLabel(tool: BoundSourceTool): string {
  return tool === 'fusion_compiler' ? 'FC' : 'Innovus'
}

export function pickUserBoundColor(usedColors: Iterable<string>, idx = 0): string {
  const used = new Set(Array.from(usedColors, c => c.toLowerCase()))
  const hit = USER_BOUND_PALETTE.find(c => !used.has(c.toLowerCase()))
  return hit || USER_BOUND_PALETTE[idx % USER_BOUND_PALETTE.length]
}

function roundCoord(v: number): number {
  return Math.round(v * 1000) / 1000
}

function fmtCoord(v: number): string {
  const r = Math.round(v * 100) / 100
  return Number.isInteger(r) ? `${r}.00` : r.toFixed(2)
}

export function rectToPolygon(x0: number, y0: number, x1: number, y1: number): [number, number][] {
  const llx = roundCoord(Math.min(x0, x1))
  const lly = roundCoord(Math.min(y0, y1))
  const urx = roundCoord(Math.max(x0, x1))
  const ury = roundCoord(Math.max(y0, y1))
  return [
    [llx, lly],
    [urx, lly],
    [urx, ury],
    [llx, ury],
  ]
}

export function polygonAreaUm2(pts: [number, number][]): number {
  const n = pts.length
  if (n < 3) return 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i]
    const [x2, y2] = pts[(i + 1) % n]
    sum += x1 * y2 - x2 * y1
  }
  return Math.abs(sum) * 0.5
}

export function isAxisAlignedRect(pts: [number, number][]): [number, number, number, number] | null {
  if (pts.length !== 4) return null
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const [x, y] of pts) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  const w = maxX - minX
  const h = maxY - minY
  if (w <= 1e-6 || h <= 1e-6) return null
  const eps = 1e-3
  for (const [x, y] of pts) {
    const onX = Math.abs(x - minX) <= eps || Math.abs(x - maxX) <= eps
    const onY = Math.abs(y - minY) <= eps || Math.abs(y - maxY) <= eps
    if (!onX || !onY) return null
  }
  const area = polygonAreaUm2(pts)
  if (Math.abs(area - w * h) > Math.max(1e-2, w * h * 1e-3)) return null
  return [roundCoord(minX), roundCoord(minY), roundCoord(maxX), roundCoord(maxY)]
}

export function allBoundPolygons(bound: Pick<UserFloorplanBound, 'points' | 'extra_polygons'>): [number, number][][] {
  const polys: [number, number][][] = []
  if (bound.points.length >= 3) polys.push(bound.points)
  if (bound.extra_polygons?.length) {
    for (const ep of bound.extra_polygons) {
      if (ep.length >= 3) polys.push(ep)
    }
  }
  return polys
}

export function boundBbox(bound: Pick<UserFloorplanBound, 'points' | 'extra_polygons'>): [number, number, number, number] {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const poly of allBoundPolygons(bound)) {
    for (const [x, y] of poly) {
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (!Number.isFinite(minX)) return [0, 0, 0, 0]
  return [roundCoord(minX), roundCoord(minY), roundCoord(maxX), roundCoord(maxY)]
}

export function boundAreaUm2(bound: Pick<UserFloorplanBound, 'points' | 'extra_polygons'>): number {
  let total = 0
  for (const poly of allBoundPolygons(bound)) total += polygonAreaUm2(poly)
  return total
}

export function pointInBound(x: number, y: number, bound: Pick<UserFloorplanBound, 'points' | 'extra_polygons'>): boolean {
  for (const poly of allBoundPolygons(bound)) {
    if (pointInPolygon(x, y, poly, true, 0.02)) return true
  }
  return false
}

export function translateBoundPoints(pts: [number, number][], dx: number, dy: number): [number, number][] {
  return pts.map(([x, y]) => [roundCoord(x + dx), roundCoord(y + dy)])
}

export function resizeRectFromHandle(
  origBbox: [number, number, number, number],
  handle: BoundResizeHandle,
  ux: number,
  uy: number,
  minSizeUm = 2,
): [number, number][] {
  let [x0, y0, x1, y1] = origBbox
  if (handle.includes('w')) x0 = Math.min(ux, x1 - minSizeUm)
  if (handle.includes('e')) x1 = Math.max(ux, x0 + minSizeUm)
  if (handle.includes('s')) y0 = Math.min(uy, y1 - minSizeUm)
  if (handle.includes('n')) y1 = Math.max(uy, y0 + minSizeUm)
  return rectToPolygon(x0, y0, x1, y1)
}

/* -------------------------------------------------------------------------- */
/* Tcl Tokenization & Statement Splitter                                      */
/* -------------------------------------------------------------------------- */

interface TclToken {
  raw: string
  value: string
  kind: 'bare' | 'brace' | 'quote' | 'bracket'
}

interface TclStatement {
  line: number
  text: string
  tokens: TclToken[]
}

const FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

function parseNum(s: string): number | null {
  const trimmed = s.trim()
  if (!FLOAT_RE.test(trimmed)) return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

function splitTclStatements(input: string): { line: number; text: string }[] {
  // 1. Join backslash-continued physical lines while remembering starting line number
  const rawLines = input.replace(/\r\n?/g, '\n').split('\n')
  const logicalLines: { line: number; text: string }[] = []
  let acc = ''
  let accLine = 1
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]
    if (!acc) accLine = i + 1
    if (/(^|[^\\])(?:\\\\)*\\\s*$/.test(raw)) {
      acc += raw.replace(/\\\s*$/, ' ')
    } else {
      acc += raw
      logicalLines.push({ line: accLine, text: acc })
      acc = ''
    }
  }
  if (acc) logicalLines.push({ line: accLine, text: acc })

  // 2. Split statements across newlines & semicolons while respecting {}, "", []
  const stmts: { line: number; text: string }[] = []
  let cur = ''
  let curLine = 1
  let braceDepth = 0
  let bracketDepth = 0
  let inQuote = false

  const flush = () => {
    const trimmed = cur.trim()
    if (trimmed && !trimmed.startsWith('#')) {
      stmts.push({ line: curLine, text: trimmed })
    }
    cur = ''
  }

  for (const entry of logicalLines) {
    const lineText = entry.text
    if (!cur && braceDepth === 0 && bracketDepth === 0 && !inQuote) {
      if (lineText.trimStart().startsWith('#')) continue
      curLine = entry.line
    }
    for (let i = 0; i < lineText.length; i++) {
      const ch = lineText[i]
      if (ch === '\\' && i + 1 < lineText.length && braceDepth === 0) {
        cur += ch + lineText[i + 1]
        i++
        continue
      }
      if (!inQuote && ch === '{') {
        braceDepth++
        cur += ch
        continue
      }
      if (!inQuote && ch === '}' && braceDepth > 0) {
        braceDepth--
        cur += ch
        continue
      }
      if (braceDepth === 0) {
        if (ch === '"') {
          inQuote = !inQuote
          cur += ch
          continue
        }
        if (!inQuote && ch === '[') {
          bracketDepth++
          cur += ch
          continue
        }
        if (!inQuote && ch === ']' && bracketDepth > 0) {
          bracketDepth--
          cur += ch
          continue
        }
        if (!inQuote && bracketDepth === 0 && ch === ';') {
          flush()
          // Inline Tcl comment `;# ...` discards the rest of the line
          const rest = lineText.slice(i + 1).trimStart()
          if (rest.startsWith('#')) break
          curLine = entry.line
          continue
        }
      }
      cur += ch
    }
    if (braceDepth === 0 && bracketDepth === 0 && !inQuote) {
      flush()
    } else {
      cur += '\n'
    }
  }
  if (cur.trim()) flush()
  return stmts
}

function tokenizeTclWords(src: string): TclToken[] {
  const tokens: TclToken[] = []
  let i = 0
  const len = src.length

  while (i < len) {
    while (i < len && /\s/.test(src[i])) i++
    if (i >= len) break
    const ch = src[i]

    if (ch === '{') {
      const start = i
      let depth = 0
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) {
          i += 2
          continue
        }
        if (src[i] === '{') depth++
        else if (src[i] === '}') {
          depth--
          if (depth === 0) {
            i++
            break
          }
        }
        i++
      }
      const raw = src.slice(start, i)
      const value = raw.startsWith('{') && raw.endsWith('}') ? raw.slice(1, -1) : raw
      tokens.push({ raw, value, kind: 'brace' })
      continue
    }

    if (ch === '"') {
      const start = i
      i++
      let val = ''
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) {
          val += src[i + 1]
          i += 2
          continue
        }
        if (src[i] === '"') {
          i++
          break
        }
        val += src[i]
        i++
      }
      tokens.push({ raw: src.slice(start, i), value: val, kind: 'quote' })
      continue
    }

    if (ch === '[') {
      const start = i
      let depth = 0
      let q = false
      let b = 0
      while (i < len) {
        const c = src[i]
        if (c === '\\' && i + 1 < len && b === 0) {
          i += 2
          continue
        }
        if (!q && c === '{') b++
        else if (!q && c === '}' && b > 0) b--
        else if (b === 0 && c === '"') q = !q
        else if (b === 0 && !q && c === '[') depth++
        else if (b === 0 && !q && c === ']') {
          depth--
          if (depth === 0) {
            i++
            break
          }
        }
        i++
      }
      const raw = src.slice(start, i)
      const value = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1).trim() : raw
      tokens.push({ raw, value, kind: 'bracket' })
      continue
    }

    // Bare word (may embed brackets/braces inside, e.g. group:CMU_BND or [get_cells ...])
    const start = i
    let bDepth = 0
    let kDepth = 0
    while (i < len) {
      const c = src[i]
      if (c === '\\' && i + 1 < len) {
        i += 2
        continue
      }
      if (c === '{') bDepth++
      else if (c === '}' && bDepth > 0) bDepth--
      else if (c === '[') kDepth++
      else if (c === ']' && kDepth > 0) kDepth--
      else if (bDepth === 0 && kDepth === 0 && /\s/.test(c)) break
      i++
    }
    const raw = src.slice(start, i)
    tokens.push({ raw, value: raw, kind: 'bare' })
  }

  return tokens
}

function expandVarsInToken(tok: TclToken, vars: Map<string, string>): TclToken {
  if (!vars.size || tok.kind === 'brace') return tok
  const sub = (s: string) =>
    s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, k1, k2) => {
      const key = k1 || k2
      return vars.has(key) ? vars.get(key)! : m
    })
  const nextVal = sub(tok.value)
  if (nextVal === tok.value) return tok
  return { ...tok, value: nextVal, raw: tok.kind === 'bare' ? nextVal : tok.raw }
}

/* -------------------------------------------------------------------------- */
/* Geometry Parsing (Rects, Polygons, Multi-Box Lists)                        */
/* -------------------------------------------------------------------------- */

function dedupPolygon(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const [x, y] of pts) {
    const rx = roundCoord(x)
    const ry = roundCoord(y)
    if (!out.length || Math.abs(out[out.length - 1][0] - rx) > 1e-4 || Math.abs(out[out.length - 1][1] - ry) > 1e-4) {
      out.push([rx, ry])
    }
  }
  while (
    out.length >= 2
    && Math.abs(out[0][0] - out[out.length - 1][0]) <= 1e-4
    && Math.abs(out[0][1] - out[out.length - 1][1]) <= 1e-4
  ) {
    out.pop()
  }
  return out
}

function parseFlatCoords(nums: number[]): [number, number][] | null {
  if (nums.length === 4) {
    const [x1, y1, x2, y2] = nums
    if (Math.abs(x2 - x1) <= 1e-6 || Math.abs(y2 - y1) <= 1e-6) return null
    return rectToPolygon(x1, y1, x2, y2)
  }
  if (nums.length >= 6 && nums.length % 2 === 0) {
    const pts: [number, number][] = []
    for (let i = 0; i < nums.length; i += 2) pts.push([nums[i], nums[i + 1]])
    const clean = dedupPolygon(pts)
    return clean.length >= 3 && polygonAreaUm2(clean) > 1e-4 ? clean : null
  }
  return null
}

function parseCoordinateValue(raw: string): [number, number][][] {
  const cleaned = raw.trim().replace(/[(),]/g, ' ')
  if (!cleaned) return []
  const words = tokenizeTclWords(cleaned)
  if (!words.length) return []

  // Case 1: Single wrapped brace list — unwrap one level and recurse
  if (words.length === 1 && words[0].kind === 'brace') {
    return parseCoordinateValue(words[0].value)
  }

  // Case 2: All tokens are plain numbers -> flat rect (4 nums) or polygon (>=6 even nums)
  const flatNums: number[] = []
  let allNumbers = true
  for (const w of words) {
    const n = parseNum(w.value)
    if (n === null) {
      allNumbers = false
      break
    }
    flatNums.push(n)
  }
  if (allNumbers) {
    const poly = parseFlatCoords(flatNums)
    return poly ? [poly] : []
  }

  // Case 3: List of {x y} pairs (e.g. {{100 200} {300 400}} or polygon {{x1 y1} {x2 y2} ...})
  const pairPts: [number, number][] = []
  let allPairs = true
  for (const w of words) {
    const subWords = tokenizeTclWords(w.value.replace(/[(),]/g, ' '))
    if (subWords.length === 2) {
      const x = parseNum(subWords[0].value)
      const y = parseNum(subWords[1].value)
      if (x !== null && y !== null) {
        pairPts.push([x, y])
        continue
      }
    }
    allPairs = false
    break
  }
  if (allPairs) {
    if (pairPts.length === 2) {
      const [[x1, y1], [x2, y2]] = pairPts
      if (Math.abs(x2 - x1) > 1e-6 && Math.abs(y2 - y1) > 1e-6) {
        return [rectToPolygon(x1, y1, x2, y2)]
      }
      return []
    }
    if (pairPts.length >= 3) {
      const clean = dedupPolygon(pairPts)
      if (clean.length >= 3 && polygonAreaUm2(clean) > 1e-4) return [clean]
    }
    return []
  }

  // Case 4: Multi-box / multi-polygon list: {{{x1 y1} {x2 y2}} {{x3 y3} {x4 y4}}} or {{x1 y1 x2 y2} {x3 y3 x4 y4}}
  const multi: [number, number][][] = []
  for (const w of words) {
    const subPolys = parseCoordinateValue(w.value)
    if (!subPolys.length) return []
    multi.push(...subPolys)
  }
  return multi
}

/* -------------------------------------------------------------------------- */
/* Member Object / Pattern Extraction & FF-Only Filter Detection              */
/* -------------------------------------------------------------------------- */

const FC_FF_ONLY_FILTER = 'is_sequential==true && is_integrated_clock_gating_cell==false && is_hard_macro==false'

interface ExtractedMembers {
  patterns: string[]
  ffOnly: boolean
}

function cleanPatternToken(raw: string): string {
  return raw.trim().replace(/^['"{}]+|['"{}]+$/g, '').replace(/^\/+/, '').trim()
}

function isFfOnlyFilterExpr(expr: string): boolean {
  const s = expr.trim()
  if (!s) return false
  // Strip negated sequential / flop clauses so `!is_sequential` or `is_sequential==false` do not trigger FF-only
  const stripped = s
    .replace(/!\s*\.?(?:base_cell\.)?(?:is_sequential|is_flip_flop|is_flop|is_ff|is_latch)\b/gi, ' ')
    .replace(/\.?(?:base_cell\.)?(?:is_sequential|is_flip_flop|is_flop|is_ff|is_latch)\s*(?:==\s*(?:false|0)|!=\s*(?:true|1))/gi, ' ')
  if (/(?:^|[\s(&|,{])\.?(?:base_cell\.)?(?:is_sequential|is_flip_flop|is_flop|is_ff)(?:\s*==\s*(?:true|1)|\s*!=\s*(?:false|0)|(?=[\s)&|,}]|$))/i.test(stripped)) {
    return true
  }
  if (/\b(?:isSequential|isFlop|isFlipFlop)\b/i.test(stripped) && !/\b(?:isSequential|isFlop|isFlipFlop)\s+0\b/i.test(stripped)) {
    return true
  }
  if (/(?:ref_name|master_name|lib_cell|base_cell\.name)\s*(?:=~|==)\s*["'{]?[^"'}\s]*(?:dff|flop|ff)/i.test(stripped)) {
    return true
  }
  return false
}

function extractFilterPatterns(filterExpr: string): string[] {
  const out: string[] = []
  const re = /(?:^|[\s(&|,{])\.?(?:full_name|hierarchical_name|hier_name|name)\s*(?:=~|==)\s*(?:"([^"]+)"|'([^']+)'|\{([^}]+)\}|([^\s&|)]+))/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(filterExpr)) !== null) {
    const pat = cleanPatternToken(m[1] || m[2] || m[3] || m[4] || '')
    if (pat) out.push(pat)
  }
  return out
}

function extractSelectionFromBracketCmd(cmdText: string): ExtractedMembers {
  const tokens = tokenizeTclWords(cmdText)
  if (!tokens.length) return { patterns: [], ffOnly: false }
  const cmd = tokens[0].value.toLowerCase()
  const patterns: string[] = []
  let ffOnly = false

  const merge = (res: ExtractedMembers) => {
    if (res.patterns.length) patterns.push(...res.patterns)
    if (res.ffOnly) ffOnly = true
  }

  if (cmd === 'list' || cmd === 'concat' || cmd === 'add_to_collection' || cmd === 'append_to_collection') {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i]
      if (t.value.startsWith('-')) continue
      merge(extractMemberSelectionFromToken(t))
    }
    return { patterns, ffOnly }
  }

  if (cmd === 'remove_from_collection') {
    // Only take target collection (first positional arg), not subtracted objects
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i]
      if (t.value.startsWith('-')) continue
      merge(extractMemberSelectionFromToken(t))
      break
    }
    return { patterns, ffOnly }
  }

  if (cmd === 'filter_collection') {
    // filter_collection [get_cells -hier {CMU/*}] "is_sequential==true"
    const pos: TclToken[] = []
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i]
      if (t.value.startsWith('-')) continue
      pos.push(t)
    }
    if (pos.length >= 1) merge(extractMemberSelectionFromToken(pos[0]))
    if (pos.length >= 2) {
      const expr = pos[1].value
      patterns.push(...extractFilterPatterns(expr))
      if (isFfOnlyFilterExpr(expr)) ffOnly = true
    }
    return { patterns, ffOnly }
  }

  if (cmd === 'all_registers') {
    ffOnly = true
    let i = 1
    while (i < tokens.length) {
      const t = tokens[i]
      const v = t.value.toLowerCase()
      if (v === '-of_objects' || v === '-of') {
        if (i + 1 < tokens.length) merge(extractMemberSelectionFromToken(tokens[i + 1]))
        i += 2
        continue
      }
      if (v === '-clock' || v === '-clock_pins' || v === '-data_pins' || v === '-output_pins' || v === '-async_pins') {
        i += 2
        continue
      }
      if (v.startsWith('-')) {
        i++
        continue
      }
      i++
    }
    return { patterns, ffOnly }
  }

  if (cmd === 'get_cells' || cmd === 'get_flat_cells' || cmd === 'get_macros' || cmd === 'get_pins') {
    let i = 1
    while (i < tokens.length) {
      const t = tokens[i]
      const v = t.value.toLowerCase()
      if (v === '-filter') {
        if (i + 1 < tokens.length) {
          const expr = tokens[i + 1].value
          patterns.push(...extractFilterPatterns(expr))
          if (isFfOnlyFilterExpr(expr)) ffOnly = true
        }
        i += 2
        continue
      }
      if (v === '-of_objects' || v === '-of') {
        if (i + 1 < tokens.length) merge(extractMemberSelectionFromToken(tokens[i + 1]))
        i += 2
        continue
      }
      if (v === '-design' || v === '-within' || v === '-intersect' || v === '-at') {
        i += 2
        continue
      }
      if (v.startsWith('-')) {
        i += 1
        continue
      }
      merge(extractMemberSelectionFromToken(t))
      i++
    }
    return { patterns, ffOnly }
  }

  if (cmd === 'get_db') {
    // Stylus CUI: [get_db insts {CMU/*} -if {.base_cell.is_flop==true}]
    // or nested:  [get_db [get_db insts {CMU/*} -if {.base_cell.is_flop==true}] .name]
    let i = 1
    while (i < tokens.length) {
      const t = tokens[i]
      const v = t.value.toLowerCase()
      if (v === 'insts' || v === 'hinsts' || v === 'modules' || v === 'cells') {
        i++
        continue
      }
      if (v === '-if') {
        if (i + 1 < tokens.length) {
          const expr = tokens[i + 1].value
          patterns.push(...extractFilterPatterns(expr))
          if (isFfOnlyFilterExpr(expr)) ffOnly = true
        }
        i += 2
        continue
      }
      if (v.startsWith('-')) {
        i++
        continue
      }
      if (t.value.startsWith('.')) {
        i++
        continue
      }
      merge(extractMemberSelectionFromToken(t))
      i++
    }
    return { patterns, ffOnly }
  }

  if (cmd === 'dbget') {
    // Innovus Legacy: [dbGet top.insts.name *CMU*]
    // or FF-only:     [dbGet [dbGet -p2 top.insts.cell.isSequential 1].name CMU/*]
    let i = 1
    while (i < tokens.length) {
      const t = tokens[i]
      if (t.kind === 'bracket') {
        merge(extractMemberSelectionFromToken(t))
        i++
        continue
      }
      if (t.value.startsWith('-') || t.value.startsWith('.')) {
        i++
        continue
      }
      if (/^(?:top|selected|head)\./i.test(t.value)) {
        if (/\.(?:isSequential|isFlop|isFlipFlop)\b/i.test(t.value)) {
          const nextVal = i + 1 < tokens.length ? tokens[i + 1].value.trim().toLowerCase() : ''
          if (nextVal === '1' || nextVal === 'true') {
            ffOnly = true
            i += 2
            continue
          }
          if (nextVal === '0' || nextVal === 'false') {
            i += 2
            continue
          }
          ffOnly = true
        }
        i++
        continue
      }
      merge(extractMemberSelectionFromToken(t))
      i++
    }
    return { patterns, ffOnly }
  }

  return { patterns, ffOnly }
}

function extractBoundNameFromToken(tok: TclToken): string {
  if (tok.kind === 'bracket') {
    const sub = tokenizeTclWords(tok.value)
    if (sub.length >= 2 && /^(?:get_bounds|get_db|get_groups)$/i.test(sub[0].value)) {
      const nonFlag = sub.slice(1).filter(t => !t.value.startsWith('-') && !/^(?:groups|bounds|regions)$/i.test(t.value))
      if (nonFlag.length) return cleanPatternToken(nonFlag[nonFlag.length - 1].value)
    }
  }
  return cleanPatternToken(tok.value.replace(/^(?:group|bound|region|fence|guide):/i, ''))
}

function extractMemberSelectionFromToken(tok: TclToken): ExtractedMembers {
  if (tok.kind === 'bracket') {
    return extractSelectionFromBracketCmd(tok.value)
  }
  const inner = tok.value.trim()
  if (!inner) return { patterns: [], ffOnly: false }
  if (inner.startsWith('[') && inner.endsWith(']')) {
    return extractSelectionFromBracketCmd(inner.slice(1, -1).trim())
  }
  if (tok.kind === 'brace' || tok.kind === 'quote') {
    const sub = tokenizeTclWords(inner)
    const patterns: string[] = []
    let ffOnly = false
    for (const s of sub) {
      if (s.kind === 'bracket') {
        const res = extractSelectionFromBracketCmd(s.value)
        patterns.push(...res.patterns)
        if (res.ffOnly) ffOnly = true
      } else {
        const p = cleanPatternToken(s.value)
        if (p) patterns.push(p)
      }
    }
    return { patterns, ffOnly }
  }
  const p = cleanPatternToken(inner)
  return { patterns: p ? [p] : [], ffOnly: false }
}

function normalizeBoundType(raw: string, fallback: UserBoundType = 'fence'): UserBoundType {
  const s = raw.trim().toLowerCase()
  if (s === 'hard' || s === 'fence') return 'fence'
  if (s === 'exclusive' || s === 'excl') return 'exclusive'
  if (s === 'guide') return 'guide'
  if (s === 'soft' || s === 'soft_guide' || s === 'softguide') return 'soft'
  if (s === 'movebound' || s === 'move_bound') return 'movebound'
  if (s === 'region') return 'region'
  return fallback
}

function dedupStrings(items: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* Main Command Parser (Fusion Compiler + Innovus Legacy & Stylus CUI)        */
/* -------------------------------------------------------------------------- */

interface WorkingBound {
  name: string
  source_tool: BoundSourceTool
  bound_type: UserBoundType
  polygons: [number, number][][]
  member_patterns: string[]
  ff_only: boolean
  commands: string[]
  line: number
  existingId?: string
  existingColor?: string
  existingVisible?: boolean
  existingNote?: string
}

function tryConsumeFourNums(tokens: TclToken[], startIdx: number): { poly: [number, number][]; consumed: number } | null {
  if (startIdx + 3 >= tokens.length) return null
  const nums: number[] = []
  for (let k = 0; k < 4; k++) {
    const n = parseNum(tokens[startIdx + k].value)
    if (n === null) return null
    nums.push(n)
  }
  const poly = parseFlatCoords(nums)
  return poly ? { poly, consumed: 4 } : null
}

function tryConsumeTrailingNums(tokens: TclToken[], startIdx: number): { poly: [number, number][]; consumed: number } | null {
  const nums: number[] = []
  let idx = startIdx
  while (idx < tokens.length) {
    const n = parseNum(tokens[idx].value)
    if (n === null) break
    nums.push(n)
    idx++
  }
  const poly = parseFlatCoords(nums)
  return poly ? { poly, consumed: nums.length } : null
}

export function parseBoundCommands(
  input: string,
  opts?: {
    preferredTool?: BoundSourceTool | 'auto'
    existingBounds?: UserFloorplanBound[]
    dieBbox?: [number, number, number, number]
    defaultFfOnly?: boolean
  },
): ParseBoundCommandsResult {
  const statements = splitTclStatements(input)
  const diagnostics: BoundCommandDiagnostic[] = []
  const vars = new Map<string, string>()
  const working = new Map<string, WorkingBound>()
  const existingByName = new Map<string, UserFloorplanBound>()
  for (const eb of opts?.existingBounds || []) {
    existingByName.set(eb.name, eb)
  }

  let detectedTool: BoundSourceTool | null = null
  let commandCount = 0
  let autoNameIdx = 1

  const markTool = (tool: BoundSourceTool) => {
    if (!detectedTool) detectedTool = tool
  }

  const getOrCreate = (name: string, tool: BoundSourceTool, defaultType: UserBoundType, line: number): WorkingBound => {
    const hit = working.get(name)
    if (hit) return hit
    const existing = existingByName.get(name)
    const entry: WorkingBound = existing
      ? {
          name,
          source_tool: tool,
          bound_type: existing.bound_type,
          polygons: allBoundPolygons(existing).map(p => p.map(([x, y]) => [x, y] as [number, number])),
          member_patterns: [...existing.member_patterns],
          ff_only: Boolean(existing.ff_only),
          commands: [],
          line,
          existingId: existing.id,
          existingColor: existing.color,
          existingVisible: existing.visible,
          existingNote: existing.note,
        }
      : {
          name,
          source_tool: tool,
          bound_type: defaultType,
          polygons: [],
          member_patterns: [],
          ff_only: false,
          commands: [],
          line,
        }
    working.set(name, entry)
    return entry
  }

  for (const rawStmt of statements) {
    const rawTokens = tokenizeTclWords(rawStmt.text)
    if (!rawTokens.length) continue
    const tokens = rawTokens.map(t => expandVarsInToken(t, vars))
    const resolvedText = vars.size
      ? rawStmt.text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, k1, k2) => {
          const key = k1 || k2
          if (!vars.has(key)) return m
          const val = vars.get(key)!
          return /\s|[{}]/.test(val) ? `{${val}}` : val
        })
      : rawStmt.text
    const stmt: TclStatement = { line: rawStmt.line, text: resolvedText, tokens }
    const cmdRaw = stmt.tokens[0].value
    const cmd = cmdRaw.toLowerCase()

    // Tcl variable assignment: set var value
    if (cmd === 'set' && stmt.tokens.length >= 3) {
      vars.set(stmt.tokens[1].value, stmt.tokens[2].value)
      continue
    }
    if (cmd === 'unset' || cmd === 'remove_bounds' || cmd === 'deleteinstgroup' || cmd === 'delete_group') {
      continue
    }

    /* ---------------- Fusion Compiler / ICC2 ---------------- */
    if (cmd === 'create_bound' || cmd === 'create_movebound' || cmd === 'create_placement_bound') {
      markTool('fusion_compiler')
      commandCount++
      let name = ''
      let bType: UserBoundType = 'soft'
      let explicitType = false
      let polygons: [number, number][][] = []
      const members: string[] = []
      let stmtFfOnly = false
      const positional: TclToken[] = []

      let i = 1
      while (i < stmt.tokens.length) {
        const t = stmt.tokens[i]
        const v = t.value.toLowerCase()
        if (v === '-name' && i + 1 < stmt.tokens.length) {
          name = cleanPatternToken(stmt.tokens[i + 1].value)
          i += 2
          continue
        }
        if (v === '-type' && i + 1 < stmt.tokens.length) {
          bType = normalizeBoundType(stmt.tokens[i + 1].value, 'soft')
          explicitType = true
          i += 2
          continue
        }
        if (v === '-exclusive') {
          bType = 'exclusive'
          explicitType = true
          i++
          continue
        }
        if (v === '-hard') {
          bType = 'fence'
          explicitType = true
          i++
          continue
        }
        if (v === '-soft') {
          bType = 'soft'
          explicitType = true
          i++
          continue
        }
        if ((v === '-boundary' || v === '-bbox' || v === '-coordinate' || v === '-rect' || v === '-area') && i + 1 < stmt.tokens.length) {
          const parsed = parseCoordinateValue(stmt.tokens[i + 1].value)
          if (parsed.length) {
            polygons = parsed
            i += 2
            continue
          }
          const four = tryConsumeFourNums(stmt.tokens, i + 1)
          if (four) {
            polygons = [four.poly]
            i += 1 + four.consumed
            continue
          }
          diagnostics.push({
            line: stmt.line,
            severity: 'error',
            message: `${cmdRaw}: ${t.value} 좌표를 해석할 수 없습니다 (${stmt.tokens[i + 1].raw}).`,
          })
          i += 2
          continue
        }
        if (v === '-of_objects' && i + 1 < stmt.tokens.length) {
          const sel = extractMemberSelectionFromToken(stmt.tokens[i + 1])
          members.push(...sel.patterns)
          if (sel.ffOnly) stmtFfOnly = true
          i += 2
          continue
        }
        if (v === '-effort' || v === '-dimensions' || v === '-origin' || v === '-utilization' || v === '-max_utilization') {
          i += 2
          continue
        }
        if (v.startsWith('-')) {
          i++
          continue
        }
        positional.push(t)
        i++
      }

      for (const pt of positional) {
        if (!name && pt.kind === 'bare' && !/[*?\s]/.test(pt.value) && !pt.value.includes('/')) {
          name = cleanPatternToken(pt.value)
        } else {
          const sel = extractMemberSelectionFromToken(pt)
          members.push(...sel.patterns)
          if (sel.ffOnly) stmtFfOnly = true
        }
      }
      if (!name) name = `BND_CMU_${autoNameIdx++}`
      if (!polygons.length) {
        diagnostics.push({
          line: stmt.line,
          severity: 'error',
          message: `${name}: -boundary {{llx lly} {urx ury}} 좌표가 필요합니다.`,
        })
        continue
      }
      const entry = getOrCreate(name, 'fusion_compiler', bType, stmt.line)
      entry.source_tool = 'fusion_compiler'
      if (explicitType || !entry.existingId) entry.bound_type = bType
      entry.polygons = polygons
      entry.member_patterns = dedupStrings([...entry.member_patterns, ...members])
      if (stmtFfOnly) entry.ff_only = true
      entry.commands.push(stmt.text)
      continue
    }

    if (cmd === 'add_to_bound' || cmd === 'add_to_movebound') {
      markTool('fusion_compiler')
      commandCount++
      let name = ''
      const members: string[] = []
      let stmtFfOnly = false
      let i = 1
      while (i < stmt.tokens.length) {
        const t = stmt.tokens[i]
        const v = t.value.toLowerCase()
        if ((v === '-bound' || v === '-name') && i + 1 < stmt.tokens.length) {
          name = extractBoundNameFromToken(stmt.tokens[i + 1])
          i += 2
          continue
        }
        if (v.startsWith('-')) {
          i++
          continue
        }
        if (!name) {
          name = extractBoundNameFromToken(t)
        } else {
          const sel = extractMemberSelectionFromToken(t)
          members.push(...sel.patterns)
          if (sel.ffOnly) stmtFfOnly = true
        }
        i++
      }
      if (!name) {
        diagnostics.push({ line: stmt.line, severity: 'error', message: `${cmdRaw}: 대상 Bound 이름이 필요합니다.` })
        continue
      }
      const entry = getOrCreate(name, 'fusion_compiler', 'fence', stmt.line)
      entry.member_patterns = dedupStrings([...entry.member_patterns, ...members])
      if (stmtFfOnly) entry.ff_only = true
      entry.commands.push(stmt.text)
      continue
    }

    if (cmd === 'set_attribute' && stmt.tokens.length >= 4) {
      const target = stmt.tokens[1]
      if (target.kind === 'bracket' && /\bget_bounds\b/i.test(target.value)) {
        markTool('fusion_compiler')
        commandCount++
        const name = extractBoundNameFromToken(target)
        const attr = stmt.tokens[2].value.toLowerCase()
        if (attr === 'boundary' || attr === 'bbox') {
          const parsed = parseCoordinateValue(stmt.tokens[3].value)
          if (parsed.length && name) {
            const entry = getOrCreate(name, 'fusion_compiler', 'fence', stmt.line)
            entry.polygons = parsed
            entry.commands.push(stmt.text)
          }
        }
        continue
      }
    }

    /* ---------------- Innovus Legacy & Stylus CUI ---------------- */
    if (
      cmd === 'createfence'
      || cmd === 'createguide'
      || cmd === 'createregion'
      || cmd === 'createsoftguide'
      || cmd === 'create_fence'
      || cmd === 'create_guide'
      || cmd === 'create_region'
      || cmd === 'create_soft_guide'
    ) {
      markTool('innovus')
      commandCount++
      const bType: UserBoundType = cmd.includes('fence')
        ? 'fence'
        : cmd.includes('soft')
          ? 'soft'
          : cmd.includes('guide')
            ? 'guide'
            : 'region'
      let name = ''
      let polygons: [number, number][][] = []
      const members: string[] = []
      let stmtFfOnly = false
      let i = 1
      while (i < stmt.tokens.length) {
        const t = stmt.tokens[i]
        const v = t.value.toLowerCase()
        if (v === '-name' && i + 1 < stmt.tokens.length) {
          name = cleanPatternToken(stmt.tokens[i + 1].value)
          i += 2
          continue
        }
        if ((v === '-area' || v === '-rects' || v === '-box' || v === '-bbox' || v === '-polygon' || v === '-boundary') && i + 1 < stmt.tokens.length) {
          const parsed = parseCoordinateValue(stmt.tokens[i + 1].value)
          if (parsed.length) {
            polygons = parsed
            i += 2
            continue
          }
          const trail = tryConsumeTrailingNums(stmt.tokens, i + 1)
          if (trail) {
            polygons = [trail.poly]
            i += 1 + trail.consumed
            continue
          }
          i += 2
          continue
        }
        if ((v === '-members' || v === '-objects' || v === '-insts') && i + 1 < stmt.tokens.length) {
          const sel = extractMemberSelectionFromToken(stmt.tokens[i + 1])
          members.push(...sel.patterns)
          if (sel.ffOnly) stmtFfOnly = true
          i += 2
          continue
        }
        if (v.startsWith('-')) {
          i++
          continue
        }
        if (!name && parseNum(t.value) === null) {
          name = cleanPatternToken(t.value)
          i++
          continue
        }
        if (!polygons.length) {
          const parsed = parseCoordinateValue(t.value)
          if (parsed.length) {
            polygons = parsed
            i++
            continue
          }
          const trail = tryConsumeTrailingNums(stmt.tokens, i)
          if (trail) {
            polygons = [trail.poly]
            i += trail.consumed
            continue
          }
        }
        const sel = extractMemberSelectionFromToken(t)
        members.push(...sel.patterns)
        if (sel.ffOnly) stmtFfOnly = true
        i++
      }

      if (!name) name = `BND_CMU_${autoNameIdx++}`
      if (!polygons.length) {
        diagnostics.push({
          line: stmt.line,
          severity: 'error',
          message: `${cmdRaw} (${name}): 영역 좌표(llx lly urx ury 또는 polygon)를 찾을 수 없습니다.`,
        })
        continue
      }
      const entry = getOrCreate(name, 'innovus', bType, stmt.line)
      entry.source_tool = 'innovus'
      entry.bound_type = bType
      entry.polygons = polygons
      entry.member_patterns = dedupStrings([...entry.member_patterns, ...members])
      if (stmtFfOnly) entry.ff_only = true
      entry.commands.push(stmt.text)
      continue
    }

    if (cmd === 'createinstgroup' || cmd === 'create_inst_group' || cmd === 'create_group') {
      markTool('innovus')
      commandCount++
      let name = ''
      let bType: UserBoundType = 'region'
      let explicitType = false
      let polygons: [number, number][][] = []
      const members: string[] = []
      let stmtFfOnly = false
      let i = 1
      while (i < stmt.tokens.length) {
        const t = stmt.tokens[i]
        const v = t.value.toLowerCase()
        if (v === '-name' && i + 1 < stmt.tokens.length) {
          name = cleanPatternToken(stmt.tokens[i + 1].value)
          i += 2
          continue
        }
        if (v === '-type' && i + 1 < stmt.tokens.length) {
          bType = normalizeBoundType(stmt.tokens[i + 1].value, 'region')
          explicitType = true
          i += 2
          continue
        }
        if (v === '-fence' || v === '-guide' || v === '-region' || v === '-softguide' || v === '-soft_guide') {
          bType = normalizeBoundType(v.slice(1), 'region')
          explicitType = true
          if (i + 1 < stmt.tokens.length && !stmt.tokens[i + 1].value.startsWith('-')) {
            const parsed = parseCoordinateValue(stmt.tokens[i + 1].value)
            if (parsed.length) {
              polygons = parsed
              i += 2
              continue
            }
            const trail = tryConsumeTrailingNums(stmt.tokens, i + 1)
            if (trail) {
              polygons = [trail.poly]
              i += 1 + trail.consumed
              continue
            }
          }
          i++
          continue
        }
        if ((v === '-area' || v === '-rects' || v === '-box' || v === '-polygon') && i + 1 < stmt.tokens.length) {
          const parsed = parseCoordinateValue(stmt.tokens[i + 1].value)
          if (parsed.length) {
            polygons = parsed
            i += 2
            continue
          }
          const trail = tryConsumeTrailingNums(stmt.tokens, i + 1)
          if (trail) {
            polygons = [trail.poly]
            i += 1 + trail.consumed
            continue
          }
          i += 2
          continue
        }
        if ((v === '-members' || v === '-objects' || v === '-insts') && i + 1 < stmt.tokens.length) {
          const sel = extractMemberSelectionFromToken(stmt.tokens[i + 1])
          members.push(...sel.patterns)
          if (sel.ffOnly) stmtFfOnly = true
          i += 2
          continue
        }
        if (v.startsWith('-')) {
          i++
          continue
        }
        if (!name) {
          name = cleanPatternToken(t.value)
        } else {
          const sel = extractMemberSelectionFromToken(t)
          members.push(...sel.patterns)
          if (sel.ffOnly) stmtFfOnly = true
        }
        i++
      }
      if (!name) {
        diagnostics.push({ line: stmt.line, severity: 'error', message: `${cmdRaw}: 그룹 이름이 필요합니다.` })
        continue
      }
      const entry = getOrCreate(name, 'innovus', bType, stmt.line)
      entry.source_tool = 'innovus'
      if (explicitType) entry.bound_type = bType
      if (polygons.length) entry.polygons = polygons
      entry.member_patterns = dedupStrings([...entry.member_patterns, ...members])
      if (stmtFfOnly) entry.ff_only = true
      entry.commands.push(stmt.text)
      continue
    }

    if (cmd === 'addinsttoinstgroup' || cmd === 'add_to_group' || cmd === 'update_group') {
      markTool('innovus')
      commandCount++
      let name = ''
      const members: string[] = []
      let stmtFfOnly = false
      let i = 1
      while (i < stmt.tokens.length) {
        const t = stmt.tokens[i]
        const v = t.value.toLowerCase()
        if ((v === '-group' || v === '-name') && i + 1 < stmt.tokens.length) {
          name = extractBoundNameFromToken(stmt.tokens[i + 1])
          i += 2
          continue
        }
        if ((v === '-members' || v === '-insts' || v === '-objects') && i + 1 < stmt.tokens.length) {
          const sel = extractMemberSelectionFromToken(stmt.tokens[i + 1])
          members.push(...sel.patterns)
          if (sel.ffOnly) stmtFfOnly = true
          i += 2
          continue
        }
        if (v.startsWith('-')) {
          i++
          continue
        }
        if (!name) name = extractBoundNameFromToken(t)
        else {
          const sel = extractMemberSelectionFromToken(t)
          members.push(...sel.patterns)
          if (sel.ffOnly) stmtFfOnly = true
        }
        i++
      }
      if (!name) {
        diagnostics.push({ line: stmt.line, severity: 'error', message: `${cmdRaw}: 대상 그룹 이름이 필요합니다.` })
        continue
      }
      const entry = getOrCreate(name, 'innovus', 'fence', stmt.line)
      entry.member_patterns = dedupStrings([...entry.member_patterns, ...members])
      if (stmtFfOnly) entry.ff_only = true
      entry.commands.push(stmt.text)
      continue
    }

    if (
      cmd === 'setobjfplanbox'
      || cmd === 'addobjfplanbox'
      || cmd === 'setobjfplanpolygon'
      || cmd === 'addobjfplanpolygon'
    ) {
      markTool('innovus')
      commandCount++
      const isAdd = cmd.startsWith('add')
      if (stmt.tokens.length < 4) {
        diagnostics.push({
          line: stmt.line,
          severity: 'error',
          message: `${cmdRaw}: 형식은 '${cmdRaw} Group <name> llx lly urx ury' 입니다.`,
        })
        continue
      }
      const objType = stmt.tokens[1].value.toLowerCase()
      const name = cleanPatternToken(stmt.tokens[2].value)
      let polygons: [number, number][][] = []
      if (stmt.tokens.length === 4) {
        polygons = parseCoordinateValue(stmt.tokens[3].value)
      } else {
        const trail = tryConsumeTrailingNums(stmt.tokens, 3)
        if (trail) polygons = [trail.poly]
        else polygons = parseCoordinateValue(stmt.tokens.slice(3).map(t => t.raw).join(' '))
      }
      if (!name || !polygons.length) {
        diagnostics.push({
          line: stmt.line,
          severity: 'error',
          message: `${cmdRaw} (${name || '?'}): 영역 좌표를 해석할 수 없습니다.`,
        })
        continue
      }
      const inferredType: UserBoundType = objType === 'fence'
        ? 'fence'
        : objType === 'guide'
          ? 'guide'
          : objType === 'softguide' || objType === 'soft_guide'
            ? 'soft'
            : objType === 'region'
              ? 'region'
              : 'fence'
      const existedInWorking = working.has(name)
      const entry = getOrCreate(name, 'innovus', inferredType, stmt.line)
      entry.source_tool = 'innovus'
      if (!existedInWorking && (objType === 'fence' || objType === 'guide' || objType === 'region' || objType === 'softguide')) {
        entry.bound_type = inferredType
      }
      if (isAdd && entry.polygons.length) {
        entry.polygons = [...entry.polygons, ...polygons]
      } else {
        entry.polygons = polygons
      }
      if ((objType === 'module' || objType === 'hinst') && !entry.member_patterns.length) {
        entry.member_patterns = [`${name}/*`]
      }
      entry.commands.push(stmt.text)
      continue
    }

    if (cmd === 'set_db' && stmt.tokens.length >= 4) {
      // Stylus CUI: set_db group:CMU_BND .rects {{380 400 520 500}}
      const targetStr = stmt.tokens[1].value
      const attr = stmt.tokens[2].value.toLowerCase()
      if ((/^group:/i.test(targetStr) || (stmt.tokens[1].kind === 'bracket' && /\bget_db\s+groups\b/i.test(targetStr))) && (attr === '.rects' || attr === '.area' || attr === '.polygon' || attr === '.type')) {
        markTool('innovus')
        commandCount++
        const name = extractBoundNameFromToken(stmt.tokens[1])
        if (name) {
          const entry = getOrCreate(name, 'innovus', 'region', stmt.line)
          if (attr === '.type') {
            entry.bound_type = normalizeBoundType(stmt.tokens[3].value, entry.bound_type)
          } else {
            const parsed = parseCoordinateValue(stmt.tokens[3].value)
            if (parsed.length) entry.polygons = parsed
          }
          entry.commands.push(stmt.text)
        }
        continue
      }
    }

    diagnostics.push({
      line: stmt.line,
      severity: 'warning',
      message: `미지원 명령을 건너뛰었습니다: '${cmdRaw}' (지원: FC create_bound/add_to_bound, Innovus createFence/createGuide/createRegion/createInstGroup/addInstToInstGroup/setObjFPlanBox/create_fence 등)`,
    })
  }

  const outBounds: UserFloorplanBound[] = []
  let seq = 0
  for (const w of working.values()) {
    if (!w.polygons.length) {
      diagnostics.push({
        line: w.line,
        severity: 'warning',
        message: `'${w.name}': 좌표(box/polygon)가 지정되지 않아 도면에 표시할 수 없습니다.`,
      })
      continue
    }
    const primary = w.polygons[0]
    const extra = w.polygons.slice(1)
    const tool: BoundSourceTool =
      opts?.preferredTool && opts.preferredTool !== 'auto'
        ? opts.preferredTool
        : w.source_tool
    const promotedFfOnly = Boolean(opts?.defaultFfOnly && !w.ff_only)
    const ffOnly = w.ff_only || promotedFfOnly

    const id = w.existingId || `ubnd_${Date.now().toString(36)}_${(++seq).toString(36)}_${w.name.replace(/[^A-Za-z0-9_]/g, '').slice(0, 12)}`
    const command = (w.commands.length && !promotedFfOnly)
      ? w.commands.join('\n')
      : formatBoundCommand({
          name: w.name,
          source_tool: w.source_tool || tool,
          bound_type: w.bound_type,
          points: primary,
          extra_polygons: extra.length ? extra : undefined,
          member_patterns: w.member_patterns,
          ff_only: ffOnly,
        })

    if (opts?.dieBbox) {
      const [dx0, dy0, dx1, dy1] = opts.dieBbox
      const [bx0, by0, bx1, by1] = boundBbox({ points: primary, extra_polygons: extra })
      if (bx1 < dx0 || bx0 > dx1 || by1 < dy0 || by0 > dy1) {
        diagnostics.push({
          line: w.line,
          severity: 'warning',
          message: `'${w.name}': 좌표 (${fmtCoord(bx0)}, ${fmtCoord(by0)})~(${fmtCoord(bx1)}, ${fmtCoord(by1)})가 현재 Die 범위 (${fmtCoord(dx0)}, ${fmtCoord(dy0)})~(${fmtCoord(dx1)}, ${fmtCoord(dy1)}) 밖에 있습니다.`,
        })
      }
    }

    outBounds.push({
      id,
      name: w.name,
      source_tool: w.source_tool,
      bound_type: w.bound_type,
      points: primary,
      ...(extra.length ? { extra_polygons: extra } : {}),
      member_patterns: w.member_patterns,
      ...(ffOnly ? { ff_only: true } : {}),
      command,
      color: w.existingColor,
      visible: w.existingVisible ?? true,
      note: w.existingNote || '',
    })
  }

  return {
    bounds: outBounds,
    diagnostics,
    detectedTool,
    commandCount,
  }
}

/* -------------------------------------------------------------------------- */
/* Command Serialization & Live Coordinate Synchronization                    */
/* -------------------------------------------------------------------------- */

function formatFcBoundaryExpr(polys: [number, number][][]): string {
  const fmtOne = (pts: [number, number][]): string => {
    const rect = isAxisAlignedRect(pts)
    if (rect) {
      return `{{${fmtCoord(rect[0])} ${fmtCoord(rect[1])}} {${fmtCoord(rect[2])} ${fmtCoord(rect[3])}}}`
    }
    return `{${pts.map(([x, y]) => `{${fmtCoord(x)} ${fmtCoord(y)}}`).join(' ')}}`
  }
  if (polys.length === 1) return fmtOne(polys[0])
  return `{${polys.map(fmtOne).join(' ')}}`
}

export function formatBoundCommand(
  bound: Pick<UserFloorplanBound, 'name' | 'source_tool' | 'bound_type' | 'points' | 'extra_polygons' | 'member_patterns' | 'ff_only'>,
  overrideTool?: BoundSourceTool,
): string {
  const tool = overrideTool || bound.source_tool
  const polys = allBoundPolygons(bound)
  if (!polys.length) return ''
  const members = dedupStrings(bound.member_patterns || [])
  const ffOnly = Boolean(bound.ff_only)

  if (tool === 'fusion_compiler') {
    const typeFlag =
      bound.bound_type === 'exclusive'
        ? '-exclusive'
        : bound.bound_type === 'soft' || bound.bound_type === 'guide'
          ? '-type soft'
          : '-type hard'
    const boundaryStr = formatFcBoundaryExpr(polys)
    const objStr = ffOnly
      ? members.length
        ? ` [get_cells -hier {${members.join(' ')}} -filter "${FC_FF_ONLY_FILTER}"]`
        : ` [get_cells -hier -filter "${FC_FF_ONLY_FILTER}"]`
      : members.length
        ? ` [get_cells -hier {${members.join(' ')}}]`
        : ''
    return `create_bound -name ${bound.name} ${typeFlag} -boundary ${boundaryStr}${objStr}`
  }

  // Cadence Innovus
  const primary = polys[0]
  const rect = isAxisAlignedRect(primary)
  const extra = polys.slice(1)
  const lines: string[] = []

  if (ffOnly || members.length > 0 || extra.length > 0 || !rect) {
    const typeOpt =
      bound.bound_type === 'guide'
        ? '-guide'
        : bound.bound_type === 'soft'
          ? '-softGuide'
          : bound.bound_type === 'region'
            ? '-region'
            : '-fence'
    if (rect) {
      lines.push(`createInstGroup ${bound.name} ${typeOpt} ${fmtCoord(rect[0])} ${fmtCoord(rect[1])} ${fmtCoord(rect[2])} ${fmtCoord(rect[3])}`)
    } else {
      lines.push(`createInstGroup ${bound.name}`)
      lines.push(`setObjFPlanPolygon Group ${bound.name} ${primary.map(([x, y]) => `${fmtCoord(x)} ${fmtCoord(y)}`).join(' ')}`)
    }
    for (const ep of extra) {
      const er = isAxisAlignedRect(ep)
      if (er) {
        lines.push(`addObjFPlanBox Group ${bound.name} ${fmtCoord(er[0])} ${fmtCoord(er[1])} ${fmtCoord(er[2])} ${fmtCoord(er[3])}`)
      } else {
        lines.push(`addObjFPlanPolygon Group ${bound.name} ${ep.map(([x, y]) => `${fmtCoord(x)} ${fmtCoord(y)}`).join(' ')}`)
      }
    }
    if (ffOnly) {
      const patPart = members.length > 0 ? `{${members.join(' ')}} ` : ''
      lines.push(`addInstToInstGroup ${bound.name} [get_db insts ${patPart}-if {.base_cell.is_flop==true}]`)
    } else if (members.length > 0) {
      lines.push(`addInstToInstGroup ${bound.name} {${members.join(' ')}}`)
    }
    return lines.join('\n')
  }

  const cmdName =
    bound.bound_type === 'guide'
      ? 'createGuide'
      : bound.bound_type === 'soft'
        ? 'createSoftGuide'
        : bound.bound_type === 'region'
          ? 'createRegion'
          : 'createFence'
  return `${cmdName} ${bound.name} ${fmtCoord(rect[0])} ${fmtCoord(rect[1])} ${fmtCoord(rect[2])} ${fmtCoord(rect[3])}`
}

export function setBoundFfOnly(bound: UserFloorplanBound, ffOnly: boolean): UserFloorplanBound {
  const next: UserFloorplanBound = {
    ...bound,
    ff_only: ffOnly,
  }
  return {
    ...next,
    command: formatBoundCommand(next),
  }
}

/**
 * Update coordinates in `bound.command` after dragging or resizing on the canvas,
 * preserving the user's tool style (including Stylus CUI flags) whenever possible.
 */
export function syncBoundCommandGeometry(bound: UserFloorplanBound): string {
  const polys = allBoundPolygons(bound)
  const rect = polys.length === 1 ? isAxisAlignedRect(polys[0]) : null
  const raw = (bound.command || '').trim()
  if (!raw || !rect) return formatBoundCommand(bound)

  const [x0, y0, x1, y1] = rect
  const rect4 = `${fmtCoord(x0)} ${fmtCoord(y0)} ${fmtCoord(x1)} ${fmtCoord(y1)}`
  const fcBox = `{{${fmtCoord(x0)} ${fmtCoord(y0)}} {${fmtCoord(x1)} ${fmtCoord(y1)}}}`

  // 1) Fusion Compiler `-boundary { ... }`
  if (bound.source_tool === 'fusion_compiler' && /-boundary\s+\{/i.test(raw)) {
    const replaced = replaceBraceOptionValue(raw, '-boundary', fcBox)
    if (replaced) return replaced
  }

  // 2) Innovus Stylus CUI `-area { ... }` or `-rects { ... }`
  if (bound.source_tool === 'innovus') {
    if (/-area\s+\{/i.test(raw)) {
      const replaced = replaceBraceOptionValue(raw, '-area', `{${rect4}}`)
      if (replaced) return replaced
    }
    if (/-rects\s+\{/i.test(raw)) {
      const replaced = replaceBraceOptionValue(raw, '-rects', `{{${rect4}}}`)
      if (replaced) return replaced
    }
    // Innovus Legacy `createFence/createGuide/createRegion/createSoftGuide name x1 y1 x2 y2`
    const legacySingleRe = /^(\s*(?:createFence|createGuide|createRegion|createSoftGuide)\s+\S+\s+)(?:\{[^}]*\}|[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?)(.*)$/im
    if (legacySingleRe.test(raw)) {
      return raw.replace(legacySingleRe, `$1${rect4}$2`)
    }
    // Innovus Legacy `createInstGroup name -fence|-guide|-region|-softGuide x1 y1 x2 y2`
    const instGrpRe = /(\bcreateInstGroup\s+\S+\s+-(?:fence|guide|region|softGuide)\s+)(?:\{[^}]*\}|[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?)/i
    if (instGrpRe.test(raw)) {
      return raw.replace(instGrpRe, `$1${rect4}`)
    }
    // Innovus Legacy `setObjFPlanBox Type name x1 y1 x2 y2`
    const fplanBoxRe = /(\bsetObjFPlanBox\s+\S+\s+\S+\s+)(?:\{[^}]*\}|[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?)/i
    if (fplanBoxRe.test(raw)) {
      return raw.replace(fplanBoxRe, `$1${rect4}`)
    }
  }

  return formatBoundCommand(bound)
}

function replaceBraceOptionValue(src: string, optionName: string, replacement: string): string | null {
  const re = new RegExp(`(${optionName}\\s+)\\{`, 'i')
  const m = re.exec(src)
  if (!m) return null
  const braceStart = m.index + m[1].length
  let depth = 0
  let end = -1
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  if (end < 0) return null
  return src.slice(0, braceStart) + replacement + src.slice(end)
}

export function buildSampleBoundCommand(
  tool: BoundSourceTool,
  opts: {
    dieBbox: [number, number, number, number]
    cmuPath?: string | null
    cmuBbox?: [number, number, number, number] | null
    ffOnly?: boolean
  },
): string {
  const [dx0, dy0, dx1, dy1] = opts.dieBbox
  const dw = Math.max(dx1 - dx0, 10)
  const dh = Math.max(dy1 - dy0, 10)

  let bx0: number
  let by0: number
  let bx1: number
  let by1: number
  if (opts.cmuBbox && opts.cmuBbox[2] > opts.cmuBbox[0] && opts.cmuBbox[3] > opts.cmuBbox[1]) {
    const [cx0, cy0, cx1, cy1] = opts.cmuBbox
    const cw = Math.max(cx1 - cx0, 20)
    const ch = Math.max(cy1 - cy0, 20)
    // Trim slightly on right edge so user immediately sees containment & out-of-bound detection if cells exist
    bx0 = Math.max(dx0, cx0 - cw * 0.08)
    by0 = Math.max(dy0, cy0 - ch * 0.08)
    bx1 = Math.min(dx1, cx1 + cw * 0.08)
    by1 = Math.min(dy1, cy1 + ch * 0.08)
  } else {
    bx0 = dx0 + dw * 0.35
    by0 = dy0 + dh * 0.38
    bx1 = dx0 + dw * 0.65
    by1 = dy0 + dh * 0.62
  }

  const cleanRoot = (opts.cmuPath || 'CMU').replace(/^\/+|\/+$/g, '')
  const ffSuffix = opts.ffOnly ? '_FF' : ''
  const boundName = `BND_${cleanRoot.split('/')[0].replace(/[^A-Za-z0-9_]/g, '_') || 'CMU'}${ffSuffix}`
  const pattern = opts.cmuPath ? `${cleanRoot}/*` : '*CMU*'
  return formatBoundCommand({
    name: boundName,
    source_tool: tool,
    bound_type: 'fence',
    points: rectToPolygon(bx0, by0, bx1, by1),
    member_patterns: [pattern],
    ff_only: Boolean(opts.ffOnly),
  })
}

/* -------------------------------------------------------------------------- */
/* Target Cell / Macro Matching & Bound Inside/Outside Containment Analysis   */
/* -------------------------------------------------------------------------- */

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileBoundMemberMatcher(rawPattern: string): (candidate: string) => boolean {
  const clean = rawPattern.trim().replace(/^\/+/, '')
  if (!clean) return () => false

  const hasWildcard = clean.includes('*') || clean.includes('?')
  // Common PnR pattern `CMU_GPU/*` should match both node `CMU_GPU` and all descendants `CMU_GPU/...`
  const prefixNoSlashStar = clean.endsWith('/*') ? clean.slice(0, -2) : null
  if (prefixNoSlashStar && !prefixNoSlashStar.includes('*') && !prefixNoSlashStar.includes('?')) {
    const pLow = prefixNoSlashStar.toLowerCase()
    const pSlash = `${pLow}/`
    return (cand: string) => {
      const c = cand.toLowerCase()
      return c === pLow || c.startsWith(pSlash)
    }
  }

  if (hasWildcard) {
    const body = clean.split('*').map(part => part.split('?').map(escapeRegex).join('.')).join('.*')
    const fullRe = new RegExp(`^${body}$`, 'i')
    // Also match when pattern is `*CMU*` against a prefix of path
    return (cand: string) => fullRe.test(cand)
  }

  const low = clean.toLowerCase()
  const slash = `${low}/`
  return (cand: string) => {
    const c = cand.toLowerCase()
    return c === low || c.startsWith(slash)
  }
}

function selectShallowestMatchedTreeNodes(
  roots: CellTreeNode[],
  matchers: ((cand: string) => boolean)[],
): CellTreeNode[] {
  const hits: CellTreeNode[] = []
  const visit = (node: CellTreeNode) => {
    const p = node.node.path
    if (matchers.some(fn => fn(p))) {
      hits.push(node)
      return // Do not descend; descendant cells are already rolled up in this node
    }
    for (const ch of node.children) visit(ch)
  }
  for (const r of roots) visit(r)
  return hits
}

export function evaluateBoundContainment(
  bound: UserFloorplanBound,
  opts: {
    scene: FloorplanScene
    cellPackStore?: CellPackStore | null
    effectiveMacros?: EffectiveMacroBox[]
  },
): BoundContainmentSummary {
  const ffOnly = Boolean(bound.ff_only)
  const bbox = boundBbox(bound)
  const area = boundAreaUm2(bound)
  const macros = opts.effectiveMacros || opts.scene.macros.map(m => ({ ...m, modified: false, locked: false }))
  const explicitPatterns = dedupStrings(bound.member_patterns || [])
  let inferredFromName = false
  const matchers = explicitPatterns.map(compileBoundMemberMatcher)

  const runMatch = (ms: ((cand: string) => boolean)[]) => {
    const treeHits = opts.cellPackStore && ms.length
      ? selectShallowestMatchedTreeNodes(opts.cellPackStore.treeRoots, ms)
      : []
    const regionHits = (!opts.cellPackStore && ms.length)
      ? opts.scene.module_regions.filter(mr => ms.some(fn => fn(mr.hier_path)))
      : []
    // Hard macros are excluded from FF-only (sequential std-cell) bounds
    const macroHits = !ffOnly && ms.length
      ? macros.filter(m => ms.some(fn => fn(m.inst_name)))
      : []
    return { treeHits, regionHits, macroHits }
  }

  let matched = runMatch(matchers)

  // Innovus `createFence CMU_GPU ...` or FF-only `[all_registers]` often names the module directly
  if (
    explicitPatterns.length === 0
    && bound.name.trim()
  ) {
    const cleanName = bound.name.trim()
    const strippedPrefix = cleanName.replace(/^(?:BND|BOUND|FENCE|GUIDE|REG|REGION|GRP|GROUP)_/i, '')
    const strippedBoth = strippedPrefix.replace(/_(?:FF_ONLY|FF|FLOP|SEQ|REG|REGS)$/i, '')
    const candidates = dedupStrings([
      cleanName,
      ...(strippedPrefix.length >= 3 ? [strippedPrefix] : []),
      ...(strippedBoth.length >= 3 ? [strippedBoth] : []),
    ])
    const nameMatchers = candidates.map(compileBoundMemberMatcher)
    const inferred = runMatch(nameMatchers)
    if (inferred.treeHits.length || inferred.regionHits.length || inferred.macroHits.length) {
      matched = inferred
      inferredFromName = true
    }
  }

  const matchedNodePaths = matched.treeHits.length
    ? matched.treeHits.map(t => t.node.path)
    : matched.regionHits.map(mr => mr.hier_path)
  const matchedMacroNames = matched.macroHits.map(m => m.inst_name)

  // 1. Evaluate Hard Macros inside vs outside (skipped for FF-only bounds)
  const outsideMacros: string[] = []
  let macroInsideCount = 0
  let macroCentX = 0
  let macroCentY = 0
  let macroWeight = 0
  for (const m of matched.macroHits) {
    const poly = macroWorldPolygon(m)
    const allIn = poly.every(([vx, vy]) => pointInBound(vx, vy, bound))
    if (allIn) macroInsideCount++
    else outsideMacros.push(m.inst_name)
    const cx = poly.reduce((a, p) => a + p[0], 0) / Math.max(poly.length, 1)
    const cy = poly.reduce((a, p) => a + p[1], 0) / Math.max(poly.length, 1)
    const w = Math.max(m.width * m.height, 1)
    macroCentX += cx * w
    macroCentY += cy * w
    macroWeight += w
  }

  // 2. Evaluate Std-Cells (exact FF+Latch chunks when ffOnly, else L0 coverage raster / fallback)
  let totalCells = 0
  let insideWeight = 0
  let outsideWeight = 0
  let centSumX = 0
  let centSumY = 0
  let centWeight = 0
  let isApproximate = false
  let ffDataUnavailable = false
  const needsCoverageNodeIds: number[] = []
  const needsChunks: ChunkBlockMeta[] = []

  // Coarse 48x48 spatial grid across the die for crisp out-of-bound zone visualization
  const [dieX0, dieY0, dieX1, dieY1] = opts.scene.die_bbox
  const dieW = Math.max(dieX1 - dieX0, 1e-6)
  const dieH = Math.max(dieY1 - dieY0, 1e-6)
  const zoneGridN = 48
  const zoneWeights = new Map<number, number>()
  let maxZoneWeight = 0

  const addOutSample = (ux: number, uy: number, w: number) => {
    const gx = Math.max(0, Math.min(zoneGridN - 1, Math.floor(((ux - dieX0) / dieW) * zoneGridN)))
    const gy = Math.max(0, Math.min(zoneGridN - 1, Math.floor(((uy - dieY0) / dieH) * zoneGridN)))
    const key = gy * zoneGridN + gx
    const next = (zoneWeights.get(key) || 0) + w
    zoneWeights.set(key, next)
    if (next > maxZoneWeight) maxZoneWeight = next
  }

  if (ffOnly) {
    if (!opts.cellPackStore || !opts.cellPackStore.hasCellKinds) {
      ffDataUnavailable = true
    } else if (matched.treeHits.length > 0) {
      const store = opts.cellPackStore
      const [dx0, dy0] = store.index.die_bbox_dbu
      const invDbu = 1 / store.index.dbu
      const qUm = store.index.pos_quantum_dbu * invDbu
      const [spanX, spanY] = store.index.chunk_span_dbu
      const sizeTable = store.index.size_table_dbu

      let metaSeqTotal = 0
      const leafIds = new Set<number>()
      for (const hit of matched.treeHits) {
        metaSeqTotal += hit.subtreeFfCount + hit.subtreeLatCount
        for (const nid of hit.descendantIds) {
          if (store.chunksMetaByNode.has(nid)) leafIds.add(nid)
        }
      }

      const MAX_FF_BOUND_CELL_BUDGET = 800_000
      let inspectedBudgetCells = 0
      let budgetExceeded = false
      const chunksToInspect: ChunkBlockMeta[] = []
      for (const nid of leafIds) {
        const chunks = store.chunksMetaByNode.get(nid)
        if (!chunks?.length) continue
        for (const ch of chunks) {
          if (inspectedBudgetCells + ch.cellCount > MAX_FF_BOUND_CELL_BUDGET && chunksToInspect.length > 0) {
            budgetExceeded = true
            break
          }
          inspectedBudgetCells += ch.cellCount
          chunksToInspect.push(ch)
        }
        if (budgetExceeded) break
      }

      for (const ch of chunksToInspect) {
        const dec = store.getChunk(ch.key)
        if (!dec) {
          needsChunks.push(ch)
          isApproximate = true
          continue
        }
        const origX = (dx0 + dec.cx * spanX) * invDbu
        const origY = (dy0 + dec.cy * spanY) * invDbu
        const n = dec.cellCount
        const xs = dec.xs
        const ys = dec.ys
        const sids = dec.sizeIdx
        for (let i = 0; i < n; i++) {
          const rawSid = sids[i]
          const kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
          // Sequential = FF (1) + Latch (2), excluding combinational std-cells (0)
          if (kindCode !== 1 && kindCode !== 2) continue
          const sz = sizeTable[rawSid & CELL_PACK_SIZE_MASK]
          const cw = sz ? sz[0] * invDbu : 0
          const chH = sz ? sz[1] * invDbu : 0
          const ux = origX + xs[i] * qUm + cw * 0.5
          const uy = origY + ys[i] * qUm + chH * 0.5
          centSumX += ux
          centSumY += uy
          centWeight += 1
          if (pointInBound(ux, uy, bound)) {
            insideWeight += 1
          } else {
            outsideWeight += 1
            addOutSample(ux, uy, 1)
          }
        }
      }

      if (needsChunks.length === 0 && !budgetExceeded) {
        totalCells = Math.round(insideWeight + outsideWeight)
      } else {
        totalCells = Math.max(metaSeqTotal, Math.round(insideWeight + outsideWeight))
        isApproximate = true
      }
    }
  } else if (opts.cellPackStore && matched.treeHits.length > 0) {
    const store = opts.cellPackStore
    const [dx0, dy0, dx1, dy1] = store.index.die_bbox_dbu
    const invDbu = 1 / store.index.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max((dx1 - dx0) * invDbu, 1e-6)
    const pDieH = Math.max((dy1 - dy0) * invDbu, 1e-6)
    const [rw, rh] = store.index.coverage.raster
    const [spanX, spanY] = store.index.chunk_span_dbu
    const spanXUm = spanX * invDbu
    const spanYUm = spanY * invDbu

    const leafIds = new Set<number>()
    for (const hit of matched.treeHits) {
      totalCells += hit.subtreeCellCount
      for (const nid of hit.descendantIds) {
        if (store.coverageMetaByNode.has(nid) || store.chunksMetaByNode.has(nid)) {
          leafIds.add(nid)
        }
      }
    }

    for (const nid of leafIds) {
      const cov = store.getCoverage(nid)
      if (cov && cov.bw > 0 && cov.bh > 0) {
        const nodeCellWeight = Math.max(store.treeById.get(nid)?.node.cell_count || 1, 1)
        let covSum = 0
        for (let k = 0; k < cov.data.length; k++) covSum += cov.data[k]
        const scale = covSum > 0 ? nodeCellWeight / covSum : 1
        // Stride for very large coverage blocks so containment runs in < 2ms during live drag
        const stride = cov.bw * cov.bh > 12000 ? 2 : 1
        for (let py = 0; py < cov.bh; py += stride) {
          const uy = pDieY0 + ((cov.by + py + 0.5) / rh) * pDieH
          const rowOff = py * cov.bw
          for (let px = 0; px < cov.bw; px += stride) {
            const v = cov.data[rowOff + px]
            if (!v) continue
            const ux = pDieX0 + ((cov.bx + px + 0.5) / rw) * pDieW
            const w = v * scale * stride * stride
            centSumX += ux * w
            centSumY += uy * w
            centWeight += w
            if (pointInBound(ux, uy, bound)) {
              insideWeight += w
            } else {
              outsideWeight += w
              addOutSample(ux, uy, w)
            }
          }
        }
      } else {
        if (store.coverageMetaByNode.has(nid)) needsCoverageNodeIds.push(nid)
        const chunks = store.chunksMetaByNode.get(nid)
        if (chunks?.length) {
          isApproximate = true
          for (const ch of chunks) {
            const cxUm = Math.min(pDieX0 + pDieW, pDieX0 + (ch.cx + 0.5) * spanXUm)
            const cyUm = Math.min(pDieY0 + pDieH, pDieY0 + (ch.cy + 0.5) * spanYUm)
            const w = ch.cellCount
            centSumX += cxUm * w
            centSumY += cyUm * w
            centWeight += w
            if (pointInBound(cxUm, cyUm, bound)) {
              insideWeight += w
            } else {
              outsideWeight += w
              addOutSample(cxUm, cyUm, w)
            }
          }
        }
      }
    }
  } else if (matched.regionHits.length > 0) {
    for (const mr of matched.regionHits) {
      totalCells += mr.cell_count
      if (mr.bins.length > 0) {
        const g = mr.bins_grid_size || 32
        let binSum = 0
        for (const [, , bv] of mr.bins) binSum += Math.max(bv, 1)
        const scale = binSum > 0 ? Math.max(mr.cell_count, 1) / binSum : 1
        for (const [bx, by, bv] of mr.bins) {
          const ux = dieX0 + ((bx + 0.5) / g) * dieW
          const uy = dieY0 + ((by + 0.5) / g) * dieH
          const w = Math.max(bv, 1) * scale
          centSumX += ux * w
          centSumY += uy * w
          centWeight += w
          if (pointInBound(ux, uy, bound)) insideWeight += w
          else {
            outsideWeight += w
            addOutSample(ux, uy, w)
          }
        }
      } else {
        isApproximate = true
        const w = Math.max(mr.cell_count, 1)
        centSumX += mr.cx * w
        centSumY += mr.cy * w
        centWeight += w
        if (pointInBound(mr.cx, mr.cy, bound)) insideWeight += w
        else {
          outsideWeight += w
          addOutSample(mr.cx, mr.cy, w)
        }
      }
    }
  }

  // Convert coarse out-of-bound cells into merged horizontal bands for clean SVG rendering
  const outsideZones: OutOfBoundZone[] = []
  if (zoneWeights.size > 0 && maxZoneWeight > 0) {
    const cellW = dieW / zoneGridN
    const cellH = dieH / zoneGridN
    for (let gy = 0; gy < zoneGridN; gy++) {
      let runStart = -1
      let runMax = 0
      const flushRun = (endGx: number) => {
        if (runStart < 0) return
        outsideZones.push({
          x0: roundCoord(dieX0 + runStart * cellW),
          y0: roundCoord(dieY0 + gy * cellH),
          x1: roundCoord(dieX0 + endGx * cellW),
          y1: roundCoord(dieY0 + (gy + 1) * cellH),
          intensity: Math.max(0.2, Math.min(1, runMax / maxZoneWeight)),
        })
        runStart = -1
        runMax = 0
      }
      for (let gx = 0; gx < zoneGridN; gx++) {
        const w = zoneWeights.get(gy * zoneGridN + gx) || 0
        if (w > 0) {
          if (runStart < 0) runStart = gx
          if (w > runMax) runMax = w
        } else {
          flushRun(gx)
        }
      }
      flushRun(zoneGridN)
    }
  }

  // Compute summary percentages & status
  const totalWeight = insideWeight + outsideWeight
  let insidePct: number | null = null
  let outsidePct: number | null = null
  let estimatedInsideCells = 0
  let estimatedOutsideCells = 0

  if (totalWeight > 0) {
    const frac = insideWeight / totalWeight
    insidePct = Number((frac * 100).toFixed(1))
    outsidePct = Number(((1 - frac) * 100).toFixed(1))
    if (ffOnly && !isApproximate) {
      estimatedInsideCells = Math.round(insideWeight)
      estimatedOutsideCells = Math.round(outsideWeight)
    } else {
      estimatedInsideCells = Math.round(totalCells * frac)
      estimatedOutsideCells = Math.max(0, totalCells - estimatedInsideCells)
    }
  } else if (matched.macroHits.length > 0) {
    const frac = macroInsideCount / matched.macroHits.length
    insidePct = Number((frac * 100).toFixed(1))
    outsidePct = Number(((1 - frac) * 100).toFixed(1))
  }

  const targetCentroid: [number, number] | null =
    centWeight > 0
      ? [roundCoord(centSumX / centWeight), roundCoord(centSumY / centWeight)]
      : macroWeight > 0
        ? [roundCoord(macroCentX / macroWeight), roundCoord(macroCentY / macroWeight)]
        : null

  let status: BoundContainmentSummary['status'] = 'unmatched'
  if (insidePct !== null) {
    if (insidePct >= 99.5 && outsideMacros.length === 0) status = 'ok'
    else if (insidePct >= 80 && outsideMacros.length === 0) status = 'warn'
    else status = 'fail'
  }

  return {
    boundId: bound.id,
    matchedNodePaths,
    matchedMacroNames,
    totalCells,
    insidePct,
    outsidePct,
    estimatedInsideCells,
    estimatedOutsideCells,
    outsideMacros,
    outsideZones,
    boundBbox: bbox,
    boundAreaUm2: roundCoord(area),
    targetCentroid,
    status,
    inferredFromName,
    isApproximate,
    needsCoverageNodeIds,
    needsChunks,
    ffOnly,
    ffDataUnavailable,
  }
}
