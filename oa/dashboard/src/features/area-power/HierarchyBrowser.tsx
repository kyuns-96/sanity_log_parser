import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, ChevronsDownUp, Columns3, LoaderCircle, Maximize2, Minimize2, StepBack, StepForward, X } from 'lucide-react'
import { compareNumber, isNumber } from 'lossless-json'
import { StableLabel } from '@/components/ui/stable-label'
import { add, compare as compareFraction, divide, fraction, magnitude as absFraction, multiply, parseDecimal, subtract, type Fraction } from './fraction'
import { gateCountRow, type GateBases } from './gateCount'
import { format, formatPercent, text, type TrackingRecord } from './api'
import { Button } from './components/workspace'
import { TableExportActions } from './components/TableExportActions'
import { EffectiveFormulaHint, type LiveEpsItem } from './EffectiveFormulaHint'
import { columnWidth, INSTANCE_MIN, PANE_MIN, stateWidth, valueWidth } from './comparison/columnWidths'
import { AREA_THRESHOLD, DEFAULT_COLUMNS, DEFAULT_MIN_AREA, MAX_COLUMNS, METRIC_CATALOG, METRIC_GROUPS, metricDef, type MetricDef } from './metricCatalog'
import { integerCell, numericCell, textCell, type ExportCell, type ExportCellTone, type ExportColumn, type ExportTable } from './tableExport'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export type HierarchyItem = { path: string; parent_path: string | null; depth: number; area: unknown; logic_area?: unknown; power_mw: unknown }
export type ResultGroup = { id: string; baselinePaths: string[]; currentPaths: string[]; metrics: Record<string, TrackingRecord['payload']> }
export type BrowserRow = { key: string; baselinePaths: string[]; currentPaths: string[]; baseline?: HierarchyItem; current?: HierarchyItem; result?: ResultGroup; childCount: number; hiddenChildren?: number }
export type ChildState = { rows: BrowserRow[]; total: number; loading: boolean; error: string; hidden?: number }

type Field = 'baseline' | 'current' | 'delta' | 'effective_pct' | 'relative_change_pct' | 'pct_point_change'
type ChangeMode = 'eff' | 'pct' | 'abs'
type Sort = { key: string; descending: boolean }
const defaultSort: Sort = { key: 'size', descending: true }
type Line = { kind: 'row'; row: BrowserRow; depth: number; parent: string; parentRow?: BrowserRow } | { kind: 'status'; key: string; depth: number; parent: string; state: ChildState; missing: boolean }
// Amounts show Δ and Effective/raw Δ%; shares (Vth, drive, CTS) show the percentage-point change.
const fieldsOf = (metric: MetricDef, pctField: 'effective_pct' | 'relative_change_pct' = 'effective_pct'): [Field, string][] =>
  metric.ratio
    ? [['baseline', i18n.t('기준')], ['current', i18n.t('현재')], ['pct_point_change', 'Δ%p']]
    : [['baseline', i18n.t('기준')], ['current', i18n.t('현재')], ['delta', 'Δ'], [pctField, pctField === 'effective_pct' ? 'Eff. Δ%' : 'Δ%']]
const PCT_FIELDS: Field[] = ['effective_pct', 'relative_change_pct']
const changeFields = (metric: MetricDef): Field[] => metric.ratio ? ['pct_point_change'] : [...PCT_FIELDS, 'delta']
const unitOf = (metric: MetricDef) => metric.unit && metric.unit !== 'GE' ? ` ${metric.unit}` : ''
const ABS_PERCENT_FIELDS = new Set<Field>(['effective_pct', 'relative_change_pct', 'pct_point_change'])
// Option B (power-oriented polarity for Vth/Drive/CTS ratio shifts):
// Low-power bins (RVT/HVT, sub-1x, D1~D3): increase (+) is power-friendly (cool/down), decrease (-) is warm/up.
// High-power bins (SLVT/LVT, D4+, D4~D16, CTS): increase (+) is warm/up, decrease (-) is cool/down.
const LOW_POWER_RATIO_METRICS = new Set([
  'vt_rvt_all_pct', 'vt_hvt_all_pct',
  'vt_rvt_pct', 'vt_rvt_llp_pct', 'vt_hvt_pct', 'vt_hvt_llp_pct',
  'drv_sub1x_pct', 'drv_d1_d3_pct', 'drv_D0P5_pct', 'drv_D0P7_pct',
  'drv_D1_pct', 'drv_D2_pct', 'drv_D3_pct',
])
const HIGH_POWER_RATIO_METRICS = new Set([
  'vt_slvt_all_pct', 'vt_lvt_all_pct',
  'vt_slvt_pct', 'vt_slvt_llp_pct', 'vt_lvt_pct', 'vt_lvt_llp_pct',
  'drv_d4_plus_pct', 'drv_D4_pct', 'drv_D5_pct', 'drv_D6_pct', 'drv_D7_pct',
  'drv_D8_pct', 'drv_D10_pct', 'drv_D12_pct', 'drv_D14_pct', 'drv_D16_pct',
  'cts_area_pct',
])
const STD_UTIL_RATIO_METRICS = new Set(['std_util_pct', 'std_self_util_pct', 'fp_comb_util_pct', 'fp_ff_util_pct'])
const RATIO_REASON_LABEL: Record<string, string> = {
  get library_or_classification_mapping_unconfirmed() { return i18n.t('참고용 · library/분류 기준 미확인 또는 다름') },
  get structural_metadata_unknown_or_different() { return i18n.t('참고용 · 구조 메타데이터 미확인 또는 다름') },
  get floorplan_source_different() { return i18n.t('참고용 · 양쪽 Floorplan 산출 소스 다름 (cell_pack vs module_regions)') },
  get floorplan_not_linked() { return i18n.t('연동된 Floorplan 없음') },
  get module_not_in_floorplan() { return i18n.t('Floorplan에 해당 모듈 배치 데이터 없음') },
}
const MARK_LABEL: Record<string, string> = { get unexpected() { return i18n.t('이상') }, get needs_review() { return i18n.t('확인') }, get expected() { return i18n.t('설명됨') }, get minor() { return i18n.t('미미') } }
const stateLabel: Record<string, string> = { get comparable() { return i18n.t('비교') }, get contextual() { return i18n.t('조건 차이') }, get unavailable() { return i18n.t('불가') }, get pending() { return i18n.t('실행 전') } }

// A nested row shows only its path below the displayed parent on the same
// side (normally the next hierarchy level). Search results keep full paths.
function leaf(paths: string[], parentPaths: string[] | undefined, separator: string | undefined, full: boolean) {
  if (full) return paths.join(' + ')
  return paths.map(path => {
    const parent = parentPaths?.find(candidate => path.length > candidate.length && path.startsWith(candidate) && (!separator || path.startsWith(separator, candidate.length)))
    if (parent !== undefined) return path.slice(parent.length + (separator ? separator.length : 1))
    return separator && path.includes(separator) ? path.slice(path.lastIndexOf(separator) + separator.length) : path
  }).join(' + ')
}

function value(row: BrowserRow, metric: string, field: Field): unknown {
  const result = row.result?.metrics[metric]
  if (result) return result[field]
  const preview = metric === 'logic_area' ? 'logic_area' : metric === 'total_area' ? 'area' : metric === 'pwr_all_total_mw' ? 'power_mw' : null
  if (preview && field === 'baseline') return row.baseline?.[preview]
  if (preview && field === 'current') return row.current?.[preview]
  return null
}

const percent = (input: unknown) => { const shown = formatPercent(input); return shown === '—' ? shown : `${shown}%` }

function sign(input: unknown) {
  const source = text(input)
  if (!source || !/\d/.test(source) || /^[+-]?0*(\.0*)?([eE][+-]?\d+)?$/.test(source)) return 0
  return source.startsWith('-') ? -1 : 1
}

// The text a number cell shows. Column widths are measured from the same text.
function amount(input: unknown, metric: MetricDef) {
  return metric.unit === 'GE' ? formatPercent(input).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1') : format(input)
}

function formatSignedPercent(input: unknown) {
  const formatted = formatPercent(input)
  if (formatted === '—') return formatted
  return sign(input) > 0 && !formatted.startsWith('+') ? `+${formatted}` : formatted
}

function shown(row: BrowserRow, metric: MetricDef, field: Field) {
  const raw = value(row, metric.id, field)
  if (field === 'pct_point_change') return formatSignedPercent(raw)
  if (ABS_PERCENT_FIELDS.has(field)) return formatPercent(raw)
  const direction = field === 'delta' ? sign(raw) : 0
  if (direction) return `${direction > 0 ? '▲' : '▼'} ${amount(raw, metric)}`
  return metric.ratio ? formatPercent(raw) : amount(raw, metric)
}

