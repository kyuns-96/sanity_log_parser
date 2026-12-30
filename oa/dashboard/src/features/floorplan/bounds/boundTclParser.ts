/**
 * Tcl tokenizer, statement splitter, coordinate parser, FF-only filter detector,
 * and multi-tool Floorplan Bound command parser (Fusion Compiler + Innovus Legacy & Stylus CUI).
 */

import { round3 } from '@/lib/math'
import { polygonArea } from '../floorplanApi'
import {
  allBoundPolygons,
  boundBbox,
  dedupStrings,
  fmtCoord,
  rectToPolygon,
  type BoundCommandDiagnostic,
  type BoundSourceTool,
  type ParseBoundCommandsResult,
  type UserBoundType,
  type UserFloorplanBound,
} from './boundGeometry'
import { formatBoundCommand } from './boundTclFormatter'
import i18n from '@/lib/i18n'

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
    const rx = round3(x)
    const ry = round3(y)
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
    return clean.length >= 3 && polygonArea(clean) > 1e-4 ? clean : null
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
      if (clean.length >= 3 && polygonArea(clean) > 1e-4) return [clean]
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
            message: i18n.t('{{cmdRaw}}: {{value}} 좌표를 해석할 수 없습니다 ({{raw}}).', { cmdRaw, value: t.value, raw: stmt.tokens[i + 1].raw }),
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
          message: i18n.t('{{name}}: -boundary {{format}} 좌표가 필요합니다.', { name, format: '{{llx lly} {urx ury}}' }),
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
        diagnostics.push({ line: stmt.line, severity: 'error', message: i18n.t('{{cmdRaw}}: 대상 Bound 이름이 필요합니다.', { cmdRaw }) })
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
          message: i18n.t('{{cmdRaw}} ({{name}}): 영역 좌표(llx lly urx ury 또는 polygon)를 찾을 수 없습니다.', { cmdRaw, name }),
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
        diagnostics.push({ line: stmt.line, severity: 'error', message: i18n.t('{{cmdRaw}}: 그룹 이름이 필요합니다.', { cmdRaw }) })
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
        diagnostics.push({ line: stmt.line, severity: 'error', message: i18n.t('{{cmdRaw}}: 대상 그룹 이름이 필요합니다.', { cmdRaw }) })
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
          message: i18n.t('{{cmdRaw}}: 형식은 \'{{cmdRaw2}} Group <name> llx lly urx ury\' 입니다.', { cmdRaw, cmdRaw2: cmdRaw }),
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
          message: i18n.t('{{cmdRaw}} ({{name}}): 영역 좌표를 해석할 수 없습니다.', { cmdRaw, name: name || '?' }),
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
      message: i18n.t('미지원 명령을 건너뛰었습니다: \'{{cmdRaw}}\' (지원: FC create_bound/add_to_bound, Innovus createFence/createGuide/createRegion/createInstGroup/addInstToInstGroup/setObjFPlanBox/create_fence 등)', { cmdRaw }),
    })
  }

  const outBounds: UserFloorplanBound[] = []
  let seq = 0
  for (const w of working.values()) {
    if (!w.polygons.length) {
      diagnostics.push({
        line: w.line,
        severity: 'warning',
        message: i18n.t('\'{{name}}\': 좌표(box/polygon)가 지정되지 않아 도면에 표시할 수 없습니다.', { name: w.name }),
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
          message: i18n.t('\'{{name}}\': 좌표 ({{bx0}}, {{by0}})~({{bx1}}, {{by1}})가 현재 Die 범위 ({{dx0}}, {{dy0}})~({{dx1}}, {{dy1}}) 밖에 있습니다.', { name: w.name, bx0: fmtCoord(bx0), by0: fmtCoord(by0), bx1: fmtCoord(bx1), by1: fmtCoord(by1), dx0: fmtCoord(dx0), dy0: fmtCoord(dy0), dx1: fmtCoord(dx1), dy1: fmtCoord(dy1) }),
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
