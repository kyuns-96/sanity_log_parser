import { useMemo, useState } from 'react'
import { StableLabel } from '@/components/ui/stable-label'
import { ChevronDown, ChevronUp, Layers, RotateCcw, TrendingUp } from 'lucide-react'
import { format, formatPercent } from '../api'
import { Button } from '../components/workspace'
import { compare as compareFraction, display as displayFraction, divide, fraction, multiply, parseDecimal, subtract, type Fraction } from '../fraction'
import type { MetricDef } from '../metricCatalog'
import type { MultiCompareRow, VersionColumnMeta } from './multiCompareApi'
import { MetricStackedBarCard } from './MultiVersionStackedChart'
import { MAX_ACTIVE_STACK_PRESETS, STACK_PRESETS, STACK_PRESET_MAP, type ChartViewMode, type StackCardOption, type StackPresetDef, type StackScaleMode } from './stackPresets'
import { useTranslation } from 'react-i18next'

export type GateBasisEntry = { factor: Fraction | null; note: string }

interface MultiVersionTrendChartProps {
  row: MultiCompareRow | null
  isRootFocus: boolean
  onResetFocus?: () => void
  versions: VersionColumnMeta[]
  baselineIndex: number
  metrics: MetricDef[]
  gateBases: GateBasisEntry[] | null
  collapsed: boolean
  onToggleCollapsed: () => void
  activeStackPresets?: string[]
  onToggleStackPreset?: (presetId: string) => void
  stackCardOptions?: Record<string, StackCardOption>
  onStackCardOptionChange?: (presetId: string, patch: { scale_mode?: StackScaleMode; disabled_ids?: string[] }) => void
  chartViewMode?: ChartViewMode
  onChartViewMode?: (mode: ChartViewMode) => void
  loadingExtraMetrics?: boolean
}

function toNumericFloat(raw: unknown, metric: MetricDef, basis: GateBasisEntry | null): { exact: Fraction; approx: number } | null {
  const parsed = parseDecimal(raw)
  if (!parsed) return null
  const converted = basis && metric.id.endsWith('_area')
    ? (basis.factor ? multiply(parsed, basis.factor) : null)
    : parsed
  if (!converted) return null
  const str = displayFraction(converted)
  if (str == null) return null
  const approx = Number(str)
  if (!Number.isFinite(approx)) return null
  return { exact: converted, approx }
}

function compactAxisNumber(val: number, isRatio: boolean): string {
  if (!Number.isFinite(val)) return '—'
  if (isRatio) return `${val.toFixed(1)}%`
  const abs = Math.abs(val)
  if (abs >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(2)}G`
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`
  if (abs >= 10_000) return `${(val / 1_000).toFixed(1)}K`
  if (abs >= 100) return val.toFixed(0)
  if (abs >= 1) return val.toFixed(2)
  return val.toPrecision(2)
}

function formatMetricAmount(f: Fraction | null, metric: MetricDef): string {
  if (!f) return '—'
  const str = displayFraction(f)
  if (str == null) return '—'
  if (metric.ratio) return `${formatPercent(str)}%`
  if (metric.unit === 'GE') return `${formatPercent(str).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')} GE`
  return metric.unit ? `${format(str)} ${metric.unit}` : format(str)
}

function formatChangeText(cur: Fraction | null, ref: Fraction | null, metric: MetricDef): { text: string; dir: -1 | 0 | 1 } {
  if (!cur || !ref) return { text: '—', dir: 0 }
  const delta = subtract(cur, ref)
  const dir: -1 | 0 | 1 = delta.n > 0n ? 1 : delta.n < 0n ? -1 : 0
  if (metric.ratio) {
    const pp = displayFraction(delta)
    const formatted = formatPercent(pp)
    return { text: `${dir > 0 && !formatted.startsWith('+') ? '+' : ''}${formatted}%p`, dir }
  }
  if (ref.n === 0n) return { text: '—', dir }
  const pct = multiply(divide(delta, ref.n < 0n ? fraction(-ref.n, ref.d) : ref), fraction(100n))
  const formatted = formatPercent(displayFraction(pct))
  return { text: `${dir > 0 && !formatted.startsWith('+') ? '+' : ''}${formatted}%`, dir }
}

