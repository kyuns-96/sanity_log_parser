import { useMemo, useState } from 'react'
import { ArrowDownRight, ArrowUpRight, TrendingUp } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  SIGNOFF_CATEGORIES,
  formatSignoffSlack,
  scaleSignoffMetricValue,
  signoffCategoryUnitLabel,
  type DecodedTimingEndpoint,
  type DecodedTimingPack,
  type SignoffCategoryKey,
  type SignoffCellMetric,
  type TimingUnitMode,
  type TimingVersionItem,
} from './types'
import { useTranslation } from 'react-i18next'

type DiffStatus = 'NEW' | 'WORSENED' | 'IMPROVED' | 'FIXED' | 'UNCHANGED'
type TrendSource = 'total_uniq' | 'total'
type TrendMetric = 'wns' | 'tns' | 'nvp'

interface DiffRow {
  key: string
  status: DiffStatus
  scenario: string
  check_type: string
  path_group: string
  endpoint: string
  baseSlack: number | null
  currSlack: number | null
  deltaPs: number | null
}

/** Axis ticks sit ~one version apart; long identifiers keep their full value in the SVG title. */
function shortAxisLabel(label: string | null | undefined, max = 14): string {
  const value = label || ''
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function fmtNum(val: string | number | null | undefined, digits = 1): string {
  if (val === null || val === undefined || val === '') return '—'
  const n = Number(val)
  if (!Number.isFinite(n)) return String(val)
  return n.toLocaleString(undefined, { maximumFractionDigits: digits })
}

function pickVersionCell(
  v: TimingVersionItem,
  cat: SignoffCategoryKey,
  source: TrendSource,
): { cell: SignoffCellMetric | null; usedFallback: boolean } {
  const uniqMap = v.kpi.signoff_total_uniq
  const totMap = v.kpi.signoff_total
  if (source === 'total_uniq') {
    const u = uniqMap?.[cat]
    if (u && (u.wns !== null || u.tns !== null || u.nvp !== null)) {
      return { cell: u, usedFallback: false }
    }
    const t = totMap?.[cat]
    if (t && (t.wns !== null || t.tns !== null || t.nvp !== null)) {
      return { cell: t, usedFallback: true }
    }
    if (cat === 'setup_r2r' && v.kpi.setup_wns_ps !== null) {
      return { cell: { wns: v.kpi.setup_wns_ps, tns: v.kpi.setup_tns_ps, nvp: v.kpi.setup_nvp }, usedFallback: true }
    }
    if (cat === 'hold_r2r' && v.kpi.hold_wns_ps !== null) {
      return { cell: { wns: v.kpi.hold_wns_ps, tns: v.kpi.hold_tns_ps, nvp: v.kpi.hold_nvp }, usedFallback: true }
    }
    return { cell: null, usedFallback: false }
  }
  const t = totMap?.[cat]
  if (t && (t.wns !== null || t.tns !== null || t.nvp !== null)) {
    return { cell: t, usedFallback: false }
  }
  if (cat === 'setup_r2r' && v.kpi.setup_wns_ps !== null) {
    return { cell: { wns: v.kpi.setup_wns_ps, tns: v.kpi.setup_tns_ps, nvp: v.kpi.setup_nvp }, usedFallback: false }
  }
  if (cat === 'hold_r2r' && v.kpi.hold_wns_ps !== null) {
    return { cell: { wns: v.kpi.hold_wns_ps, tns: v.kpi.hold_tns_ps, nvp: v.kpi.hold_nvp }, usedFallback: false }
  }
  return { cell: null, usedFallback: false }
}

function readMetricNumeric(
  cell: SignoffCellMetric | null,
  cat: SignoffCategoryKey,
  metric: TrendMetric,
  unitMode: TimingUnitMode,
): number | null {
  if (!cell) return null
  if (metric === 'nvp') return cell.nvp
  const raw = metric === 'wns' ? cell.wns : cell.tns
  return scaleSignoffMetricValue(raw, cat, unitMode)
}

export function TimingTrendCompare({
  versions,
  currentId,
  baselineId,
  unitMode,
  onUnitModeChange,
  onSelectVersion,
  onSelectBaseline,
  currentPack,
  baselinePack,
}: {
  versions: TimingVersionItem[]
  currentId: string
  baselineId: string
  unitMode: TimingUnitMode
  onUnitModeChange: (u: TimingUnitMode) => void
  onSelectVersion?: (id: string) => void
  onSelectBaseline: (id: string) => void
  currentPack: DecodedTimingPack | null
  baselinePack: DecodedTimingPack | null
}) {
  const { t } = useTranslation()
  const [trendSource, setTrendSource] = useState<TrendSource>('total_uniq')
  const [trendCategory, setTrendCategory] = useState<SignoffCategoryKey>('setup_r2r')
  const [trendMetric, setTrendMetric] = useState<TrendMetric>('wns')
  const [sameRevOnly, setSameRevOnly] = useState(false)
  const [diffFilter, setDiffFilter] = useState<'ALL' | DiffStatus>('ALL')

  const currentVersion = useMemo(() => versions.find(v => v.id === currentId) ?? null, [versions, currentId])

  const scopedVersions = useMemo(() => {
    if (!sameRevOnly || !currentVersion) return versions
    return versions.filter(v =>
      (v.net_ver || '') === (currentVersion.net_ver || '')
      && (v.revision || '') === (currentVersion.revision || '')
      && (v.layout || '') === (currentVersion.layout || ''),
    )
  }, [versions, sameRevOnly, currentVersion])

  // Compute client-side ECO Endpoint Diff (zero OA server CPU!)
  const diffResult = useMemo(() => {
    if (!currentPack || !baselinePack) return null
    const mapOf = (pack: DecodedTimingPack) => {
      const m = new Map<string, DecodedTimingEndpoint>()
      for (const ep of pack.endpoints) {
        const k = `${ep.scenario}|${ep.check_type}|${ep.endpoint}`
        const prev = m.get(k)
        if (!prev || ep.slack_ps < prev.slack_ps) m.set(k, ep)
      }
      return m
    }
    const baseMap = mapOf(baselinePack)
    const currMap = mapOf(currentPack)
    const keys = new Set<string>([...baseMap.keys(), ...currMap.keys()])
    const rows: DiffRow[] = []
    const counts: Record<DiffStatus, number> = { NEW: 0, WORSENED: 0, IMPROVED: 0, FIXED: 0, UNCHANGED: 0 }

    for (const k of keys) {
      const b = baseMap.get(k)
      const c = currMap.get(k)
      const bViol = b !== undefined && b.slack_ps < 0
      const cViol = c !== undefined && c.slack_ps < 0
      if (!bViol && !cViol) continue
      const delta = b && c ? Math.round((c.slack_ps - b.slack_ps) * 10) / 10 : null
      let status: DiffStatus = 'UNCHANGED'
      if (!bViol && cViol) status = 'NEW'
      else if (bViol && !cViol) status = 'FIXED'
      else if (delta !== null && delta <= -2.0) status = 'WORSENED'
      else if (delta !== null && delta >= 2.0) status = 'IMPROVED'
      counts[status]++
      const ref = c || b!
      rows.push({
        key: k,
        status,
        scenario: ref.scenario,
        check_type: ref.check_type,
        path_group: ref.path_group,
        endpoint: ref.endpoint,
        baseSlack: b ? b.slack_ps : null,
        currSlack: c ? c.slack_ps : null,
        deltaPs: delta,
      })
    }

    const order: Record<DiffStatus, number> = { NEW: 0, WORSENED: 1, UNCHANGED: 2, IMPROVED: 3, FIXED: 4 }
    rows.sort((a, b) => {
      if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status]
      return (a.currSlack ?? 0) - (b.currSlack ?? 0)
    })
    return { rows, counts }
  }, [currentPack, baselinePack])

  const activeCatSpec = SIGNOFF_CATEGORIES.find(c => c.key === trendCategory) || SIGNOFF_CATEGORIES[1]
  const activeUnit = trendMetric === 'nvp' ? '' : signoffCategoryUnitLabel(trendCategory, unitMode)

  const chartSeries = useMemo(() => {
    return scopedVersions.map(v => {
      const { cell, usedFallback } = pickVersionCell(v, trendCategory, trendSource)
      const val = readMetricNumeric(cell, trendCategory, trendMetric, unitMode)
      return { version: v, cell, val, usedFallback }
    })
  }, [scopedVersions, trendCategory, trendSource, trendMetric, unitMode])

  const hasMultipleRevs = useMemo(() => {
    const revSet = new Set(scopedVersions.map(v => `${v.net_ver || ''}|${v.revision || ''}`))
    return revSet.size > 1
  }, [scopedVersions])

  const validPoints = chartSeries.filter(p => p.val !== null)
  const hasAnyFallback = trendSource === 'total_uniq' && chartSeries.some(p => p.usedFallback)
  const numericVals = validPoints.map(p => p.val as number)
  const minVal = trendMetric === 'nvp'
    ? 0
    : Math.min(unitMode === 'ns' ? -0.02 : -20, ...numericVals)
  const maxVal = trendMetric === 'nvp'
    ? Math.max(5, ...numericVals)
    : Math.max(unitMode === 'ns' ? 0.01 : 10, ...numericVals)

  const chartW = 860
  const chartH = 165
  const padX = 56
  const padY = 24
  const mapX = (i: number) =>
    chartSeries.length <= 1 ? chartW / 2 : padX + (i / (chartSeries.length - 1)) * (chartW - padX * 2)
  const mapY = (v: number) =>
    padY + ((maxVal - v) / Math.max(1e-6, maxVal - minVal)) * (chartH - padY * 2)
  const zeroY = mapY(0)

  const polylinePts = chartSeries
    .map((pt, i) => (pt.val !== null ? `${mapX(i)},${mapY(pt.val)}` : null))
    .filter(Boolean)
    .join(' ')

  const formatPtLabel = (pt: (typeof chartSeries)[number]): string => {
    if (pt.val === null) return '—'
    if (trendMetric === 'nvp') return Math.round(pt.val).toLocaleString()
    return formatSignoffSlack(
      trendMetric === 'wns' ? pt.cell?.wns : pt.cell?.tns,
      trendCategory,
      unitMode,
      { compactTns: trendMetric === 'tns', showUnit: true },
    )
  }

  const filteredDiff = useMemo(() => {
    if (!diffResult) return []
    return diffFilter === 'ALL' ? diffResult.rows : diffResult.rows.filter(r => r.status === diffFilter)
  }, [diffResult, diffFilter])

  return (
    <div className="tm-trend-layout">
      <div className="tm-card">
        <div className="tm-card-head">
          <div>
            <h3>
              <TrendingUp size={16} />{' '}
              {t('버전 · ECO 추이 ({{source}} 기준)', { source: trendSource === 'total_uniq' ? 'Total(uniq)' : 'Total' })}
            </h3>
            <p className="tm-muted">
              {t('기본으로 전 시나리오 통합 Endpoint Worst Uniquify(Total(uniq)) 기준으로 Revision·ECO별 수렴 추이와 10개 대분류 표를 비교합니다.')}
            </p>
          </div>
          <div className="tm-controls tm-controls-wrap">
            <div className="tm-seg-group" role="group" aria-label={t('집계 기준')}>
              <button
                type="button"
                className={`tm-seg-btn${trendSource === 'total_uniq' ? ' is-active' : ''}`}
                onClick={() => setTrendSource('total_uniq')}
              >
                Total(uniq)
              </button>
              <button
                type="button"
                className={`tm-seg-btn${trendSource === 'total' ? ' is-active' : ''}`}
                onClick={() => setTrendSource('total')}
              >
                Total
              </button>
            </div>
            <div className="tm-seg-group" role="group" aria-label={t('추이 지표')}>
              {(['wns', 'tns', 'nvp'] as const).map(m => (
                <button
                  key={m}
                  type="button"
                  className={`tm-seg-btn${trendMetric === m ? ' is-active' : ''}`}
                  onClick={() => setTrendMetric(m)}
                >
                  {m.toUpperCase()}
                </button>
              ))}
            </div>
            <div className="tm-seg-group" role="group" aria-label={t('표시 단위')}>
              <button type="button" className={`tm-seg-btn${unitMode === 'ps' ? ' is-active' : ''}`} onClick={() => onUnitModeChange('ps')}>ps</button>
              <button type="button" className={`tm-seg-btn${unitMode === 'ns' ? ' is-active' : ''}`} onClick={() => onUnitModeChange('ns')}>ns</button>
            </div>
            {currentVersion && (
              <label className="tm-check-pill">
                <input type="checkbox" checked={sameRevOnly} onChange={e => setSameRevOnly(e.target.checked)} />
                <span>{t('현재 Revision만')}</span>
              </label>
            )}
          </div>
        </div>

        <div className="tm-cat-pills" role="group" aria-label={t('추이 대분류 선택')}>
          {SIGNOFF_CATEGORIES.map(cat => (
            <button
              key={cat.key}
              type="button"
              className={`tm-cat-pill${trendCategory === cat.key ? ' is-active' : ''}`}
              onClick={() => setTrendCategory(cat.key)}
            >
              {cat.label}
            </button>
          ))}
        </div>

        {hasAnyFallback && (
          <p className="tm-muted tm-xs">
            {t('* 점선 테두리 포인트는 과거 레거시 기록으로 Total(uniq)가 없어 Total 값으로 대체 표시되었습니다.')}
          </p>
        )}

        {validPoints.length >= 2 && (
          <div className="tm-chart-wrap">
            <svg
              viewBox={`0 0 ${chartW} ${chartH}`}
              className="tm-trend-svg"
              role="img"
              aria-label={t('{{category}} {{metric}} ({{source}}) 추이 그래프', {
                category: activeCatSpec.label,
                metric: trendMetric.toUpperCase(),
                source: trendSource === 'total_uniq' ? 'Total(uniq)' : 'Total',
              })}
            >
              <line x1={padX} x2={chartW - padX} y1={zeroY} y2={zeroY} stroke="#16a34a" strokeDasharray="4 4" strokeOpacity={0.6} />
              <text x={8} y={zeroY + 4} fontSize="10" fill="#16a34a">
                0{activeUnit ? ` ${activeUnit}` : ''}
              </text>
              <polyline
                fill="none"
                stroke="#2563eb"
                strokeWidth={2.5}
                points={polylinePts}
              />
              {chartSeries.map((pt, i) => {
                if (pt.val === null) return null
                const cx = mapX(i)
                const cy = mapY(pt.val)
                const isCurr = pt.version.id === currentId
                const ecoPart = pt.version.eco_num || pt.version.design_stage || pt.version.version_label
                const axisLabel = hasMultipleRevs && pt.version.revision
                  ? `${pt.version.revision}·${ecoPart}`
                  : ecoPart
                return (
                  <g key={pt.version.id}>
                    <circle
                      cx={cx}
                      cy={cy}
                      r={isCurr ? 6 : 4.5}
                      fill={isCurr ? '#dc2626' : '#2563eb'}
                      stroke={pt.usedFallback ? '#f59e0b' : 'none'}
                      strokeWidth={pt.usedFallback ? 2 : 0}
                      strokeDasharray={pt.usedFallback ? '2 2' : undefined}
                    />
                    <text x={cx} y={chartH - 5} textAnchor="middle" fontSize="10" fill="currentColor">
                      <title>{pt.version.version_label}</title>
                      {shortAxisLabel(axisLabel)}
                    </text>
                    <text x={cx} y={Math.max(13, cy - 10)} textAnchor="middle" fontSize="10" fill="currentColor">
                      {formatPtLabel(pt)}
                    </text>
                  </g>
                )
              })}
            </svg>
          </div>
        )}

        <div className="tm-signoff-wrap">
          <table className="tm-trend-matrix">
            <thead>
              <tr>
                <th className="tm-tr-sticky-ver">{t('Revision · ECO')}</th>
                {SIGNOFF_CATEGORIES.map((cat, idx) => (
                  <th
                    key={cat.key}
                    className={`tm-tr-cat-th${cat.key === trendCategory ? ' is-focused' : ''}${idx % 2 === 1 ? ' is-band-alt' : ''}`}
                    onClick={() => setTrendCategory(cat.key)}
                    title={t('클릭해 {{label}} 추이 그래프 보기', { label: cat.label })}
                  >
                    <div>{cat.label}</div>
                    <small>{signoffCategoryUnitLabel(cat.key, unitMode)} · {trendMetric.toUpperCase()}</small>
                  </th>
                ))}
                <th className="tm-num">Area (um²)</th>
                <th className="tm-num">Power (mW)</th>
                <th>Spec</th>
              </tr>
            </thead>
            <tbody>
              {scopedVersions.map(v => {
                const isCurr = v.id === currentId
                return (
                  <tr
                    key={v.id}
                    className={`tm-clickable-row${isCurr ? ' is-selected' : ''}`}
                    onClick={() => onSelectVersion?.(v.id)}
                  >
                    <th className="tm-tr-sticky-ver tm-mono" title={v.version_label}>
                      <span className="tm-version-label">{v.version_label}</span>
                      {isCurr && <Badge variant="secondary" className="tm-ml">{t('현재')}</Badge>}
                    </th>
                    {SIGNOFF_CATEGORIES.map((cat, idx) => {
                      const { cell, usedFallback } = pickVersionCell(v, cat.key, trendSource)
                      const isViol = Boolean(cell && ((cell.wns !== null && cell.wns < 0) || (cell.nvp !== null && cell.nvp > 0)))
                      const isCrit = Boolean(cell && ((cell.wns !== null && cell.wns < -50) || (cell.nvp !== null && cell.nvp >= 200)))
                      const tone = !cell ? 'tm-val-muted' : isCrit ? 'tm-val-crit' : isViol ? 'tm-val-warn' : 'tm-val-ok'
                      const primary = !cell
                        ? '—'
                        : trendMetric === 'nvp'
                          ? (cell.nvp !== null ? cell.nvp.toLocaleString() : '—')
                          : formatSignoffSlack(
                            trendMetric === 'wns' ? cell.wns : cell.tns,
                            cat.key,
                            unitMode,
                            { compactTns: trendMetric === 'tns' },
                          )
                      const secondary = !cell
                        ? ''
                        : trendMetric === 'nvp'
                          ? `W:${formatSignoffSlack(cell.wns, cat.key, unitMode)}`
                          : (cell.nvp !== null ? `(${cell.nvp.toLocaleString()})` : '')
                      return (
                        <td
                          key={cat.key}
                          className={`tm-tr-cell${cat.key === trendCategory ? ' is-focused' : ''}${idx % 2 === 1 ? ' is-band-alt' : ''}`}
                          title={cell ? `${cat.label} (${usedFallback ? 'Total fallback' : trendSource === 'total_uniq' ? 'Total(uniq)' : 'Total'})\nWNS: ${formatSignoffSlack(cell.wns, cat.key, unitMode, { showUnit: true })}\nTNS: ${formatSignoffSlack(cell.tns, cat.key, unitMode, { showUnit: true })}\nNVP: ${cell.nvp ?? '—'}` : `${cat.label}: N/A`}
                        >
                          <div className={`tm-mono ${tone}`}>{primary}</div>
                          {secondary && <div className="tm-mono tm-tr-sub">{secondary}</div>}
                        </td>
                      )
                    })}
                    <td className="tm-num tm-mono">{fmtNum(v.ppa?.total_area, 0)}</td>
                    <td className="tm-num tm-mono">{fmtNum(v.ppa?.pwr_all_total_mw, 1)}</td>
                    <td>
                      <Badge variant={v.spec_eval.status === 'PASS' ? 'secondary' : 'destructive'}>
                        {v.spec_eval.status}
                      </Badge>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="tm-card">
        <div className="tm-card-head">
          <div>
            <h3>{t('ECO · 버전 간 엔드포인트 Diff (브라우저 로컬 계산)')}</h3>
            <p className="tm-muted">{t('기준 버전과 현재 버전의 `DATIM1` 팩을 브라우저에서 직접 대조해 신규 위반·악화·개선·해소 패스를 분류합니다.')}</p>
          </div>
          <select
            className="tm-select"
            aria-label={t('비교 기준 버전')}
            value={baselineId}
            onChange={e => onSelectBaseline(e.target.value)}
          >
            <option value="">{t('기준 버전 선택…')}</option>
            {versions.filter(v => v.id !== currentId).map(v => (
              <option key={v.id} value={v.id}>{v.version_label}</option>
            ))}
          </select>
        </div>

        {!diffResult ? (
          <p className="tm-muted">{t('비교 기준 버전을 선택하면(양쪽 모두 `DATIM1` 팩 보유 시) 엔드포인트별 Slack 변화가 즉시 계산됩니다.')}</p>
        ) : (
          <>
            <div className="tm-diff-pills">
              {(['ALL', 'NEW', 'WORSENED', 'IMPROVED', 'FIXED'] as const).map(st => {
                const cnt = st === 'ALL' ? diffResult.rows.length : diffResult.counts[st]
                return (
                  <button
                    key={st}
                    type="button"
                    className={`tm-diff-pill is-${st.toLowerCase()}${diffFilter === st ? ' is-active' : ''}`}
                    onClick={() => setDiffFilter(st)}
                  >
                    {st === 'ALL' ? t('전체') : st === 'NEW' ? t('신규 위반') : st === 'WORSENED' ? t('악화') : st === 'IMPROVED' ? t('개선') : t('해소')} ({cnt})
                  </button>
                )
              })}
            </div>

            <div className="tm-table-scroll">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('상태')}</TableHead>
                    <TableHead>{t('시나리오 · 그룹')}</TableHead>
                    <TableHead>Endpoint</TableHead>
                    <TableHead className="tm-num">{t('기준 Slack')}</TableHead>
                    <TableHead className="tm-num">{t('현재 Slack')}</TableHead>
                    <TableHead className="tm-num">{t('변화량')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredDiff.slice(0, 100).map(r => (
                    <TableRow key={r.key}>
                      <TableCell>
                        <Badge variant={r.status === 'NEW' || r.status === 'WORSENED' ? 'destructive' : 'secondary'}>
                          {r.status}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <div className="tm-mono tm-xs">{r.scenario}</div>
                        <div className="tm-muted tm-xs">{r.check_type.toUpperCase()} · {r.path_group}</div>
                      </TableCell>
                      <TableCell className="tm-mono tm-pin">{r.endpoint}</TableCell>
                      <TableCell className="tm-num tm-mono">
                        {r.baseSlack !== null ? formatSignoffSlack(r.baseSlack, 'setup_r2r', unitMode, { showUnit: true }) : '—'}
                      </TableCell>
                      <TableCell className="tm-num tm-mono">
                        {r.currSlack !== null ? formatSignoffSlack(r.currSlack, 'setup_r2r', unitMode, { showUnit: true }) : '—'}
                      </TableCell>
                      <TableCell className={`tm-num tm-mono ${(r.deltaPs ?? 0) < 0 ? 'tm-val-crit' : 'tm-val-ok'}`}>
                        {r.deltaPs !== null ? (
                          <span className="tm-delta-inline">
                            {r.deltaPs < 0 ? <ArrowDownRight size={13} /> : <ArrowUpRight size={13} />}
                            {r.deltaPs > 0 ? '+' : ''}
                            {formatSignoffSlack(r.deltaPs, 'setup_r2r', unitMode, { showUnit: true })}
                          </span>
                        ) : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                  {filteredDiff.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="tm-empty-cell">{t('해당 분류의 변화 패스가 없습니다.')}</TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
