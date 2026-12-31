import { Fragment, useMemo, useState } from 'react'
import { LoaderCircle, X } from 'lucide-react'
import { format, formatPercent } from '../api'
import { add, display as displayFraction, divide, fraction, multiply, parseDecimal, subtract, type Fraction } from '../fraction'
import type { MultiCompareRow, VersionColumnMeta } from './multiCompareApi'
import type { GateBasisEntry } from './MultiVersionTrendChart'
import type { StackPresetDef, StackScaleMode, StackSegmentDef } from './stackPresets'
import { useTranslation } from 'react-i18next'

const ZERO = fraction(0n)
const HUNDRED = fraction(100n)
const OTHER_SEGMENT_ID = '__other__'
const OTHER_SEGMENT_COLOR = '#cbd5e1'
const LOW_POWER_RATIO_IDS = new Set([
  'vt_rvt_all_pct', 'vt_hvt_all_pct',
  'vt_rvt_pct', 'vt_rvt_llp_pct', 'vt_hvt_pct', 'vt_hvt_llp_pct',
  'comb_vt_rvt_all_pct', 'comb_vt_hvt_all_pct',
  'seq_vt_rvt_all_pct', 'seq_vt_hvt_all_pct',
  'drv_sub1x_pct', 'drv_d1_d3_pct',
])

type ScaleMode = StackScaleMode

interface ParsedSegmentValue {
  segId: string
  exact: Fraction | null
  approx: number | null
}

interface BarSlotData {
  idx: number
  ver: VersionColumnMeta
  hasData: boolean
  values: Map<string, ParsedSegmentValue>
  enabledSumExact: Fraction | null
  enabledSumApprox: number
  residualExact: Fraction | null
  residualApprox: number
}

interface LayoutSegment {
  segId: string
  label: string
  color: string
  rawExact: Fraction | null
  rawApprox: number
  displayVal: number
  y0: number
  y1: number
  isOther?: boolean
  alwaysShowValue?: boolean
}

function formatCalloutPct(val: number): string {
  if (!Number.isFinite(val)) return '—'
  if (val === 0) return '0.0%'
  if (val > 0 && val < 0.1) return `${val.toFixed(2)}%`
  return `${val.toFixed(1)}%`
}

function parseSlotValue(
  raw: unknown,
  areaMetric: boolean,
  basis: GateBasisEntry | null,
): { exact: Fraction; approx: number } | null {
  const parsed = parseDecimal(raw)
  if (!parsed) return null
  const converted = areaMetric && basis
    ? (basis.factor ? multiply(parsed, basis.factor) : null)
    : parsed
  if (!converted) return null
  const str = displayFraction(converted)
  if (str == null) return null
  const approx = Number(str)
  if (!Number.isFinite(approx)) return null
  return { exact: converted, approx }
}

function compactNumber(val: number, isRatio: boolean): string {
  if (!Number.isFinite(val)) return '—'
  if (isRatio) return `${val.toFixed(1)}%`
  const abs = Math.abs(val)
  if (abs >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(2)}G`
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`
  if (abs >= 10_000) return `${(val / 1_000).toFixed(1)}K`
  if (abs >= 100) return val.toFixed(0)
  if (abs >= 1) return val.toFixed(2)
  if (abs === 0) return '0'
  return val.toPrecision(2)
}

function formatAmount(f: Fraction | null, unit: string, isRatio: boolean): string {
  if (!f) return '—'
  const str = displayFraction(f)
  if (str == null) return '—'
  if (isRatio) return `${formatPercent(str)}%`
  if (unit === 'GE') return `${formatPercent(str).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')} GE`
  return unit ? `${format(str)} ${unit}` : format(str)
}

function formatDelta(
  cur: Fraction | null,
  ref: Fraction | null,
  isRatio: boolean,
): { text: string; dir: -1 | 0 | 1 } {
  if (!cur || !ref) return { text: '—', dir: 0 }
  const delta = subtract(cur, ref)
  const dir: -1 | 0 | 1 = delta.n > 0n ? 1 : delta.n < 0n ? -1 : 0
  if (isRatio) {
    const formatted = formatPercent(displayFraction(delta))
    return { text: `${dir > 0 && !formatted.startsWith('+') ? '+' : ''}${formatted}%p`, dir }
  }
  if (ref.n === 0n) return { text: '—', dir }
  const pct = multiply(divide(delta, ref.n < 0n ? fraction(-ref.n, ref.d) : ref), HUNDRED)
  const formatted = formatPercent(displayFraction(pct))
  return { text: `${dir > 0 && !formatted.startsWith('+') ? '+' : ''}${formatted}%`, dir }
}

