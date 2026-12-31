import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, ChevronsDownUp, Columns3, GitCompareArrows, LoaderCircle, Maximize2, Minimize2, X } from 'lucide-react'
import { format, formatPercent } from '../api'
import { Button } from '../components/workspace'
import { TableExportActions } from '../components/TableExportActions'
import { StableLabel } from '@/components/ui/stable-label'
import { EffectiveFormulaHint, type LiveEpsItem } from '../EffectiveFormulaHint'
import { headWidth, INSTANCE_MIN, valueWidth } from '../comparison/columnWidths'
import { add, compare as compareFraction, display as displayFraction, divide, fraction, magnitude as absFraction, multiply, parseDecimal, subtract, type Fraction } from '../fraction'
import { AREA_THRESHOLD, DEFAULT_COLUMNS, DEFAULT_MIN_AREA, MAX_COLUMNS, METRIC_CATALOG, METRIC_GROUPS, metricDef, type MetricDef } from '../metricCatalog'
import { integerCell, numericCell, textCell, type ExportCell, type ExportCellTone, type ExportColumn, type ExportTable } from '../tableExport'
import type { MultiChildState, MultiCompareRow, MultiCompareWarnings, VersionColumnMeta } from './multiCompareApi'
import type { GateBasisEntry } from './MultiVersionTrendChart'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export type MultiBrowserRefMode = 'baseline' | 'step'
export type MultiBrowserChangeMode = 'eff' | 'pct' | 'abs' | 'none'
export type MultiBrowserSort = { key: string; descending: boolean }
type RefMode = MultiBrowserRefMode
type ChangeMode = MultiBrowserChangeMode
type Sort = MultiBrowserSort
const defaultSort: Sort = { key: 'size', descending: true }

type Line =
  | { kind: 'row'; row: MultiCompareRow; depth: number; parent: string; parentPath?: string }
  | { kind: 'status'; key: string; depth: number; parent: string; state: MultiChildState; missing: boolean }

const LOW_POWER_RATIO_METRICS = new Set([
  'vt_rvt_all_pct', 'vt_hvt_all_pct',
  'vt_rvt_pct', 'vt_rvt_llp_pct', 'vt_hvt_pct', 'vt_hvt_llp_pct',
  'drv_sub1x_pct', 'drv_d1_d3_pct', 'drv_D0P5_pct', 'drv_D0P7_pct',
  'drv_D1_pct', 'drv_D2_pct', 'drv_D3_pct',
])
const STD_UTIL_RATIO_METRICS = new Set(['std_util_pct', 'std_self_util_pct', 'fp_comb_util_pct', 'fp_ff_util_pct'])

const ZERO = fraction(0n)
const HUNDRED = fraction(100n)
const EPS_FACTOR = fraction(1n, 100n) // s=0.10% / p=10% = 1.0% of Root
const TEN = fraction(10n)
const HALF = fraction(1n, 2n)

const unitOf = (metric: MetricDef) => metric.unit && metric.unit !== 'GE' ? ` ${metric.unit}` : ''
const metricUnitLabel = (metric: MetricDef) => metric.unit ? ` (${metric.unit})` : ''

function leafLabel(path: string, parentPath: string | undefined, separator: string, full: boolean): string {
  if (full) return path
  if (parentPath && path.length > parentPath.length && path.startsWith(parentPath) && path.startsWith(separator, parentPath.length)) {
    return path.slice(parentPath.length + separator.length)
  }
  return path.includes(separator) ? path.slice(path.lastIndexOf(separator) + separator.length) : path
}

function formatAmountFromFraction(f: Fraction | null, metric: MetricDef): string {
  if (!f) return '—'
  const raw = displayFraction(f)
  if (raw == null) return '—'
  if (metric.ratio) return `${formatPercent(raw)}%`
  if (metric.unit === 'GE') return formatPercent(raw).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')
  return format(raw)
}

function formatPlainNumberFromFraction(f: Fraction | null, metric: MetricDef): string {
  if (!f) return '—'
  const raw = displayFraction(f)
  if (raw == null) return '—'
  if (metric.ratio) return formatPercent(raw)
  if (metric.unit === 'GE') return formatPercent(raw).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')
  return format(raw)
}

function fracToApproxPct(f: Fraction | null): string {
  if (!f) return '—'
  const scaled100 = (absFraction(f).n * 200n + f.d) / (2n * f.d)
  const signStr = f.n < 0n && scaled100 > 0n ? '-' : f.n > 0n && scaled100 > 0n ? '+' : ''
  return `${signStr}${scaled100 / 100n}.${(scaled100 % 100n).toString().padStart(2, '0')}%`
}

function fracToSignedPlainDecimal(f: Fraction | null): string | null {
  if (!f) return null
  const scaled100 = (absFraction(f).n * 200n + f.d) / (2n * f.d)
  const signStr = f.n < 0n && scaled100 > 0n ? '-' : ''
  return `${signStr}${scaled100 / 100n}.${(scaled100 % 100n).toString().padStart(2, '0')}`
}

function formatEpsFraction(f: Fraction, unit: string): string {
  const absF = absFraction(f)
  if (absF.n === 0n) return '—'
  const whole = absF.n / absF.d
  if (whole >= 100n) {
    const rounded = (absF.n * 2n + absF.d) / (2n * absF.d)
    return `${format(rounded.toString())}${unit}`
  }
  const scaled100 = (absF.n * 200n + absF.d) / (2n * absF.d)
  return `${format(`${scaled100 / 100n}.${(scaled100 % 100n).toString().padStart(2, '0')}`)}${unit}`
}

interface CellComparison {
  refIdx: number | null
  value: Fraction | null
  refValue: Fraction | null
  delta: Fraction | null
  pct: Fraction | null
  dampedPct: Fraction | null
  rootSharePct: Fraction | null
  isNoise: boolean
  direction: -1 | 0 | 1
  tone: 'up' | 'down' | 'muted' | ''
  barMagnitude: number
  subText: string
  plainChange: string | null
  isRefSlot: boolean
}

