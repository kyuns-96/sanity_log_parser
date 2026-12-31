/**
 * Synopsys PrimeTime (`report_timing`) client-side parser & Floorplan coordinate resolver.
 *
 * All parsing happens strictly in browser memory — raw timing reports never leave the client.
 * Supports:
 *  - Standard PrimeTime `report_timing` (full / short / expanded / -input_pins / -nets / -nosplit / 80-col wrapped)
 *  - Physical coordinates in report rows (`(x, y)` / `{x y}` / Location column)
 *  - Header-only snippets (`Startpoint:` + `Endpoint:` + optional `slack`)
 *  - `report_timing -path_type summary` tables (`Startpoint  Endpoint  Slack`)
 *  - Simple `start -> end [slack]` lines
 *  - Multi-path reports (all paths in one paste)
 */

import {
  largestInteriorRect,
  macroWorldPolygon,
  orientedSize,
  type EffectiveMacroBox,
  type FloorplanScene,
} from './floorplanApi'
import type { CellPackStore } from './cellPack'
import type { ResolvedCellNameEntry } from './cellNamePack'
import type { CtsPackStore } from './ctsPack'
import { formatNsValue } from '../timing/timingUnits'
import i18n from '@/lib/i18n'

export type PtInputTimeUnit = 'ps' | 'ns'

export type PtSlackStatus = 'VIOLATED' | 'MET' | 'UNKNOWN'

export type PtStageSection = 'launch_clock' | 'data' | 'capture_clock'

export interface PtTimingStage {
  point: string
  cellType: string
  isPort: boolean
  incr: number | null
  arrival: number | null
  edge: 'r' | 'f' | null
  reportCoord: [number, number] | null
  section?: PtStageSection
  isCommonPoint?: boolean
  cellDelayPs?: number
  netDelayPs?: number
  tranPs?: number
  capFf?: number
  fanout?: number
}

export interface PtTimingPath {
  id: string
  index: number
  startpoint: string
  startpointDesc: string
  startpointClock: string
  endpoint: string
  endpointDesc: string
  endpointClock: string
  pathGroup: string
  pathType: 'max' | 'min' | ''
  scenario: string
  arrivalTime: number | null
  requiredTime: number | null
  slack: number | null
  status: PtSlackStatus
  timeUnit: string
  stages: PtTimingStage[]
  source?: 'paste' | 'db'
  skewPs?: number
  crprPs?: number
  cellDelayPs?: number
  netDelayPs?: number
  logicDepth?: number
}

export interface PtParseResult {
  paths: PtTimingPath[]
  timeUnit: string
  detectedTimeUnit: string
  sourceTimeUnit: string
  format: 'full' | 'summary' | 'arrow' | 'empty'
}

export type PtResolutionKind =
  | 'report_coord'
  | 'cell_ff'
  | 'cell_lat'
  | 'cell_std'
  | 'port'
  | 'macro_pin'
  | 'macro'
  | 'hier'
  | 'module_region'
  | 'unresolved'

export interface ResolvedPtPoint {
  rawName: string
  kind: PtResolutionKind
  x: number | null
  y: number | null
  bbox: [number, number, number, number] | null
  matchedLabel: string
  hierPath: string | null
  macroInst: string | null
  pinName: string | null
}

export interface ResolvedPtStage {
  stage: PtTimingStage
  resolved: ResolvedPtPoint
}

export interface ResolvedPtWaypoint {
  label: string
  kind: PtResolutionKind
  x: number
  y: number
  arrival: number | null
  incr: number | null
  role: 'start' | 'mid' | 'end' | 'launch_clk' | 'capture_clk' | 'common_clk'
  isCommonPoint?: boolean
}

export interface ResolvedPtTimingPath {
  path: PtTimingPath
  color: string
  start: ResolvedPtPoint
  end: ResolvedPtPoint
  stages: ResolvedPtStage[]
  /** Deduplicated Start -> distinct intermediate Data hops -> End coordinates. */
  waypoints: ResolvedPtWaypoint[]
  /** Optional physical Launch Clock Path polyline (clock root -> startpoint CK). */
  launchClockWaypoints: ResolvedPtWaypoint[]
  /** Optional physical Capture Clock Path polyline (clock root -> endpoint CK). */
  captureClockWaypoints: ResolvedPtWaypoint[]
  /** Optional resolved CRPR common clock divergence point. */
  commonClockPoint: ResolvedPtWaypoint | null
  resolved: boolean
  sameLocation: boolean
  manhattanUm: number | null
  euclideanUm: number | null
  hopManhattanUm: number | null
  detourRatio: number | null
  resolvedStageCount: number
}

const MAX_PARSED_PATHS = 200

const VIOLATED_PALETTE = ['#dc2626', '#ea580c', '#e11d48', '#d97706', '#c026d3', '#b91c1c']
const MET_PALETTE = ['#0d9488', '#2563eb', '#16a34a', '#0284c7', '#7c3aed', '#0f766e']
const UNKNOWN_PALETTE = ['#4f46e5', '#7c3aed', '#0891b2', '#2563eb', '#db2777', '#059669']

export const PT_RESOLUTION_LABEL: Record<PtResolutionKind, string> = {
  get report_coord() { return i18n.t('PT 좌표') },
  cell_ff: 'FF',
  cell_lat: 'LAT',
  cell_std: 'Cell',
  port: 'IO Port',
  macro_pin: 'Macro Pin',
  macro: 'Macro',
  hier: 'Hier',
  module_region: 'Module',
  get unresolved() { return i18n.t('미매칭') },
}

const SKIP_STAGE_PREFIXES = [
  'clock ',
  'input external delay',
  'output external delay',
  'time given to startpoint',
  'time borrowed from endpoint',
  'data arrival time',
  'data required time',
  'library setup time',
  'library hold time',
  'library recovery time',
  'library removal time',
  'max_delay',
  'min_delay',
  'output_delay',
  'input_delay',
  'slack',
]

function makePathId(idx: number): string {
  return `pt-${Date.now().toString(36)}-${idx}-${Math.random().toString(36).slice(2, 6)}`
}

