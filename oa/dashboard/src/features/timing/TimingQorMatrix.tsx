import { useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Gauge, Grid3x3, LayoutGrid, Table2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { inferModeCorner } from './timingBinaryPack'
import { formatNsValue, formatPsAsNs, formatPsAsNsCompact, normalizeHistogramLabelsToNs } from './timingUnits'
import type { TimingCheckType, TimingPathGroupQor, TimingVersionDetail } from './types'
import { useTranslation } from 'react-i18next'

function fmtNs(vPs: number | null | undefined): string {
  return formatPsAsNs(vPs, { showPlus: true })
}

function slackToneClass(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'tm-val-muted'
  if (v < -50) return 'tm-val-crit'
  if (v < 0) return 'tm-val-warn'
  return 'tm-val-ok'
}

function matrixCellTone(wns: number | null, nvp: number): string {
  if (wns === null) return 'is-na'
  if (wns < -80 || nvp >= 500) return 'is-crit'
  if (wns < -20 || nvp >= 50) return 'is-high'
  if (wns < 0 || nvp > 0) return 'is-warn'
  return 'is-ok'
}

interface MatrixCellAgg {
  scenario: string
  mode: string
  corner: string
  pvt?: string
  rc?: string
  setupWns: number | null
  setupTns: number
  setupNvp: number
  holdWns: number | null
  holdTns: number
  holdNvp: number
  worstGroup: string
}

export function TimingQorMatrix({
  detail,
  onSelectScenarioGroup,
  onOpenFloorplan,
}: {
  detail: TimingVersionDetail
  onSelectScenarioGroup: (scenario: string, checkType: TimingCheckType | 'all', pathGroup: string) => void
  onOpenFloorplan?: (opts?: { scenario?: string; checkType?: TimingCheckType }) => void
}) {
  const { t } = useTranslation()
  const [checkFilter, setCheckFilter] = useState<'all' | 'setup' | 'hold'>('all')
  const [scenarioFilter, setScenarioFilter] = useState<string>('ALL')
  const [viewMode, setViewMode] = useState<'matrix' | 'table'>(() => (detail.kpi.scenario_count >= 2 ? 'matrix' : 'table'))
  const [matrixMetric, setMatrixMetric] = useState<'setup' | 'hold' | 'both'>('both')

  const scenarioMeta = detail.metadata?.scenario_meta

  const matrixModel = useMemo(() => {
    const modeSet = new Set<string>()
    const cornerSet = new Set<string>()
    const cornerRcMap = new Map<string, string>()
    const cellMap = new Map<string, MatrixCellAgg>()

    const upsertRow = (r: TimingPathGroupQor) => {
      const mc = inferModeCorner(r.scenario, scenarioMeta, r.mode, r.corner)
      modeSet.add(mc.mode)
      cornerSet.add(mc.corner)
      if (mc.rc && !cornerRcMap.has(mc.corner)) cornerRcMap.set(mc.corner, mc.rc)
      const key = `${mc.mode}\0${mc.corner}`
      let agg = cellMap.get(key)
      if (!agg) {
        agg = {
          scenario: r.scenario,
          mode: mc.mode,
          corner: mc.corner,
          pvt: mc.pvt,
          rc: mc.rc,
          setupWns: null,
          setupTns: 0,
          setupNvp: 0,
          holdWns: null,
          holdTns: 0,
          holdNvp: 0,
          worstGroup: r.path_group,
        }
        cellMap.set(key, agg)
      }
      if (r.check_type === 'setup' || r.check_type === 'recovery') {
        if (agg.setupWns === null || r.wns_ps < agg.setupWns) {
          agg.setupWns = r.wns_ps
          agg.worstGroup = r.path_group
        }
        agg.setupTns += r.tns_ps
        agg.setupNvp += r.nvp
      } else if (r.check_type === 'hold' || r.check_type === 'removal') {
        if (agg.holdWns === null || r.wns_ps < agg.holdWns) {
          agg.holdWns = r.wns_ps
        }
        agg.holdTns += r.tns_ps
        agg.holdNvp += r.nvp
      }
    }

    for (const r of detail.qor_rows) upsertRow(r)
    return {
      modes: Array.from(modeSet).sort(),
      corners: Array.from(cornerSet).sort(),
      cornerRcMap,
      cellMap,
    }
  }, [detail.qor_rows, scenarioMeta])

  const filteredQor = useMemo(() => {
    return detail.qor_rows.filter(r => {
      if (checkFilter !== 'all' && r.check_type !== checkFilter) return false
      if (scenarioFilter !== 'ALL' && r.scenario !== scenarioFilter) return false
      return true
    })
  }, [detail.qor_rows, checkFilter, scenarioFilter])

  const histLabels = normalizeHistogramLabelsToNs(detail.kpi.histogram_labels)
  const activeHist = checkFilter === 'hold' ? detail.kpi.hold_histogram : detail.kpi.setup_histogram
  const maxBucket = Math.max(1, ...(activeHist || [0]))
  const canUseMatrix = matrixModel.modes.length >= 1 && matrixModel.corners.length >= 2

  return (
    <div className="tm-qor-layout">
      <div className="tm-card tm-qor-main">
        <div className="tm-card-head">
          <div>
            <h3>
              {viewMode === 'matrix' && canUseMatrix
                ? t('Mode × Corner 2D QoR 히트맵 매트릭스 ({{modeCount}} Mode × {{cornerCount}} Corner)', { modeCount: matrixModel.modes.length, cornerCount: matrixModel.corners.length })
                : t('시나리오 · Path Group별 QoR 상세 표')}
            </h3>
            <p className="tm-muted">
              {viewMode === 'matrix' && canUseMatrix
                ? t('셀을 클릭하면 해당 시나리오의 CAS 청크만 즉시 로드해 위반 엔드포인트와 전체 Clock/Data 경로를 표시합니다.')
                : t('행을 클릭하면 해당 시나리오/그룹의 위반 엔드포인트 테이블로 바로 이동합니다.')}
            </p>
          </div>
          <div className="tm-controls">
            {canUseMatrix && (
              <div className="tm-seg-group" role="group" aria-label={t('보기 방식')}>
                <button
                  type="button"
                  className={`tm-seg-btn${viewMode === 'matrix' ? ' is-active' : ''}`}
                  onClick={() => setViewMode('matrix')}
                >
                  <Grid3x3 size={13} /> {t('2D 매트릭스')}
                </button>
                <button
                  type="button"
                  className={`tm-seg-btn${viewMode === 'table' ? ' is-active' : ''}`}
                  onClick={() => setViewMode('table')}
                >
                  <Table2 size={13} /> {t('상세 표')}
                </button>
              </div>
            )}

            {viewMode === 'matrix' && canUseMatrix ? (
              <div className="tm-seg-group" role="group" aria-label={t('매트릭스 지표')}>
                {(['both', 'setup', 'hold'] as const).map(k => (
                  <button
                    key={k}
                    type="button"
                    className={`tm-seg-btn${matrixMetric === k ? ' is-active' : ''}`}
                    onClick={() => setMatrixMetric(k)}
                  >
                    {k === 'both' ? 'Setup+Hold' : k === 'setup' ? 'Setup' : 'Hold'}
                  </button>
                ))}
              </div>
            ) : (
              <>
                <div className="tm-seg-group" role="group" aria-label={t('체크 타입 필터')}>
                  {(['all', 'setup', 'hold'] as const).map(k => (
                    <button
                      key={k}
                      type="button"
                      className={`tm-seg-btn${checkFilter === k ? ' is-active' : ''}`}
                      onClick={() => setCheckFilter(k)}
                    >
                      {k === 'all' ? t('전체') : k === 'setup' ? 'Setup' : 'Hold'}
                    </button>
                  ))}
                </div>
                <select
                  className="tm-select"
                  aria-label={t('시나리오 필터')}
                  value={scenarioFilter}
                  onChange={e => setScenarioFilter(e.target.value)}
                >
                  <option value="ALL">{t('전체 시나리오 ({{scenarioCount}})', { scenarioCount: detail.kpi.scenario_count })}</option>
                  {detail.kpi.scenarios.map(sc => (
                    <option key={sc} value={sc}>{sc}</option>
                  ))}
                </select>
              </>
            )}

            {onOpenFloorplan && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onOpenFloorplan({ scenario: scenarioFilter !== 'ALL' ? scenarioFilter : undefined })}
              >
                <LayoutGrid size={13} /> {t('Floorplan에서 보기')}
              </Button>
            )}
          </div>
        </div>

        {viewMode === 'matrix' && canUseMatrix ? (
          <div className="tm-matrix-wrap">
            <table className="tm-mcmm-table">
              <thead>
                <tr>
                  <th className="tm-mcmm-corner-th">Mode \ Corner (ns)</th>
                  {matrixModel.corners.map(c => (
                    <th key={c} className="tm-mcmm-col-th" title={c}>
                      <div className="tm-mono tm-mcmm-col-name">{c}</div>
                      {matrixModel.cornerRcMap.get(c) && (
                        <span className="tm-mcmm-rc-tag">{matrixModel.cornerRcMap.get(c)}</span>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrixModel.modes.map(mode => (
                  <tr key={mode}>
                    <th className="tm-mcmm-mode-th tm-mono">{mode}</th>
                    {matrixModel.corners.map(corner => {
                      const agg = matrixModel.cellMap.get(`${mode}\0${corner}`)
                      if (!agg) {
                        return (
                          <td key={corner} className="tm-mcmm-cell is-na">
                            <span className="tm-muted">N/A</span>
                          </td>
                        )
                      }
                      const primaryWns =
                        matrixMetric === 'setup'
                          ? agg.setupWns
                          : matrixMetric === 'hold'
                            ? agg.holdWns
                            : (agg.setupWns !== null && agg.holdWns !== null
                              ? Math.min(agg.setupWns, agg.holdWns)
                              : (agg.setupWns ?? agg.holdWns))
                      const primaryNvp =
                        matrixMetric === 'setup'
                          ? agg.setupNvp
                          : matrixMetric === 'hold'
                            ? agg.holdNvp
                            : agg.setupNvp + agg.holdNvp
                      const tone = matrixCellTone(primaryWns, primaryNvp)
                      const targetCheck: TimingCheckType | 'all' =
                        matrixMetric === 'setup' ? 'setup' : matrixMetric === 'hold' ? 'hold' : 'all'
                      return (
                        <td key={corner} className={`tm-mcmm-cell ${tone}`}>
                          <button
                            type="button"
                            className="tm-mcmm-cell-btn"
                            title={`${agg.scenario}\nSetup WNS: ${fmtNs(agg.setupWns)} (NVP ${agg.setupNvp})\nHold WNS: ${fmtNs(agg.holdWns)} (NVP ${agg.holdNvp})`}
                            onClick={() => onSelectScenarioGroup(agg.scenario, targetCheck, 'ALL')}
                          >
                            {(matrixMetric === 'both' || matrixMetric === 'setup') && agg.setupWns !== null && (
                              <div className="tm-mcmm-line">
                                <span className="tm-mcmm-tag">S</span>
                                <strong className="tm-mono">{formatPsAsNsCompact(agg.setupWns, { unit: false })}</strong>
                                <span className="tm-mcmm-nvp">({agg.setupNvp})</span>
                              </div>
                            )}
                            {(matrixMetric === 'both' || matrixMetric === 'hold') && agg.holdWns !== null && (
                              <div className="tm-mcmm-line">
                                <span className="tm-mcmm-tag is-hold">H</span>
                                <strong className="tm-mono">{formatPsAsNsCompact(agg.holdWns, { unit: false })}</strong>
                                <span className="tm-mcmm-nvp">({agg.holdNvp})</span>
                              </div>
                            )}
                          </button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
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
                  const effMhz = row.target_period_ps && row.check_type === 'setup'
                    ? (1_000_000 / (row.target_period_ps - Math.min(0, row.wns_ps))).toFixed(1)
                    : null
                  const tgtMhz = row.target_period_ps ? (1_000_000 / row.target_period_ps).toFixed(0) : null
                  return (
                    <TableRow
                      key={`${row.scenario}-${row.check_type}-${row.path_group}-${idx}`}
                      className="tm-clickable-row"
                      onClick={() => onSelectScenarioGroup(row.scenario, row.check_type, row.path_group)}
                    >
                      <TableCell className="tm-mono tm-sc-cell">{row.scenario}</TableCell>
                      <TableCell>
                        <Badge variant={row.check_type === 'hold' ? 'outline' : 'secondary'}>
                          {row.check_type.toUpperCase()}
                        </Badge>
                      </TableCell>
                      <TableCell className="tm-mono">{row.path_group}</TableCell>
                      <TableCell className={`tm-num tm-mono ${slackToneClass(row.wns_ps)}`}>{fmtNs(row.wns_ps)}</TableCell>
                      <TableCell className={`tm-num tm-mono ${slackToneClass(row.tns_ps)}`}>{fmtNs(row.tns_ps)}</TableCell>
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
        )}
      </div>

      <div className="tm-qor-side">
        <div className="tm-card">
          <div className="tm-card-head">
            <h3><Gauge size={16} /> {t('Slack 분포 히스토그램 ({{checkFilter}})', { checkFilter: checkFilter === 'hold' ? 'Hold' : 'Setup' })}</h3>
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
            <h3>DRV (Max Tran / Cap / Fanout / MPW)</h3>
            <Badge variant={detail.kpi.drv_total_count > 0 ? 'destructive' : 'secondary'}>
              {t('총 {{count}}건', { count: detail.kpi.drv_total_count.toLocaleString() })}
            </Badge>
          </div>
          {detail.drv_rows.length === 0 ? (
            <p className="tm-muted">{t('업로드된 DRV 요약이 없습니다.')}</p>
          ) : (
            <div className="tm-drv-list">
              {detail.drv_rows.slice(0, 12).map(drv => (
                <div key={drv.scenario} className="tm-drv-item">
                  <div className="tm-mono tm-drv-sc">{drv.scenario}</div>
                  <div className="tm-drv-metrics">
                    <span>Tran <b>{drv.max_tran_count}</b></span>
                    <span>Cap <b>{drv.max_cap_count}</b></span>
                    <span>Fanout <b>{drv.max_fanout_count}</b></span>
                    <span>MPW <b>{drv.mpw_count}</b></span>
                  </div>
                </div>
              ))}
              {detail.drv_rows.length > 12 && (
                <p className="tm-muted tm-xs">{t('외 {{count}}개 시나리오 DRV 요약 포함', { count: detail.drv_rows.length - 12 })}</p>
              )}
            </div>
          )}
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
      </div>
    </div>
  )
}
