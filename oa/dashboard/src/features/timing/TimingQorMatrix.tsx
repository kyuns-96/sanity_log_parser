import { useMemo, useState } from 'react'
import { AlertTriangle, Check, CheckCircle2, Copy, Gauge, LayoutGrid, Search, Table2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { copyTextToClipboard } from '@/lib/clipboard'
import { inferModeCorner } from './timingBinaryPack'
import { formatNsValue, formatPsAsNs, normalizeHistogramLabelsToNs } from './timingUnits'
import {
  SIGNOFF_CATEGORIES,
  formatSignoffSlack,
  isIoEndpoint,
  signoffCategoryUnitLabel,
  type SignoffCategoryKey,
  type SignoffCellMetric,
  type SignoffRow,
  type SignoffSummaryTable,
  type TimingCheckType,
  type TimingUnitMode,
  type TimingVersionDetail,
} from './types'
import { useTranslation } from 'react-i18next'

type CategoryGroupFilter = 'all' | 'timing' | 'drv_si'

function hasCellValue(cell: SignoffCellMetric | undefined | null): boolean {
  return Boolean(cell && (cell.wns !== null || cell.tns !== null || cell.nvp !== null))
}

function wnsSeverityClass(cell: SignoffCellMetric | undefined | null, catKey: SignoffCategoryKey): string {
  if (!hasCellValue(cell)) return 'tm-val-muted'
  const wns = cell?.wns
  const nvp = cell?.nvp
  if ((wns !== null && wns !== undefined && wns < 0) || (nvp !== null && nvp !== undefined && nvp > 0)) {
    if (catKey === 'max_cap') {
      return (wns !== null && wns !== undefined && wns < -50) || (nvp ?? 0) >= 100 ? 'tm-val-crit' : 'tm-val-warn'
    }
    if (catKey === 'gnoise') {
      return (wns !== null && wns !== undefined && wns < -50) || (nvp ?? 0) >= 50 ? 'tm-val-crit' : 'tm-val-warn'
    }
    return (wns !== null && wns !== undefined && wns < -50) || (nvp ?? 0) >= 200 ? 'tm-val-crit' : 'tm-val-warn'
  }
  return 'tm-val-ok'
}

function nvpSeverityClass(nvp: number | null | undefined): string {
  if (nvp === null || nvp === undefined) return 'tm-val-muted'
  if (nvp === 0) return 'tm-val-ok'
  if (nvp >= 200) return 'tm-val-crit'
  return 'tm-val-warn'
}

function fallbackSignoffFromDetail(detail: TimingVersionDetail): SignoffSummaryTable {
  if (detail.signoff_summary) return detail.signoff_summary
  const metaMap = detail.metadata?.scenario_meta
  const rowMap = new Map<string, SignoffRow>()
  const mergeCell = (
    prev: SignoffCellMetric | undefined,
    wns: number | null,
    tns: number | null,
    nvp: number | null,
  ): SignoffCellMetric => {
    if (!prev) return { wns, tns, nvp }
    return {
      wns: prev.wns !== null && wns !== null ? Math.min(prev.wns, wns) : (prev.wns ?? wns),
      tns: prev.tns !== null && tns !== null ? Math.round((prev.tns + tns) * 1000) / 1000 : (prev.tns ?? tns),
      nvp: prev.nvp !== null && nvp !== null ? prev.nvp + nvp : (prev.nvp ?? nvp),
    }
  }
  const getRow = (scenario: string, modeHint?: string | null, cornerHint?: string | null): SignoffRow => {
    const mc = inferModeCorner(scenario, metaMap, modeHint, cornerHint)
    const key = `${mc.mode}\0${mc.corner}`
    let row = rowMap.get(key)
    if (!row) {
      row = { scenario, mode: mc.mode, corner: mc.corner, pvt: mc.pvt, rc: mc.rc, metrics: {} }
      rowMap.set(key, row)
    }
    return row
  }

  for (const r of detail.qor_rows) {
    const row = getRow(r.scenario, r.mode, r.corner)
    let cat: SignoffCategoryKey | null = null
    if (r.check_type === 'setup_io' || r.check_type === 'setup_r2r' || r.check_type === 'hold_io' || r.check_type === 'hold_r2r' || r.check_type === 'clk_mttv' || r.check_type === 'data_mttv' || r.check_type === 'max_cap' || r.check_type === 'cpc' || r.check_type === 'gnoise' || r.check_type === 'min_pulse') {
      cat = r.check_type
    } else if (r.check_type === 'setup' || r.check_type === 'recovery') {
      cat = isIoEndpoint(r.path_group) ? 'setup_io' : 'setup_r2r'
    } else if (r.check_type === 'hold' || r.check_type === 'removal') {
      cat = isIoEndpoint(r.path_group) ? 'hold_io' : 'hold_r2r'
    }
    if (!cat) continue
    row.metrics[cat] = mergeCell(row.metrics[cat], r.wns_ps, r.tns_ps, r.nvp)
  }

  for (const d of detail.drv_rows) {
    const row = getRow(d.scenario)
    if (!row.metrics.data_mttv && !row.metrics.clk_mttv && (d.max_tran_worst_ps != null || d.max_tran_count > 0)) {
      row.metrics.data_mttv = { wns: d.max_tran_worst_ps ?? null, tns: d.max_tran_tns_ps ?? null, nvp: d.max_tran_count }
    }
    if (!row.metrics.max_cap && (d.max_cap_worst_ff != null || d.max_cap_count > 0)) {
      row.metrics.max_cap = { wns: d.max_cap_worst_ff ?? null, tns: null, nvp: d.max_cap_count }
    }
    if (!row.metrics.min_pulse && (d.mpw_worst_ps != null || d.mpw_count > 0)) {
      row.metrics.min_pulse = { wns: d.mpw_worst_ps ?? null, tns: null, nvp: d.mpw_count }
    }
  }

  const rows = Array.from(rowMap.values()).sort((a, b) =>
    a.mode !== b.mode ? a.mode.localeCompare(b.mode) : a.corner.localeCompare(b.corner),
  )
  const total: Partial<Record<SignoffCategoryKey, SignoffCellMetric>> = {}
  for (const spec of SIGNOFF_CATEGORIES) {
    let acc: SignoffCellMetric | undefined
    for (const r of rows) {
      const c = r.metrics[spec.key]
      if (hasCellValue(c)) acc = mergeCell(acc, c!.wns, c!.tns, c!.nvp)
    }
    if (acc) total[spec.key] = acc
  }
  return {
    rows,
    total,
    total_uniq: detail.kpi.signoff_total_uniq || {},
    uniq_source: detail.kpi.signoff_uniq_source || 'unavailable',
  }
}

function computeSubsetTotal(rows: readonly SignoffRow[]): Partial<Record<SignoffCategoryKey, SignoffCellMetric>> {
  const out: Partial<Record<SignoffCategoryKey, SignoffCellMetric>> = {}
  for (const spec of SIGNOFF_CATEGORIES) {
    let wns: number | null = null
    let tns: number | null = null
    let nvp: number | null = null
    let seen = false
    for (const r of rows) {
      const c = r.metrics[spec.key]
      if (!hasCellValue(c)) continue
      seen = true
      if (c!.wns !== null) wns = wns === null ? c!.wns : Math.min(wns, c!.wns)
      if (c!.tns !== null) tns = tns === null ? c!.tns : Math.round((tns + c!.tns) * 1000) / 1000
      if (c!.nvp !== null) nvp = nvp === null ? c!.nvp : nvp + c!.nvp
    }
    if (seen) out[spec.key] = { wns, tns, nvp }
  }
  return out
}

export function TimingQorMatrix({
  detail,
  unitMode,
  onUnitModeChange,
  onSelectScenarioGroup,
  onOpenFloorplan,
}: {
  detail: TimingVersionDetail
  unitMode: TimingUnitMode
  onUnitModeChange: (u: TimingUnitMode) => void
  onSelectScenarioGroup: (
    scenario: string,
    checkType: TimingCheckType | 'all',
    pathGroup: string,
    pathFilter?: 'all' | 'io' | 'r2r',
  ) => void
  onOpenFloorplan?: (opts?: { scenario?: string; checkType?: TimingCheckType }) => void
}) {
  const { t } = useTranslation()
  const [viewMode, setViewMode] = useState<'signoff' | 'pathgroup'>('signoff')
  const [modeFilter, setModeFilter] = useState<string>('ALL')
  const [cornerQuery, setCornerQuery] = useState('')
  const [catGroup, setCatGroup] = useState<CategoryGroupFilter>('all')
  const [pgCheckFilter, setPgCheckFilter] = useState<'all' | 'setup' | 'hold'>('all')
  const [pgScenarioFilter, setPgScenarioFilter] = useState<string>('ALL')
  const [histCheck, setHistCheck] = useState<'setup' | 'hold'>('setup')
  const [copiedTsv, setCopiedTsv] = useState(false)

  const signoff = useMemo(() => fallbackSignoffFromDetail(detail), [detail])

  const modes = useMemo(() => {
    const s = new Set<string>()
    for (const r of signoff.rows) s.add(r.mode)
    return Array.from(s).sort()
  }, [signoff.rows])

  const visibleCategories = useMemo(() => {
    if (catGroup === 'timing') return SIGNOFF_CATEGORIES.filter(c => c.group === 'timing')
    if (catGroup === 'drv_si') return SIGNOFF_CATEGORIES.filter(c => c.group !== 'timing')
    return SIGNOFF_CATEGORIES
  }, [catGroup])

  const filteredRows = useMemo(() => {
    const needle = cornerQuery.trim().toLowerCase()
    return signoff.rows.filter(r => {
      if (modeFilter !== 'ALL' && r.mode !== modeFilter) return false
      if (needle) {
        const hay = `${r.mode} ${r.corner} ${r.scenario} ${r.pvt || ''} ${r.rc || ''}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [signoff.rows, modeFilter, cornerQuery])

  const isFiltered = modeFilter !== 'ALL' || cornerQuery.trim() !== ''
  const filteredTotal = useMemo(
    () => (isFiltered ? computeSubsetTotal(filteredRows) : signoff.total),
    [isFiltered, filteredRows, signoff.total],
  )

  const filteredQor = useMemo(() => {
    return detail.qor_rows.filter(r => {
      if (pgCheckFilter === 'setup' && r.check_type !== 'setup' && r.check_type !== 'setup_io' && r.check_type !== 'setup_r2r') return false
      if (pgCheckFilter === 'hold' && r.check_type !== 'hold' && r.check_type !== 'hold_io' && r.check_type !== 'hold_r2r') return false
      if (pgScenarioFilter !== 'ALL' && r.scenario !== pgScenarioFilter) return false
      return true
    })
  }, [detail.qor_rows, pgCheckFilter, pgScenarioFilter])

  const histLabels = normalizeHistogramLabelsToNs(detail.kpi.histogram_labels)
  const activeHist = histCheck === 'hold' ? detail.kpi.hold_histogram : detail.kpi.setup_histogram
  const maxBucket = Math.max(1, ...(activeHist || [0]))

  function copySignoffTsv() {
    const hdr1 = ['Mode', 'Corner', ...visibleCategories.flatMap(c => [`${c.label} (${signoffCategoryUnitLabel(c.key, unitMode)})`, '', ''])]
    const hdr2 = ['', '', ...visibleCategories.flatMap(() => ['WNS', 'TNS', 'NVP'])]
    const fmtRow = (modeLbl: string, cornerLbl: string, metrics: Partial<Record<SignoffCategoryKey, SignoffCellMetric>>) =>
      [
        modeLbl,
        cornerLbl,
        ...visibleCategories.flatMap(c => {
          const cell = metrics[c.key]
          return [
            formatSignoffSlack(cell?.wns, c.key, unitMode),
            formatSignoffSlack(cell?.tns, c.key, unitMode, { compactTns: true }),
            cell?.nvp !== null && cell?.nvp !== undefined ? String(cell.nvp) : '—',
          ]
        }),
      ].join('\t')

    const lines = [
      hdr1.join('\t'),
      hdr2.join('\t'),
      ...filteredRows.map(r => fmtRow(r.mode, r.corner, r.metrics)),
      fmtRow('Total', '', signoff.total),
      fmtRow('Total(uniq)', '', signoff.total_uniq),
    ]
    void copyTextToClipboard(lines.join('\n')).then(ok => {
      if (!ok) return
      setCopiedTsv(true)
      setTimeout(() => setCopiedTsv(false), 1800)
    })
  }

  const uniqSourceNote =
    signoff.uniq_source === 'explicit'
      ? t('Total(uniq): 업로드 요약 기준')
      : signoff.uniq_source === 'computed_endpoints'
        ? t('Total(uniq): 전 시나리오 Endpoint 기준 Worst Uniquify 산출')
        : t('Total(uniq): WNS만 확정 (TNS·NVP는 Endpoint/요약 업로드 시 표시)')

  return (
    <div className="tm-overall-stack">
      <section className="tm-card tm-signoff-card">
        <div className="tm-card-head">
          <div>
            <h3>
              {viewMode === 'signoff'
                ? t('Overall Signoff QoR 요약 (Mode × Corner · {{rowCount}}개 조합)', { rowCount: signoff.rows.length })
                : t('시나리오 · Path Group별 QoR 상세 표')}
            </h3>
            <p className="tm-muted">
              {viewMode === 'signoff'
                ? t('대분류 10개(setup·hold·mttv·max_cap·cpc·gnoise·min_pulse) × WNS / TNS / NVP · 하단 Total(합산) 및 Total(uniq)(Endpoint 기준 Worst Uniquify)')
                : t('행을 클릭하면 해당 시나리오/그룹의 위반 엔드포인트 테이블로 바로 이동합니다.')}
            </p>
          </div>
          <div className="tm-controls tm-controls-wrap">
            <div className="tm-seg-group" role="group" aria-label={t('보기 방식')}>
              <button
                type="button"
                className={`tm-seg-btn${viewMode === 'signoff' ? ' is-active' : ''}`}
                onClick={() => setViewMode('signoff')}
              >
                {t('Signoff 요약표')}
              </button>
              <button
                type="button"
                className={`tm-seg-btn${viewMode === 'pathgroup' ? ' is-active' : ''}`}
                onClick={() => setViewMode('pathgroup')}
              >
                <Table2 size={13} /> {t('Path Group 상세')}
              </button>
            </div>

            <div className="tm-seg-group" role="group" aria-label={t('표시 단위')}>
              <button
                type="button"
                className={`tm-seg-btn${unitMode === 'ps' ? ' is-active' : ''}`}
                onClick={() => onUnitModeChange('ps')}
                title={t('시간 ps · Cap fF · Noise mV')}
              >
                ps
              </button>
              <button
                type="button"
                className={`tm-seg-btn${unitMode === 'ns' ? ' is-active' : ''}`}
                onClick={() => onUnitModeChange('ns')}
                title={t('시간 ns · Cap pF · Noise V')}
              >
                ns
              </button>
            </div>

            {viewMode === 'signoff' && (
              <Button variant="outline" size="sm" onClick={copySignoffTsv}>
                {copiedTsv ? <><Check size={13} /> {t('복사됨')}</> : <><Copy size={13} /> {t('표 복사 (TSV)')}</>}
              </Button>
            )}

            {onOpenFloorplan && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onOpenFloorplan({ scenario: pgScenarioFilter !== 'ALL' ? pgScenarioFilter : undefined })}
              >
                <LayoutGrid size={13} /> {t('Floorplan에서 보기')}
              </Button>
            )}
          </div>
        </div>

        {viewMode === 'signoff' ? (
          <>
            <div className="tm-signoff-toolbar">
              <div className="tm-signoff-filters">
                {modes.length > 1 && (
                  <select
                    className="tm-select tm-select-sm"
                    aria-label={t('Mode 필터')}
                    value={modeFilter}
                    onChange={e => setModeFilter(e.target.value)}
                  >
                    <option value="ALL">{t('전체 Mode ({{count}})', { count: modes.length })}</option>
                    {modes.map(m => <option key={m} value={m}>{m}</option>)}
                  </select>
                )}
                <div className="tm-search-compact">
                  <Search size={13} />
                  <Input
                    value={cornerQuery}
                    onChange={e => setCornerQuery(e.target.value)}
                    placeholder={t('Mode / Corner 검색…')}
                    aria-label={t('Mode 또는 Corner 검색')}
                  />
                </div>
                <div className="tm-seg-group" role="group" aria-label={t('대분류 표시 범위')}>
                  <button
                    type="button"
                    className={`tm-seg-btn${catGroup === 'all' ? ' is-active' : ''}`}
                    onClick={() => setCatGroup('all')}
                  >
                    {t('전체 10개')}
                  </button>
                  <button
                    type="button"
                    className={`tm-seg-btn${catGroup === 'timing' ? ' is-active' : ''}`}
                    onClick={() => setCatGroup('timing')}
                  >
                    Setup / Hold
                  </button>
                  <button
                    type="button"
                    className={`tm-seg-btn${catGroup === 'drv_si' ? ' is-active' : ''}`}
                    onClick={() => setCatGroup('drv_si')}
                  >
                    MTTV / Cap / CPC / gnoise / min_pulse
                  </button>
                </div>
              </div>
              <span className="tm-uniq-hint">{uniqSourceNote}</span>
            </div>

            <div className="tm-signoff-wrap">
              <table className="tm-signoff-table">
                <thead>
                  <tr className="tm-sg-head-major">
                    <th rowSpan={2} className="tm-sg-sticky-mode">Mode</th>
                    <th rowSpan={2} className="tm-sg-sticky-corner">Corner</th>
                    {visibleCategories.map((cat, idx) => (
                      <th
                        key={cat.key}
                        colSpan={3}
                        className={`tm-sg-major-th is-group-start${idx % 2 === 1 ? ' is-band-alt' : ''}`}
                      >
                        <span className="tm-sg-major-name">{cat.label}</span>
                        <span className="tm-sg-unit-tag">{signoffCategoryUnitLabel(cat.key, unitMode)}</span>
                      </th>
                    ))}
                  </tr>
                  <tr className="tm-sg-head-sub">
                    {visibleCategories.map((cat, idx) => {
                      const band = idx % 2 === 1 ? ' is-band-alt' : ''
                      return (
                        <th key={`${cat.key}-wns`} className={`tm-sg-sub-th is-group-start${band}`}>WNS</th>
                      )
                    }).flatMap((wnsEl, idx) => {
                      const cat = visibleCategories[idx]
                      const band = idx % 2 === 1 ? ' is-band-alt' : ''
                      return [
                        wnsEl,
                        <th key={`${cat.key}-tns`} className={`tm-sg-sub-th${band}`}>TNS</th>,
                        <th key={`${cat.key}-nvp`} className={`tm-sg-sub-th${band}`}>NVP</th>,
                      ]
                    })}
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.map(row => (
                    <tr key={`${row.mode}\0${row.corner}\0${row.scenario}`} className="tm-sg-row">
                      <th className="tm-sg-sticky-mode tm-mono" title={row.mode}>{row.mode}</th>
                      <th className="tm-sg-sticky-corner tm-mono" title={row.scenario}>
                        <span className="tm-sg-corner-txt">{row.corner}</span>
                      </th>
                      {visibleCategories.flatMap((cat, idx) => {
                        const cell = row.metrics[cat.key]
                        const band = idx % 2 === 1 ? ' is-band-alt' : ''
                        const canDrill = Boolean(cat.endpointCheck && hasCellValue(cell))
                        const wnsCls = wnsSeverityClass(cell, cat.key)
                        const nvpCls = nvpSeverityClass(cell?.nvp)
                        const handleDrill = canDrill
                          ? () => onSelectScenarioGroup(row.scenario, cat.endpointCheck!, 'ALL', cat.endpointPathFilter || 'all')
                          : undefined
                        const tip = hasCellValue(cell)
                          ? `${row.mode} / ${row.corner} · ${cat.label}\nWNS: ${formatSignoffSlack(cell?.wns, cat.key, unitMode, { showUnit: true })}\nTNS: ${formatSignoffSlack(cell?.tns, cat.key, unitMode, { showUnit: true })}\nNVP: ${cell?.nvp ?? '—'}${canDrill ? '\n' + t('클릭해 위반 엔드포인트 보기') : ''}`
                          : `${row.mode} / ${row.corner} · ${cat.label}: N/A`
                        return [
                          <td
                            key={`${cat.key}-wns`}
                            className={`tm-sg-cell is-group-start${band} ${wnsCls}${canDrill ? ' is-drillable' : ''}`}
                            title={tip}
                            onClick={handleDrill}
                          >
                            {formatSignoffSlack(cell?.wns, cat.key, unitMode)}
                          </td>,
                          <td
                            key={`${cat.key}-tns`}
                            className={`tm-sg-cell${band} ${wnsCls}${canDrill ? ' is-drillable' : ''}`}
                            title={tip}
                            onClick={handleDrill}
                          >
                            {formatSignoffSlack(cell?.tns, cat.key, unitMode, { compactTns: true })}
                          </td>,
                          <td
                            key={`${cat.key}-nvp`}
                            className={`tm-sg-cell${band} ${nvpCls}${canDrill ? ' is-drillable' : ''}`}
                            title={tip}
                            onClick={handleDrill}
                          >
                            {cell?.nvp !== null && cell?.nvp !== undefined ? cell.nvp.toLocaleString() : '—'}
                          </td>,
                        ]
                      })}
                    </tr>
                  ))}
                  {filteredRows.length === 0 && (
                    <tr>
                      <td colSpan={2 + visibleCategories.length * 3} className="tm-empty-cell">
                        {t('조건에 맞는 Mode × Corner 행이 없습니다.')}
                      </td>
                    </tr>
                  )}
                </tbody>
                <tfoot>
                  {isFiltered && (
                    <tr className="tm-sg-foot-row is-subset-total">
                      <th colSpan={2} className="tm-sg-sticky-foot">
                        {t('필터 합계 ({{count}})', { count: filteredRows.length })}
                      </th>
                      {visibleCategories.flatMap((cat, idx) => {
                        const cell = filteredTotal[cat.key]
                        const band = idx % 2 === 1 ? ' is-band-alt' : ''
                        return [
                          <td key={`sub-${cat.key}-wns`} className={`tm-sg-cell is-group-start${band} ${wnsSeverityClass(cell, cat.key)}`}>
                            {formatSignoffSlack(cell?.wns, cat.key, unitMode)}
                          </td>,
                          <td key={`sub-${cat.key}-tns`} className={`tm-sg-cell${band} ${wnsSeverityClass(cell, cat.key)}`}>
                            {formatSignoffSlack(cell?.tns, cat.key, unitMode, { compactTns: true })}
                          </td>,
                          <td key={`sub-${cat.key}-nvp`} className={`tm-sg-cell${band} ${nvpSeverityClass(cell?.nvp)}`}>
                            {cell?.nvp !== null && cell?.nvp !== undefined ? cell.nvp.toLocaleString() : '—'}
                          </td>,
                        ]
                      })}
                    </tr>
                  )}
                  <tr className="tm-sg-foot-row is-total">
                    <th colSpan={2} className="tm-sg-sticky-foot" title={t('전 시나리오 합산 (WNS 최악값 · TNS 합계 · NVP 합계)')}>
                      <span>Total</span>
                      <small className="tm-sg-foot-sub">{t('합산')}</small>
                    </th>
                    {visibleCategories.flatMap((cat, idx) => {
                      const cell = signoff.total[cat.key]
                      const band = idx % 2 === 1 ? ' is-band-alt' : ''
                      return [
                        <td key={`tot-${cat.key}-wns`} className={`tm-sg-cell is-group-start${band} ${wnsSeverityClass(cell, cat.key)}`}>
                          {formatSignoffSlack(cell?.wns, cat.key, unitMode)}
                        </td>,
                        <td key={`tot-${cat.key}-tns`} className={`tm-sg-cell${band} ${wnsSeverityClass(cell, cat.key)}`}>
                          {formatSignoffSlack(cell?.tns, cat.key, unitMode, { compactTns: true })}
                        </td>,
                        <td key={`tot-${cat.key}-nvp`} className={`tm-sg-cell${band} ${nvpSeverityClass(cell?.nvp)}`}>
                          {cell?.nvp !== null && cell?.nvp !== undefined ? cell.nvp.toLocaleString() : '—'}
                        </td>,
                      ]
                    })}
                  </tr>
                  <tr className="tm-sg-foot-row is-total-uniq">
                    <th colSpan={2} className="tm-sg-sticky-foot" title={t('전 시나리오 통합 Endpoint 기준 Worst Uniquify')}>
                      <span>Total(uniq)</span>
                      <small className="tm-sg-foot-sub">EP worst</small>
                    </th>
                    {visibleCategories.flatMap((cat, idx) => {
                      const cell = signoff.total_uniq[cat.key]
                      const band = idx % 2 === 1 ? ' is-band-alt' : ''
                      const canDrill = Boolean(cat.endpointCheck && hasCellValue(cell))
                      const handleDrill = canDrill
                        ? () => onSelectScenarioGroup('__ALL_WORST__', cat.endpointCheck!, 'ALL', cat.endpointPathFilter || 'all')
                        : undefined
                      const tip = hasCellValue(cell)
                        ? `Total(uniq) · ${cat.label}\nWNS: ${formatSignoffSlack(cell?.wns, cat.key, unitMode, { showUnit: true })}\nTNS: ${formatSignoffSlack(cell?.tns, cat.key, unitMode, { showUnit: true })}\nNVP: ${cell?.nvp ?? '—'}${canDrill ? '\n' + t('클릭해 전 시나리오 Worst 엔드포인트 보기') : ''}`
                        : `Total(uniq) · ${cat.label}: N/A`
                      return [
                        <td
                          key={`uniq-${cat.key}-wns`}
                          className={`tm-sg-cell is-group-start${band} ${wnsSeverityClass(cell, cat.key)}${canDrill ? ' is-drillable' : ''}`}
                          title={tip}
                          onClick={handleDrill}
                        >
                          {formatSignoffSlack(cell?.wns, cat.key, unitMode)}
                        </td>,
                        <td
                          key={`uniq-${cat.key}-tns`}
                          className={`tm-sg-cell${band} ${wnsSeverityClass(cell, cat.key)}${canDrill ? ' is-drillable' : ''}`}
                          title={tip}
                          onClick={handleDrill}
                        >
                          {formatSignoffSlack(cell?.tns, cat.key, unitMode, { compactTns: true })}
                        </td>,
                        <td
                          key={`uniq-${cat.key}-nvp`}
                          className={`tm-sg-cell${band} ${nvpSeverityClass(cell?.nvp)}${canDrill ? ' is-drillable' : ''}`}
                          title={tip}
                          onClick={handleDrill}
                        >
                          {cell?.nvp !== null && cell?.nvp !== undefined ? cell.nvp.toLocaleString() : '—'}
                        </td>,
                      ]
                    })}
                  </tr>
                </tfoot>
              </table>
            </div>
          </>
        ) : (
          <>
            <div className="tm-signoff-toolbar">
              <div className="tm-signoff-filters">
                <div className="tm-seg-group" role="group" aria-label={t('체크 타입 필터')}>
                  {(['all', 'setup', 'hold'] as const).map(k => (
                    <button
                      key={k}
                      type="button"
                      className={`tm-seg-btn${pgCheckFilter === k ? ' is-active' : ''}`}
                      onClick={() => setPgCheckFilter(k)}
                    >
                      {k === 'all' ? t('전체') : k === 'setup' ? 'Setup' : 'Hold'}
                    </button>
                  ))}
                </div>
                <select
                  className="tm-select tm-select-sm"
                  aria-label={t('시나리오 필터')}
                  value={pgScenarioFilter}
                  onChange={e => setPgScenarioFilter(e.target.value)}
                >
                  <option value="ALL">{t('전체 시나리오 ({{scenarioCount}})', { scenarioCount: detail.kpi.scenario_count })}</option>
                  {detail.kpi.scenarios.map(sc => (
                    <option key={sc} value={sc}>{sc}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="tm-table-scroll">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('시나리오 (Mode × Corner)')}</TableHead>
                    <TableHead>{t('체크')}</TableHead>
                    <TableHead>Path Group</TableHead>
                    <TableHead className="tm-num">WNS</TableHead>
                    <TableHead className="tm-num">TNS</TableHead>
                    <TableHead className="tm-num">NVP</TableHead>
                    <TableHead className="tm-num">Eff. / Target Freq</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredQor.map((row, idx) => {
                    const isSetup = row.check_type === 'setup' || row.check_type === 'setup_io' || row.check_type === 'setup_r2r'
                    const effMhz = row.target_period_ps && isSetup
                      ? (1_000_000 / (row.target_period_ps - Math.min(0, row.wns_ps))).toFixed(1)
                      : null
                    const tgtMhz = row.target_period_ps ? (1_000_000 / row.target_period_ps).toFixed(0) : null
                    const unitCat: SignoffCategoryKey =
                      row.check_type === 'max_cap' ? 'max_cap' : row.check_type === 'gnoise' ? 'gnoise' : 'setup_r2r'
                    return (
                      <TableRow
                        key={`${row.scenario}-${row.check_type}-${row.path_group}-${idx}`}
                        className="tm-clickable-row"
                        onClick={() => onSelectScenarioGroup(row.scenario, row.check_type, row.path_group, 'all')}
                      >
                        <TableCell className="tm-mono tm-sc-cell">{row.scenario}</TableCell>
                        <TableCell>
                          <Badge variant={row.check_type.startsWith('hold') ? 'outline' : 'secondary'}>
                            {row.check_type.toUpperCase()}
                          </Badge>
                        </TableCell>
                        <TableCell className="tm-mono">{row.path_group}</TableCell>
                        <TableCell className={`tm-num tm-mono ${row.wns_ps < -50 ? 'tm-val-crit' : row.wns_ps < 0 ? 'tm-val-warn' : 'tm-val-ok'}`}>
                          {formatSignoffSlack(row.wns_ps, unitCat, unitMode, { showUnit: true })}
                        </TableCell>
                        <TableCell className={`tm-num tm-mono ${row.tns_ps < -50 ? 'tm-val-crit' : row.tns_ps < 0 ? 'tm-val-warn' : 'tm-val-ok'}`}>
                          {formatSignoffSlack(row.tns_ps, unitCat, unitMode, { compactTns: true, showUnit: true })}
                        </TableCell>
                        <TableCell className="tm-num tm-mono">{row.nvp.toLocaleString()}</TableCell>
                        <TableCell className="tm-num tm-mono tm-muted">
                          {effMhz ? `${effMhz} / ${tgtMhz} MHz` : '—'}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                  {filteredQor.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={7} className="tm-empty-cell">{t('조건에 맞는 QoR 행이 없습니다.')}</TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </section>

      <section className="tm-overall-subgrid" aria-label={t('보조 Timing 분석 요약')}>
        <div className="tm-card">
          <div className="tm-card-head">
            <h3><Gauge size={16} /> {t('Slack 분포 히스토그램 ({{checkFilter}})', { checkFilter: histCheck === 'hold' ? 'Hold' : 'Setup' })}</h3>
            <div className="tm-seg-group" role="group" aria-label={t('히스토그램 체크 선택')}>
              <button type="button" className={`tm-seg-btn${histCheck === 'setup' ? ' is-active' : ''}`} onClick={() => setHistCheck('setup')}>Setup</button>
              <button type="button" className={`tm-seg-btn${histCheck === 'hold' ? ' is-active' : ''}`} onClick={() => setHistCheck('hold')}>Hold</button>
            </div>
          </div>
          <div className="tm-hist-list">
            {histLabels.map((lbl, idx) => {
              const count = activeHist?.[idx] || 0
              const pct = Math.round((count / maxBucket) * 100)
              return (
                <div key={lbl} className="tm-hist-row">
                  <span className="tm-mono tm-hist-label">{lbl}</span>
                  <div className="tm-hist-track">
                    <div
                      className={`tm-hist-bar${idx >= 4 ? ' is-crit' : idx >= 2 ? ' is-warn' : ''}`}
                      style={{ width: `${count > 0 ? Math.max(4, pct) : 0}%` }}
                    />
                  </div>
                  <span className="tm-mono tm-hist-cnt">{count.toLocaleString()}</span>
                </div>
              )
            })}
          </div>
        </div>

        <div className="tm-card">
          <div className="tm-card-head">
            <h3>{t('목표 Spec 판정')}</h3>
            {detail.spec_eval.status === 'PASS' ? (
              <span className="tm-spec-pass"><CheckCircle2 size={15} /> PASS</span>
            ) : (
              <span className="tm-spec-fail"><AlertTriangle size={15} /> FAIL ({detail.spec_eval.violations.length})</span>
            )}
          </div>
          {detail.spec_eval.violations.length === 0 ? (
            <p className="tm-muted">{detail.spec_eval.has_spec ? t('모든 설정된 Timing/DRV 목표를 충족합니다.') : t('블록 Spec 미설정 상태입니다. 상단 Spec 설정 버튼으로 기준을 등록하세요.')}</p>
          ) : (
            <ul className="tm-spec-viol-list">
              {detail.spec_eval.violations.map(v => {
                const isLegacyPs = v.unit === 'ps'
                const actualDisp = isLegacyPs
                  ? formatPsAsNs(v.actual, { unit: false })
                  : v.unit === 'ns'
                    ? formatNsValue(v.actual, { unit: false })
                    : String(v.actual)
                const limitDisp = isLegacyPs
                  ? formatPsAsNs(v.limit, { unit: false })
                  : v.unit === 'ns'
                    ? formatNsValue(v.limit, { unit: false })
                    : String(v.limit)
                const unitDisp = isLegacyPs ? 'ns' : v.unit
                const metricDisp = isLegacyPs ? v.metric.replace(/_ps$/, '_ns') : v.metric
                return (
                  <li key={v.metric}>
                    <span className="tm-mono">{metricDisp}</span>
                    <span>
                      <b className="tm-val-crit">{actualDisp}</b> {t('/ 목표 {{limit}} {{unit}}', { limit: limitDisp, unit: unitDisp })}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <div className="tm-card">
          <div className="tm-card-head">
            <h3>{t('버전 · STA 실행 요약')}</h3>
            <Badge variant="outline">{detail.tool_name} {detail.tool_version || ''}</Badge>
          </div>
          <div className="tm-meta-kv-list">
            <div><span>{t('유효 / 목표 주파수')}</span><b className="tm-mono">{detail.kpi.effective_freq_mhz ? `${detail.kpi.effective_freq_mhz} / ${detail.kpi.target_freq_mhz ?? '—'} MHz` : '—'}</b></div>
            <div><span>{t('최악 Setup 시나리오')}</span><b className="tm-mono">{detail.kpi.worst_setup_scenario || '—'}{detail.kpi.worst_setup_group ? ` (${detail.kpi.worst_setup_group})` : ''}</b></div>
            <div><span>{t('최악 Hold 시나리오')}</span><b className="tm-mono">{detail.kpi.worst_hold_scenario || '—'}{detail.kpi.worst_hold_group ? ` (${detail.kpi.worst_hold_group})` : ''}</b></div>
            <div><span>{t('시나리오 / Path Group')}</span><b className="tm-mono">{t('{{sc}}개 / {{pg}}개', { sc: signoff.rows.length || detail.kpi.scenario_count, pg: detail.kpi.path_group_count })}</b></div>
          </div>
        </div>
      </section>
    </div>
  )
}