function extractClockFromDesc(desc: string): string {
  const m = desc.match(/clocked\s+by\s+([^\s)'"]+)/i)
  return m ? m[1] : ''
}

function isTimingNumberToken(tok: string): boolean {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[*&^@]?$/.test(tok)
}

function parseTimingNumber(tok: string): number | null {
  const clean = tok.replace(/[*&^@]+$/, '')
  const n = Number(clean)
  return Number.isFinite(n) ? n : null
}

/** Extract optional `(x, y)` or `{x y}` physical coordinate from a PrimeTime stage row. */
function extractReportCoord(line: string): { coord: [number, number] | null; stripped: string } {
  // Pattern 1: (123.45, 678.90) or (123.45,678.90)
  const parenMatch = line.match(/\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*\)/)
  if (parenMatch) {
    const x = Number(parenMatch[1])
    const y = Number(parenMatch[2])
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const stripped = line.slice(0, parenMatch.index) + ' ' + line.slice((parenMatch.index ?? 0) + parenMatch[0].length)
      return { coord: [x, y], stripped }
    }
  }
  // Pattern 2: {123.45 678.90}
  const braceMatch = line.match(/\{\s*([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s*\}/)
  if (braceMatch) {
    const x = Number(braceMatch[1])
    const y = Number(braceMatch[2])
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const stripped = line.slice(0, braceMatch.index) + ' ' + line.slice((braceMatch.index ?? 0) + braceMatch[0].length)
      return { coord: [x, y], stripped }
    }
  }
  return { coord: null, stripped: line }
}

/** Parse a single (possibly joined wrapped) row from a PrimeTime Point table. */
function parsePtStageLine(rawLine: string): PtTimingStage | null {
  const trimmed = rawLine.trim()
  if (!trimmed || /^[-=]{4,}$/.test(trimmed) || trimmed === '...') return null
  const lower = trimmed.toLowerCase()
  for (const prefix of SKIP_STAGE_PREFIXES) {
    if (lower.startsWith(prefix)) return null
  }

  const { coord: reportCoord, stripped } = extractReportCoord(trimmed)
  const tokens = stripped.trim().split(/\s+/).filter(Boolean)
  if (tokens.length < 2) return null

  let end = tokens.length - 1
  let edge: 'r' | 'f' | null = null
  if (tokens[end] === 'r' || tokens[end] === 'f') {
    edge = tokens[end] as 'r' | 'f'
    end--
  }
  // Sometimes annotated flags like `<-` or `H` appear after r/f or numbers
  while (end >= 1 && (tokens[end] === '<-' || tokens[end] === 'H' || tokens[end] === '*')) {
    end--
  }
  if (end >= 1 && (tokens[end] === 'r' || tokens[end] === 'f') && edge === null) {
    edge = tokens[end] as 'r' | 'f'
    end--
  }

  const numTokens: number[] = []
  let scan = end
  while (scan >= 1) {
    const tok = tokens[scan]
    if (tok === '*' || tok === '&' || tok === '^' || tok === '@') {
      scan--
      continue
    }
    if (!isTimingNumberToken(tok)) break
    const val = parseTimingNumber(tok)
    if (val === null) break
    numTokens.unshift(val)
    scan--
  }
  if (numTokens.length === 0) return null

  const leftText = tokens.slice(0, scan + 1).join(' ').trim()
  if (!leftText) return null

  // Skip nets (`foo/n_123 (net)`) and non-cell annotations
  const cellMatch = leftText.match(/^(.+?)\s+\(([^()]+)\)\s*$/)
  let point = leftText
  let cellType = ''
  if (cellMatch) {
    point = cellMatch[1].trim()
    cellType = cellMatch[2].trim()
  }
  const cellLower = cellType.toLowerCase()
  if (cellLower === 'net' || cellLower === 'ideal' || cellLower === 'propagated') return null

  const ptLower = point.toLowerCase()
  for (const prefix of SKIP_STAGE_PREFIXES) {
    if (ptLower.startsWith(prefix)) return null
  }
  // Ignore lines whose "point" has spaces (descriptive text rows, not instance/pin identifiers)
  if (/\s/.test(point)) return null

  const isPort = cellLower === 'in' || cellLower === 'out' || cellLower === 'inout'
  const arrival = numTokens[numTokens.length - 1] ?? null
  const incr = numTokens.length >= 2 ? numTokens[numTokens.length - 2] : null

  return {
    point,
    cellType,
    isPort,
    incr,
    arrival,
    edge,
    reportCoord,
  }
}

function parseFullStartpointBlock(lines: string[], index: number, timeUnit: string): PtTimingPath | null {
  let startpoint = ''
  let startpointDesc = ''
  let endpoint = ''
  let endpointDesc = ''
  let pathGroup = ''
  let pathType: 'max' | 'min' | '' = ''
  let scenario = ''
  let arrivalTime: number | null = null
  let requiredTime: number | null = null
  let slack: number | null = null
  let status: PtSlackStatus = 'UNKNOWN'
  const stages: PtTimingStage[] = []

  let headerField: 'start' | 'end' | null = null
  let section: 'header' | 'await_dash' | 'data' | 'post_arrival' = 'header'
  let pendingStageLine = ''

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    if (section === 'header') {
      if (!trimmed) {
        headerField = null
        continue
      }
      const spMatch = trimmed.match(/^Startpoint\s*:\s*(.*)$/i)
      if (spMatch) {
        const rest = spMatch[1].trim()
        if (rest) {
          const m = rest.match(/^(\S+)(?:\s+(.*))?$/)
          if (m) {
            startpoint = m[1]
            startpointDesc = (m[2] || '').trim()
          }
        }
        headerField = 'start'
        continue
      }
      const epMatch = trimmed.match(/^Endpoint\s*:\s*(.*)$/i)
      if (epMatch) {
        const rest = epMatch[1].trim()
        if (rest) {
          const m = rest.match(/^(\S+)(?:\s+(.*))?$/)
          if (m) {
            endpoint = m[1]
            endpointDesc = (m[2] || '').trim()
          }
        }
        headerField = 'end'
        continue
      }
      const pgMatch = trimmed.match(/^Path\s+Group\s*:\s*(.+)$/i)
      if (pgMatch) {
        pathGroup = pgMatch[1].trim()
        headerField = null
        continue
      }
      const ptMatch = trimmed.match(/^Path\s+Type\s*:\s*(max|min)\b/i)
      if (ptMatch) {
        pathType = ptMatch[1].toLowerCase() as 'max' | 'min'
        headerField = null
        continue
      }
      const scMatch = trimmed.match(/^Scenario\s*:\s*(.+)$/i)
      if (scMatch) {
        scenario = scMatch[1].trim()
        headerField = null
        continue
      }
      // Header-only snippet with slack directly in header
      const earlySlack = trimmed.match(/^slack\s*\(([^)]+)\)\s+([+-]?(?:\d+\.?\d*|\.\d+))/i)
      if (earlySlack) {
        const st = earlySlack[1].toUpperCase()
        status = st.includes('VIOLAT') ? 'VIOLATED' : st.includes('MET') ? 'MET' : 'UNKNOWN'
        slack = parseTimingNumber(earlySlack[2])
        headerField = null
        continue
      }
      // Detect Point table header (`Point ... Incr ... Path`)
      if (/^Point\b/i.test(trimmed) && (/\bPath\b/i.test(trimmed) || /\bIncr\b/i.test(trimmed))) {
        section = 'await_dash'
        headerField = null
        continue
      }
      // Continuation line of Startpoint / Endpoint (e.g. wrapped name or `(rising edge-triggered ... clocked by clk)`)
      if (headerField === 'start') {
        if (!startpoint && !trimmed.startsWith('(')) {
          const m = trimmed.match(/^(\S+)(?:\s+(.*))?$/)
          if (m) {
            startpoint = m[1]
            startpointDesc = [startpointDesc, (m[2] || '').trim()].filter(Boolean).join(' ')
          }
        } else {
          startpointDesc = [startpointDesc, trimmed].filter(Boolean).join(' ')
        }
        continue
      }
      if (headerField === 'end') {
        if (!endpoint && !trimmed.startsWith('(')) {
          const m = trimmed.match(/^(\S+)(?:\s+(.*))?$/)
          if (m) {
            endpoint = m[1]
            endpointDesc = [endpointDesc, (m[2] || '').trim()].filter(Boolean).join(' ')
          }
        } else {
          endpointDesc = [endpointDesc, trimmed].filter(Boolean).join(' ')
        }
        continue
      }
      continue
    }

    if (section === 'await_dash') {
      if (!trimmed) continue
      if (/^[-=]{5,}$/.test(trimmed)) {
        section = 'data'
        continue
      }
      // Some reports omit the dashed separator and start rows immediately
      section = 'data'
    }

    if (section === 'data') {
      if (!trimmed) {
        pendingStageLine = ''
        continue
      }
      if (/^[-=]{5,}$/.test(trimmed)) {
        pendingStageLine = ''
        continue
      }
      const arrMatch = trimmed.match(/^data\s+arrival\s+time\s+([+-]?(?:\d+\.?\d*|\.\d+))/i)
      if (arrMatch) {
        arrivalTime = parseTimingNumber(arrMatch[1])
        pendingStageLine = ''
        section = 'post_arrival'
        continue
      }
      const reqEarly = trimmed.match(/^data\s+required\s+time\s+([+-]?(?:\d+\.?\d*|\.\d+))/i)
      if (reqEarly) {
        requiredTime = parseTimingNumber(reqEarly[1])
        pendingStageLine = ''
        section = 'post_arrival'
        continue
      }
      const slackEarly = trimmed.match(/^slack\s*\(([^)]+)\)\s+([+-]?(?:\d+\.?\d*|\.\d+))/i)
      if (slackEarly) {
        const st = slackEarly[1].toUpperCase()
        status = st.includes('VIOLAT') ? 'VIOLATED' : st.includes('MET') ? 'MET' : 'UNKNOWN'
        slack = parseTimingNumber(slackEarly[2])
        pendingStageLine = ''
        section = 'post_arrival'
        continue
      }

      const candidate = pendingStageLine ? `${pendingStageLine} ${trimmed}` : trimmed
      const parsed = parsePtStageLine(candidate)
      if (parsed) {
        stages.push(parsed)
        pendingStageLine = ''
      } else {
        // Check if this line is a non-cell clock/delay row that ALREADY has numeric timing columns
        const { stripped } = extractReportCoord(trimmed)
        const toks = stripped.trim().split(/\s+/).filter(Boolean)
        const lastTok = toks[toks.length - 1] || ''
        const prevTok = toks[toks.length - 2] || ''
        const hasTimingCols =
          isTimingNumberToken(lastTok)
          || ((lastTok === 'r' || lastTok === 'f') && isTimingNumberToken(prevTok))
        if (hasTimingCols) {
          // Complete non-stage row (e.g. `clock network delay (propagated) 0.412 0.412` or `(net)`)
          pendingStageLine = ''
        } else if (trimmed.length <= 512) {
          // Wrapped 80-col line prefix (e.g. long instance path before `(CELL) incr path r` on next line)
          pendingStageLine = pendingStageLine ? `${pendingStageLine} ${trimmed}` : trimmed
        } else {
          pendingStageLine = ''
        }
      }
      continue
    }

    // section === 'post_arrival'
    if (!trimmed) continue
    const reqMatch = trimmed.match(/^data\s+required\s+time\s+([+-]?(?:\d+\.?\d*|\.\d+))/i)
    if (reqMatch && requiredTime === null) {
      requiredTime = parseTimingNumber(reqMatch[1])
      continue
    }
    const arrSummary = trimmed.match(/^data\s+arrival\s+time\s+([+-]?(?:\d+\.?\d*|\.\d+))/i)
    if (arrSummary && arrivalTime === null) {
      const v = parseTimingNumber(arrSummary[1])
      arrivalTime = v !== null ? Math.abs(v) : null
      continue
    }
    const slackMatch = trimmed.match(/^slack\s*\(([^)]+)\)\s+([+-]?(?:\d+\.?\d*|\.\d+))/i)
    if (slackMatch) {
      const st = slackMatch[1].toUpperCase()
      status = st.includes('VIOLAT') ? 'VIOLATED' : st.includes('MET') ? 'MET' : 'UNKNOWN'
      slack = parseTimingNumber(slackMatch[2])
      continue
    }
    const slackInf = trimmed.match(/^slack\s*\(([^)]+)\)/i)
    if (slackInf && status === 'UNKNOWN') {
      const st = slackInf[1].toUpperCase()
      status = st.includes('VIOLAT') ? 'VIOLATED' : st.includes('MET') ? 'MET' : 'UNKNOWN'
    }
  }

  // Fallback: if Startpoint/Endpoint header lines were omitted but stages exist
  if (!startpoint && stages.length > 0) startpoint = stages[0].point
  if (!endpoint && stages.length > 0) endpoint = stages[stages.length - 1].point
  if (!startpoint && !endpoint) return null

  if (status === 'UNKNOWN' && slack !== null) {
    status = slack < 0 ? 'VIOLATED' : 'MET'
  }

  return {
    id: makePathId(index),
    index,
    startpoint,
    startpointDesc,
    startpointClock: extractClockFromDesc(startpointDesc),
    endpoint,
    endpointDesc,
    endpointClock: extractClockFromDesc(endpointDesc),
    pathGroup,
    pathType,
    scenario,
    arrivalTime,
    requiredTime,
    slack,
    status,
    timeUnit,
    stages,
  }
}