export function MultiVersionBrowser({
  blockName,
  roots,
  designRoots,
  versions,
  baselineIndex,
  warnings,
  childrenOf,
  onRequestChildren,
  flat,
  separator,
  columns,
  onColumns,
  minArea,
  onMinArea,
  gateBases,
  unitSwitch,
  selectedRowId,
  onSelectRow,
  refMode: controlledRefMode,
  onRefModeChange,
  changeMode: controlledChangeMode,
  onChangeModeChange,
  changedOnly: controlledChangedOnly,
  onChangedOnlyChange,
  sort: controlledSort,
  onSortChange,
  onOpenFloorplan,
  onOpenPairwise,
}: {
  blockName: string
  roots: MultiCompareRow[]
  designRoots: MultiCompareRow[]
  versions: VersionColumnMeta[]
  baselineIndex: number
  warnings?: MultiCompareWarnings
  childrenOf: (row: MultiCompareRow) => MultiChildState | undefined
  onRequestChildren: (nodeId: string, offset: number) => void
  flat: boolean
  separator: string
  columns: string[]
  onColumns: (columns: string[]) => void
  minArea: string
  onMinArea: (value: string) => void
  gateBases: GateBasisEntry[] | null
  unitSwitch: ReactNode
  selectedRowId: string
  onSelectRow: (row: MultiCompareRow | null) => void
  refMode?: MultiBrowserRefMode
  onRefModeChange?: (mode: MultiBrowserRefMode) => void
  changeMode?: MultiBrowserChangeMode
  onChangeModeChange?: (mode: MultiBrowserChangeMode) => void
  changedOnly?: boolean
  onChangedOnlyChange?: (val: boolean) => void
  sort?: MultiBrowserSort
  onSortChange?: (next: MultiBrowserSort) => void
  onOpenFloorplan?: (path: string, version: VersionColumnMeta) => void
  onOpenPairwise?: (baselineUploadId: string, currentUploadId: string) => void
}) {
  const { t } = useTranslation()
  const displayMetric = (metric: MetricDef) => gateBases && metric.id.endsWith('_area')
    ? { ...metric, label: metric.label.replace(/area$/i, 'Gate Count'), unit: 'GE' } : metric
  const metrics = useMemo(
    () => columns.map(id => metricDef.get(id)).filter((m): m is MetricDef => !!m).map(displayMetric),
    [columns, gateBases, t],
  )
  const [choosing, setChoosing] = useState(false)
  const [areaDraft, setAreaDraft] = useState(minArea)
  useEffect(() => setAreaDraft(minArea), [minArea])
  const commitArea = () => {
    const next = areaDraft.trim()
    if (next === '' || AREA_THRESHOLD.test(next)) {
      if (next !== minArea) onMinArea(next)
    } else {
      setAreaDraft(minArea)
    }
  }
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [localSort, setLocalSort] = useState<Sort>(defaultSort)
  const [localChangedOnly, setLocalChangedOnly] = useState(false)
  const [localRefMode, setLocalRefMode] = useState<RefMode>('baseline')
  const [localChangeMode, setLocalChangeMode] = useState<ChangeMode>('eff')
  const sort = controlledSort ?? localSort
  const setSort = (next: Sort | ((prev: Sort) => Sort)) => {
    const resolved = typeof next === 'function' ? next(sort) : next
    if (onSortChange) onSortChange(resolved)
    else setLocalSort(resolved)
  }
  const changedOnly = controlledChangedOnly ?? localChangedOnly
  const setChangedOnly = (next: boolean) => {
    if (onChangedOnlyChange) onChangedOnlyChange(next)
    else setLocalChangedOnly(next)
  }
  const refMode = controlledRefMode ?? localRefMode
  const setRefMode = (next: RefMode) => {
    if (onRefModeChange) onRefModeChange(next)
    else setLocalRefMode(next)
  }
  const changeMode = controlledChangeMode ?? localChangeMode
  const setChangeMode = (next: ChangeMode) => {
    if (onChangeModeChange) onChangeModeChange(next)
    else setLocalChangeMode(next)
  }
  const [maximized, setMaximized] = useState(false)
  const body = useRef<HTMLTableSectionElement>(null)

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

  const rootKeys = roots.map(r => r.node_id).join('\n')
  useEffect(() => {
    if (!flat && roots.length === 1 && roots[0].child_count > 0) {
      setExpanded(new Set([roots[0].node_id]))
    } else {
      setExpanded(new Set())
    }
  }, [rootKeys, flat])

  const cellFraction = (row: MultiCompareRow, metricId: string, slotIdx: number): Fraction | null => {
    const raw = row.values[metricId]?.[slotIdx]
    const parsed = parseDecimal(raw)
    if (!parsed) return null
    if (gateBases && metricId.endsWith('_area')) {
      const factor = gateBases[slotIdx]?.factor
      return factor ? multiply(parsed, factor) : null
    }
    return parsed
  }

  // Average root total across available versions for Effective Δ% reference (ε = 1.0% of Root).
  const rootRefs = useMemo(() => {
    const refSource = designRoots.length > 0
      ? designRoots
      : flat
        ? roots.filter(r => r.depth === 0)
        : roots
    const effective = refSource.length > 0 ? refSource : roots.slice(0, 1)
    const meanRoot = (metricId: string): Fraction => {
      let acc = ZERO
      let count = 0n
      for (let slot = 0; slot < versions.length; slot++) {
        let slotSum = ZERO
        let found = false
        for (const r of effective) {
          const f = cellFraction(r, metricId, slot)
          if (f && f.n > 0n) {
            slotSum = add(slotSum, f)
            found = true
          }
        }
        if (found) {
          acc = add(acc, slotSum)
          count += 1n
        }
      }
      return count > 0n ? divide(acc, fraction(count)) : ZERO
    }
    const totalArea = meanRoot('total_area')
    const logicRaw = meanRoot('logic_area')
    const logicArea = logicRaw.n > 0n ? logicRaw : totalArea
    const powerTotal = meanRoot('pwr_all_total_mw')
    const totalCells = meanRoot('total_cells')
    return { logicArea, totalArea, powerTotal, totalCells }
  }, [roots, designRoots, flat, versions.length, gateBases])

  function rootForMetric(metricId: string): Fraction {
    if (metricId === 'logic_area' || metricId === 'comb_area' || metricId === 'seq_area' || metricId === 'fp_comb_area' || metricId === 'fp_ff_area' || metricId === 'cts_area' || metricId === 'others_area') return rootRefs.logicArea
    if (metricId.endsWith('_area')) return rootRefs.totalArea
    if (metricId.startsWith('pwr_')) return rootRefs.powerTotal
    return rootRefs.totalCells
  }

  function evaluateCell(row: MultiCompareRow, metric: MetricDef, slotIdx: number): CellComparison {
    const curVal = cellFraction(row, metric.id, slotIdx)
    const refIdx = refMode === 'baseline'
      ? (slotIdx === baselineIndex ? null : baselineIndex)
      : (slotIdx === 0 ? null : slotIdx - 1)
    const isRefSlot = refIdx === null

    if (isRefSlot) {
      return {
        refIdx: null,
        value: curVal,
        refValue: null,
        delta: null,
        pct: null,
        dampedPct: null,
        rootSharePct: null,
        isNoise: false,
        direction: 0,
        tone: '',
        barMagnitude: 0,
        subText: refMode === 'baseline' ? t('기준') : t('시작'),
        plainChange: null,
        isRefSlot: true,
      }
    }

    const refVal = cellFraction(row, metric.id, refIdx)
    if (!curVal || !refVal) {
      // Newly appeared in this version (absent in reference): show effective change against 0 when non-ratio.
      if (curVal && !refVal && !row.present[refIdx] && row.present[slotIdx] && !metric.ratio && changeMode === 'eff') {
        const rootRef = rootForMetric(metric.id)
        const eps = rootRef.n > 0n ? multiply(rootRef, EPS_FACTOR) : ZERO
        const dampedPct = eps.n > 0n ? multiply(divide(curVal, eps), HUNDRED) : null
        const rootSharePct = rootRef.n > 0n ? multiply(divide(absFraction(curVal), rootRef), HUNDRED) : null
        const belowDamped = dampedPct ? compareFraction(absFraction(dampedPct), TEN) < 0 : false
        const belowShare = rootSharePct ? compareFraction(rootSharePct, HALF) < 0 : true
        const isNoise = belowDamped && belowShare
        const dir: -1 | 0 | 1 = curVal.n > 0n ? 1 : curVal.n < 0n ? -1 : 0
        return {
          refIdx,
          value: curVal,
          refValue: ZERO,
          delta: curVal,
          pct: null,
          dampedPct,
          rootSharePct,
          isNoise,
          direction: dir,
          tone: isNoise ? 'muted' : dir > 0 ? 'up' : dir < 0 ? 'down' : '',
          barMagnitude: 0,
          subText: t('신규'),
          plainChange: fracToSignedPlainDecimal(dampedPct),
          isRefSlot: false,
        }
      }
      return {
        refIdx,
        value: curVal,
        refValue: refVal,
        delta: null,
        pct: null,
        dampedPct: null,
        rootSharePct: null,
        isNoise: false,
        direction: 0,
        tone: '',
        barMagnitude: 0,
        subText: !row.present[slotIdx] ? '' : !row.present[refIdx] ? t('신규') : '—',
        plainChange: null,
        isRefSlot: false,
      }
    }

    const delta = subtract(curVal, refVal)
    const dir: -1 | 0 | 1 = delta.n > 0n ? 1 : delta.n < 0n ? -1 : 0

    if (metric.ratio) {
      const absPp = absFraction(delta)
      const minorShift = delta.n === 0n || compareFraction(absPp, fraction(1n)) < 0
      let tone: CellComparison['tone'] = 'muted'
      let barMagnitude = 0
      if (!minorShift && dir) {
        const inverted = LOW_POWER_RATIO_METRICS.has(metric.id)
        const polarity = inverted ? -dir : dir
        tone = polarity > 0 ? 'up' : 'down'
        if (compareFraction(absPp, fraction(20n)) >= 0) barMagnitude = 100
        else {
          const bps = Number((absPp.n * 10000n) / absPp.d)
          const scaledBar = Math.min(100, (bps / 10000) * 5)
          barMagnitude = scaledBar >= 1 ? scaledBar : 0
        }
      }
      const ppStr = formatPercent(displayFraction(delta))
      const signedPp = dir > 0 && !ppStr.startsWith('+') ? `+${ppStr}` : ppStr
      return {
        refIdx,
        value: curVal,
        refValue: refVal,
        delta,
        pct: null,
        dampedPct: null,
        rootSharePct: null,
        isNoise: minorShift,
        direction: dir,
        tone,
        barMagnitude,
        subText: delta.n === 0n ? '0.00%p' : `${signedPp}%p`,
        plainChange: displayFraction(delta),
        isRefSlot: false,
      }
    }

    const absRef = absFraction(refVal)
    const pct = absRef.n > 0n ? multiply(divide(delta, absRef), HUNDRED) : null
    const rootRef = rootForMetric(metric.id)
    const eps = rootRef.n > 0n ? multiply(rootRef, EPS_FACTOR) : ZERO
    const denom = add(refVal, eps)
    const dampedPct = delta.n === 0n ? ZERO : (denom.n > 0n ? multiply(divide(delta, denom), HUNDRED) : null)
    const rootSharePct = delta.n === 0n ? ZERO : (rootRef.n > 0n ? multiply(divide(absFraction(delta), rootRef), HUNDRED) : null)
    const belowDamped = dampedPct ? compareFraction(absFraction(dampedPct), TEN) < 0 : false
    const belowShare = rootSharePct ? compareFraction(rootSharePct, HALF) < 0 : true
    const isNoise = Boolean(dir && belowDamped && belowShare)
    const tone: CellComparison['tone'] = !dir ? 'muted' : isNoise ? 'muted' : dir > 0 ? 'up' : 'down'

    let barMagnitude = 0
    if (dir && !isNoise && rootSharePct) {
      const absShare = absFraction(rootSharePct)
      if (compareFraction(absShare, fraction(40n)) >= 0) barMagnitude = 100
      else {
        const bps = Number((absShare.n * 10000n) / absShare.d)
        const scaledBar = Math.min(100, (bps / 10000) * 2.5)
        barMagnitude = scaledBar >= 1 ? scaledBar : 0
      }
    }

    let subText = '—'
    let plainChange: string | null = null
    if (changeMode === 'abs') {
      if (delta.n === 0n) {
        subText = '0'
        plainChange = '0'
      } else {
        const amt = formatPlainNumberFromFraction(delta, metric)
        subText = `${dir > 0 ? '+' : ''}${amt}`
        plainChange = displayFraction(delta)
      }
    } else if (changeMode === 'pct') {
      subText = pct ? fracToApproxPct(pct) : '—'
      plainChange = fracToSignedPlainDecimal(pct)
    } else if (changeMode === 'eff') {
      subText = dampedPct ? fracToApproxPct(dampedPct) : '—'
      plainChange = fracToSignedPlainDecimal(dampedPct)
    }

    return {
      refIdx,
      value: curVal,
      refValue: refVal,
      delta,
      pct,
      dampedPct,
      rootSharePct,
      isNoise,
      direction: dir,
      tone,
      barMagnitude,
      subText,
      plainChange,
      isRefSlot: false,
    }
  }

  function rowPresenceKind(row: MultiCompareRow): { kind: 'all' | 'added' | 'removed' | 'partial'; label: string } {
    const count = row.present.filter(Boolean).length
    if (count === versions.length) return { kind: 'all', label: '' }
    const firstTrue = row.present.indexOf(true)
    const lastTrue = row.present.lastIndexOf(true)
    const contiguous = firstTrue >= 0 && row.present.slice(firstTrue, lastTrue + 1).every(Boolean)
    if (contiguous && firstTrue > 0 && lastTrue === versions.length - 1) {
      return { kind: 'added', label: `+ ${versions[firstTrue]?.tag || `V${firstTrue + 1}`}~` }
    }
    if (contiguous && firstTrue === 0 && lastTrue < versions.length - 1) {
      return { kind: 'removed', label: `− ${versions[lastTrue + 1]?.tag || `V${lastTrue + 2}`}~` }
    }
    return { kind: 'partial', label: t('{{count}}/{{versionCount}} 버전', { count, versionCount: versions.length }) }
  }

  function rowMaxSwing(row: MultiCompareRow): { score: Fraction | null; label: string; tone: 'up' | 'down' | 'muted' | '' } {
    const primary = metrics[0]
    if (!primary) return { score: null, label: '—', tone: '' }
    let bestAbs: Fraction | null = null
    let bestSigned: Fraction | null = null
    let bestTone: 'up' | 'down' | 'muted' | '' = ''
    for (let slot = 0; slot < versions.length; slot++) {
      const ev = evaluateCell(row, primary, slot)
      if (ev.isRefSlot || ev.refIdx === null || !row.present[ev.refIdx] || !row.present[slot]) continue
      const candidate = primary.ratio
        ? ev.delta
        : changeMode === 'abs'
          ? ev.delta
          : changeMode === 'pct'
            ? ev.pct
            : ev.dampedPct
      if (!candidate) continue
      const mag = absFraction(candidate)
      if (bestAbs === null || compareFraction(mag, bestAbs) > 0) {
        bestAbs = mag
        bestSigned = candidate
        bestTone = ev.tone
      }
    }
    if (bestSigned === null || bestAbs === null) {
      const presence = rowPresenceKind(row)
      if (presence.kind === 'added') return { score: null, label: t('신규'), tone: 'up' }
      if (presence.kind === 'removed') return { score: null, label: t('삭제'), tone: 'down' }
      return { score: null, label: '—', tone: '' }
    }
    if (bestSigned.n === 0n) return { score: ZERO, label: t('동일'), tone: 'muted' }
    const label = primary.ratio
      ? `${bestSigned.n > 0n ? '+' : ''}${formatPercent(displayFraction(bestSigned))}%p`
      : changeMode === 'abs'
        ? `${bestSigned.n > 0n ? '+' : ''}${formatPlainNumberFromFraction(bestSigned, primary)}`
        : fracToApproxPct(bestSigned)
    return { score: bestAbs, label, tone: bestTone }
  }

  function rowUnchanged(row: MultiCompareRow): boolean {
    if (!row.present.every(Boolean)) return false
    const checkKeys = metrics.length ? metrics.map(m => m.id) : ['total_area', 'pwr_all_total_mw']
    for (const key of checkKeys) {
      let first: Fraction | null | undefined = undefined
      for (let slot = 0; slot < versions.length; slot++) {
        const val = cellFraction(row, key, slot)
        if (first === undefined) first = val
        else if ((first === null) !== (val === null) || (first && val && compareFraction(first, val) !== 0)) {
          return false
        }
      }
    }
    return true
  }

  function rowMaxArea(row: MultiCompareRow): Fraction | null {
    let best: Fraction | null = null
    for (let slot = 0; slot < versions.length; slot++) {
      const val = cellFraction(row, 'total_area', slot)
      if (val && (best === null || compareFraction(val, best) > 0)) best = val
    }
    return best
  }

  function order(rows: MultiCompareRow[]): MultiCompareRow[] {
    const kept = changedOnly ? rows.filter(r => r.child_count > 0 || !rowUnchanged(r)) : rows
    if (sort.key === 'name') {
      return [...kept].sort((a, b) => (sort.descending ? -1 : 1) * a.path.localeCompare(b.path, undefined, { numeric: true }))
    }
    if (sort.key === 'swing') {
      return [...kept].sort((a, b) => {
        const left = rowMaxSwing(a).score
        const right = rowMaxSwing(b).score
        if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1
        return sort.descending ? compareFraction(right, left) : compareFraction(left, right)
      })
    }
    if (sort.key === 'size') {
      return [...kept].sort((a, b) => {
        const left = rowMaxArea(a)
        const right = rowMaxArea(b)
        if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1
        return sort.descending ? compareFraction(right, left) : compareFraction(left, right)
      })
    }
    const [metricId, kind, slotStr] = sort.key.split('.')
    const slotIdx = Number(slotStr)
    const mDef = metrics.find(m => m.id === metricId)
    if (mDef && Number.isInteger(slotIdx) && slotIdx >= 0 && slotIdx < versions.length) {
      return [...kept].sort((a, b) => {
        const pick = (row: MultiCompareRow): Fraction | null => {
          if (kind === 'val') return cellFraction(row, mDef.id, slotIdx)
          const ev = evaluateCell(row, mDef, slotIdx)
          if (mDef.ratio) return ev.delta
          return changeMode === 'abs' ? ev.delta : changeMode === 'pct' ? ev.pct : ev.dampedPct
        }
        const left = pick(a)
        const right = pick(b)
        if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1
        return sort.descending ? compareFraction(right, left) : compareFraction(left, right)
      })
    }
    return kept
  }

  const lines = useMemo<Line[]>(() => {
    const result: Line[] = []
    const walk = (rows: MultiCompareRow[], depth: number, parent: string, parentPath?: string) => {
      for (const row of order(rows)) {
        result.push({ kind: 'row', row, depth, parent, parentPath })
        if (!expanded.has(row.node_id)) continue
        const state = childrenOf(row)
        if (state) walk(state.rows, depth + 1, row.node_id, row.path)
        if (!state || state.loading || state.error || state.rows.length < state.total || state.hidden) {
          result.push({
            kind: 'status',
            key: `status:${row.node_id}`,
            depth: depth + 1,
            parent: row.node_id,
            state: state || { rows: [], total: row.child_count, hidden: row.hidden_child_count || 0, loading: true, error: '' },
            missing: !state,
          })
        }
      }
    }
    walk(roots, 0, '')
    return result
  }, [roots, expanded, childrenOf, sort, changedOnly, metrics, refMode, changeMode, baselineIndex, gateBases])

  const rowLines = useMemo(
    () => lines.filter((line): line is Extract<Line, { kind: 'row' }> => line.kind === 'row'),
    [lines],
  )

  const missingParents = lines.filter(line => line.kind === 'status' && line.missing).map(line => line.parent).join('\n')
  useEffect(() => {
    if (missingParents) {
      for (const nodeId of missingParents.split('\n')) onRequestChildren(nodeId, 0)
    }
  }, [missingParents])

  const selectedLine = rowLines.find(line => line.row.node_id === selectedRowId)

  function toggle(row: MultiCompareRow, open = !expanded.has(row.node_id)) {
    if (!row.child_count || open === expanded.has(row.node_id)) return
    const next = new Set(expanded)
    if (open) next.add(row.node_id)
    else next.delete(row.node_id)
    setExpanded(next)
  }

  function focusRow(row: MultiCompareRow) {
    onSelectRow(row)
    window.requestAnimationFrame(() => body.current?.querySelector<HTMLElement>(`tr[data-key="${CSS.escape(row.node_id)}"]`)?.focus())
  }

  function onKey(event: KeyboardEvent<HTMLTableSectionElement>) {
    const index = rowLines.findIndex(line => line.row.node_id === selectedRowId)
    const line = rowLines[index]
    const moves: Record<string, () => void> = {
      ArrowDown: () => rowLines[index + 1] && focusRow(rowLines[index + 1].row),
      ArrowUp: () => index > 0 && focusRow(rowLines[index - 1].row),
      Home: () => rowLines[0] && focusRow(rowLines[0].row),
      End: () => rowLines.length && focusRow(rowLines[rowLines.length - 1].row),
      ArrowRight: () => {
        if (!line?.row.child_count) return
        if (!expanded.has(line.row.node_id)) toggle(line.row, true)
        else if (rowLines[index + 1]?.parent === line.row.node_id) focusRow(rowLines[index + 1].row)
      },
      ArrowLeft: () => {
        if (!line) return
        if (expanded.has(line.row.node_id)) toggle(line.row, false)
        else if (line.parent) {
          const parentLine = rowLines.find(item => item.row.node_id === line.parent)
          if (parentLine) focusRow(parentLine.row)
        }
      },
      Enter: () => line && toggle(line.row),
    }
    if (moves[event.key]) {
      event.preventDefault()
      moves[event.key]()
    }
  }

  function sortBy(key: string) {
    setSort(prev => prev.key === key ? { key, descending: !prev.descending } : { key, descending: key !== 'name' })
  }
  const sortMark = (key: string) => sort.key === key ? (sort.descending ? <ArrowDown size={11} aria-hidden="true" /> : <ArrowUp size={11} aria-hidden="true" />) : null
  const ariaSort = (key: string) => sort.key === key ? (sort.descending ? 'descending' : 'ascending') : 'none'

  const liveEps = useMemo<LiveEpsItem[]>(() => {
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

  const toggleColumn = (id: string) => onColumns(
    columns.includes(id)
      ? (columns.length > 1 ? columns.filter(item => item !== id) : columns)
      : METRIC_CATALOG.map(m => m.id).filter(item => item === id || columns.includes(item)),
  )

  const versionTagsKey = versions.map(v => v.tag).join('\0')
  const slotWidths = useMemo(() => {
    const widths = new Map<string, number>()
    for (const metric of metrics) {
      for (let slot = 0; slot < versions.length; slot++) {
        const tagW = headWidth(`${versions[slot]?.tag || ''}${slot === baselineIndex ? '★' : ''}`) + 28
        let longest = Math.max(84, tagW)
        for (const line of rowLines) {
          const valStr = formatPlainNumberFromFraction(cellFraction(line.row, metric.id, slot), metric)
          const w = valueWidth(valStr) + 18
          if (w > longest) longest = w
        }
        widths.set(`${metric.id}.${slot}`, Math.min(156, Math.max(88, longest)))
      }
    }
    return widths
  }, [metrics, versions.length, versionTagsKey, baselineIndex, rowLines, gateBases])

  const swingColWidth = 96
  const totalCols = 1 + metrics.length * versions.length + 1
  const minWidth = INSTANCE_MIN
    + metrics.reduce((sum, m) => sum + versions.reduce((acc, _, idx) => acc + (slotWidths.get(`${m.id}.${idx}`) || 96), 0), 0)
    + swingColWidth

  const exportColKind = (metric: MetricDef, isChange: boolean): ExportColumn['kind'] => {
    if (metric.ratio || (isChange && (changeMode === 'eff' || changeMode === 'pct'))) return 'percent'
    if (metric.id.endsWith('_cells')) return 'integer'
    return 'number'
  }

  const exportMetaRows = (): [string, string][] => {
    const meta: [string, string][] = [
      ['Block', blockName],
      [t('비교 버전 수'), t('{{count}}개', { count: versions.length })],
      [t('기준 버전'), `${versions[baselineIndex]?.tag || 'V1'} · ${versions[baselineIndex]?.fullLabel || '—'}`],
      [t('비교 기준'), refMode === 'baseline' ? t('기준 버전 대비') : t('직전 버전 대비 (단계별)')],
      [t('변화 표시'), changeMode === 'eff' ? 'Effective Δ%' : changeMode === 'pct' ? t('단순 Δ%') : changeMode === 'abs' ? t('변화 Δ') : t('값만')],
      [t('단위'), gateBases ? 'Gate Count (GE)' : 'Area'],
      [t('Area 임계값'), minArea ? `≥ ${minArea}` : t('전체')],
      [t('표시 행 수'), t('{{count}}행', { count: rowLines.length.toLocaleString() })],
      [t('내보낸 시각'), new Date().toLocaleString(i18n.language)],
    ]
    versions.forEach((v, idx) => {
      meta.push([`${v.tag}${idx === baselineIndex ? ` ${t('(기준)')}` : ''}`, `${v.fullLabel} · ${v.cornerLabel}`])
    })
    return meta
  }

  const buildCopyTable = (): ExportTable => {
    const includeChange = changeMode !== 'none'
    const changeLabel = changeMode === 'abs' ? 'Δ' : changeMode === 'pct' ? t('단순 Δ%') : 'Eff. Δ%'
    const cols: ExportColumn[] = [
      { header: 'Instance', kind: 'text' },
      ...metrics.flatMap(m => versions.flatMap((v, idx) => {
        const valCol: ExportColumn = { header: `${m.label}${metricUnitLabel(m)} · ${v.tag} (${v.shortLabel})`, kind: exportColKind(m, false) }
        const isRef = (refMode === 'baseline' && idx === baselineIndex) || (refMode === 'step' && idx === 0)
        if (!includeChange || isRef) return [valCol]
        return [valCol, { header: `${m.label} · ${v.tag} ${m.ratio ? 'Δ%p' : changeLabel}`, kind: exportColKind(m, true) }]
      })),
      { header: t('변동 요약'), kind: 'text' },
    ]
    const rowsData: ExportCell[][] = rowLines.map(line => {
      const { row } = line
      const indent = flat ? '' : '  '.repeat(line.depth)
      const name = `${indent}${leafLabel(row.path, line.parentPath, separator, flat)}`
      const presence = rowPresenceKind(row)
      const swing = rowMaxSwing(row)
      const summary = presence.label ? `${presence.label}${swing.label !== '—' ? ` · ${swing.label}` : ''}` : swing.label
      return [
        textCell(name),
        ...metrics.flatMap(m => versions.flatMap((_, idx) => {
          const ev = evaluateCell(row, m, idx)
          const valRaw = displayFraction(ev.value)
          const valCell = ev.value ? numericCell(formatPlainNumberFromFraction(ev.value, m), valRaw) : textCell('')
          const isRef = (refMode === 'baseline' && idx === baselineIndex) || (refMode === 'step' && idx === 0)
          if (!includeChange || isRef) return [valCell]
          const tone: ExportCellTone | undefined = ev.tone || undefined
          const chgCell = ev.plainChange ? numericCell(ev.subText, ev.plainChange, tone) : textCell(ev.subText === '—' ? '' : ev.subText, tone)
          return [valCell, chgCell]
        })),
        textCell(summary, swing.tone || undefined),
      ]
    })
    return {
      sheetName: t('다중버전비교'),
      filenameBase: `multi_${blockName}_${versions.length}v${gateBases ? '_GE' : ''}`,
      columns: cols,
      rows: rowsData,
      metaRows: exportMetaRows(),
    }
  }

  const buildExportTable = (): ExportTable => {
    const base = buildCopyTable()
    if (flat) return base
    return {
      ...base,
      columns: [
        { header: 'Depth', kind: 'integer' },
        base.columns[0],
        { header: t('전체 경로'), kind: 'text' },
        ...base.columns.slice(1),
      ],
      rows: base.rows.map((cells, idx) => [
        integerCell(rowLines[idx].depth),
        cells[0],
        textCell(rowLines[idx].row.path),
        ...cells.slice(1),
      ]),
    }
  }

  const changedCount = useMemo(
    () => rowLines.filter(line => !rowUnchanged(line.row)).length,
    [rowLines, metrics, versions.length, gateBases],
  )

  return (
    <div
      className={`hierarchy-browser multi-hierarchy-browser${maximized ? ' maximized' : ''}`}
      role={maximized ? 'dialog' : undefined}
      aria-modal={maximized || undefined}
      aria-label={maximized ? t('여러 버전 Hierarchy 크게 보기') : undefined}
    >
      <div className="browser-toolbar" role="toolbar" aria-label={t('여러 버전 비교 도구')}>
        {maximized && unitSwitch}
        <div className="view-switch" role="group" aria-label={t('비교 기준')}>
          {([
            ['baseline', t('기준({{tag}}) 대비', { tag: versions[baselineIndex]?.tag || 'V1' })],
            ['step', t('직전 버전 대비')],
          ] as const).map(([val, lbl]) => (
            <button key={val} type="button" aria-pressed={refMode === val} onClick={() => setRefMode(val)}>
              {lbl}
            </button>
          ))}
        </div>
        <div className="toolbar-change-group">
          <div className="view-switch" role="group" aria-label={t('변화 표시')}>
            {([
              ['eff', 'Effective Δ%'],
              ['pct', t('단순 Δ%')],
              ['abs', t('변화 Δ')],
              ['none', t('값만')],
            ] as const).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                aria-pressed={changeMode === val}
                onClick={() => setChangeMode(val)}
                title={
                  val === 'eff' ? t('미소 분모 노이즈를 완충한 Effective Δ% 표시')
                    : val === 'pct' ? t('원시 단순 상대 변화율 (C−B)/B 표시')
                      : val === 'abs' ? t('절대 변화량(Δ) 표시 (비율은 Δ%p)')
                        : t('버전별 수치 값만 간결하게 표시')
                }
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
          onClick={() => setChoosing(v => !v)}
        >
          <Columns3 size={13} /><StableLabel reserve={t('열 선택 · {{maxColumns}}', { maxColumns: MAX_COLUMNS })}>{t('열 선택 · {{maxColumns}}', { maxColumns: metrics.length })}</StableLabel>
        </Button>
        <label className="browser-threshold" title={t('선택된 버전 중 최댓값 total area가 이 값보다 작은 하위 instance를 숨깁니다. 루트는 항상 표시합니다.')}>
          <StableLabel align="end" reserve={t('원본 Area ≥')}>{gateBases ? t('원본 Area') : 'Area'} ≥</StableLabel>
          <input
            type="text"
            inputMode="decimal"
            value={areaDraft}
            placeholder={t('전체')}
            onChange={e => setAreaDraft(e.target.value)}
            onBlur={commitArea}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); commitArea() }
              if (e.key === 'Escape') setAreaDraft(minArea)
            }}
            aria-invalid={areaDraft.trim() !== '' && !AREA_THRESHOLD.test(areaDraft.trim())}
          />
        </label>
        <label className="browser-check">
          <input type="checkbox" checked={changedOnly} onChange={e => setChangedOnly(e.target.checked)} />
          <StableLabel align="start" reserve={t('변화·출입만 (9,999)')}>{t('변화·출입만 ({{changedCount}})', { changedCount: changedCount.toLocaleString() })}</StableLabel>
        </label>
        <Button variant="outline" size="xs" aria-pressed={maximized} onClick={() => setMaximized(v => !v)}>
          {maximized ? <><Minimize2 size={13} />{t('원래 크기')}</> : <><Maximize2 size={13} />{t('크게 보기')}</>}
        </Button>
        <Button variant="outline" size="xs" onClick={() => setExpanded(new Set())} disabled={flat || !expanded.size}>
          <ChevronsDownUp size={14} />{t('모두 접기')}
        </Button>
        <TableExportActions
          rowCount={rowLines.length}
          buildCopyTable={buildCopyTable}
          buildExportTable={buildExportTable}
          ariaLabel={t('여러 버전 비교 표 복사 및 내보내기')}
        />
        <Button variant="ghost" size="xs" disabled={sort.key === 'size'} onClick={() => setSort(defaultSort)} title={t('{{gateBases}} 큰 순으로 되돌리기', { gateBases: gateBases ? 'Gate Count' : 'Area' })}>
          {t('정렬 초기화')}
        </Button>
        {gateBases && (
          <span className={`gate-count-basis${gateBases.some(b => !b.factor) ? ' is-missing' : ''}`} role="status" title={versions.map((v, i) => `${v.tag} · ${gateBases[i]?.note || t('기준 미등록')}`).join('\n')}>
            {gateBases.some(b => !b.factor)
              ? t('일부 버전은 Area 단위 또는 공정 NAND2_D1 기준이 없어 환산할 수 없습니다')
              : t('Gate Count 환산 · {{note}}', { note: gateBases[baselineIndex]?.note || gateBases[0]?.note || t('기준 미등록') })}
          </span>
        )}
        <small>{t('행을 클릭하면 상단 추이 차트가 해당 instance로 전환됩니다')}</small>
      </div>

      {choosing && (
        <div className="column-chooser" role="group" aria-label={t('표시할 지표')}>
          <div className="chooser-header">
            <div className="chooser-title">
              <strong>{t('표시할 지표')}</strong>
              <span className="chooser-count">{t('{{metricCount}} / {{count}}개 선택', { metricCount: metrics.length, count: MAX_COLUMNS })}</span>
              <small>{t('버전이 많을 때는 1~3개 핵심 지표를 권장합니다 · 비율(%)은 Δ%p로 비교합니다')}</small>
            </div>
            <div className="chooser-actions">
              <Button variant="ghost" size="xs" onClick={() => onColumns(DEFAULT_COLUMNS)}>
                {t('기본값 ({{gateBases}} · Power)', { gateBases: gateBases ? 'Logic Gate Count' : 'Logic area' })}
              </Button>
              <Button variant="ghost" size="xs" onClick={() => onMinArea(DEFAULT_MIN_AREA)}>
                {t('Area 임계값 기본 {{defaultMinArea}}', { defaultMinArea: DEFAULT_MIN_AREA })}
              </Button>
              <Button variant="outline" size="xs" onClick={() => setChoosing(false)}>
                <X size={13} />{t('닫기')}
              </Button>
            </div>
          </div>
          <div className="chooser-groups">
            {METRIC_GROUPS.map(group => {
              const groupItems = METRIC_CATALOG.filter(m => m.group === group)
              const twoCols = groupItems.length > 10
              return (
                <fieldset key={group} className={twoCols ? 'is-two-col' : undefined}>
                  <legend>{group}</legend>
                  <div className="chooser-group-items">
                    {groupItems.map(metric => {
                      const checked = columns.includes(metric.id)
                      return (
                        <label key={metric.id} className={checked ? 'is-checked' : undefined}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={(!checked && columns.length >= MAX_COLUMNS) || (checked && columns.length <= 1)}
                            onChange={() => toggleColumn(metric.id)}
                          />
                          <span>{displayMetric(metric).label}{metric.ratio ? ' %' : metric.unit ? ` (${metric.unit})` : ''}</span>
                        </label>
                      )
                    })}
                  </div>
                </fieldset>
              )
            })}
          </div>
        </div>
      )}

      <div className="browser-scroll">
        <table
          role={flat ? 'grid' : 'treegrid'}
          aria-label={t('여러 버전 Instance hierarchy 비교')}
          className={`multi-compare-table${changeMode === 'none' ? ' is-compact-values' : ''}`}
          style={{ minWidth }}
        >
          <colgroup>
            <col className="col-instance" />
            {metrics.flatMap(m => versions.map((_, idx) => (
              <col key={`${m.id}.${idx}`} style={{ width: slotWidths.get(`${m.id}.${idx}`) || 96 }} />
            )))}
            <col style={{ width: swingColWidth }} />
          </colgroup>
          <thead>
            <tr>
              <th rowSpan={2} className="instance-head" aria-sort={ariaSort('name')}>
                <button type="button" onClick={() => sortBy('name')}>Instance {sortMark('name')}</button>
              </th>
              {metrics.map(metric => (
                <th key={metric.id} colSpan={versions.length} className="group-head">
                  {metric.label}{unitOf(metric)}
                </th>
              ))}
              <th rowSpan={2} className="state-head numeric" aria-sort={ariaSort('swing')} title={t('첫 번째 선택 지표 기준 최대 변동폭 순 정렬')}>
                <button type="button" onClick={() => sortBy('swing')}>{t('변동 요약')} {sortMark('swing')}</button>
              </th>
            </tr>
            <tr>
              {metrics.flatMap(metric => versions.map((ver, idx) => {
                const sortKey = `${metric.id}.val.${idx}`
                const isBase = idx === baselineIndex
                return (
                  <th
                    key={`${metric.id}.${idx}`}
                    className={`numeric multi-ver-head${idx === 0 ? ' group-start' : ''}${isBase ? ' is-baseline-col' : ''}`}
                    aria-sort={ariaSort(sortKey)}
                    title={`${metric.label} · ${ver.tag}${isBase ? ` ${t('(기준)')}` : ''}\n${ver.fullLabel}\nCorner: ${ver.cornerLabel}`}
                  >
                    <button type="button" onClick={() => sortBy(sortKey)}>
                      <span className="multi-ver-head-inner">
                        <span className="multi-ver-head-tag">
                          <i style={{ background: ver.color }} aria-hidden="true" />
                          <span className="multi-ver-head-tag-text">{ver.tag}{isBase ? '★' : ''}</span>
                        </span>
                        <span className="multi-ver-head-sub">{ver.shortLabel}</span>
                      </span>
                      {sortMark(sortKey)}
                    </button>
                  </th>
                )
              }))}
            </tr>
          </thead>
          <tbody ref={body} onKeyDown={onKey}>
            {lines.map(line => {
              const guides = Array.from({ length: Math.min(line.depth, 24) }, (_, idx) => (
                <span key={idx} className="tree-guide" aria-hidden="true" />
              ))
              if (line.kind === 'status') {
                const { state } = line
                const hidden = state.hidden
                  ? <span className="hidden-note">{t('Area {{minArea}}인 하위 {{count}}개 숨김', { minArea: minArea ? `< ${minArea}` : t('임계값 미만'), count: state.hidden.toLocaleString() })}</span>
                  : null
                const message = state.loading
                  ? <span role="status"><LoaderCircle size={13} className="spin" />{t('하위 instance 조회 중…')}</span>
                  : state.error
                    ? <span className="browser-error" role="alert">{state.error} <Button variant="ghost" size="xs" onClick={() => onRequestChildren(line.parent, state.rows.length)}>{t('다시 조회')}</Button></span>
                    : state.rows.length < state.total
                      ? <Button variant="ghost" size="xs" onClick={() => onRequestChildren(line.parent, state.rows.length)}>{t('{{count}}개 더 보기', { count: (state.total - state.rows.length).toLocaleString() })}</Button>
                      : null
                return (
                  <tr key={line.key} className="browser-status">
                    <td colSpan={totalCols}>
                      <span className="tree-cell">{guides}<span className="tree-spacer" />{message}{hidden}</span>
                    </td>
                  </tr>
                )
              }
              const { row } = line
              const open = expanded.has(row.node_id)
              const name = leafLabel(row.path, line.parentPath, separator, flat)
              const presence = rowPresenceKind(row)
              const swing = rowMaxSwing(row)
              const isSelected = selectedRowId === row.node_id
              const toggleButton = row.child_count > 0
                ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    className="tree-toggle"
                    aria-label={`${name} ${open ? t('접기') : t('펼치기')}`}
                    onClick={e => { e.stopPropagation(); toggle(row) }}
                  >
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </button>
                )
                : <span className="tree-spacer" />
              const count = row.child_count > 0 && (
                <span className="child-count" title={row.hidden_child_count ? t('표시 {{childCount}} · 임계값 미만 {{hiddenChildren}} 숨김', { childCount: row.child_count.toLocaleString(), hiddenChildren: row.hidden_child_count.toLocaleString() }) : undefined}>
                  {row.child_count.toLocaleString()}
                </span>
              )
              return (
                <tr
                  key={row.node_id}
                  data-key={row.node_id}
                  tabIndex={isSelected || (!selectedRowId && line === lines[0]) ? 0 : -1}
                  aria-level={line.depth + 1}
                  aria-expanded={row.child_count ? open : undefined}
                  aria-selected={isSelected}
                  className={isSelected ? 'selected' : undefined}
                  onClick={() => onSelectRow(row)}
                  onDoubleClick={() => toggle(row)}
                  onFocus={() => onSelectRow(row)}
                >
                  <td className="instance" title={row.path}>
                    <span className="tree-cell">
                      {guides}
                      {toggleButton}
                      <span className="instance-name">{name}</span>
                      {presence.label && (
                        <span className={`multi-presence-tag kind-${presence.kind}`}>{presence.label}</span>
                      )}
                      {count}
                    </span>
                  </td>
                  {metrics.flatMap(metric => versions.map((ver, idx) => {
                    const ev = evaluateCell(row, metric, idx)
                    const isBase = idx === baselineIndex
                    const absent = !row.present[idx]
                    const areaOnlyPower = metric.id.startsWith('pwr_') && ver.meta?.has_power === false
                    const noFp = STD_UTIL_RATIO_METRICS.has(metric.id) && !ver.meta?.floorplan_source
                    const contextualRatio = metric.ratio && (
                      (STD_UTIL_RATIO_METRICS.has(metric.id) && warnings?.floorplan_source_differs)
                      || (!STD_UTIL_RATIO_METRICS.has(metric.id) && warnings?.library_or_classification_differs)
                    )
                    const valLabel = absent
                      ? '—'
                      : areaOnlyPower
                        ? t('Area전용')
                        : noFp
                          ? t('미연동')
                          : formatPlainNumberFromFraction(ev.value, metric)
                    const tooltipParts = [`${ver.tag}${isBase ? ` ${t('(기준)')}` : ''} · ${ver.fullLabel}`]
                    if (absent) tooltipParts.push(t('이 버전에 instance 없음'))
                    else if (areaOnlyPower) tooltipParts.push(t('Area 전용 실행 (Power 미포함)'))
                    else if (noFp) tooltipParts.push(t('연동된 Floorplan 없음'))
                    else {
                      tooltipParts.push(`${metric.label}: ${formatAmountFromFraction(ev.value, metric)}`)
                      if (!ev.isRefSlot && ev.refIdx !== null && ev.delta) {
                        const refVer = versions[ev.refIdx]
                        if (metric.ratio) {
                          tooltipParts.push(t('{{tag}} 대비 {{subText}}', { tag: refVer.tag, subText: ev.subText }))
                        } else {
                          const dAmt = formatPlainNumberFromFraction(ev.delta, metric)
                          tooltipParts.push(t('{{tag}} 대비 Δ {{direction}}{{dAmt}}{{metric}}', { tag: refVer.tag, direction: ev.direction > 0 ? '+' : '', dAmt, metric: unitOf(metric) }))
                          if (ev.pct) tooltipParts.push(t('단순 Δ% {{pct}}', { pct: fracToApproxPct(ev.pct) }))
                          if (ev.dampedPct) tooltipParts.push(t('Effective Δ% {{dampedPct}} · 루트 비중 {{rootSharePct}}', { dampedPct: fracToApproxPct(ev.dampedPct), rootSharePct: fracToApproxPct(ev.rootSharePct).replace(/^\+/, '') }))
                        }
                      }
                    }
                    const toneCls = changeMode !== 'none' && !ev.isRefSlot && ev.tone
                      ? (ev.tone === 'muted' ? ' noise-muted' : ` ${ev.tone}`)
                      : ''
                    const showBar = changeMode !== 'none' && !ev.isRefSlot && ev.barMagnitude > 0
                    return (
                      <td
                        key={`${metric.id}.${idx}`}
                        className={`numeric multi-cell${idx === 0 ? ' group-start' : ''}${isBase ? ' is-baseline-col' : ''}${absent || areaOnlyPower || noFp ? ' is-absent' : ''}${contextualRatio ? ' ratio-contextual' : ''}${showBar ? ' change-bar' : ''}`}
                        style={showBar ? { '--magnitude': ev.barMagnitude / 100 } as CSSProperties : undefined}
                        title={tooltipParts.join('\n')}
                      >
                        <div className="multi-cell-stack">
                          <span className="multi-cell-val">{valLabel}</span>
                          {changeMode !== 'none' && (
                            <span className={`multi-cell-sub${ev.isRefSlot ? ' is-ref' : toneCls}`}>
                              {absent || areaOnlyPower || noFp ? '—' : ev.subText}
                            </span>
                          )}
                        </div>
                      </td>
                    )
                  }))}
                  <td className={`numeric multi-swing-cell${swing.tone === 'muted' ? ' noise-muted' : swing.tone ? ` ${swing.tone}` : ''}`}>
                    {swing.label}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {!flat && <p className="browser-keys">{t('↑↓ 이동 · → 펼치기 · ← 접기 · 행 클릭 시 상단 추이 차트 동기화')}</p>}

      {selectedLine && (
        <dl className="browser-detail multi-browser-detail" aria-live="polite">
          <div className="multi-detail-path-row">
            <dt>{t('선택 Instance')}</dt>
            <dd>
              <span>{selectedLine.row.path}</span>
              <span className="multi-detail-actions">
                {onOpenFloorplan && (() => {
                  const latestSlot = [...versions].reverse().find(v => selectedLine.row.present[v.slotIndex])
                  if (!latestSlot) return null
                  return (
                    <Button variant="outline" size="xs" onClick={() => onOpenFloorplan(selectedLine.row.path, latestSlot)}>
                      {t('Floorplan ({{tag}})에서 보기 →', { tag: latestSlot.tag })}
                    </Button>
                  )
                })()}
                {onOpenPairwise && versions.length >= 2 && (() => {
                  const targetIdx = baselineIndex === versions.length - 1 ? 0 : versions.length - 1
                  const baseVer = versions[baselineIndex]
                  const curVer = versions[targetIdx]
                  if (!baseVer || !curVer || baseVer.upload.id === curVer.upload.id) return null
                  return (
                    <Button variant="outline" size="xs" onClick={() => onOpenPairwise(baseVer.upload.id, curVer.upload.id)}>
                      <GitCompareArrows size={13} />{t('{{tag}} ↔ {{tag2}} 1:1 비교·AI 분석', { tag: baseVer.tag, tag2: curVer.tag })}
                    </Button>
                  )
                })()}
              </span>
            </dd>
          </div>
          {metrics.map(metric => (
            <div key={metric.id} className="multi-detail-series-row">
              <dt>{metric.label}{unitOf(metric)}</dt>
              <dd className="multi-detail-series">
                {versions.map((ver, idx) => {
                  const ev = evaluateCell(selectedLine.row, metric, idx)
                  const valText = selectedLine.row.present[idx] ? formatPlainNumberFromFraction(ev.value, metric) : t('없음')
                  return (
                    <span
                      key={ver.upload.id}
                      className={`multi-detail-chip${idx === baselineIndex ? ' is-base' : ''}`}
                      title={ver.fullLabel}
                    >
                      <i style={{ background: ver.color }} aria-hidden="true" />
                      <strong>{ver.tag}</strong>
                      <span>{valText}</span>
                      {!ev.isRefSlot && ev.subText && ev.subText !== '—' && (
                        <em className={ev.tone === 'muted' ? 'noise-muted' : ev.tone}>{ev.subText}</em>
                      )}
                    </span>
                  )
                })}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}