function isAreaOnlyPowerRow(row: BrowserRow) {
  return text(row.result?.metrics.pwr_all_total_mw?.reason) === 'area_only_no_power'
}

function reasonOf(row: BrowserRow, hasResult: boolean) {
  const keys = isAreaOnlyPowerRow(row) ? ['total_area'] : ['total_area', 'pwr_all_total_mw']
  const notes = keys.map(metric => {
    const reason = text(row.result?.metrics[metric]?.reason).replace(/^policy_unconfigured( · 정상 판정 아님)?$/, '')
    return reason || (!row.result ? hasResult ? i18n.t('결과 없음') : row.baselinePaths.length && row.currentPaths.length ? i18n.t('비교 실행 전') : i18n.t('대응 미지정') : '')
  })
  if (notes.length === 1) return notes[0]
  return notes[0] === notes[1] ? notes[0] : notes.map((note, index) => note && `${index ? 'Power' : 'Area'} ${note}`).filter(Boolean).join(' · ')
}

function overall(row: BrowserRow) {
  const keys = isAreaOnlyPowerRow(row) ? ['total_area'] : ['total_area', 'pwr_all_total_mw']
  const states = keys.map(metric => text(row.result?.metrics[metric]?.comparability) || 'unavailable')
  return states.includes('unavailable') ? 'unavailable' : states.includes('contextual') ? 'contextual' : 'comparable'
}

// Reference results carry the separator in each metric's evidence.
const separatorOf = (row: BrowserRow, fallback?: string) => fallback || text((row.result?.metrics.total_area?.evidence as Record<string, unknown> | undefined)?.hierarchy_separator) || undefined

type Diff = 'added' | 'removed' | 'changed' | 'same'
// Meld-style row state: presence first, then a renamed counterpart or any
// non-zero/unavailable comparison. This is a difference marker, not a verdict.
function diffOf(row: BrowserRow, fallback?: string): Diff {
  const separator = separatorOf(row, fallback) || '/'
  if (!row.baselinePaths.length) return 'added'
  if (!row.currentPaths.length) return 'removed'
  const leafName = (paths: string[]) => paths.map(path => path.slice(path.lastIndexOf(separator) + separator.length)).join('+')
  if (leafName(row.baselinePaths) !== leafName(row.currentPaths)) return 'changed'
  // Previews have no calculated result yet: only presence and names differ.
  return !row.result || unchanged(row) ? 'same' : 'changed'
}

function unchanged(row: BrowserRow) {
  const keys = isAreaOnlyPowerRow(row) ? ['total_area'] : ['total_area', 'pwr_all_total_mw']
  return !!row.result && overall(row) === 'comparable' && keys.every(metric => sign(value(row, metric, 'delta')) === 0)
}