/** Parse `report_timing -path_type summary` table (`Startpoint  Endpoint  Slack`). */
function parseSummaryTable(lines: string[], timeUnit: string): PtTimingPath[] {
  const headerIdx = lines.findIndex(l => /^\s*Startpoint\s+Endpoint\b/i.test(l))
  if (headerIdx < 0) return []
  const out: PtTimingPath[] = []
  let i = headerIdx + 1
  if (i < lines.length && /^\s*[-=]{5,}\s*$/.test(lines[i])) i++

  let pendingStart = ''
  for (; i < lines.length && out.length < MAX_PARSED_PATHS; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed) {
      pendingStart = ''
      continue
    }
    if (/^[-=]{5,}$/.test(trimmed) || /^(1|0|Information|Warning|Error):/i.test(trimmed)) break
    const toks = trimmed.split(/\s+/).filter(Boolean)
    if (toks.length === 1 && !pendingStart && !isTimingNumberToken(toks[0])) {
      pendingStart = toks[0]
      continue
    }
    let sp = ''
    let ep = ''
    let slack: number | null = null
    if (pendingStart && toks.length >= 1) {
      sp = pendingStart
      ep = toks[0]
      const last = toks[toks.length - 1]
      if (toks.length >= 2 && isTimingNumberToken(last)) slack = parseTimingNumber(last)
      pendingStart = ''
    } else if (toks.length >= 2) {
      sp = toks[0]
      ep = toks[1]
      const last = toks[toks.length - 1]
      if (toks.length >= 3 && isTimingNumberToken(last)) slack = parseTimingNumber(last)
    } else {
      pendingStart = ''
      continue
    }
    if (!sp || !ep) continue
    out.push({
      id: makePathId(out.length),
      index: out.length,
      startpoint: sp,
      startpointDesc: '',
      startpointClock: '',
      endpoint: ep,
      endpointDesc: '',
      endpointClock: '',
      pathGroup: '',
      pathType: '',
      scenario: '',
      arrivalTime: null,
      requiredTime: null,
      slack,
      status: slack === null ? 'UNKNOWN' : slack < 0 ? 'VIOLATED' : 'MET',
      timeUnit,
      stages: [],
    })
  }
  return out
}

/** Fallback parser for simple `start -> end [slack]` lines. */
function parseArrowLines(lines: string[], timeUnit: string): PtTimingPath[] {
  const out: PtTimingPath[] = []
  for (const raw of lines) {
    if (out.length >= MAX_PARSED_PATHS) break
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue
    const m = trimmed.match(/^(\S+)\s*(?:->|→|=>)\s*(\S+)(?:\s+([+-]?(?:\d+\.?\d*|\.\d+)))?/)
    if (!m) continue
    const slack = m[3] ? parseTimingNumber(m[3]) : null
    out.push({
      id: makePathId(out.length),
      index: out.length,
      startpoint: m[1],
      startpointDesc: '',
      startpointClock: '',
      endpoint: m[2],
      endpointDesc: '',
      endpointClock: '',
      pathGroup: '',
      pathType: '',
      scenario: '',
      arrivalTime: null,
      requiredTime: null,
      slack,
      status: slack === null ? 'UNKNOWN' : slack < 0 ? 'VIOLATED' : 'MET',
      timeUnit,
      stages: [],
    })
  }
  return out
}