function MetricTrendCard({
  row,
  metric,
  versions,
  baselineIndex,
  gateBases,
}: {
  row: MultiCompareRow
  metric: MetricDef
  versions: VersionColumnMeta[]
  baselineIndex: number
  gateBases: GateBasisEntry[] | null
}) {
  const { t } = useTranslation()
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const rawSeries = row.values[metric.id] || []
  const points = useMemo(
    () => versions.map((ver, idx) => {
      const basis = gateBases ? gateBases[idx] || null : null
      const parsed = toNumericFloat(rawSeries[idx], metric, basis)
      return {
        idx,
        ver,
        exact: parsed?.exact ?? null,
        approx: parsed?.approx ?? null,
      }
    }),
    [versions, rawSeries, metric, gateBases],
  )

  const validPoints = points.filter((p): p is typeof p & { approx: number; exact: Fraction } => p.approx !== null && p.exact !== null)
  const basePoint = points[baselineIndex]
  const lastValid = validPoints.length ? validPoints[validPoints.length - 1] : null
  const firstValid = validPoints.length ? validPoints[0] : null
  const headlineChange = basePoint?.exact && lastValid && lastValid.idx !== baselineIndex
    ? formatChangeText(lastValid.exact, basePoint.exact, metric)
    : firstValid && lastValid && firstValid.idx !== lastValid.idx
      ? formatChangeText(lastValid.exact, firstValid.exact, metric)
      : null

  const W = 560
  const H = 166
  const PAD_L = 56
  const PAD_R = 26
  const PAD_T = 24
  const PAD_B = 34
  const plotW = W - PAD_L - PAD_R
  const plotH = H - PAD_T - PAD_B

  const { yMin, yMax, yTicks } = useMemo(() => {
    if (!validPoints.length) return { yMin: 0, yMax: 1, yTicks: [0, 0.5, 1] }
    let min = validPoints[0].approx
    let max = validPoints[0].approx
    for (const p of validPoints) {
      if (p.approx < min) min = p.approx
      if (p.approx > max) max = p.approx
    }
    if (min === max) {
      const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.08 : 1
      min -= pad
      max += pad
    } else {
      const span = max - min
      min = Math.max(0, min - span * 0.14)
      max = max + span * 0.18
    }
    return { yMin: min, yMax: max, yTicks: [min, (min + max) / 2, max] }
  }, [validPoints])

  const xOf = (idx: number) => versions.length <= 1 ? PAD_L + plotW / 2 : PAD_L + (idx / (versions.length - 1)) * plotW
  const yOf = (val: number) => {
    const span = yMax - yMin || 1
    return PAD_T + plotH - ((val - yMin) / span) * plotH
  }

  // Split contiguous valid segments so missing versions create a visible dashed bridge.
  const { solidPaths, bridgePaths, areaPaths } = useMemo(() => {
    const solids: string[] = []
    const bridges: string[] = []
    const areas: string[] = []
    let seg: { x: number; y: number }[] = []
    let prevValidCoord: { x: number; y: number } | null = null

    const flush = () => {
      if (seg.length >= 2) {
        solids.push(seg.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' '))
        const baseY = (PAD_T + plotH).toFixed(1)
        areas.push(
          `M${seg[0].x.toFixed(1)},${baseY} `
          + seg.map(pt => `L${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')
          + ` L${seg[seg.length - 1].x.toFixed(1)},${baseY} Z`,
        )
      }
      seg = []
    }

    for (const p of points) {
      if (p.approx !== null) {
        const coord = { x: xOf(p.idx), y: yOf(p.approx) }
        if (!seg.length && prevValidCoord) {
          bridges.push(`M${prevValidCoord.x.toFixed(1)},${prevValidCoord.y.toFixed(1)} L${coord.x.toFixed(1)},${coord.y.toFixed(1)}`)
        }
        seg.push(coord)
        prevValidCoord = coord
      } else {
        flush()
      }
    }
    flush()
    return { solidPaths: solids, bridgePaths: bridges, areaPaths: areas }
  }, [points, yMin, yMax, versions.length])

  const extremeIndices = useMemo(() => {
    if (!validPoints.length) return new Set<number>()
    let minP = validPoints[0]
    let maxP = validPoints[0]
    for (const p of validPoints) {
      if (compareFraction(p.exact, minP.exact) < 0) minP = p
      if (compareFraction(p.exact, maxP.exact) > 0) maxP = p
    }
    return new Set([validPoints[0].idx, validPoints[validPoints.length - 1].idx, minP.idx, maxP.idx, baselineIndex])
  }, [validPoints, baselineIndex])

  const activePoint = hoveredIdx !== null ? points[hoveredIdx] : null
  const activePrevPoint = activePoint && activePoint.idx > 0
    ? [...points.slice(0, activePoint.idx)].reverse().find(p => p.exact !== null) || null
    : null

  return (
    <div className="multi-trend-card">
      <div className="multi-trend-card-head">
        <div>
          <strong>{metric.label}</strong>
          {metric.unit && <span className="multi-trend-unit">{metric.unit}</span>}
        </div>
        {headlineChange && headlineChange.text !== '—' && (
          <span className={`multi-trend-delta${headlineChange.dir > 0 ? ' up' : headlineChange.dir < 0 ? ' down' : ''}`}>
            {basePoint?.ver.tag || firstValid?.ver.tag} → {lastValid?.ver.tag}: {headlineChange.text}
          </span>
        )}
      </div>

      {!validPoints.length ? (
        <div className="multi-trend-empty">{t('선택한 버전에 이 지표 값이 없습니다.')}</div>
      ) : (
        <>
          <svg className="multi-trend-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('{{label}} 버전별 추이 차트', { label: metric.label })}>
            <defs>
              <linearGradient id={`grad-${metric.id}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.18" />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {yTicks.map((tick, i) => {
              const y = yOf(tick)
              return (
                <g key={i}>
                  <line x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} className="multi-chart-grid" />
                  <text x={PAD_L - 8} y={y + 3.5} textAnchor="end" className="multi-chart-axis">
                    {compactAxisNumber(tick, metric.ratio)}
                  </text>
                </g>
              )
            })}

            {basePoint?.approx !== null && basePoint?.approx !== undefined && (
              <line
                x1={PAD_L}
                y1={yOf(basePoint.approx)}
                x2={W - PAD_R}
                y2={yOf(basePoint.approx)}
                className="multi-chart-baseline"
              />
            )}

            {areaPaths.map((d, i) => <path key={`a${i}`} d={d} fill={`url(#grad-${metric.id})`} />)}
            {bridgePaths.map((d, i) => <path key={`b${i}`} d={d} className="multi-chart-bridge" />)}
            {solidPaths.map((d, i) => <path key={`s${i}`} d={d} className="multi-chart-line" />)}

            {points.map(p => {
              const x = xOf(p.idx)
              const isHovered = hoveredIdx === p.idx
              const isBase = p.idx === baselineIndex
              const showLabel = p.approx !== null && (versions.length <= 6 || extremeIndices.has(p.idx) || isHovered)
              return (
                <g
                  key={p.idx}
                  className="multi-chart-point-group"
                  onMouseEnter={() => setHoveredIdx(p.idx)}
                  onMouseLeave={() => setHoveredIdx(null)}
                >
                  <title>{`${p.ver.tag}${isBase ? ` ${t('(기준)')}` : ''} · ${p.ver.fullLabel}`}</title>
                  <rect
                    x={x - Math.max(18, plotW / Math.max(2, versions.length * 2))}
                    y={PAD_T - 8}
                    width={Math.max(36, plotW / Math.max(1, versions.length))}
                    height={plotH + PAD_B + 8}
                    fill="transparent"
                  />
                  {p.approx !== null ? (
                    <>
                      {isBase && (
                        <circle cx={x} cy={yOf(p.approx)} r={7} fill="none" stroke={p.ver.color} strokeWidth={1.6} opacity={0.45} />
                      )}
                      <circle
                        cx={x}
                        cy={yOf(p.approx)}
                        r={isHovered ? 5.5 : isBase ? 4.5 : 3.8}
                        fill={p.ver.color}
                        stroke="var(--surface)"
                        strokeWidth={1.5}
                      />
                      {showLabel && (
                        <text
                          x={x}
                          y={Math.max(12, yOf(p.approx) - 9)}
                          textAnchor="middle"
                          className={`multi-chart-val${isHovered ? ' is-hovered' : ''}`}
                        >
                          {compactAxisNumber(p.approx, metric.ratio)}
                        </text>
                      )}
                    </>
                  ) : (
                    <circle cx={x} cy={PAD_T + plotH / 2} r={3} className="multi-chart-missing" />
                  )}
                  <text
                    x={x}
                    y={H - 15}
                    textAnchor="middle"
                    className={`multi-chart-xlabel${isBase ? ' is-base' : ''}${isHovered ? ' is-hovered' : ''}`}
                  >
                    {p.ver.tag.length > (versions.length <= 5 ? 14 : versions.length <= 8 ? 10 : 8)
                      ? `${p.ver.tag.slice(0, (versions.length <= 5 ? 14 : versions.length <= 8 ? 10 : 8) - 1)}…`
                      : p.ver.tag}{isBase ? '★' : ''}
                  </text>
                  <text
                    x={x}
                    y={H - 3}
                    textAnchor="middle"
                    className="multi-chart-xsub"
                  >
                    {p.ver.shortLabel.length > (versions.length <= 7 ? 16 : 10)
                      ? `${p.ver.shortLabel.slice(0, versions.length <= 7 ? 15 : 9)}…`
                      : p.ver.shortLabel}
                  </text>
                </g>
              )
            })}
          </svg>

          <div className="multi-trend-foot" aria-live="polite">
            {activePoint ? (
              <>
                <span className="multi-trend-foot-ver" title={activePoint.ver.fullLabel}>
                  <i style={{ background: activePoint.ver.color }} aria-hidden="true" />
                  <strong>{activePoint.ver.tag}</strong> {activePoint.ver.shortLabel}
                </span>
                <span className="multi-trend-foot-val">{formatMetricAmount(activePoint.exact, metric)}</span>
                {activePoint.idx !== baselineIndex && basePoint?.exact && activePoint.exact && (
                  <span className="multi-trend-foot-chg">
                    {t('기준({{tag}}) 대비 {{text}}', { tag: basePoint.ver.tag, text: formatChangeText(activePoint.exact, basePoint.exact, metric).text })}
                  </span>
                )}
                {activePrevPoint?.exact && activePoint.exact && (
                  <span className="multi-trend-foot-chg">
                    {t('직전({{tag}}) 대비 {{text}}', { tag: activePrevPoint.ver.tag, text: formatChangeText(activePoint.exact, activePrevPoint.exact, metric).text })}
                  </span>
                )}
              </>
            ) : (
              <span className="multi-trend-foot-hint">{t('포인트에 마우스를 올리면 정확한 값과 기준·직전 대비 변화율을 표시합니다.')}</span>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function MultiVersionTrendChart({
  row,
  isRootFocus,
  onResetFocus,
  versions,
  baselineIndex,
  metrics,
  gateBases,
  collapsed,
  onToggleCollapsed,
  activeStackPresets = [],
  onToggleStackPreset,
  stackCardOptions,
  onStackCardOptionChange,
  chartViewMode = 'both',
  onChartViewMode,
  loadingExtraMetrics = false,
}: MultiVersionTrendChartProps) {
  const { t } = useTranslation()
  const shownMetrics = metrics.slice(0, 4)
  const activePresets = useMemo<StackPresetDef[]>(
    () => activeStackPresets.map(id => STACK_PRESET_MAP.get(id)).filter((p): p is StackPresetDef => !!p),
    [activeStackPresets],
  )
  const showLines = chartViewMode !== 'stack'
  const showStacks = chartViewMode !== 'line'
  const totalCardCount = (showLines ? shownMetrics.length : 0) + (showStacks ? activePresets.length : 0)

  if (!row || (!shownMetrics.length && !onToggleStackPreset)) return null

  return (
    <section className="multi-trend-section" aria-label={t('버전별 추이 차트')}>
      <div className="multi-trend-header">
        <div className="multi-trend-title">
          <TrendingUp size={15} />
          <strong>{t('버전 추이')}</strong>
          <code title={row.path}>{row.path}</code>
          {showLines && metrics.length > 4 && <small>{t('상위 4개 선택 지표 표시')}</small>}
        </div>
        <div className="multi-trend-actions">
          {onChartViewMode && (
            <div className="multi-chart-mode-switch" role="group" aria-label={t('차트 표시 방식')}>
              {([
                ['both', t('함께 보기')],
                ['line', t('선만')],
                ['stack', t('스택만')],
              ] as [ChartViewMode, string][]).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={chartViewMode === mode ? 'is-active' : ''}
                  aria-pressed={chartViewMode === mode}
                  onClick={() => onChartViewMode(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <Button variant="ghost" size="xs" disabled={isRootFocus} onClick={onResetFocus}>
            <RotateCcw size={12} />{t('Top 전체로 돌아가기')}
          </Button>
          <Button variant="ghost" size="xs" onClick={onToggleCollapsed}>
            {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}<StableLabel reserve={[t('추이 차트 펼치기'), t('추이 차트 접기')]}>{collapsed ? t('추이 차트 펼치기') : t('추이 차트 접기')}</StableLabel>
          </Button>
        </div>
      </div>

      {!collapsed && showStacks && onToggleStackPreset && (
        <div className="multi-stack-toolbar" role="group" aria-label={t('스택 구성 프리셋 선택')}>
          <span className="multi-stack-toolbar-label">
            <Layers size={13} aria-hidden="true" />
            {t('스택 비교')}
          </span>
          <div className="multi-stack-preset-chips">
            {STACK_PRESETS.map(preset => {
              const active = activeStackPresets.includes(preset.id)
              const atLimit = !active && activeStackPresets.length >= MAX_ACTIVE_STACK_PRESETS
              const label = preset.areaMetric && gateBases ? t('Gate Count 구성') : preset.chipLabel
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`multi-stack-preset-chip${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  disabled={atLimit}
                  onClick={() => onToggleStackPreset(preset.id)}
                  title={atLimit
                    ? t('스택 차트는 최대 {{count}}개까지 동시에 표시할 수 있습니다.', { count: MAX_ACTIVE_STACK_PRESETS })
                    : (preset.areaMetric && gateBases ? t('Gate Count 구성') : preset.title)}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {!collapsed && (
        totalCardCount > 0 ? (
          <div className={`multi-trend-grid cols-${Math.min(totalCardCount, 2)}`}>
            {showLines && shownMetrics.map(metric => (
              <MetricTrendCard
                key={metric.id}
                row={row}
                metric={metric}
                versions={versions}
                baselineIndex={baselineIndex}
                gateBases={gateBases}
              />
            ))}
            {showStacks && activePresets.map(preset => {
              const cardOpt = stackCardOptions?.[preset.id]
              return (
                <MetricStackedBarCard
                  key={preset.id}
                  row={row}
                  preset={preset}
                  versions={versions}
                  baselineIndex={baselineIndex}
                  gateBases={gateBases}
                  loadingExtra={loadingExtraMetrics}
                  scaleMode={cardOpt?.scale_mode ?? 'primary'}
                  onScaleModeChange={onStackCardOptionChange
                    ? mode => onStackCardOptionChange(preset.id, { scale_mode: mode })
                    : undefined}
                  disabledIds={cardOpt?.disabled_ids ?? []}
                  onDisabledIdsChange={onStackCardOptionChange
                    ? ids => onStackCardOptionChange(preset.id, { disabled_ids: ids })
                    : undefined}
                  onRemove={onToggleStackPreset ? () => onToggleStackPreset(preset.id) : undefined}
                />
              )
            })}
          </div>
        ) : (
          <div className="multi-stack-empty-hint">
            {t('위에서 비교할 스택 구성을 1개 이상 선택하세요.')}
          </div>
        )
      )}
    </section>
  )
}