export function HierarchyBrowser({ roots, designRoots, childrenOf, onRequestChildren, flat, hasResult, separator, columns, onColumns, minArea, onMinArea, labels, runLabels, gateBases, unitSwitch, marks, locate, onOpenFloorplan }: {
  roots: BrowserRow[]
  /** Unfiltered design root rows used for Effective Δ% reference so search mode never double-counts ancestors+descendants. */
  designRoots?: BrowserRow[]
  childrenOf: (row: BrowserRow) => ChildState | undefined
  onRequestChildren?: (key: string, offset: number) => void
  flat: boolean
  hasResult: boolean
  separator?: string
  columns: string[]
  onColumns: (columns: string[]) => void
  minArea: string
  onMinArea: (value: string) => void
  labels: { baseline: string; current: string }
  runLabels?: { baseline: string; current: string }
  gateBases: GateBases | null
  unitSwitch: ReactNode
  /** AI analysis verdict per result group id. */
  marks?: Map<string, string>
  /** Open these ancestor rows, then select the row `id`. */
  locate?: { ancestors: string[]; id: string; nonce: number } | null
  /** Deep-link a hierarchy path to Floorplan Review. */
  onOpenFloorplan?: (path: string) => void
}) {
  const { t } = useTranslation()
  const sideName = (side: 'baseline' | 'current') => `${side === 'baseline' ? t('기준') : t('현재')}${labels[side] ? ` · ${labels[side]}` : ''}`
  const displayMetric = (metric: MetricDef) => gateBases && metric.id.endsWith('_area')
    ? { ...metric, label: metric.label.replace(/area$/i, 'Gate Count'), unit: 'GE' } : metric
  const metrics = columns.map(id => metricDef.get(id)).filter((metric): metric is MetricDef => !!metric).map(displayMetric)
  const [choosing, setChoosing] = useState(false)
  const [areaDraft, setAreaDraft] = useState(minArea)
  useEffect(() => setAreaDraft(minArea), [minArea])
  const commitArea = () => { const next = areaDraft.trim(); if (next === '' || AREA_THRESHOLD.test(next)) { if (next !== minArea) onMinArea(next) } else setAreaDraft(minArea) }
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState('')
  const [sort, setSort] = useState<Sort>(defaultSort)
  const [changedOnly, setChangedOnly] = useState(false)
  const [mode, setMode] = useState<'split' | 'single'>('single')
  const [changeMode, setChangeMode] = useState<ChangeMode>('eff')
  const [maximized, setMaximized] = useState(false)
  const singlePctField: 'effective_pct' | 'relative_change_pct' = changeMode === 'pct' ? 'relative_change_pct' : 'effective_pct'
  const activeChangeOf = (metric: MetricDef): [Field, string] =>
    metric.ratio ? ['pct_point_change', 'Δ%p'] : changeMode === 'abs' ? ['delta', 'Δ'] : changeMode === 'pct' ? ['relative_change_pct', t('단순 Δ%')] : ['effective_pct', 'Effective Δ%']
  function switchChangeMode(val: ChangeMode) {
    setChangeMode(val)
    const targetField = val === 'abs' ? 'delta' : val === 'pct' ? 'relative_change_pct' : 'effective_pct'
    setSort(prev => {
      if (/\.(effective_pct|relative_change_pct|delta)$/.test(prev.key)) {
        return { ...prev, key: prev.key.replace(/\.(effective_pct|relative_change_pct|delta)$/, `.${targetField}`) }
      }
      return prev
    })
  }
  useEffect(() => {
    if (!choosing && !maximized) return
    const close = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (choosing) setChoosing(false)
      else if (maximized) setMaximized(false)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [choosing, maximized])
  const body = useRef<HTMLTableSectionElement>(null)
  const rootKeys = roots.map(row => row.key).join('\n')
  useEffect(() => {
    setSelected('')
    // A single design root opens on its first level, like a hierarchy browser.
    if (!flat && roots.length === 1 && roots[0].childCount) setExpanded(new Set([roots[0].key]))
    else setExpanded(new Set())
  }, [rootKeys, flat])

  const projectRow = useMemo(() => {
    if (!gateBases) return null
    const cache = new WeakMap<BrowserRow, BrowserRow>()
    return (row: BrowserRow) => {
      const existing = cache.get(row)
      if (existing) return existing
      const converted = gateCountRow(row, gateBases)
      cache.set(row, converted)
      return converted
    }
  }, [gateBases])

  // Symmetric positive root reference per metric group (s = 0.10%, p = 10% => eps = 1.0% of Root).
  // In search/flat mode, use designRoots (or non-overlapping top-level rows) to prevent summing ancestors + descendants.
  const rootRefs = useMemo(() => {
    const ZERO = fraction(0n)
    const TWO = fraction(2n)
    const refSource = designRoots && designRoots.length > 0
      ? designRoots
      : flat
        ? roots.filter(r => (r.current?.depth ?? r.baseline?.depth) === 0)
        : roots
    const effectiveSource = refSource.length > 0 ? refSource : roots.slice(0, 1)
    const mappedRoots = projectRow ? effectiveSource.map(projectRow) : effectiveSource
    const sideSum = (key: string, side: 'baseline' | 'current'): Fraction | null => {
      let acc = ZERO, found = false
      for (const r of mappedRoots) {
        const f = parseDecimal(value(r, key, side))
        if (f && f.n > 0n) { acc = add(acc, f); found = true }
      }
      return found ? acc : null
    }
    const symRef = (key: string): Fraction => {
      const b = sideSum(key, 'baseline'), c = sideSum(key, 'current')
      if (b && c) return divide(add(b, c), TWO)
      return b || c || ZERO
    }
    const totalArea = symRef('total_area')
    const logicRaw = symRef('logic_area')
    const logicArea = logicRaw.n > 0n ? logicRaw : totalArea
    const powerTotal = symRef('pwr_all_total_mw')
    const totalCells = symRef('total_cells')
    return { logicArea, totalArea, powerTotal, totalCells }
  }, [roots, designRoots, flat, projectRow])

  function rootForMetric(metricId: string): Fraction {
    if (metricId === 'logic_area' || metricId === 'comb_area' || metricId === 'seq_area' || metricId === 'fp_comb_area' || metricId === 'fp_ff_area' || metricId === 'cts_area' || metricId === 'others_area') return rootRefs.logicArea
    if (metricId.endsWith('_area')) return rootRefs.totalArea
    if (metricId.startsWith('pwr_')) return rootRefs.powerTotal
    return rootRefs.totalCells
  }

  function scaleMetrics(row: BrowserRow, metric: MetricDef): { dampedPct: Fraction | null; rootSharePct: Fraction | null; isNoise: boolean } {
    if (metric.ratio) return { dampedPct: null, rootSharePct: null, isNoise: false }
    const HUNDRED = fraction(100n)
    const EPS_FACTOR = fraction(1n, 100n) // s=0.10% / p=10% = 1.0% of Root
    const TEN = fraction(10n)
    const HALF = fraction(1n, 2n)
    const cFrac = parseDecimal(value(row, metric.id, 'current'))
    let bFrac = parseDecimal(value(row, metric.id, 'baseline'))
    if (!bFrac && !row.baselinePaths.length && row.currentPaths.length && cFrac) bFrac = fraction(0n)
    const deltaFrac = parseDecimal(value(row, metric.id, 'delta')) ?? (bFrac && cFrac ? subtract(cFrac, bFrac) : null)
    if (!deltaFrac || deltaFrac.n === 0n) return { dampedPct: fraction(0n), rootSharePct: fraction(0n), isNoise: false }
    const rootRef = rootForMetric(metric.id)
    const eps = rootRef.n > 0n ? multiply(rootRef, EPS_FACTOR) : fraction(0n)
    const denom = bFrac ? add(bFrac, eps) : eps
    const dampedPct = denom.n > 0n ? multiply(divide(deltaFrac, denom), HUNDRED) : null
    const rootSharePct = rootRef.n > 0n ? multiply(divide(absFraction(deltaFrac), rootRef), HUNDRED) : null
    const belowDamped = dampedPct ? compareFraction(absFraction(dampedPct), TEN) < 0 : false
    const belowShare = rootSharePct ? compareFraction(rootSharePct, HALF) < 0 : true
    return { dampedPct, rootSharePct, isNoise: belowDamped && belowShare }
  }

  function order(rows: BrowserRow[]) {
    const kept = changedOnly ? rows.filter(row => row.childCount > 0 || !unchanged(row)) : rows
    if (sort.key === 'name') {
      const label = (row: BrowserRow) => row.currentPaths[0] || row.baselinePaths[0] || ''
      return [...kept].sort((a, b) => (sort.descending ? -1 : 1) * label(a).localeCompare(label(b), undefined, { numeric: true }))
    }
    const read = (row: BrowserRow, metric: string, field: Field) => {
      const number = text(value(row, metric, field))
      return isNumber(number) ? number : null
    }
    const [sortMetric, sortField] = sort.key.split('.') as [string, Field]
    if (sortField === 'effective_pct') {
      const mDef = metricDef.get(sortMetric)
      if (mDef && !mDef.ratio) {
        return [...kept].sort((a, b) => {
          const left = scaleMetrics(a, mDef).dampedPct, right = scaleMetrics(b, mDef).dampedPct
          if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1
          return sort.descending ? compareFraction(right, left) : compareFraction(left, right)
        })
      }
    }
    // Default: largest instance first (current area, else baseline area), the
    // same order the server pages children in.
    const numeric = sort.key === 'size' ? (row: BrowserRow) => read(row, 'total_area', 'current') ?? read(row, 'total_area', 'baseline') : (row: BrowserRow) => read(row, sortMetric, sortField)
    return [...kept].sort((a, b) => {
      const left = numeric(a), right = numeric(b)
      if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1
      return sort.descending ? compareNumber(right, left) : compareNumber(left, right)
    })
  }
  const lines = useMemo(() => {
    const result: Line[] = []
    const walk = (rows: BrowserRow[], depth: number, parent: string, parentRow?: BrowserRow) => {
      for (const row of order(projectRow ? rows.map(projectRow) : rows)) {
        result.push({ kind: 'row', row, depth, parent, parentRow })
        if (!expanded.has(row.key)) continue
        const state = childrenOf(row)
        if (state) walk(state.rows, depth + 1, row.key, row)
        if (!state || state.loading || state.error || state.rows.length < state.total || state.hidden) result.push({ kind: 'status', key: `status:${row.key}`, depth: depth + 1, parent: row.key, state: state || { rows: [], total: row.childCount, loading: true, error: '' }, missing: !state })
      }
    }
    walk(roots, 0, '')
    return result
  }, [roots, expanded, childrenOf, sort, changedOnly, projectRow])
  const rowLines = lines.filter((line): line is Extract<Line, { kind: 'row' }> => line.kind === 'row')
  // Jump to an analysed instance: expand its ancestors (children load one level
  // at a time) and select it once its row exists.
  const [pending, setPending] = useState('')
  useEffect(() => {
    if (!locate) return
    setExpanded(previous => new Set([...previous, ...locate.ancestors]))
    setPending(locate.id)
  }, [locate?.nonce])
  const pendingVisible = !!pending && rowLines.some(line => line.row.key === pending)
  useEffect(() => { if (pendingVisible) { focus(pending); setPending('') } }, [pendingVisible, pending])
  // Expanded nodes without loaded children (first open, or after the columns
  // or threshold changed) request one level.
  const missing = lines.filter(line => line.kind === 'status' && line.missing).map(line => line.parent).join('\n')
  useEffect(() => { if (missing) for (const key of missing.split('\n')) onRequestChildren?.(key, 0) }, [missing])
  const current = rowLines.find(line => line.row.key === selected)

  function toggle(row: BrowserRow, open = !expanded.has(row.key)) {
    if (!row.childCount || open === expanded.has(row.key)) return
    const next = new Set(expanded)
    if (open) next.add(row.key); else next.delete(row.key)
    setExpanded(next)
  }
  function focus(key: string) {
    setSelected(key)
    window.requestAnimationFrame(() => body.current?.querySelector<HTMLElement>(`tr[data-key="${CSS.escape(key)}"]`)?.focus())
  }
  function onKey(event: KeyboardEvent<HTMLTableSectionElement>) {
    const index = rowLines.findIndex(line => line.row.key === selected)
    const line = rowLines[index]
    const moves: Record<string, () => void> = {
      ArrowDown: () => rowLines[index + 1] && focus(rowLines[index + 1].row.key),
      ArrowUp: () => index > 0 && focus(rowLines[index - 1].row.key),
      Home: () => rowLines[0] && focus(rowLines[0].row.key),
      End: () => rowLines.length && focus(rowLines[rowLines.length - 1].row.key),
      ArrowRight: () => { if (!line?.row.childCount) return; if (!expanded.has(line.row.key)) toggle(line.row, true); else if (rowLines[index + 1]?.parent === line.row.key) focus(rowLines[index + 1].row.key) },
      ArrowLeft: () => { if (!line) return; if (expanded.has(line.row.key)) toggle(line.row, false); else if (line.parent) focus(line.parent) },
      Enter: () => line && toggle(line.row),
    }
    if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); jump(event.key === 'ArrowDown' ? 1 : -1); return }
    if (moves[event.key]) { event.preventDefault(); moves[event.key]() }
  }
  const differences = rowLines.filter(line => diffOf(line.row, separator) !== 'same').length
  function jump(step: 1 | -1) {
    const start = rowLines.findIndex(line => line.row.key === selected)
    for (let index = start + step; index >= 0 && index < rowLines.length; index += step) {
      if (diffOf(rowLines[index].row, separator) !== 'same') { focus(rowLines[index].row.key); return }
    }
  }
  function sortBy(key: string) {
    // Numbers start with the largest value; a second click reverses.
    setSort(previous => previous.key === key ? { key, descending: !previous.descending } : { key, descending: key !== 'name' })
  }
  const sortMark = (key: string) => sort.key === key ? (sort.descending ? <ArrowDown size={11} aria-hidden="true" /> : <ArrowUp size={11} aria-hidden="true" />) : null
  const ariaSort = (key: string) => sort.key === key ? (sort.descending ? 'descending' : 'ascending') : 'none'
  // `short` is what the header shows when the zone header above already names the unit.
  const sortHead = (key: string, label: string, extra = '', short = label, addon?: ReactNode) => <th key={key} className={`numeric${extra ? ` ${extra}` : ''}`} aria-sort={ariaSort(key)} title={label}><span className="th-sort-wrap"><button type="button" aria-label={label} onClick={() => sortBy(key)}><span className="head-label">{short}</span>{sortMark(key)}</button>{addon}</span></th>

  const fracToApproxPct = (f: Fraction | null): string => {
    if (!f) return '—'
    const signStr = f.n < 0n ? '-' : f.n > 0n ? '+' : ''
    const scaled100 = (absFraction(f).n * 200n + f.d) / (2n * f.d)
    return `${signStr}${scaled100 / 100n}.${(scaled100 % 100n).toString().padStart(2, '0')}%`
  }

  const fracToCellNumber = (f: Fraction | null): string => {
    if (!f) return '—'
    const scaled100 = (absFraction(f).n * 200n + f.d) / (2n * f.d)
    const signStr = f.n < 0n && scaled100 > 0n ? '-' : ''
    return format(`${signStr}${scaled100 / 100n}.${(scaled100 % 100n).toString().padStart(2, '0')}`)
  }

  const cellText = (row: BrowserRow, metric: MetricDef, field: Field): string => {
    if (field === 'effective_pct') {
      if (metric.ratio) return shown(row, metric, 'pct_point_change')
      const sc = scaleMetrics(row, metric)
      return fracToCellNumber(sc.dampedPct)
    }
    return shown(row, metric, field)
  }

  const formatEpsFraction = (f: Fraction, unit: string): string => {
    const absF = absFraction(f)
    if (absF.n === 0n) return '—'
    // Format with 2 decimals for small values (<100), integer for large values (>=100).
    const whole = absF.n / absF.d
    if (whole >= 100n) {
      const rounded = (absF.n * 2n + absF.d) / (2n * absF.d)
      return `${format(rounded.toString())}${unit}`
    }
    const scaled100 = (absF.n * 200n + absF.d) / (2n * absF.d)
    return `${format(`${scaled100 / 100n}.${(scaled100 % 100n).toString().padStart(2, '0')}`)}${unit}`
  }

  const liveEps = useMemo<LiveEpsItem[]>(() => {
    const EPS_FACTOR = fraction(1n, 100n)
    const items: LiveEpsItem[] = []
    const seen = new Set<string>()
    for (const metric of metrics) {
      if (metric.ratio) continue
      const groupKey = metric.id === 'logic_area' || metric.id === 'comb_area' || metric.id === 'seq_area' || metric.id === 'fp_comb_area' || metric.id === 'fp_ff_area' || metric.id === 'cts_area' || metric.id === 'others_area'
        ? 'logicArea'
        : metric.id.endsWith('_area')
          ? 'totalArea'
          : metric.id.startsWith('pwr_')
            ? 'powerTotal'
            : 'totalCells'
      if (seen.has(groupKey)) continue
      seen.add(groupKey)
      const rootRef = rootRefs[groupKey]
      if (rootRef.n <= 0n) continue
      const epsVal = multiply(rootRef, EPS_FACTOR)
      const labelMap: Record<string, string> = {
        logicArea: gateBases ? 'Logic GE' : 'Logic Area',
        totalArea: gateBases ? 'Total GE' : 'Total Area',
        powerTotal: 'Total Power',
        totalCells: 'Total Cells',
      }
      const unitMap: Record<string, string> = {
        logicArea: gateBases ? ' GE' : '',
        totalArea: gateBases ? ' GE' : '',
        powerTotal: ' mW',
        totalCells: '',
      }
      items.push({ label: labelMap[groupKey], value: formatEpsFraction(epsVal, unitMap[groupKey]) })
    }
    return items
  }, [metrics, rootRefs, gateBases])

  const toggleColumn = (id: string) => onColumns(columns.includes(id) ? columns.filter(item => item !== id) : METRIC_CATALOG.map(metric => metric.id).filter(item => item === id || columns.includes(item)))
  const numberCell = (row: BrowserRow, metric: MetricDef, field: Field, extra = '') => {
    const raw = field === 'effective_pct' ? value(row, metric.id, 'delta') : value(row, metric.id, field)
    const isChangeField = field === 'delta' || ABS_PERCENT_FIELDS.has(field)
    const scale = isChangeField && !metric.ratio ? scaleMetrics(row, metric) : null
    const direction = field === 'effective_pct'
      ? (scale?.dampedPct ? (scale.dampedPct.n > 0n ? 1 : scale.dampedPct.n < 0n ? -1 : 0) : 0)
      : (isChangeField ? sign(raw) : 0)
    const mResult = row.result?.metrics[metric.id]
    let isNoise = Boolean(direction && scale?.isNoise)
    let toneClass = ''
    let barMagnitude = 0
    const label = cellText(row, metric, field)
    let tooltip: string | undefined = raw == null || raw === '' ? undefined : text(raw)

    if (field === 'pct_point_change') {
      const ppFrac = parseDecimal(raw)
      const isContextual = text(mResult?.comparability) === 'contextual'
      const reasonKey = text(mResult?.reason)
      if (ppFrac !== null) {
        const absPp = absFraction(ppFrac)
        const minorShift = ppFrac.n === 0n || compareFraction(absPp, fraction(1n)) < 0
        isNoise = minorShift
        if (!minorShift && direction) {
          const inverted = LOW_POWER_RATIO_METRICS.has(metric.id)
          const polarity = inverted ? -direction : direction
          toneClass = polarity > 0 ? ' up' : ' down'
          if (compareFraction(absPp, fraction(20n)) >= 0) {
            barMagnitude = 100
          } else {
            const bps = Number((absPp.n * 10000n) / absPp.d)
            const scaledBar = Math.min(100, (bps / 10000) * 5)
            barMagnitude = scaledBar >= 1 ? scaledBar : 0
          }
        } else {
          toneClass = ' noise-muted'
        }
        if (isContextual) toneClass += ' ratio-contextual'
        const bText = percent(value(row, metric.id, 'baseline'))
        const cText = percent(value(row, metric.id, 'current'))
        const hintParts: string[] = [t('기준 {{bText}} → 현재 {{cText}} ({{label}}%p)', { bText, cText, label })]
        if (minorShift) {
          hintParts.push(ppFrac.n === 0n ? t('변화 없음') : t('1%p 미만 미세 변동'))
        } else if (STD_UTIL_RATIO_METRICS.has(metric.id)) {
          hintParts.push(direction > 0 ? t('배치 밀도(STD Util) 증가') : t('배치 밀도(STD Util) 감소'))
        } else if (LOW_POWER_RATIO_METRICS.has(metric.id)) {
          hintParts.push(direction > 0 ? t('저전력/저드라이브 비중 증가') : t('저전력/저드라이브 비중 감소'))
        } else if (HIGH_POWER_RATIO_METRICS.has(metric.id)) {
          hintParts.push(direction > 0 ? t('고전력/고드라이브 비중 증가') : t('고전력/고드라이브 비중 감소'))
        }
        if (isContextual) {
          hintParts.push(RATIO_REASON_LABEL[reasonKey] || t('참고용 · 조건 차이'))
        }
        tooltip = hintParts.join(' · ')
      } else if (STD_UTIL_RATIO_METRICS.has(metric.id) && reasonKey) {
        tooltip = RATIO_REASON_LABEL[reasonKey] || reasonKey
      }
    } else {
      if (STD_UTIL_RATIO_METRICS.has(metric.id) && (field === 'baseline' || field === 'current')) {
        const numVal = mResult?.[field === 'baseline' ? 'baseline_numerator' : 'current_numerator']
        const denVal = mResult?.[field === 'baseline' ? 'baseline_denominator' : 'current_denominator']
        const fpSource = (mResult?.evidence as Record<string, unknown> | undefined)?.floorplan_source as Record<string, unknown> | undefined
        const sideSrc = text(fpSource?.[field])
        if (raw != null && raw !== '' && numVal != null && denVal != null) {
          const kindLabel = metric.id === 'std_self_util_pct' ? t('자체 STD') : t('구역 전체 STD')
          tooltip = `${percent(raw)} · ${kindLabel} ${format(numVal)} / Placeable ${format(denVal)} µm²${sideSrc ? ` (${sideSrc})` : ''}`
        } else {
          const reasonKey = text(mResult?.reason)
          if (reasonKey) tooltip = RATIO_REASON_LABEL[reasonKey] || reasonKey
        }
      }
      if (isChangeField && direction && !metric.ratio && !isNoise && scale?.rootSharePct) {
        const absShare = absFraction(scale.rootSharePct)
        if (compareFraction(absShare, fraction(40n)) >= 0) {
          barMagnitude = 100
        } else {
          const bps = Number((absShare.n * 10000n) / absShare.d)
          const scaledBar = Math.min(100, (bps / 10000) * 2.5)
          barMagnitude = scaledBar >= 1 ? scaledBar : 0
        }
      }
      if (scale && direction) {
        const rawDelta = amount(value(row, metric.id, 'delta'), metric)
        const u = unitOf(metric)
        const rawPctText = percent(value(row, metric.id, 'relative_change_pct'))
        tooltip = field === 'effective_pct'
          ? t('Effective Δ% {{dampedPct}} · 단순 Δ% {{rawPctText}} · Δ {{direction}}{{rawDelta}}{{value}} · 루트 비중 {{rootSharePct}}{{isNoise}}', { dampedPct: fracToApproxPct(scale.dampedPct), rawPctText, direction: direction > 0 ? '+' : '', rawDelta, value: u, rootSharePct: fracToApproxPct(scale.rootSharePct).replace(/^\+/, ''), isNoise: isNoise ? ` ${t('(미소 변화 완충)')}` : '' })
          : t('Δ {{direction}}{{rawDelta}}{{value}} · Effective Δ% {{dampedPct}} · 루트 비중 {{rootSharePct}}{{isNoise}}', { direction: direction > 0 ? '+' : '', rawDelta, value: u, dampedPct: fracToApproxPct(scale.dampedPct), rootSharePct: fracToApproxPct(scale.rootSharePct).replace(/^\+/, ''), isNoise: isNoise ? ` ${t('(미소 변화 완충)')}` : '' })
      }
      toneClass = isNoise ? ' noise-muted' : direction > 0 ? ' up' : direction < 0 ? ' down' : ''
    }
    // The size of a change is a bar along the cell proportional to share of root total (or Δ%p magnitude for ratios).
    return <td key={`${metric.id}.${field}`} className={`numeric${extra ? ` ${extra}` : ''}${toneClass}${barMagnitude ? ' change-bar' : ''}`} style={barMagnitude ? { '--magnitude': barMagnitude / 100 } as CSSProperties : undefined} title={tooltip}>{label}</td>
  }
  const splitColumns = 2 + metrics.length * 3 + 1
  const singleColumns = 1 + metrics.reduce((sum, metric) => sum + fieldsOf(metric, singlePctField).length, 0) + 1
  const stateOf = (row: BrowserRow) => row.result ? overall(row) : hasResult ? 'unavailable' : 'pending'
  // Widest shown value per column (px) among the rows loaded so far. It only grows while one result is
  // shown, so closing a branch or switching the change unit does not move the columns.
  const widest = useRef({ rootKeys: '', gate: false, language: '', widths: new Map<string, number>() })
  if (widest.current.rootKeys !== rootKeys || widest.current.gate !== !!gateBases || widest.current.language !== i18n.language) widest.current = { rootKeys, gate: !!gateBases, language: i18n.language, widths: new Map() }
  const longest = useMemo(() => {
    const result = widest.current.widths
    const note = (key: string, width: number) => { if (width > (result.get(key) || 0)) result.set(key, width) }
    for (const line of lines) {
      if (line.kind !== 'row') continue
      note('state', stateWidth(stateLabel[stateOf(line.row)] || stateOf(line.row)))
      for (const metric of metrics) for (const field of mode === 'split' ? ['baseline', 'current', ...changeFields(metric)] as Field[] : fieldsOf(metric).flatMap(([field]) => field === 'effective_pct' ? PCT_FIELDS : [field])) note(`${metric.id}.${field}`, valueWidth(cellText(line.row, metric, field)))
    }
    return result
  }, [lines, columns.join('\n'), mode, hasResult, gateBases, t])
  const widthOf = (metric: MetricDef, field: Field, label: string) => columnWidth(label, longest.get(`${metric.id}.${field}`) || 0)
  const widestOf = (metric: MetricDef, fields: readonly Field[], label: string) => Math.max(...fields.map(field => widthOf(metric, field, label)))
  // Both panes use one width per metric so the two sides line up.
  const paneWidth = (metric: MetricDef) => Math.max(widthOf(metric, 'baseline', `${metric.label}${unitOf(metric)}`), widthOf(metric, 'current', `${metric.label}${unitOf(metric)}`))
  const gutterWidth = (metric: MetricDef) => widestOf(metric, changeFields(metric), metric.label)
  const singleWidths = metrics.flatMap(metric => fieldsOf(metric).map(([field, label]) => field === 'effective_pct' ? widestOf(metric, PCT_FIELDS, 'Eff. Δ%') : widthOf(metric, field, label)))
  const stateColumn = Math.max(52, longest.get('state') || 0)
  const minWidth = mode === 'split'
    ? 2 * PANE_MIN + metrics.reduce((sum, metric) => sum + 2 * paneWidth(metric) + gutterWidth(metric), 0) + stateColumn
    : INSTANCE_MIN + singleWidths.reduce((sum, width) => sum + width, 0) + stateColumn

  const fracToPlainDecimal = (f: Fraction | null): string | null => {
    if (!f) return null
    const scaled100 = (absFraction(f).n * 200n + f.d) / (2n * f.d)
    const signStr = f.n < 0n && scaled100 > 0n ? '-' : ''
    return `${signStr}${scaled100 / 100n}.${(scaled100 % 100n).toString().padStart(2, '0')}`
  }

  const metricUnitLabel = (metric: MetricDef) => metric.unit ? ` (${metric.unit})` : ''

  const metricColKind = (metric: MetricDef, field: Field): ExportColumn['kind'] => {
    if (metric.ratio || ABS_PERCENT_FIELDS.has(field)) return 'percent'
    if (metric.id.endsWith('_cells')) return 'integer'
    return 'number'
  }

  const exportToneOf = (row: BrowserRow, metric: MetricDef, field: Field): ExportCellTone | undefined => {
    if (field === 'pct_point_change') {
      const raw = value(row, metric.id, field)
      const ppFrac = parseDecimal(raw)
      if (ppFrac === null) return undefined
      const direction = sign(raw)
      const minorShift = ppFrac.n === 0n || compareFraction(absFraction(ppFrac), fraction(1n)) < 0
      if (minorShift || !direction) return 'muted'
      const polarity = LOW_POWER_RATIO_METRICS.has(metric.id) ? -direction : direction
      return polarity > 0 ? 'up' : 'down'
    }
    const isChangeField = field === 'delta' || ABS_PERCENT_FIELDS.has(field)
    if (!isChangeField || metric.ratio) return undefined
    const scale = scaleMetrics(row, metric)
    const direction = field === 'effective_pct'
      ? (scale.dampedPct ? (scale.dampedPct.n > 0n ? 1 : scale.dampedPct.n < 0n ? -1 : 0) : 0)
      : sign(value(row, metric.id, field))
    if (!direction) return undefined
    if (scale.isNoise) return 'muted'
    return direction > 0 ? 'up' : 'down'
  }

  const exportMetricCell = (row: BrowserRow, metric: MetricDef, field: Field): ExportCell => {
    const tone = exportToneOf(row, metric, field)
    if (field === 'effective_pct') {
      if (metric.ratio) return exportMetricCell(row, metric, 'pct_point_change')
      const sc = scaleMetrics(row, metric)
      const plain = fracToPlainDecimal(sc.dampedPct)
      const display = fracToCellNumber(sc.dampedPct)
      return numericCell(display, plain, tone)
    }
    const raw = value(row, metric.id, field)
    const rawStr = text(raw).trim()
    if (!rawStr || !isNumber(rawStr)) return textCell('')
    // Keep clean numeric text without decorative ▲/▼ so Excel/Sheets parse pasted cells as numbers.
    const display = field === 'pct_point_change'
      ? formatSignedPercent(raw)
      : (ABS_PERCENT_FIELDS.has(field) || metric.ratio)
        ? formatPercent(raw)
        : amount(raw, metric)
    return numericCell(display, rawStr, tone)
  }

  const exportFilenameBase = () => {
    const base = runLabels?.current || labels.current || 'area_power'
    return `area_power_${base}${gateBases ? '_GE' : ''}`
  }

  const exportMetaRows = (): [string, string][] => {
    const rowsMeta: [string, string][] = [
      [t('현재'), runLabels?.current || labels.current || '—'],
      [t('기준'), runLabels?.baseline || labels.baseline || '—'],
      [t('단위'), gateBases ? 'Gate Count (GE)' : 'Area'],
      [t('Area 임계값'), minArea ? `≥ ${minArea}` : t('전체')],
      [t('필터'), [changedOnly ? t('변화·미대응만') : t('전체 표시'), flat ? t('검색 결과(전체 경로)') : t('계층 트리(펼쳐진 행)')].join(' · ')],
      [t('표시 행 수'), t('{{count}}행', { count: rowLines.length.toLocaleString() })],
      [t('내보낸 시각'), new Date().toLocaleString(i18n.language)],
    ]
    if (gateBases) {
      rowsMeta.push([t('기준 Gate Count 환산'), gateBases.baseline.note])
      rowsMeta.push([t('현재 Gate Count 환산'), gateBases.current.note])
    }
    return rowsMeta
  }

  const formatSingleInstanceLabel = (line: Extract<Line, { kind: 'row' }>) => {
    const { row } = line
    const pathSeparator = separatorOf(row, separator)
    const name = leaf(row.currentPaths, line.parentRow?.currentPaths, pathSeparator, flat)
    const baseName = leaf(row.baselinePaths, line.parentRow?.baselinePaths, pathSeparator, flat)
    const indent = flat ? '' : '  '.repeat(line.depth)
    const suffix = [
      name && baseName && name !== baseName ? `← ${baseName}` : '',
      !row.currentPaths.length ? t('[현재 없음]') : '',
      !row.baselinePaths.length ? t('[기준 없음]') : '',
    ].filter(Boolean).join(' ')
    return `${indent}${name || baseName}${suffix ? ` ${suffix}` : ''}`
  }

  const buildHierarchyCopyTable = (): ExportTable => {
    const hasMarks = Boolean(marks && marks.size > 0)
    if (mode === 'split') {
      const cols: ExportColumn[] = [
        { header: t('기준 Instance'), kind: 'text' },
        ...metrics.map(m => ({ header: t('{{label}}{{metricUnitLabel}} · 기준', { label: m.label, metricUnitLabel: metricUnitLabel(m) }), kind: metricColKind(m, 'baseline') })),
        ...metrics.map(m => {
          const [f, lbl] = activeChangeOf(m)
          return { header: `${m.label} · ${lbl}`, kind: metricColKind(m, f) }
        }),
        { header: t('현재 Instance'), kind: 'text' },
        ...metrics.map(m => ({ header: t('{{label}}{{metricUnitLabel}} · 현재', { label: m.label, metricUnitLabel: metricUnitLabel(m) }), kind: metricColKind(m, 'current') })),
        { header: t('상태'), kind: 'text' },
        ...(hasMarks ? [{ header: t('AI 판정'), kind: 'text' as const }] : []),
      ]
      const rowsData: ExportCell[][] = rowLines.map(line => {
        const { row } = line
        const pathSeparator = separatorOf(row, separator)
        const indent = flat ? '' : '  '.repeat(line.depth)
        const baseName = row.baselinePaths.length ? `${indent}${leaf(row.baselinePaths, line.parentRow?.baselinePaths, pathSeparator, flat)}` : ''
        const currName = row.currentPaths.length ? `${indent}${leaf(row.currentPaths, line.parentRow?.currentPaths, pathSeparator, flat)}` : ''
        const state = stateOf(row)
        const verdict = marks?.get(row.result?.id || row.key)
        return [
          textCell(baseName || t('기준 없음'), baseName ? undefined : 'muted'),
          ...metrics.map(m => row.baselinePaths.length ? exportMetricCell(row, m, 'baseline') : textCell('')),
          ...metrics.map(m => exportMetricCell(row, m, activeChangeOf(m)[0])),
          textCell(currName || t('현재 없음'), currName ? undefined : 'muted'),
          ...metrics.map(m => row.currentPaths.length ? exportMetricCell(row, m, 'current') : textCell('')),
          textCell(stateLabel[state] || state),
          ...(hasMarks ? [textCell(verdict ? (MARK_LABEL[verdict] || verdict) : '')] : []),
        ]
      })
      return { sheetName: t('비교표'), filenameBase: exportFilenameBase(), columns: cols, rows: rowsData }
    }

    const cols: ExportColumn[] = [
      { header: 'Instance', kind: 'text' },
      ...metrics.flatMap(m => fieldsOf(m, singlePctField).map(([f, lbl]) => ({
        header: `${m.label}${f === 'baseline' || f === 'current' || f === 'delta' ? metricUnitLabel(m) : ''} · ${lbl}`,
        kind: metricColKind(m, f),
      }))),
      { header: t('상태'), kind: 'text' },
      ...(hasMarks ? [{ header: t('AI 판정'), kind: 'text' as const }] : []),
    ]
    const rowsData: ExportCell[][] = rowLines.map(line => {
      const { row } = line
      const state = stateOf(row)
      const verdict = marks?.get(row.result?.id || row.key)
      return [
        textCell(formatSingleInstanceLabel(line)),
        ...metrics.flatMap(m => fieldsOf(m, singlePctField).map(([f]) => exportMetricCell(row, m, f))),
        textCell(stateLabel[state] || state),
        ...(hasMarks ? [textCell(verdict ? (MARK_LABEL[verdict] || verdict) : '')] : []),
      ]
    })
    return { sheetName: t('비교표'), filenameBase: exportFilenameBase(), columns: cols, rows: rowsData }
  }

  const buildHierarchyExportTable = (): ExportTable => {
    const hasMarks = Boolean(marks && marks.size > 0)
    const reasons = rowLines.map(line => reasonOf(line.row, hasResult))
    const hasReasons = reasons.some(Boolean)
    const metricFieldsForExport = (metric: MetricDef): [Field, string][] =>
      metric.ratio
        ? [['baseline', t('기준 (%)')], ['current', t('현재 (%)')], ['pct_point_change', 'Δ%p']]
        : [
            ['baseline', t('기준{{metric}}', { metric: metricUnitLabel(metric) })],
            ['current', t('현재{{metric}}', { metric: metricUnitLabel(metric) })],
            ['delta', `Δ${metricUnitLabel(metric)}`],
            ['effective_pct', 'Eff. Δ%'],
            ['relative_change_pct', t('단순 Δ%')],
          ]
    const cols: ExportColumn[] = [
      ...(!flat ? [{ header: 'Depth', kind: 'integer' as const }] : []),
      { header: 'Instance', kind: 'text' },
      { header: t('현재 경로'), kind: 'text' },
      { header: t('기준 경로'), kind: 'text' },
      ...metrics.flatMap(m => metricFieldsForExport(m).map(([f, lbl]) => ({
        header: `${m.label} · ${lbl}`,
        kind: metricColKind(m, f),
      }))),
      { header: t('상태'), kind: 'text' },
      ...(hasMarks ? [{ header: t('AI 판정'), kind: 'text' as const }] : []),
      ...(hasReasons ? [{ header: t('사유'), kind: 'text' as const }] : []),
    ]
    const rowsData: ExportCell[][] = rowLines.map((line, idx) => {
      const { row } = line
      const state = stateOf(row)
      const verdict = marks?.get(row.result?.id || row.key)
      return [
        ...(!flat ? [integerCell(line.depth)] : []),
        textCell(formatSingleInstanceLabel(line)),
        textCell(row.currentPaths.join(' + ')),
        textCell(row.baselinePaths.join(' + ')),
        ...metrics.flatMap(m => metricFieldsForExport(m).map(([f]) => exportMetricCell(row, m, f))),
        textCell(stateLabel[state] || state),
        ...(hasMarks ? [textCell(verdict ? (MARK_LABEL[verdict] || verdict) : '')] : []),
        ...(hasReasons ? [textCell(reasons[idx])] : []),
      ]
    })
    return {
      sheetName: t('비교표'),
      filenameBase: exportFilenameBase(),
      columns: cols,
      rows: rowsData,
      metaRows: exportMetaRows(),
    }
  }

  return <div className={`hierarchy-browser${maximized ? ' maximized' : ''}`} role={maximized ? 'dialog' : undefined} aria-modal={maximized || undefined} aria-label={maximized ? t('Hierarchy 크게 보기') : undefined}>
    <div className="browser-toolbar" role="toolbar" aria-label={t('Hierarchy 보기')}>
      {maximized && unitSwitch}
      <div className="view-switch" role="group" aria-label={t('보기 방식')}>{([['single', t('단일 표')], ['split', t('좌우 비교')]] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={mode === value} onClick={() => setMode(value)}>{label}</button>)}</div>
      <div className="toolbar-change-group">
        <div className="view-switch" role="group" aria-label={t('변화 표시')}>
          {([['eff', 'Effective Δ%'], ['pct', t('단순 Δ%')], ['abs', t('변화 Δ')]] as const).map(([val, lbl]) => (
            <button
              key={val}
              type="button"
              disabled={val === 'abs' && mode === 'single'}
              aria-pressed={mode === 'split' ? changeMode === val : val !== 'abs' && singlePctField === (val === 'pct' ? 'relative_change_pct' : 'effective_pct')}
              onClick={() => switchChangeMode(val)}
              title={val === 'eff' ? t('미소 분모 노이즈를 완충한 Effective Δ% 표시 및 정렬 (기본)') : val === 'pct' ? t('원시 단순 상대 변화율 (C−B)/B 표시 및 정렬') : mode === 'single' ? t('단일 표에는 Δ 열이 항상 함께 표시됩니다') : t('절대 변화량(Δ) 표시 및 크기순 정렬')}
            >
              {lbl}
            </button>
          ))}
        </div>
        <EffectiveFormulaHint compact liveEps={liveEps} />
      </div>
      <Button
        variant={choosing ? 'default' : 'outline'}
        size="xs"
        className={choosing ? 'browser-toggle-active' : undefined}
        aria-expanded={choosing}
        aria-pressed={choosing}
        onClick={() => setChoosing(value => !value)}
        title={choosing ? t('열 선택 닫기 (다시 클릭 또는 Esc)') : t('표시할 지표 열 선택')}
      >
        <Columns3 size={13} /><StableLabel reserve={t('열 선택 · {{maxColumns}}', { maxColumns: MAX_COLUMNS })}>{t('열 선택 · {{maxColumns}}', { maxColumns: metrics.length })}</StableLabel>
      </Button>
      <label className="browser-threshold" title={t('현재·기준 중 큰 total area가 이 값보다 작은 하위 instance를 숨깁니다. 비우면 모두 표시합니다. 루트는 항상 표시합니다.')}><StableLabel align="end" reserve={t('원본 Area ≥')}>{gateBases ? t('원본 Area') : 'Area'} ≥</StableLabel><input type="text" inputMode="decimal" value={areaDraft} placeholder={t('전체')} onChange={event => setAreaDraft(event.target.value)} onBlur={commitArea} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commitArea() } if (event.key === 'Escape') setAreaDraft(minArea) }} aria-invalid={areaDraft.trim() !== '' && !AREA_THRESHOLD.test(areaDraft.trim())} /></label>
      <Button variant="outline" size="xs" disabled={!differences} onClick={() => jump(-1)} title={t('이전 차이 (Alt+↑)')}><StepBack size={13} />{t('이전 차이')}</Button>
      <Button variant="outline" size="xs" disabled={!differences} onClick={() => jump(1)} title={t('다음 차이 (Alt+↓)')}><StepForward size={13} />{t('다음 차이')}</Button>
      <span className="diff-count"><StableLabel align="start" reserve={t('표시 중 차이 9,999')}>{t('표시 중 차이 {{differences}}', { differences: differences.toLocaleString() })}</StableLabel></span>
      <Button variant="outline" size="xs" aria-pressed={maximized} onClick={() => setMaximized(value => !value)} title={maximized ? t('원래 크기 (Esc)') : t('표만 화면 전체로 보기')}>{maximized ? <><Minimize2 size={13} />{t('원래 크기')}</> : <><Maximize2 size={13} />{t('크게 보기')}</>}</Button>
      <Button variant="outline" size="xs" onClick={() => setExpanded(new Set())} disabled={flat || !expanded.size}><ChevronsDownUp size={14} />{t('모두 접기')}</Button>
      <TableExportActions rowCount={rowLines.length} buildCopyTable={buildHierarchyCopyTable} buildExportTable={buildHierarchyExportTable} ariaLabel={t('Hierarchy 비교 표 복사 및 내보내기')} />
      <label className="browser-check"><input type="checkbox" checked={changedOnly} onChange={event => setChangedOnly(event.target.checked)} />{t('변화·미대응만')}</label>
      <Button variant="ghost" size="xs" disabled={sort.key === 'size'} onClick={() => setSort(defaultSort)} title={t('{{gateBases}} 큰 순으로 되돌리기', { gateBases: gateBases ? 'Gate Count' : 'Area' })}>{t('정렬 초기화')}</Button>
      <span className="side-legend">{sideName('baseline')} <span aria-hidden="true">↔</span> {sideName('current')}</span>
      {gateBases && <span className={`gate-count-basis${!gateBases.baseline.factor || !gateBases.current.factor ? ' is-missing' : ''}`} role="status" title={t('기준 · {{note}}\n현재 · {{note2}}', { note: gateBases.baseline.note, note2: gateBases.current.note })}>{t('기준 · {{note}} / 현재 · {{note2}}', { note: gateBases.baseline.note, note2: gateBases.current.note })}</span>}
      <small>{t('{{flat}}부모 값에는 자식이 포함됩니다 · 수치 비교이며 정상/이상 판정이 아님', { flat: flat ? `${t('검색 결과 · instance 전체 경로 ·')} ` : '' })}</small>
    </div>
    {choosing && <div className="column-chooser" role="group" aria-label={t('표시할 지표')}>
      <div className="chooser-header">
        <div className="chooser-title">
          <strong>{t('표시할 지표')}</strong>
          <span className="chooser-count">{t('{{metricCount}} / {{count}}개 선택', { metricCount: metrics.length, count: MAX_COLUMNS })}</span>
          <small>{t('선택은 이 브라우저에만 저장됩니다 · 비율(%)은 Δ%p로 비교합니다')}</small>
        </div>
        <div className="chooser-actions">
          <Button variant="ghost" size="xs" onClick={() => onColumns(DEFAULT_COLUMNS)}>{t('기본값 ({{gateBases}} · Power)', { gateBases: gateBases ? 'Logic Gate Count' : 'Logic area' })}</Button>
          <Button variant="ghost" size="xs" onClick={() => onMinArea(DEFAULT_MIN_AREA)}>{t('Area 임계값 기본 {{defaultMinArea}}', { defaultMinArea: DEFAULT_MIN_AREA })}</Button>
          <Button variant="outline" size="xs" onClick={() => setChoosing(false)}><X size={13} />{t('닫기')}</Button>
        </div>
      </div>
      <div className="chooser-groups">
        {METRIC_GROUPS.map(group => {
          const groupItems = METRIC_CATALOG.filter(metric => metric.group === group)
          const twoCols = groupItems.length > 10
          return (
            <fieldset key={group} className={twoCols ? 'is-two-col' : undefined}>
              <legend>{group}</legend>
              <div className="chooser-group-items">
                {groupItems.map(metric => {
                  const checked = columns.includes(metric.id)
                  return (
                    <label key={metric.id} className={checked ? 'is-checked' : undefined}>
                      <input type="checkbox" checked={checked} disabled={!checked && columns.length >= MAX_COLUMNS} onChange={() => toggleColumn(metric.id)} />
                      <span>{displayMetric(metric).label}{metric.ratio ? ' %' : metric.unit ? ` (${metric.unit})` : ''}</span>
                    </label>
                  )
                })}
              </div>
            </fieldset>
          )
        })}
      </div>
    </div>}
    <div className="browser-scroll">
      <table role={flat ? 'grid' : 'treegrid'} aria-label={t('Instance hierarchy 비교')} className={mode === 'split' ? 'split-view' : undefined} style={{ minWidth }}>
        {mode === 'split'
          ? <colgroup><col className="col-pane" />{metrics.map(metric => <col key={`b${metric.id}`} style={{ width: paneWidth(metric) }} />)}{metrics.map(metric => <col key={`g${metric.id}`} style={{ width: gutterWidth(metric) }} />)}<col className="col-pane" />{metrics.map(metric => <col key={`c${metric.id}`} style={{ width: paneWidth(metric) }} />)}<col className="col-state" style={{ width: stateColumn }} /></colgroup>
          : <colgroup><col className="col-instance" />{singleWidths.map((width, index) => <col key={index} style={{ width }} />)}<col className="col-state" style={{ width: stateColumn }} /></colgroup>}
        <thead>
          {mode === 'split' ? <>
            <tr><th colSpan={1 + metrics.length} className="pane-head" title={sideName('baseline')}><span className="zone-label">{sideName('baseline')}</span></th><th colSpan={metrics.length} className="group-head gutter-head"><span className="zone-label">{t('변화')} <small>{changeMode === 'abs' ? t('Δ · 비율은 Δ%p') : changeMode === 'pct' ? t('단순 Δ% · 비율은 Δ%p') : t('Effective Δ% · 비율은 Δ%p')}</small></span></th><th colSpan={2 + metrics.length} className="pane-head current-pane" title={sideName('current')}><span className="zone-label">{sideName('current')}</span></th></tr>
            <tr>
              <th className="instance-head" aria-sort={ariaSort('name')}><button type="button" onClick={() => sortBy('name')}>Instance {sortMark('name')}</button></th>
              {metrics.map(metric => sortHead(`${metric.id}.baseline`, `${metric.label}${unitOf(metric)}`))}
              {metrics.map((metric, index) => sortHead(`${metric.id}.${activeChangeOf(metric)[0]}`, `${metric.label} ${activeChangeOf(metric)[1]}`, index ? '' : 'group-start', metric.label))}
              <th className="instance-head group-start"><button type="button" onClick={() => sortBy('name')}>Instance</button></th>
              {metrics.map(metric => sortHead(`${metric.id}.current`, `${metric.label}${unitOf(metric)}`))}
              <th className="state-head">{t('상태')}</th>
            </tr>
          </> : <>
            <tr><th rowSpan={2} className="instance-head" aria-sort={ariaSort('name')}><button type="button" onClick={() => sortBy('name')}>Instance {sortMark('name')}</button></th>{metrics.map(metric => <th key={metric.id} colSpan={fieldsOf(metric, singlePctField).length} className="group-head">{metric.label}{unitOf(metric)}</th>)}<th rowSpan={2} className="state-head">{t('상태')}</th></tr>
            <tr>{metrics.flatMap(metric => fieldsOf(metric, singlePctField).map(([field, label]) => sortHead(`${metric.id}.${field}`, `${metric.label} ${label}`, field === 'baseline' ? 'group-start' : '', label)))}</tr>
          </>}
        </thead>
        <tbody ref={body} onKeyDown={onKey}>
          {lines.map(line => {
            const guides = Array.from({ length: Math.min(line.depth, 24) }, (_, index) => <span key={index} className="tree-guide" aria-hidden="true" />)
            if (line.kind === 'status') {
              const { state } = line
              const hidden = state.hidden ? <span className="hidden-note">{t('Area {{minArea}}인 하위 {{count}}개 숨김', { minArea: minArea ? `< ${minArea}` : t('임계값 미만'), count: state.hidden.toLocaleString() })}</span> : null
              const message = state.loading ? <span role="status"><LoaderCircle size={13} className="spin" />{t('하위 instance 조회 중…')}</span>
                : state.error ? <span className="browser-error" role="alert">{state.error} <Button variant="ghost" size="xs" onClick={() => onRequestChildren?.(line.parent, state.rows.length)}>{t('다시 조회')}</Button></span>
                : state.rows.length < state.total ? <Button variant="ghost" size="xs" onClick={() => onRequestChildren?.(line.parent, state.rows.length)}>{t('{{count}}개 더 보기', { count: (state.total - state.rows.length).toLocaleString() })}</Button> : null
              return <tr key={line.key} className="browser-status"><td colSpan={mode === 'split' ? splitColumns : singleColumns}><span className="tree-cell">{guides}<span className="tree-spacer" />{message}{hidden}</span></td></tr>
            }
            const { row } = line
            const open = expanded.has(row.key)
            const pathSeparator = separatorOf(row, separator)
            const name = leaf(row.currentPaths, line.parentRow?.currentPaths, pathSeparator, flat), baseName = leaf(row.baselinePaths, line.parentRow?.baselinePaths, pathSeparator, flat)
            const state = stateOf(row)
            const reason = reasonOf(row, hasResult)
            const diff = diffOf(row, separator)
            const toggleButton = row.childCount ? <button type="button" tabIndex={-1} className="tree-toggle" aria-label={`${name || baseName} ${open ? t('접기') : t('펼치기')}`} onClick={event => { event.stopPropagation(); toggle(row) }}>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button> : <span className="tree-spacer" />
            const verdict = marks?.get(row.result?.id || row.key)
            const mark = verdict && <span className={`verdict-tag verdict-${verdict}`} title={t('AI 분석 판정')}>{MARK_LABEL[verdict] || verdict}</span>
            const count = row.childCount > 0 && <span className="child-count" title={row.hiddenChildren ? t('표시 {{childCount}} · 임계값 미만 {{hiddenChildren}} 숨김', { childCount: row.childCount.toLocaleString(), hiddenChildren: row.hiddenChildren.toLocaleString() }) : undefined}>{row.childCount.toLocaleString()}</span>
            const stateCell = <td className="state" title={reason || undefined}><span className={`state-dot ${state}`} aria-hidden="true" />{stateLabel[state] || state}</td>
            const attributes = { 'data-key': row.key, tabIndex: selected === row.key || (!selected && line === lines[0]) ? 0 : -1, 'aria-level': line.depth + 1, 'aria-expanded': row.childCount ? open : undefined, 'aria-selected': selected === row.key, onClick: () => setSelected(row.key), onDoubleClick: () => toggle(row), onFocus: () => setSelected(row.key) }
            if (mode === 'split') {
              // Both panes share one row, so expanding either side expands both
              // and corresponding instances stay on the same line.
              const side = (present: boolean, label: string, paths: string[], kind: 'baseline' | 'current') => present
                ? <><td className={`instance pane-${kind}`} title={paths.join(' + ')}><span className="tree-cell">{guides}{toggleButton}<span className="instance-name">{label}</span>{count}{kind === 'current' && mark}</span></td>{metrics.map(metric => numberCell(row, metric, kind, `pane-${kind}`))}</>
                : <><td className={`instance void pane-${kind}`}><span className="tree-cell">{guides}{toggleButton}<span className="void-label">{kind === 'baseline' ? t('기준 없음') : t('현재 없음')}</span>{kind === 'current' && mark}</span></td>{metrics.map(metric => <td key={metric.id} className={`void pane-${kind}`} />)}</>
              return <tr key={row.key} {...attributes} className={`diff-${diff}${selected === row.key ? ' selected' : ''}`}>
                {side(row.baselinePaths.length > 0, baseName, row.baselinePaths, 'baseline')}
                {metrics.map((metric, index) => numberCell(row, metric, activeChangeOf(metric)[0], `${index ? '' : 'group-start '}gutter`))}
                {side(row.currentPaths.length > 0, name, row.currentPaths, 'current')}
                {stateCell}
              </tr>
            }
            const tooltip = [`${sideName('current')}: ${row.currentPaths.join(' + ') || t('없음')}`, `${sideName('baseline')}: ${row.baselinePaths.join(' + ') || t('없음')}`].join('\n')
            return <tr key={row.key} {...attributes} className={selected === row.key ? 'selected' : undefined}>
              <td className="instance" title={tooltip}><span className="tree-cell">{guides}{toggleButton}
                <span className="instance-name">{name || baseName}</span>
                {name && baseName && name !== baseName && <span className="instance-alias">← {baseName}</span>}
                {!row.currentPaths.length && <span className="side-tag">{t('현재 없음')}</span>}
                {!row.baselinePaths.length && <span className="side-tag">{t('기준 없음')}</span>}
                {count}{mark}
              </span></td>
              {metrics.flatMap(metric => fieldsOf(metric, singlePctField).map(([field]) => numberCell(row, metric, field, field === 'baseline' ? 'group-start' : '')))}
              {stateCell}
            </tr>
          })}
        </tbody>
      </table>
    </div>
    {!flat && <p className="browser-keys">{t('↑↓ 이동 · → 펼치기 · ← 접기 · Alt+↑↓ 차이 이동')}</p>}
    {current && <dl className="browser-detail" aria-live="polite">
      <div><dt title={sideName('current')}>{sideName('current')}</dt><dd>{current.row.currentPaths.join(' + ') || t('대응 없음')}{onOpenFloorplan && current.row.currentPaths[0] && <> <Button variant="outline" size="xs" onClick={() => onOpenFloorplan(current.row.currentPaths[0])}>{t('Floorplan에서 보기 →')}</Button></>}</dd></div>
      <div><dt title={sideName('baseline')}>{sideName('baseline')}</dt><dd>{current.row.baselinePaths.join(' + ') || t('대응 없음')}</dd></div>
      {metrics.map(metric => {
        const sc = !metric.ratio ? scaleMetrics(current.row, metric) : null
        return <div key={metric.id}><dt>{metric.label}{unitOf(metric)}</dt><dd>{metric.ratio
          ? <>{percent(value(current.row, metric.id, 'baseline'))} → {percent(value(current.row, metric.id, 'current'))} · Δ {formatSignedPercent(value(current.row, metric.id, 'pct_point_change'))}%p</>
          : <>{amount(value(current.row, metric.id, 'baseline'), metric)} → {amount(value(current.row, metric.id, 'current'), metric)} · Δ {amount(value(current.row, metric.id, 'delta'), metric)} · {percent(value(current.row, metric.id, 'relative_change_pct'))}{sc?.dampedPct ? ` ${t('(Effective Δ% {{dampedPct}} · 비중 {{rootSharePct}})', { dampedPct: fracToApproxPct(sc.dampedPct), rootSharePct: fracToApproxPct(sc.rootSharePct).replace(/^\+/, '') })}` : ''}</>}</dd></div>
      })}
      {reasonOf(current.row, hasResult) && <div><dt>{t('사유')}</dt><dd>{reasonOf(current.row, hasResult)}</dd></div>}
    </dl>}
  </div>
}