function detectPtHeaderTimeUnit(lines: string[]): string {
  for (const l of lines.slice(0, 60)) {
    const hm = l.match(/Time[\s_]+Unit\s*[:=]\s*(.+)$/i)
    if (!hm) continue
    const rhs = hm[1]
    if (/(?:\bps\b|1\s*ps|\(1?ps\)|e-12\b)/i.test(rhs)) return 'ps'
    if (/(?:\bns\b|1\s*ns|\(1?ns\)|e-0?9\b)/i.test(rhs)) return 'ns'
    if (/(?:\bfs\b|1\s*fs|\(1?fs\)|e-15\b)/i.test(rhs)) return 'fs'
    if (/(?:\bus\b|1\s*us|\(1?us\)|e-0?6\b)/i.test(rhs)) return 'us'
  }
  return ''
}

function convertTimeToNs(val: number | null, sourceUnit: string): number | null {
  if (val === null || !Number.isFinite(val)) return null
  const u = sourceUnit.toLowerCase()
  const scale = u === 'ps' ? 1e-3 : u === 'fs' ? 1e-6 : u === 'us' ? 1e3 : 1
  const out = Math.round(val * scale * 10000) / 10000
  return Object.is(out, -0) ? 0 : out
}

function normalizePtPathsToNs(paths: PtTimingPath[], sourceUnit: string): PtTimingPath[] {
  return paths.map(p => ({
    ...p,
    arrivalTime: convertTimeToNs(p.arrivalTime, sourceUnit),
    requiredTime: convertTimeToNs(p.requiredTime, sourceUnit),
    slack: convertTimeToNs(p.slack, sourceUnit),
    timeUnit: 'ns',
    stages: p.stages.map(st => ({
      ...st,
      incr: convertTimeToNs(st.incr, sourceUnit),
      arrival: convertTimeToNs(st.arrival, sourceUnit),
    })),
  }))
}

export function parsePrimeTimeTimingReport(
  rawText: string,
  defaultInputUnit: PtInputTimeUnit = 'ps',
): PtParseResult {
  const normalized = rawText.replace(/\r\n?/g, '\n')
  if (!normalized.trim()) {
    return { paths: [], timeUnit: 'ns', detectedTimeUnit: '', sourceTimeUnit: defaultInputUnit, format: 'empty' }
  }
  const lines = normalized.split('\n')
  const detectedTimeUnit = detectPtHeaderTimeUnit(lines)
  const sourceTimeUnit = detectedTimeUnit || defaultInputUnit

  // Mode 1: Split into `Startpoint:` blocks
  const blockStarts: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*Startpoint\s*:/i.test(lines[i])) {
      blockStarts.push(i)
    }
  }
  if (blockStarts.length > 0) {
    const paths: PtTimingPath[] = []
    for (let b = 0; b < blockStarts.length && paths.length < MAX_PARSED_PATHS; b++) {
      const startLine = blockStarts[b]
      const endLine = b + 1 < blockStarts.length ? blockStarts[b + 1] : lines.length
      const parsed = parseFullStartpointBlock(lines.slice(startLine, endLine), paths.length, 'ns')
      if (parsed) paths.push(parsed)
    }
    return { paths: normalizePtPathsToNs(paths, sourceTimeUnit), timeUnit: 'ns', detectedTimeUnit, sourceTimeUnit, format: 'full' }
  }

  // Mode 2: Summary table (`Startpoint  Endpoint  Slack`)
  const summary = parseSummaryTable(lines, 'ns')
  if (summary.length > 0) {
    return { paths: normalizePtPathsToNs(summary, sourceTimeUnit), timeUnit: 'ns', detectedTimeUnit, sourceTimeUnit, format: 'summary' }
  }

  // Mode 3: Simple `start -> end [slack]` lines
  const arrows = parseArrowLines(lines, 'ns')
  if (arrows.length > 0) {
    return { paths: normalizePtPathsToNs(arrows, sourceTimeUnit), timeUnit: 'ns', detectedTimeUnit, sourceTimeUnit, format: 'arrow' }
  }

  // Mode 4: Pasted Point/Incr/Path table slice without Startpoint/Endpoint header
  if (lines.some(l => /^\s*Point\b/i.test(l) && (/\bPath\b/i.test(l) || /\bIncr\b/i.test(l)))) {
    const tableOnly = parseFullStartpointBlock(lines, 0, 'ns')
    if (tableOnly) {
      return { paths: normalizePtPathsToNs([tableOnly], sourceTimeUnit), timeUnit: 'ns', detectedTimeUnit, sourceTimeUnit, format: 'full' }
    }
  }

  return { paths: [], timeUnit: 'ns', detectedTimeUnit, sourceTimeUnit, format: 'empty' }
}

// ── Coordinate Resolution ────────────────────────────────────────────────────