function niceCeiling(maxVal: number): number {
  if (!Number.isFinite(maxVal) || maxVal <= 0) return 1
  const raw = maxVal * 1.14
  const exp = Math.floor(Math.log10(raw))
  const pow = 10 ** exp
  const norm = raw / pow
  const step = norm <= 1.2 ? 1.2 : norm <= 1.5 ? 1.5 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 3 ? 3 : norm <= 4 ? 4 : norm <= 5 ? 5 : norm <= 6 ? 6 : norm <= 8 ? 8 : 10
  return step * pow
}

export interface MetricStackedBarCardProps {
  row: MultiCompareRow
  preset: StackPresetDef
  versions: VersionColumnMeta[]
  baselineIndex: number
  gateBases: GateBasisEntry[] | null
  loadingExtra?: boolean
  onRemove?: () => void
  scaleMode?: ScaleMode
  onScaleModeChange?: (mode: ScaleMode) => void
  disabledIds?: string[]
  onDisabledIdsChange?: (ids: string[]) => void
}

export function MetricStackedBarCard({
  row,
  preset,
  versions,
  baselineIndex,
  gateBases,
  loadingExtra,
  onRemove,
  scaleMode: controlledScaleMode,
  onScaleModeChange,
  disabledIds: controlledDisabledIds,
  onDisabledIdsChange,
}: MetricStackedBarCardProps) {
  const { t } = useTranslation()
  // For ratio presets: 'primary' = 0~100% fixed scale, 'secondary' = auto-fit scale.
  // For amount presets: 'primary' = absolute stacked sum, 'secondary' = 100% normalized share.
  const [localScaleMode, setLocalScaleMode] = useState<ScaleMode>('primary')
  const [localDisabledIds, setLocalDisabledIds] = useState<string[]>([])
  const scaleMode = controlledScaleMode ?? localScaleMode
  const setScaleMode = (next: ScaleMode) => {
    if (onScaleModeChange) onScaleModeChange(next)
    else setLocalScaleMode(next)
  }
  const disabledIds = useMemo(
    () => new Set(controlledDisabledIds ?? localDisabledIds),
    [controlledDisabledIds, localDisabledIds],
  )
  const [hoveredSlot, setHoveredSlot] = useState<number | null>(null)
  const [hoveredSegId, setHoveredSegId] = useState<string | null>(null)

  const isAreaGe = Boolean(preset.areaMetric && gateBases)
  const unitLabel = isAreaGe ? 'GE' : preset.unit
  const cardTitle = isAreaGe ? t('Gate Count 구성') : preset.title

  const enabledSegments = useMemo<StackSegmentDef[]>(
    () => preset.segments.filter(s => !disabledIds.has(s.id)),
    [preset.segments, disabledIds],
  )

  const isPercentDisplay = preset.kind === 'ratio' || scaleMode === 'secondary'
  const allEnabled = disabledIds.size === 0

  const slots = useMemo<BarSlotData[]>(() => {
    return versions.map((ver, idx) => {
      const basis = gateBases ? gateBases[idx] || null : null
      const values = new Map<string, ParsedSegmentValue>()
      let hasData = false
      let sumExact = ZERO
      let sumApprox = 0

      for (const seg of preset.segments) {
        const rawSeries = row.values[seg.metricId]
        const parsed = parseSlotValue(rawSeries?.[idx], Boolean(preset.areaMetric), basis)
        values.set(seg.id, {
          segId: seg.id,
          exact: parsed?.exact ?? null,
          approx: parsed?.approx ?? null,
        })
        if (!disabledIds.has(seg.id) && parsed) {
          hasData = true
          sumExact = add(sumExact, parsed.exact)
          sumApprox += Math.max(0, parsed.approx)
        }
      }

      let residualExact: Fraction | null = null
      let residualApprox = 0
      if (preset.kind === 'ratio' && allEnabled && hasData) {
        const diff = subtract(HUNDRED, sumExact)
        if (diff.n > 0n) {
          residualExact = diff
          residualApprox = Math.max(0, 100 - sumApprox)
        }
      }

      return {
        idx,
        ver,
        hasData,
        values,
        enabledSumExact: hasData ? sumExact : null,
        enabledSumApprox: sumApprox,
        residualExact,
        residualApprox,
      }
    })
  }, [versions, row.values, preset, gateBases, disabledIds, allEnabled])

  const validSlots = useMemo(() => slots.filter(s => s.hasData), [slots])

  // Show muted residual cap only if ratio preset has all segments active and residual > 0.5%p.
  const showOtherCap = useMemo(
    () => preset.kind === 'ratio' && allEnabled && validSlots.some(s => s.residualApprox > 0.5),
    [preset.kind, allEnabled, validSlots],
  )

  const layoutSlots = useMemo(() => {
    return slots.map(slot => {
      const segs: LayoutSegment[] = []
      if (!slot.hasData) return { slot, segments: segs, totalDisplay: 0 }

      let cursor = 0
      const denom = preset.kind === 'amount' && scaleMode === 'secondary' ? slot.enabledSumApprox : 1

      for (const seg of enabledSegments) {
        const entry = slot.values.get(seg.id)
        const rawApprox = entry?.approx != null ? Math.max(0, entry.approx) : 0
        const displayVal = preset.kind === 'amount' && scaleMode === 'secondary'
          ? (denom > 0 ? (rawApprox / denom) * 100 : 0)
          : rawApprox
        const y0 = cursor
        const y1 = cursor + displayVal
        cursor = y1
        segs.push({
          segId: seg.id,
          label: seg.label,
          color: seg.color,
          rawExact: entry?.exact ?? null,
          rawApprox,
          displayVal,
          y0,
          y1,
          alwaysShowValue: seg.alwaysShowValue,
        })
      }

      if (showOtherCap && slot.residualApprox > 0.05) {
        const y0 = cursor
        const y1 = Math.min(100, cursor + slot.residualApprox)
        cursor = y1
        segs.push({
          segId: OTHER_SEGMENT_ID,
          label: t('기타'),
          color: OTHER_SEGMENT_COLOR,
          rawExact: slot.residualExact,
          rawApprox: slot.residualApprox,
          displayVal: slot.residualApprox,
          y0,
          y1,
          isOther: true,
        })
      }

      return { slot, segments: segs, totalDisplay: cursor }
    })
  }, [slots, enabledSegments, preset.kind, scaleMode, showOtherCap, t])

  const { yMax, yTicks } = useMemo(() => {
    if (preset.kind === 'ratio' && scaleMode === 'primary') {
      return { yMax: 100, yTicks: [0, 25, 50, 75, 100] }
    }
    if (preset.kind === 'amount' && scaleMode === 'secondary') {
      return { yMax: 100, yTicks: [0, 25, 50, 75, 100] }
    }
    let maxVal = 0
    for (const ls of layoutSlots) {
      if (ls.slot.hasData && ls.totalDisplay > maxVal) maxVal = ls.totalDisplay
    }
    if (preset.kind === 'ratio') {
      const cap = Math.min(100, Math.max(5, niceCeiling(maxVal)))
      return { yMax: cap, yTicks: [0, cap / 2, cap] }
    }
    const cap = niceCeiling(maxVal)
    return { yMax: cap, yTicks: [0, cap / 3, (cap * 2) / 3, cap] }
  }, [preset.kind, scaleMode, layoutSlots])

  const toggleSegment = (segId: string) => {
    const current = new Set(controlledDisabledIds ?? localDisabledIds)
    if (current.has(segId)) {
      current.delete(segId)
    } else if (preset.segments.length - current.size > 1) {
      current.add(segId)
    }
    const nextList = [...current]
    if (onDisabledIdsChange) onDisabledIdsChange(nextList)
    else setLocalDisabledIds(nextList)
  }

  const baseSlot = slots[baselineIndex] || null
  const firstValid = validSlots[0] || null
  const lastValid = validSlots.length ? validSlots[validSlots.length - 1] : null
  const refSlot = baseSlot?.hasData ? baseSlot : firstValid

  // Headline delta for card header:
  // - Amount absolute mode: total % change from reference to latest
  // - Ratio or 100% mode: primary (bottom) segment %p change from reference to latest
  const headlineSummary = useMemo(() => {
    if (!refSlot || !lastValid || refSlot.idx === lastValid.idx) return null
    if (preset.kind === 'amount' && scaleMode === 'primary') {
      const chg = formatDelta(lastValid.enabledSumExact, refSlot.enabledSumExact, false)
      return chg.text !== '—' ? { prefix: `${refSlot.ver.tag} → ${lastValid.ver.tag}:`, text: chg.text, dir: chg.dir } : null
    }
    const anchorSeg = enabledSegments[0]
    if (!anchorSeg) return null
    if (preset.kind === 'ratio') {
      const cur = lastValid.values.get(anchorSeg.id)?.exact ?? null
      const ref = refSlot.values.get(anchorSeg.id)?.exact ?? null
      const chg = formatDelta(cur, ref, true)
      const dir = LOW_POWER_RATIO_IDS.has(anchorSeg.metricId) ? (-chg.dir as -1 | 0 | 1) : chg.dir
      return chg.text !== '—' ? { prefix: `${anchorSeg.label} ${refSlot.ver.tag}→${lastValid.ver.tag}:`, text: chg.text, dir } : null
    }
    // Amount normalized 100% mode: anchor share shift in %p
    const curVal = lastValid.values.get(anchorSeg.id)?.exact
    const refVal = refSlot.values.get(anchorSeg.id)?.exact
    if (!curVal || !refVal || !lastValid.enabledSumExact || !refSlot.enabledSumExact || lastValid.enabledSumExact.n === 0n || refSlot.enabledSumExact.n === 0n) {
      return null
    }
    const curShare = multiply(divide(curVal, lastValid.enabledSumExact), HUNDRED)
    const refShare = multiply(divide(refVal, refSlot.enabledSumExact), HUNDRED)
    const chg = formatDelta(curShare, refShare, true)
    return chg.text !== '—' ? { prefix: `${anchorSeg.label} ${refSlot.ver.tag}→${lastValid.ver.tag}:`, text: chg.text, dir: chg.dir } : null
  }, [refSlot, lastValid, preset.kind, scaleMode, enabledSegments])

  const W = 560
  const PAD_L = 58
  const PAD_R = 20
  const PAD_T = 22
  const BASE_PLOT_H = 136
  const plotW = W - PAD_L - PAD_R
  const slotW = plotW / Math.max(1, versions.length)
  const barW = Math.max(16, Math.min(54, slotW * 0.56))

  // Critical low-percentage segments (e.g. LVT, LVT LLP, D4+): whenever any valid bar is too thin
  // to fit an inner text label, render a crisp aligned callout row directly below the 0% axis line
  // so every version's exact % stays unconditionally visible without cluttering or overlapping bars.
  const calloutSegments = useMemo<StackSegmentDef[]>(() => {
    if (!validSlots.length) return []
    const denom = yMax || 1
    return enabledSegments.filter(seg => {
      if (!seg.alwaysShowValue) return false
      if (barW < 24) return true
      return layoutSlots.some(ls => {
        if (!ls.slot.hasData) return false
        const match = ls.segments.find(s => s.segId === seg.id)
        const pxH = match ? (Math.max(0, Math.min(yMax, match.displayVal)) / denom) * BASE_PLOT_H : 0
        return pxH < 12
      })
    })
  }, [validSlots.length, enabledSegments, barW, layoutSlots, yMax])

  const calloutSegIds = useMemo(() => new Set(calloutSegments.map(s => s.id)), [calloutSegments])
  const CALLOUT_ROW_H = 15
  const calloutBandH = calloutSegments.length > 0 ? calloutSegments.length * CALLOUT_ROW_H + 5 : 0
  const PAD_B = 34 + calloutBandH
  const H = PAD_T + BASE_PLOT_H + PAD_B
  const plotH = BASE_PLOT_H
  const svgPixelHeight = Math.round((184 * H) / 192)

  const cxOf = (idx: number) => PAD_L + slotW * (idx + 0.5)
  const yOf = (val: number) => {
    const clamped = Math.max(0, Math.min(yMax, val))
    return PAD_T + plotH - (clamped / (yMax || 1)) * plotH
  }

  // Connecting ribbons when user hovers a specific segment (bar or legend).
  const ribbonPolygons = useMemo(() => {
    if (!hoveredSegId) return []
    const polys: { key: string; points: string; color: string }[] = []
    let prev: { idx: number; seg: LayoutSegment } | null = null
    for (const ls of layoutSlots) {
      if (!ls.slot.hasData) {
        prev = null
        continue
      }
      const match = ls.segments.find(s => s.segId === hoveredSegId)
      if (!match) {
        prev = null
        continue
      }
      if (prev) {
        const x1 = cxOf(prev.idx) + barW / 2
        const x2 = cxOf(ls.slot.idx) - barW / 2
        const p1Top = yOf(prev.seg.y1)
        const p1Bot = yOf(prev.seg.y0)
        const p2Top = yOf(match.y1)
        const p2Bot = yOf(match.y0)
        polys.push({
          key: `${prev.idx}-${ls.slot.idx}`,
          points: `${x1.toFixed(1)},${p1Top.toFixed(1)} ${x2.toFixed(1)},${p2Top.toFixed(1)} ${x2.toFixed(1)},${p2Bot.toFixed(1)} ${x1.toFixed(1)},${p1Bot.toFixed(1)}`,
          color: match.color,
        })
      }
      prev = { idx: ls.slot.idx, seg: match }
    }
    return polys
  }, [hoveredSegId, layoutSlots, barW, slotW, yMax])

  const activeLayoutSlot = hoveredSlot !== null ? layoutSlots[hoveredSlot] : null
  const showBarTotals = (preset.kind === 'amount' && scaleMode === 'primary')
    || (preset.kind === 'ratio' && (!allEnabled || scaleMode === 'secondary'))

  const baseTotalApprox = preset.kind === 'amount' && scaleMode === 'primary' && baseSlot?.hasData
    ? baseSlot.enabledSumApprox
    : null

  return (
    <div className="multi-trend-card multi-stack-card">
      <div className="multi-trend-card-head">
        <div className="multi-stack-head-left">
          <strong>{cardTitle}</strong>
          <span className="multi-trend-unit">{isPercentDisplay ? '%' : (unitLabel || 'Area')}</span>
        </div>
        <div className="multi-stack-head-right">
          {headlineSummary && (
            <span className={`multi-trend-delta${headlineSummary.dir > 0 ? ' up' : headlineSummary.dir < 0 ? ' down' : ''}`}>
              {headlineSummary.prefix} {headlineSummary.text}
            </span>
          )}
          <div className="multi-stack-scale-switch" role="group" aria-label={t('스택 축 모드')}>
            <button
              type="button"
              className={scaleMode === 'primary' ? 'is-active' : ''}
              onClick={() => setScaleMode('primary')}
              title={preset.kind === 'ratio' ? t('Y축을 0~100%로 고정합니다.') : t('실제 합계 크기대로 쌓아 표시합니다.')}
            >
              {preset.kind === 'ratio' ? '100%' : t('절대값')}
            </button>
            <button
              type="button"
              className={scaleMode === 'secondary' ? 'is-active' : ''}
              onClick={() => setScaleMode('secondary')}
              title={preset.kind === 'ratio' ? t('선택된 항목의 최댓값에 맞춰 Y축을 확대합니다.') : t('각 버전 막대를 100% 비중으로 정규화해 비교합니다.')}
            >
              {preset.kind === 'ratio' ? t('자동') : '100%'}
            </button>
          </div>
          {onRemove && (
            <button
              type="button"
              className="multi-stack-close"
              onClick={onRemove}
              aria-label={t('{{title}} 스택 차트 닫기', { title: cardTitle })}
              title={t('스택 차트 닫기')}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="multi-stack-legend" role="group" aria-label={t('스택 항목 선택')}>
        {preset.segments.map(seg => {
          const disabled = disabledIds.has(seg.id)
          const isOnlyEnabled = !disabled && enabledSegments.length <= 1
          const isHighlighted = hoveredSegId === seg.id
          return (
            <button
              key={seg.id}
              type="button"
              className={`multi-stack-legend-item${disabled ? ' is-disabled' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
              aria-pressed={!disabled}
              disabled={isOnlyEnabled}
              onClick={() => toggleSegment(seg.id)}
              onMouseEnter={() => { if (!disabled) setHoveredSegId(seg.id) }}
              onMouseLeave={() => setHoveredSegId(prev => prev === seg.id ? null : prev)}
              title={disabled ? t('클릭해 {{label}} 항목 다시 표시', { label: seg.label }) : isOnlyEnabled ? t('최소 1개 항목은 표시되어야 합니다.') : t('클릭해 {{label}} 항목 숨기기', { label: seg.label })}
            >
              <i style={{ background: seg.color }} aria-hidden="true" />
              <span>{seg.label}</span>
            </button>
          )
        })}
        {showOtherCap && (
          <span
            className={`multi-stack-legend-item is-static${hoveredSegId === OTHER_SEGMENT_ID ? ' is-highlighted' : ''}`}
            onMouseEnter={() => setHoveredSegId(OTHER_SEGMENT_ID)}
            onMouseLeave={() => setHoveredSegId(prev => prev === OTHER_SEGMENT_ID ? null : prev)}
            title={t('선택 항목 외 미분류·잔여 비중')}
          >
            <i style={{ background: OTHER_SEGMENT_COLOR }} aria-hidden="true" />
            <span>{t('기타')}</span>
          </span>
        )}
      </div>

      {!validSlots.length ? (
        <div className="multi-trend-empty">
          {loadingExtra ? (
            <span className="multi-stack-loading">
              <LoaderCircle size={14} className="spin" />
              {t('스택 지표 조회 중…')}
            </span>
          ) : t('선택한 버전에 이 구성 지표 값이 없습니다.')}
        </div>
      ) : (
        <>
          <svg
            className="multi-stack-svg"
            viewBox={`0 0 ${W} ${H}`}
            style={{ height: svgPixelHeight }}
            role="img"
            aria-label={t('{{title}} 버전별 스택 차트', { title: cardTitle })}
          >
            {yTicks.map((tick, i) => {
              const y = yOf(tick)
              return (
                <g key={i}>
                  <line x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} className="multi-chart-grid" />
                  <text x={PAD_L - 8} y={y + 3.5} textAnchor="end" className="multi-chart-axis">
                    {compactNumber(tick, isPercentDisplay)}
                  </text>
                </g>
              )
            })}

            {baseTotalApprox !== null && (
              <line
                x1={PAD_L}
                y1={yOf(baseTotalApprox)}
                x2={W - PAD_R}
                y2={yOf(baseTotalApprox)}
                className="multi-chart-baseline"
              />
            )}

            {ribbonPolygons.map(poly => (
              <polygon
                key={poly.key}
                points={poly.points}
                fill={poly.color}
                opacity={0.18}
                pointerEvents="none"
              />
            ))}

            {layoutSlots.map(({ slot, segments, totalDisplay }) => {
              const cx = cxOf(slot.idx)
              const bx = cx - barW / 2
              const isSlotHovered = hoveredSlot === slot.idx
              const isBase = slot.idx === baselineIndex
              const showTopTotal = showBarTotals && slot.hasData && (
                versions.length <= 8 || isSlotHovered || isBase || slot.idx === versions.length - 1
              )
              const topY = yOf(totalDisplay)

              return (
                <g
                  key={slot.idx}
                  className="multi-stack-bar-group"
                  onMouseEnter={() => setHoveredSlot(slot.idx)}
                  onMouseLeave={() => {
                    setHoveredSlot(prev => prev === slot.idx ? null : prev)
                    setHoveredSegId(null)
                  }}
                >
                  <title>{`${slot.ver.tag}${isBase ? ` ${t('(기준)')}` : ''} · ${slot.ver.fullLabel}`}</title>
                  <rect
                    x={PAD_L + slotW * slot.idx}
                    y={PAD_T - 8}
                    width={slotW}
                    height={plotH + PAD_B + 8}
                    fill={isSlotHovered ? 'var(--accent)' : 'transparent'}
                    fillOpacity={isSlotHovered ? 0.045 : 0}
                  />

                  {slot.hasData ? (
                    <>
                      {segments.map((seg, sIdx) => {
                        const rectTop = yOf(seg.y1)
                        const rectBot = yOf(seg.y0)
                        const rawRectH = Math.max(0, rectBot - rectTop)
                        const keepMinSliver = Boolean(seg.alwaysShowValue && seg.rawApprox > 0)
                        if (rawRectH <= 0.2 && !keepMinSliver) return null
                        const rectH = keepMinSliver ? Math.max(rawRectH, 2.2) : rawRectH
                        const drawTop = keepMinSliver && rawRectH < 2.2 ? Math.max(PAD_T, rectBot - rectH) : rectTop
                        const isTopSeg = sIdx === segments.length - 1
                        const isDimmed = hoveredSegId !== null && hoveredSegId !== seg.segId
                        const isSegHovered = hoveredSegId === seg.segId
                        const showInnerLabel = !calloutSegIds.has(seg.segId) && rawRectH >= 12 && barW >= 24 && !seg.isOther
                        const innerText = isPercentDisplay
                          ? (seg.alwaysShowValue
                            ? formatCalloutPct(seg.displayVal)
                            : barW >= 38 ? `${seg.displayVal.toFixed(1)}%` : `${Math.round(seg.displayVal)}%`)
                          : compactNumber(seg.displayVal, false)

                        return (
                          <g
                            key={seg.segId}
                            onMouseEnter={() => setHoveredSegId(seg.segId)}
                            onMouseLeave={() => setHoveredSegId(prev => prev === seg.segId ? null : prev)}
                          >
                            <rect
                              x={bx}
                              y={drawTop}
                              width={barW}
                              height={rectH}
                              rx={isTopSeg ? 2 : 0}
                              fill={seg.color}
                              fillOpacity={isDimmed ? 0.24 : isSegHovered ? 1 : 0.9}
                              stroke={isSegHovered ? 'var(--ink)' : 'var(--surface)'}
                              strokeWidth={isSegHovered ? 1.2 : 0.9}
                            />
                            {showInnerLabel && (
                              <text
                                x={cx}
                                y={drawTop + rectH / 2 + 3.5}
                                textAnchor="middle"
                                className="multi-stack-bar-label"
                                opacity={isDimmed ? 0.25 : 1}
                                pointerEvents="none"
                              >
                                {innerText}
                              </text>
                            )}
                          </g>
                        )
                      })}

                      {showTopTotal && (
                        <text
                          x={cx}
                          y={Math.max(12, topY - 5)}
                          textAnchor="middle"
                          className={`multi-chart-val${isSlotHovered ? ' is-hovered' : ''}`}
                          pointerEvents="none"
                        >
                          {compactNumber(totalDisplay, isPercentDisplay)}
                        </text>
                      )}
                    </>
                  ) : (
                    <rect
                      x={bx}
                      y={PAD_T + plotH * 0.28}
                      width={barW}
                      height={plotH * 0.72}
                      rx={2}
                      className="multi-stack-missing-bar"
                    />
                  )}

                  {calloutSegments.map((cSeg, cIdx) => {
                    const rowCenterY = PAD_T + plotH + 11 + cIdx * CALLOUT_ROW_H
                    const entry = slot.hasData ? slot.values.get(cSeg.id) : undefined
                    const valText = entry?.exact != null && entry.approx != null
                      ? formatCalloutPct(Math.max(0, entry.approx))
                      : '—'
                    const isDimmed = hoveredSegId !== null && hoveredSegId !== cSeg.id
                    const isSegHovered = hoveredSegId === cSeg.id
                    const pillW = Math.min(Math.max(32, barW + 4), Math.max(30, slotW - 4))
                    return (
                      <g
                        key={cSeg.id}
                        className="multi-stack-callout-cell"
                        opacity={isDimmed ? 0.28 : 1}
                        onMouseEnter={() => setHoveredSegId(cSeg.id)}
                        onMouseLeave={() => setHoveredSegId(prev => prev === cSeg.id ? null : prev)}
                      >
                        {slot.hasData && entry?.exact != null && (
                          <rect
                            x={cx - pillW / 2}
                            y={rowCenterY - 6.5}
                            width={pillW}
                            height={13}
                            rx={3}
                            fill={cSeg.color}
                            fillOpacity={isSegHovered || isSlotHovered ? 0.16 : 0.09}
                            stroke={cSeg.color}
                            strokeOpacity={isSegHovered ? 0.55 : 0.22}
                            strokeWidth={0.75}
                          />
                        )}
                        <text
                          x={cx}
                          y={rowCenterY + 3.2}
                          textAnchor="middle"
                          className={`multi-stack-callout-val${isSegHovered || isSlotHovered ? ' is-active' : ''}`}
                          fill={slot.hasData && entry?.exact != null ? cSeg.color : 'var(--text-muted)'}
                          pointerEvents="none"
                        >
                          {valText}
                        </text>
                      </g>
                    )
                  })}

                  <text
                    x={cx}
                    y={H - 15}
                    textAnchor="middle"
                    className={`multi-chart-xlabel${isBase ? ' is-base' : ''}${isSlotHovered ? ' is-hovered' : ''}`}
                  >
                    {slot.ver.tag.length > (versions.length <= 5 ? 14 : versions.length <= 8 ? 10 : 8)
                      ? `${slot.ver.tag.slice(0, (versions.length <= 5 ? 14 : versions.length <= 8 ? 10 : 8) - 1)}…`
                      : slot.ver.tag}{isBase ? '★' : ''}
                  </text>
                  <text
                    x={cx}
                    y={H - 3}
                    textAnchor="middle"
                    className="multi-chart-xsub"
                  >
                    {slot.ver.shortLabel.length > (versions.length <= 7 ? 16 : 10)
                      ? `${slot.ver.shortLabel.slice(0, versions.length <= 7 ? 15 : 9)}…`
                      : slot.ver.shortLabel}
                  </text>
                </g>
              )
            })}

            {calloutSegments.map((cSeg, cIdx) => {
              const rowCenterY = PAD_T + plotH + 11 + cIdx * CALLOUT_ROW_H
              const isDimmed = hoveredSegId !== null && hoveredSegId !== cSeg.id
              return (
                <text
                  key={`callout-lbl-${cSeg.id}`}
                  x={PAD_L - 8}
                  y={rowCenterY + 3.2}
                  textAnchor="end"
                  className="multi-stack-callout-axis"
                  fill={cSeg.color}
                  opacity={isDimmed ? 0.3 : 1}
                  onMouseEnter={() => setHoveredSegId(cSeg.id)}
                  onMouseLeave={() => setHoveredSegId(prev => prev === cSeg.id ? null : prev)}
                >
                  {cSeg.label}
                </text>
              )
            })}
          </svg>

          <div className="multi-trend-foot multi-stack-foot" aria-live="polite">
            {activeLayoutSlot && activeLayoutSlot.slot.hasData ? (
              <>
                <span className="multi-trend-foot-ver" title={activeLayoutSlot.slot.ver.fullLabel}>
                  <i style={{ background: activeLayoutSlot.slot.ver.color }} aria-hidden="true" />
                  <strong>{activeLayoutSlot.slot.ver.tag}</strong> {activeLayoutSlot.slot.ver.shortLabel}
                </span>
                {preset.kind === 'amount' && (
                  <span className="multi-trend-foot-val">
                    {t('합 {{total}}', { total: formatAmount(activeLayoutSlot.slot.enabledSumExact, unitLabel, false) })}
                    {activeLayoutSlot.slot.idx !== baselineIndex && baseSlot?.hasData && (() => {
                      const chg = formatDelta(activeLayoutSlot.slot.enabledSumExact, baseSlot.enabledSumExact, false)
                      return chg.text !== '—' ? ` (${chg.text})` : ''
                    })()}
                  </span>
                )}
                <span className="multi-stack-foot-breakdown">
                  {activeLayoutSlot.segments.map((seg, i) => {
                    const isFocused = hoveredSegId === seg.segId
                    const refEntry = baseSlot?.hasData && activeLayoutSlot.slot.idx !== baselineIndex
                      ? (seg.isOther ? baseSlot.residualExact : baseSlot.values.get(seg.segId)?.exact ?? null)
                      : null
                    let chgText = ''
                    if (activeLayoutSlot.slot.idx !== baselineIndex && baseSlot?.hasData) {
                      if (preset.kind === 'ratio') {
                        const d = formatDelta(seg.rawExact, refEntry, true)
                        if (d.text !== '—') chgText = d.text
                      } else if (scaleMode === 'secondary') {
                        if (seg.rawExact && refEntry && activeLayoutSlot.slot.enabledSumExact && baseSlot.enabledSumExact && activeLayoutSlot.slot.enabledSumExact.n > 0n && baseSlot.enabledSumExact.n > 0n) {
                          const curShare = multiply(divide(seg.rawExact, activeLayoutSlot.slot.enabledSumExact), HUNDRED)
                          const refShare = multiply(divide(refEntry, baseSlot.enabledSumExact), HUNDRED)
                          const d = formatDelta(curShare, refShare, true)
                          if (d.text !== '—') chgText = d.text
                        }
                      } else {
                        const d = formatDelta(seg.rawExact, refEntry, false)
                        if (d.text !== '—') chgText = d.text
                      }
                    }

                    const valText = preset.kind === 'ratio'
                      ? formatAmount(seg.rawExact, '%', true)
                      : scaleMode === 'secondary'
                        ? `${seg.displayVal.toFixed(1)}% (${formatAmount(seg.rawExact, unitLabel, false)})`
                        : formatAmount(seg.rawExact, unitLabel, false)

                    return (
                      <Fragment key={seg.segId}>
                        {i > 0 && <span className="multi-stack-foot-sep">·</span>}
                        <span className={`multi-stack-foot-seg${isFocused ? ' is-focused' : ''}`}>
                          <i style={{ background: seg.color }} aria-hidden="true" />
                          <span>{seg.label}</span>
                          <strong>{valText}</strong>
                          {chgText && <small>({chgText})</small>}
                        </span>
                      </Fragment>
                    )
                  })}
                </span>
              </>
            ) : refSlot && lastValid && refSlot.idx !== lastValid.idx ? (
              <>
                <span className="multi-stack-foot-summary-tag">{refSlot.ver.tag} → {lastValid.ver.tag}</span>
                <span className="multi-stack-foot-breakdown">
                  {enabledSegments.map((seg, i) => {
                    const cur = lastValid.values.get(seg.id)?.exact ?? null
                    const ref = refSlot.values.get(seg.id)?.exact ?? null
                    let chg = formatDelta(cur, ref, preset.kind === 'ratio')
                    if (preset.kind === 'amount' && scaleMode === 'secondary') {
                      if (cur && ref && lastValid.enabledSumExact && refSlot.enabledSumExact && lastValid.enabledSumExact.n > 0n && refSlot.enabledSumExact.n > 0n) {
                        chg = formatDelta(
                          multiply(divide(cur, lastValid.enabledSumExact), HUNDRED),
                          multiply(divide(ref, refSlot.enabledSumExact), HUNDRED),
                          true,
                        )
                      } else {
                        chg = { text: '—', dir: 0 }
                      }
                    }
                    return (
                      <Fragment key={seg.id}>
                        {i > 0 && <span className="multi-stack-foot-sep">·</span>}
                        <span className="multi-stack-foot-seg">
                          <i style={{ background: seg.color }} aria-hidden="true" />
                          <span>{seg.label}</span>
                          <strong>{chg.text}</strong>
                        </span>
                      </Fragment>
                    )
                  })}
                </span>
              </>
            ) : (
              <span className="multi-trend-foot-hint">
                {t('막대에 마우스를 올리면 구성별 값과 기준 대비 변화를 표시합니다. 범례 클릭으로 항목을 켜고 끌 수 있습니다.')}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  )
}