function normalizeIdentifier(raw: string): string {
  return raw
    .trim()
    .replace(/^\\+/, '')
    .replace(/\\\[/g, '[')
    .replace(/\\\]/g, ']')
    .replace(/\\\//g, '/')
    .replace(/^\/+|\/+$/g, '')
}

function macroGeometry(m: EffectiveMacroBox): { cx: number; cy: number; bbox: [number, number, number, number] } {
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  const bbox: [number, number, number, number] = [m.llx, m.lly, m.llx + ow, m.lly + oh]
  if (m.polygon && m.polygon.length >= 3) {
    const poly = macroWorldPolygon(m)
    const ir = largestInteriorRect(poly)
    if (ir) {
      const [ix0, iy0, ix1, iy1] = ir
      return { cx: Number(((ix0 + ix1) * 0.5).toFixed(2)), cy: Number(((iy0 + iy1) * 0.5).toFixed(2)), bbox }
    }
  }
  return { cx: Number((m.llx + ow * 0.5).toFixed(2)), cy: Number((m.lly + oh * 0.5).toFixed(2)), bbox }
}

interface ResolverContext {
  dieBbox: [number, number, number, number]
  dbu: number
  sep: string
  pinExact: Map<string, { name: string; x: number; y: number }>
  pinLower: Map<string, { name: string; x: number; y: number }>
  pinBusCenter: Map<string, { name: string; x: number; y: number; count: number }>
  macroPinExact: Map<string, { macroInst: string; pinName: string; x: number; y: number }>
  macroExact: Map<string, { macro: EffectiveMacroBox; cx: number; cy: number; bbox: [number, number, number, number] }>
  macroLower: Map<string, { macro: EffectiveMacroBox; cx: number; cy: number; bbox: [number, number, number, number] }>
  macroUniqueLeaf: Map<string, { macro: EffectiveMacroBox; cx: number; cy: number; bbox: [number, number, number, number] } | null>
  cellPackStore: CellPackStore | null
  cellPathLower: Map<string, string>
  exactCellHits: Map<string, ResolvedCellNameEntry> | null
  moduleRegionExact: Map<string, { path: string; cx: number; cy: number; bbox: [number, number, number, number] }>
  moduleRegionLower: Map<string, { path: string; cx: number; cy: number; bbox: [number, number, number, number] }>
}

function buildResolverContext(
  scene: FloorplanScene,
  effectiveMacros: EffectiveMacroBox[],
  cellPackStore: CellPackStore | null,
  ctsPackStore: CtsPackStore | null,
  exactCellHits: Map<string, ResolvedCellNameEntry> | null = null,
): ResolverContext {
  const pinExact = new Map<string, { name: string; x: number; y: number }>()
  const pinLower = new Map<string, { name: string; x: number; y: number }>()
  const busAccum = new Map<string, { name: string; sx: number; sy: number; count: number }>()

  for (const p of scene.pins) {
    const norm = normalizeIdentifier(p.name)
    const rec = { name: p.name, x: p.x, y: p.y }
    pinExact.set(p.name, rec)
    pinExact.set(norm, rec)
    pinLower.set(norm.toLowerCase(), rec)
    const base = norm.replace(/\[\d+\]$/, '').toLowerCase()
    if (base) {
      const acc = busAccum.get(base)
      if (acc) {
        acc.sx += p.x
        acc.sy += p.y
        acc.count += 1
      } else {
        busAccum.set(base, { name: norm.replace(/\[\d+\]$/, ''), sx: p.x, sy: p.y, count: 1 })
      }
    }
  }
  const pinBusCenter = new Map<string, { name: string; x: number; y: number; count: number }>()
  for (const [k, v] of busAccum) {
    pinBusCenter.set(k, {
      name: v.count > 1 ? `${v.name}[*]` : v.name,
      x: Number((v.sx / v.count).toFixed(2)),
      y: Number((v.sy / v.count).toFixed(2)),
      count: v.count,
    })
  }

  const macroPinExact = new Map<string, { macroInst: string; pinName: string; x: number; y: number }>()
  if (ctsPackStore) {
    for (const ms of ctsPackStore.index.macro_sinks) {
      const mNorm = normalizeIdentifier(ms.macro_inst)
      const pNorm = normalizeIdentifier(ms.pin_name)
      const key = `${mNorm}/${pNorm}`.toLowerCase()
      macroPinExact.set(key, { macroInst: ms.macro_inst, pinName: ms.pin_name, x: ms.x, y: ms.y })
    }
  }

  const macroExact = new Map<string, { macro: EffectiveMacroBox; cx: number; cy: number; bbox: [number, number, number, number] }>()
  const macroLower = new Map<string, { macro: EffectiveMacroBox; cx: number; cy: number; bbox: [number, number, number, number] }>()
  const macroUniqueLeaf = new Map<string, { macro: EffectiveMacroBox; cx: number; cy: number; bbox: [number, number, number, number] } | null>()
  for (const m of effectiveMacros) {
    const norm = normalizeIdentifier(m.inst_name)
    const g = macroGeometry(m)
    const entry = { macro: m, ...g }
    macroExact.set(m.inst_name, entry)
    macroExact.set(norm, entry)
    macroLower.set(norm.toLowerCase(), entry)
    const leaf = norm.split('/').pop()?.toLowerCase()
    if (leaf) {
      if (!macroUniqueLeaf.has(leaf)) macroUniqueLeaf.set(leaf, entry)
      else macroUniqueLeaf.set(leaf, null) // Ambiguous across multiple macros
    }
  }

  const cellPathLower = new Map<string, string>()
  if (cellPackStore) {
    for (const path of cellPackStore.treeByPath.keys()) {
      cellPathLower.set(path.toLowerCase(), path)
    }
  }

  const moduleRegionExact = new Map<string, { path: string; cx: number; cy: number; bbox: [number, number, number, number] }>()
  const moduleRegionLower = new Map<string, { path: string; cx: number; cy: number; bbox: [number, number, number, number] }>()
  for (const mr of scene.module_regions) {
    const norm = normalizeIdentifier(mr.hier_path)
    const entry = {
      path: mr.hier_path,
      cx: mr.cx,
      cy: mr.cy,
      bbox: [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y] as [number, number, number, number],
    }
    moduleRegionExact.set(mr.hier_path, entry)
    moduleRegionExact.set(norm, entry)
    moduleRegionLower.set(norm.toLowerCase(), entry)
  }

  return {
    dieBbox: scene.die_bbox,
    dbu: cellPackStore?.index.dbu || 1000,
    sep: cellPackStore?.index.hier_separator || '/',
    pinExact,
    pinLower,
    pinBusCenter,
    macroPinExact,
    macroExact,
    macroLower,
    macroUniqueLeaf,
    cellPackStore,
    cellPathLower,
    exactCellHits,
    moduleRegionExact,
    moduleRegionLower,
  }
}

/**
 * Extract all unique candidate cell instance paths (direct, pin-stripped, and cross-hierarchy suffix-stripped)
 * needed to resolve `paths` in a single parallel batch against `CellNamePackStore`.
 */
export function extractPtLookupCandidates(paths: PtTimingPath[]): string[] {
  const out = new Set<string>()
  const addPoint = (raw: string) => {
    const norm = normalizeIdentifier(raw)
    if (!norm) return
    out.add(norm)
    const segs = norm.split('/').filter(Boolean)
    // Strip trailing pin name (e.g. `u_a/u_b/reg_q_0_/CK` -> `u_a/u_b/reg_q_0_`)
    if (segs.length >= 2) {
      out.add(segs.slice(0, -1).join('/'))
    }
    // Cross-hierarchy strip (up to 3 leading segments for TOP report pasted into Sub-block)
    const maxStrip = Math.min(3, segs.length - 1)
    for (let drop = 1; drop <= maxStrip; drop++) {
      const sub = segs.slice(drop)
      out.add(sub.join('/'))
      if (sub.length >= 2) {
        out.add(sub.slice(0, -1).join('/'))
      }
    }
  }
  for (const p of paths) {
    if (p.startpoint) addPoint(p.startpoint)
    if (p.endpoint) addPoint(p.endpoint)
    for (const st of p.stages) {
      if (!st.isPort && st.point) addPoint(st.point)
    }
  }
  return Array.from(out)
}

function validateReportCoord(coord: [number, number] | null, ctx: ResolverContext): [number, number] | null {
  if (!coord) return null
  const [x0, y0, x1, y1] = ctx.dieBbox
  const dw = Math.max(x1 - x0, 10)
  const dh = Math.max(y1 - y0, 10)
  const marginX = dw * 0.25
  const marginY = dh * 0.25
  const [rx, ry] = coord
  if (rx >= x0 - marginX && rx <= x1 + marginX && ry >= y0 - marginY && ry <= y1 + marginY) {
    return [Number(rx.toFixed(2)), Number(ry.toFixed(2))]
  }
  // Try DBU -> µm conversion if coordinates look like raw DBU
  const sx = rx / ctx.dbu
  const sy = ry / ctx.dbu
  if (sx >= x0 - marginX && sx <= x1 + marginX && sy >= y0 - marginY && sy <= y1 + marginY) {
    return [Number(sx.toFixed(2)), Number(sy.toFixed(2))]
  }
  return null
}

function tryResolveCandidate(candidate: string, ctx: ResolverContext, allowPort: boolean): ResolvedPtPoint | null {
  if (!candidate) return null
  const lower = candidate.toLowerCase()

  // 1) Exact IO port / bus port match
  if (allowPort) {
    const pHit = ctx.pinExact.get(candidate) || ctx.pinLower.get(lower)
    if (pHit) {
      return {
        rawName: candidate,
        kind: 'port',
        x: pHit.x,
        y: pHit.y,
        bbox: null,
        matchedLabel: pHit.name,
        hierPath: null,
        macroInst: null,
        pinName: pHit.name,
      }
    }
    const baseBus = lower.replace(/\[\d+\]$/, '')
    if (!candidate.includes('/') && ctx.pinBusCenter.has(baseBus)) {
      const bHit = ctx.pinBusCenter.get(baseBus)!
      return {
        rawName: candidate,
        kind: 'port',
        x: bHit.x,
        y: bHit.y,
        bbox: null,
        matchedLabel: bHit.name,
        hierPath: null,
        macroInst: null,
        pinName: bHit.name,
      }
    }
  }

  // 2) Exact CTS macro clock pin match (`macro_inst/pin_name`)
  const mpHit = ctx.macroPinExact.get(lower)
  if (mpHit) {
    const mInfo = ctx.macroExact.get(mpHit.macroInst) || ctx.macroLower.get(mpHit.macroInst.toLowerCase())
    return {
      rawName: candidate,
      kind: 'macro_pin',
      x: mpHit.x,
      y: mpHit.y,
      bbox: mInfo ? mInfo.bbox : null,
      matchedLabel: `${mpHit.macroInst}/${mpHit.pinName}`,
      hierPath: null,
      macroInst: mpHit.macroInst,
      pinName: mpHit.pinName,
    }
  }

  // 3) Hard Macro / SRAM / IP / Sub-block exact or longest prefix match
  const segs = candidate.split('/')
  for (let len = segs.length; len >= 1; len--) {
    const prefix = segs.slice(0, len).join('/')
    const mHit = ctx.macroExact.get(prefix) || ctx.macroLower.get(prefix.toLowerCase())
    if (mHit) {
      return {
        rawName: candidate,
        kind: 'macro',
        x: mHit.cx,
        y: mHit.cy,
        bbox: mHit.bbox,
        matchedLabel: mHit.macro.inst_name,
        hierPath: null,
        macroInst: mHit.macro.inst_name,
        pinName: null,
      }
    }
  }

  // 3.5) Exact std-cell instance match from `CellNamePackStore` (direct cell name or `inst/pin`)
  if (ctx.exactCellHits && ctx.exactCellHits.size > 0) {
    const directCell = ctx.exactCellHits.get(candidate)
    if (directCell) {
      const kind: PtResolutionKind =
        directCell.kind === 'ff' ? 'cell_ff' : directCell.kind === 'lat' ? 'cell_lat' : 'cell_std'
      return {
        rawName: candidate,
        kind,
        x: directCell.x,
        y: directCell.y,
        bbox: null,
        matchedLabel: directCell.fullPath,
        hierPath: directCell.parentPath || null,
        macroInst: null,
        pinName: null,
      }
    }
    if (segs.length >= 2) {
      const instOnly = segs.slice(0, -1).join('/')
      const pinHit = ctx.exactCellHits.get(instOnly)
      if (pinHit) {
        const kind: PtResolutionKind =
          pinHit.kind === 'ff' ? 'cell_ff' : pinHit.kind === 'lat' ? 'cell_lat' : 'cell_std'
        return {
          rawName: candidate,
          kind,
          x: pinHit.x,
          y: pinHit.y,
          bbox: null,
          matchedLabel: pinHit.fullPath,
          hierPath: pinHit.parentPath || null,
          macroInst: null,
          pinName: segs[segs.length - 1] || null,
        }
      }
    }
  }

  // 4) Deepest Std-Cell hierarchy node in `cellPackStore`
  if (ctx.cellPackStore) {
    for (let len = segs.length; len >= 1; len--) {
      const prefix = ctx.sep === '/' ? segs.slice(0, len).join('/') : segs.slice(0, len).join(ctx.sep)
      const exactKey = ctx.cellPackStore.treeByPath.has(prefix)
        ? prefix
        : ctx.cellPathLower.get(prefix.toLowerCase())
      if (exactKey) {
        const anchor = ctx.cellPackStore.anchorForPath(exactKey)
        if (anchor) {
          return {
            rawName: candidate,
            kind: 'hier',
            x: anchor.x,
            y: anchor.y,
            bbox: anchor.bbox,
            matchedLabel: exactKey,
            hierPath: exactKey,
            macroInst: null,
            pinName: null,
          }
        }
      }
    }
  }

  // 5) Legacy `scene.module_regions` deepest prefix match
  for (let len = segs.length; len >= 1; len--) {
    const prefix = segs.slice(0, len).join('/')
    const mrHit = ctx.moduleRegionExact.get(prefix) || ctx.moduleRegionLower.get(prefix.toLowerCase())
    if (mrHit) {
      return {
        rawName: candidate,
        kind: 'module_region',
        x: mrHit.cx,
        y: mrHit.cy,
        bbox: mrHit.bbox,
        matchedLabel: mrHit.path,
        hierPath: mrHit.path,
        macroInst: null,
        pinName: null,
      }
    }
  }

  return null
}

function resolvePointName(
  rawName: string,
  reportCoord: [number, number] | null,
  ctx: ResolverContext,
  opts?: { isPortHint?: boolean },
): ResolvedPtPoint {
  const norm = normalizeIdentifier(rawName)

  // Priority 1: Valid physical coordinate embedded directly in PrimeTime report
  const validCoord = validateReportCoord(reportCoord, ctx)
  if (validCoord) {
    // Still check if we can associate a macro/hier bbox for subtle highlight context
    const meta = tryResolveCandidate(norm, ctx, Boolean(opts?.isPortHint || !norm.includes('/')))
    return {
      rawName,
      kind: 'report_coord',
      x: validCoord[0],
      y: validCoord[1],
      bbox: meta?.bbox ?? null,
      matchedLabel: meta?.matchedLabel || norm,
      hierPath: meta?.hierPath ?? null,
      macroInst: meta?.macroInst ?? null,
      pinName: meta?.pinName ?? null,
    }
  }

  // Priority 2: Direct match against current block hierarchy
  const direct = tryResolveCandidate(norm, ctx, true)
  if (direct) {
    return { ...direct, rawName }
  }

  // Priority 3: Cross-hierarchy strip (e.g. TOP-level PT report pasted into Sub-block view:
  // strip up to 3 leading hierarchy prefixes like `u_soc/u_gpu/u_alu_cluster/...` -> `u_alu_cluster/...`)
  const segs = norm.split('/')
  if (segs.length >= 2) {
    const maxStrip = Math.min(3, segs.length - 1)
    for (let drop = 1; drop <= maxStrip; drop++) {
      const suffix = segs.slice(drop).join('/')
      const hit = tryResolveCandidate(suffix, ctx, drop === segs.length - 1)
      if (hit) {
        return { ...hit, rawName }
      }
    }
  }

  // Priority 4: Unambiguous unique macro leaf-name match (e.g. `sram_data_0` -> `u_l1/sram_data_0`)
  const firstSeg = segs[0]?.toLowerCase()
  const leafHit = firstSeg ? ctx.macroUniqueLeaf.get(firstSeg) : undefined
  if (leafHit) {
    return {
      rawName,
      kind: 'macro',
      x: leafHit.cx,
      y: leafHit.cy,
      bbox: leafHit.bbox,
      matchedLabel: leafHit.macro.inst_name,
      hierPath: null,
      macroInst: leafHit.macro.inst_name,
      pinName: null,
    }
  }

  return {
    rawName,
    kind: 'unresolved',
    x: null,
    y: null,
    bbox: null,
    matchedLabel: '',
    hierPath: null,
    macroInst: null,
    pinName: null,
  }
}

const PRECISION_RANK: Record<PtResolutionKind, number> = {
  report_coord: 7,
  cell_ff: 6,
  cell_lat: 6,
  cell_std: 6,
  port: 5,
  macro_pin: 5,
  macro: 4,
  hier: 3,
  module_region: 2,
  unresolved: 0,
}

function pickBetterPoint(primary: ResolvedPtPoint, secondary: ResolvedPtPoint | null): ResolvedPtPoint {
  if (!secondary || secondary.kind === 'unresolved') return primary
  if (primary.kind === 'unresolved') return secondary
  return PRECISION_RANK[secondary.kind] > PRECISION_RANK[primary.kind] ? secondary : primary
}

export function resolvePtTimingPaths(
  paths: PtTimingPath[],
  scene: FloorplanScene,
  effectiveMacros: EffectiveMacroBox[],
  cellPackStore: CellPackStore | null,
  ctsPackStore: CtsPackStore | null,
  exactCellHits: Map<string, ResolvedCellNameEntry> | null = null,
): ResolvedPtTimingPath[] {
  if (!paths.length) return []
  const ctx = buildResolverContext(scene, effectiveMacros, cellPackStore, ctsPackStore, exactCellHits)

  let violIdx = 0
  let metIdx = 0
  let unkIdx = 0

  return paths.map(path => {
    const color =
      path.status === 'VIOLATED'
        ? VIOLATED_PALETTE[violIdx++ % VIOLATED_PALETTE.length]
        : path.status === 'MET'
          ? MET_PALETTE[metIdx++ % MET_PALETTE.length]
          : UNKNOWN_PALETTE[unkIdx++ % UNKNOWN_PALETTE.length]

    const resolvedStages: ResolvedPtStage[] = path.stages.map(stage => ({
      stage,
      resolved: resolvePointName(stage.point, stage.reportCoord, ctx, { isPortHint: stage.isPort }),
    }))

    const dataStages = resolvedStages.filter(rs => rs.stage.section !== 'launch_clock' && rs.stage.section !== 'capture_clock')
    const launchClkStages = resolvedStages.filter(rs => rs.stage.section === 'launch_clock')
    const captureClkStages = resolvedStages.filter(rs => rs.stage.section === 'capture_clock')
    const firstStageRes = dataStages.length > 0 ? dataStages[0].resolved : (resolvedStages.length > 0 ? resolvedStages[0].resolved : null)
    const lastStageRes = dataStages.length > 0 ? dataStages[dataStages.length - 1].resolved : (resolvedStages.length > 0 ? resolvedStages[resolvedStages.length - 1].resolved : null)

    const startBase = resolvePointName(path.startpoint, null, ctx, {
      isPortHint: /input\s+port/i.test(path.startpointDesc),
    })
    const endBase = resolvePointName(path.endpoint, null, ctx, {
      isPortHint: /output\s+port/i.test(path.endpointDesc),
    })

    const start = { ...pickBetterPoint(startBase, firstStageRes), rawName: path.startpoint || startBase.rawName }
    const end = { ...pickBetterPoint(endBase, lastStageRes), rawName: path.endpoint || endBase.rawName }

    const resolved = start.x !== null && start.y !== null && end.x !== null && end.y !== null

    // Build deduplicated intermediate Data Path waypoints
    const waypoints: ResolvedPtWaypoint[] = []
    if (resolved && start.x !== null && start.y !== null && end.x !== null && end.y !== null) {
      waypoints.push({
        label: shortPtName(start.rawName),
        kind: start.kind,
        x: start.x,
        y: start.y,
        arrival: dataStages[0]?.stage.arrival ?? resolvedStages[0]?.stage.arrival ?? null,
        incr: dataStages[0]?.stage.incr ?? resolvedStages[0]?.stage.incr ?? null,
        role: 'start',
      })
      for (let i = 0; i < dataStages.length; i++) {
        const rs = dataStages[i]
        if (rs.resolved.x === null || rs.resolved.y === null) continue
        const prev = waypoints[waypoints.length - 1]
        if (Math.hypot(rs.resolved.x - prev.x, rs.resolved.y - prev.y) < 1.0) continue
        if (Math.hypot(rs.resolved.x - end.x, rs.resolved.y - end.y) < 1.0) continue
        waypoints.push({
          label: shortPtName(rs.stage.point),
          kind: rs.resolved.kind,
          x: rs.resolved.x,
          y: rs.resolved.y,
          arrival: rs.stage.arrival,
          incr: rs.stage.incr,
          role: 'mid',
        })
      }
      waypoints.push({
        label: shortPtName(end.rawName),
        kind: end.kind,
        x: end.x,
        y: end.y,
        arrival: path.arrivalTime ?? dataStages[dataStages.length - 1]?.stage.arrival ?? null,
        incr: dataStages[dataStages.length - 1]?.stage.incr ?? null,
        role: 'end',
      })
    }

    // Build Launch & Capture Clock polylines + CRPR Common Clock Point
    let commonClockPoint: ResolvedPtWaypoint | null = null
    const buildClockLine = (
      src: ResolvedPtStage[],
      role: 'launch_clk' | 'capture_clk',
      anchorEnd: ResolvedPtPoint,
    ): ResolvedPtWaypoint[] => {
      const pts: ResolvedPtWaypoint[] = []
      for (const rs of src) {
        if (rs.resolved.x === null || rs.resolved.y === null) continue
        const wp: ResolvedPtWaypoint = {
          label: shortPtName(rs.stage.point),
          kind: rs.resolved.kind,
          x: rs.resolved.x,
          y: rs.resolved.y,
          arrival: rs.stage.arrival,
          incr: rs.stage.incr,
          role: rs.stage.isCommonPoint ? 'common_clk' : role,
          isCommonPoint: rs.stage.isCommonPoint,
        }
        if (rs.stage.isCommonPoint && !commonClockPoint) commonClockPoint = wp
        const prev = pts[pts.length - 1]
        if (prev && Math.hypot(wp.x - prev.x, wp.y - prev.y) < 1.0) {
          if (wp.isCommonPoint) {
            pts[pts.length - 1] = wp
          }
          continue
        }
        pts.push(wp)
      }
      if (anchorEnd.x !== null && anchorEnd.y !== null && pts.length > 0) {
        const last = pts[pts.length - 1]
        if (Math.hypot(anchorEnd.x - last.x, anchorEnd.y - last.y) >= 1.0) {
          pts.push({
            label: shortPtName(anchorEnd.rawName),
            kind: anchorEnd.kind,
            x: anchorEnd.x,
            y: anchorEnd.y,
            arrival: null,
            incr: null,
            role,
          })
        }
      }
      return pts
    }

    const launchClockWaypoints = buildClockLine(launchClkStages, 'launch_clk', start)
    const captureClockWaypoints = buildClockLine(captureClkStages, 'capture_clk', end)

    const manhattanUm =
      resolved && start.x !== null && start.y !== null && end.x !== null && end.y !== null
        ? Number((Math.abs(end.x - start.x) + Math.abs(end.y - start.y)).toFixed(1))
        : null
    const euclideanUm =
      resolved && start.x !== null && start.y !== null && end.x !== null && end.y !== null
        ? Number(Math.hypot(end.x - start.x, end.y - start.y).toFixed(1))
        : null

    let hopManhattanUm: number | null = null
    if (waypoints.length >= 2) {
      let sum = 0
      for (let i = 1; i < waypoints.length; i++) {
        sum += Math.abs(waypoints[i].x - waypoints[i - 1].x) + Math.abs(waypoints[i].y - waypoints[i - 1].y)
      }
      hopManhattanUm = Number(sum.toFixed(1))
    }

    const detourRatio =
      manhattanUm !== null && hopManhattanUm !== null && manhattanUm >= 8
        ? Number((hopManhattanUm / manhattanUm).toFixed(2))
        : null

    const sameLocation = Boolean(resolved && euclideanUm !== null && euclideanUm < 0.5)
    const resolvedStageCount = resolvedStages.filter(rs => rs.resolved.kind !== 'unresolved').length

    return {
      path,
      color,
      start,
      end,
      stages: resolvedStages,
      waypoints,
      launchClockWaypoints,
      captureClockWaypoints,
      commonClockPoint,
      resolved,
      sameLocation,
      manhattanUm,
      euclideanUm,
      hopManhattanUm,
      detourRatio,
      resolvedStageCount,
    }
  })
}

export function shortPtName(name: string, maxLen = 34): string {
  const clean = normalizeIdentifier(name)
  if (clean.length <= maxLen) return clean
  const parts = clean.split('/')
  if (parts.length >= 2) {
    const tail = parts.slice(-2).join('/')
    if (tail.length <= maxLen - 2) return `…/${tail}`
    const leaf = parts[parts.length - 1]
    if (leaf.length <= maxLen - 2) return `…/${leaf}`
  }
  return `…${clean.slice(-(maxLen - 1))}`
}

export function formatPtTime(val: number | null, unit: string, showPlus = false): string {
  if (val === null) return '—'
  const u = (unit || 'ns').toLowerCase()
  if (u === 'ps') {
    return formatNsValue(val / 1000, { minDigits: 3, maxDigits: 4, showPlus, unit: true })
  }
  if (u === 'ns') {
    return formatNsValue(val, { minDigits: 3, maxDigits: 4, showPlus, unit: true })
  }
  const sign = showPlus && val > 0 ? '+' : ''
  const num = Number.isInteger(val) ? val.toFixed(3) : String(Number(val.toFixed(4)))
  return unit ? `${sign}${num} ${unit}` : `${sign}${num}`
}

/** Generate a realistic PrimeTime `report_timing` example matched to the currently open block. */
export function buildSamplePrimeTimeReport(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
): string {
  const macros = scene.macros
  const pins = scene.pins
  const hierPaths = cellPackStore
    ? Array.from(cellPackStore.treeByPath.keys()).filter(p => p && !p.startsWith('('))
    : scene.module_regions.map(m => m.hier_path)

  const m0 = macros[0]?.inst_name || 'u_macro_0'
  const m1 = macros[Math.min(macros.length - 1, Math.max(1, Math.floor(macros.length / 2)))]?.inst_name || 'u_macro_1'
  const m0Master = macros[0]?.master || 'SRAM_512x128'
  const m1Master = macros[Math.min(macros.length - 1, Math.max(1, Math.floor(macros.length / 2)))]?.master || 'SRAM_512x128'
  const h0 = hierPaths[0] || m0
  const h1 = hierPaths[Math.min(hierPaths.length - 1, 1)] || h0
  const h2 = hierPaths[Math.min(hierPaths.length - 1, 2)] || m1
  const inPin = pins.find(p => p.direction === 'INPUT')?.name || pins[0]?.name || ''
  const outPin = pins.find(p => p.direction === 'OUTPUT')?.name || ''

  const blocks: string[] = []

  // Path 1: VIOLATED max path (Hier/Macro -> Macro)
  const sp1 = hierPaths.length > 0 ? `${h0}/u_pipe/data_q_reg_7_` : m0
  const ep1 = m1 !== m0 ? m1 : (h2 || m0)
  blocks.push(
`  Startpoint: ${sp1}
              (rising edge-triggered flip-flop clocked by clk_core)
  Endpoint: ${ep1}
            (rising edge-triggered flip-flop clocked by clk_core)
  Path Group: clk_core
  Path Type: max

  Point                                                   Incr       Path
  --------------------------------------------------------------------------
  clock clk_core (rise edge)                              0.000      0.000
  clock network delay (propagated)                        0.382      0.382
  ${sp1}/CK (DFFRPQ_X2)                                   0.000      0.382 r
  ${sp1}/Q (DFFRPQ_X2)                                    0.114      0.496 f
  ${h1}/u_mux/U42/Y (MUX2_X4)                             0.078      0.574 f
  ${h1}/u_lat/hold_lat_3_/Q (DLH_X2)                      0.062      0.636 r
  ${h2}/u_arb/U108/ZN (NAND2_X2)                          0.075      0.711 r
  ${h2}/u_arb/U109/Y (BUF_X8)                             0.076      0.787 r
  ${ep1}/D[7] (${m1Master})                               0.000      0.787 r
  data arrival time                                                  0.787

  clock clk_core (rise edge)                              0.750      0.750
  clock network delay (propagated)                        0.365      1.115
  clock uncertainty                                      -0.050      1.065
  ${ep1}/CLK (${m1Master})                                0.000      1.065 r
  library setup time                                     -0.420      0.645
  data required time                                                 0.645
  --------------------------------------------------------------------------
  data required time                                                 0.645
  data arrival time                                                 -0.787
  --------------------------------------------------------------------------
  slack (VIOLATED)                                                  -0.142`
  )

  // Path 2: MET max path (Input Port -> Macro or Macro -> Hier)
  if (inPin) {
    const ep2 = macros.length > 0 ? m0 : h0
    blocks.push(
`  Startpoint: ${inPin} (input port clocked by clk_io)
  Endpoint: ${ep2}
            (rising edge-triggered flip-flop clocked by clk_core)
  Path Group: clk_core
  Path Type: max

  Point                                                   Incr       Path
  --------------------------------------------------------------------------
  clock clk_io (rise edge)                                0.000      0.000
  clock network delay (ideal)                             0.000      0.000
  input external delay                                    0.200      0.200 r
  ${inPin} (in)                                           0.000      0.200 r
  ${h0}/u_inbuf/U12/Y (BUF_X4)                            0.084      0.284 r
  ${ep2}/D[0] (${m0Master})                               0.000      0.284 r
  data arrival time                                                  0.284

  clock clk_core (rise edge)                              0.750      0.750
  clock network delay (propagated)                        0.370      1.120
  clock uncertainty                                      -0.050      1.070
  ${ep2}/CLK (${m0Master})                                0.000      1.070 r
  library setup time                                     -0.085      0.985
  data required time                                                 0.985
  --------------------------------------------------------------------------
  data required time                                                 0.985
  data arrival time                                                 -0.284
  --------------------------------------------------------------------------
  slack (MET)                                                        0.701`
    )
  } else if (outPin) {
    blocks.push(
`  Startpoint: ${m0}
              (rising edge-triggered flip-flop clocked by clk_core)
  Endpoint: ${outPin} (output port clocked by clk_io)
  Path Group: clk_io
  Path Type: max

  Point                                                   Incr       Path
  --------------------------------------------------------------------------
  ${m0}/Q (${m0Master})                                   0.110      0.492 r
  ${outPin} (out)                                         0.015      0.507 r
  data arrival time                                                  0.507
  data required time                                                 0.720
  --------------------------------------------------------------------------
  slack (MET)                                                        0.213`
    )
  }

  return `****************************************\nReport : timing\n        -path_type full\n        -delay_type max\nDesign : ${scene.design_name}\nTime Unit : 1ns\n****************************************\n\n${blocks.join('\n\n')}\n`
}
