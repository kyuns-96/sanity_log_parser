import { useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Gauge } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { TimingCheckType, TimingVersionDetail } from './types'

function fmtPs(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—'
  return `${v > 0 ? '+' : ''}${v.toFixed(1)} ps`
}

function slackToneClass(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'tm-val-muted'
  if (v < -50) return 'tm-val-crit'
  if (v < 0) return 'tm-val-warn'
  return 'tm-val-ok'
}

export function TimingQorMatrix({
  detail,
  onSelectScenarioGroup,
}: {
  detail: TimingVersionDetail
  onSelectScenarioGroup: (scenario: string, checkType: TimingCheckType, pathGroup: string) => void
}) {
  const [checkFilter, setCheckFilter] = useState<'all' | 'setup' | 'hold'>('all')
  const [scenarioFilter, setScenarioFilter] = useState<string>('ALL')

  const filteredQor = useMemo(() => {
    return detail.qor_rows.filter(r => {
      if (checkFilter !== 'all' && r.check_type !== checkFilter) return false
      if (scenarioFilter !== 'ALL' && r.scenario !== scenarioFilter) return false
      return true
    })
  }, [detail.qor_rows, checkFilter, scenarioFilter])

  const histLabels = detail.kpi.histogram_labels || ['0..-10ps', '-10..-25ps', '-25..-50ps', '-50..-100ps', '-100..-250ps', '<-250ps']
  const activeHist = checkFilter === 'hold' ? detail.kpi.hold_histogram : detail.kpi.setup_histogram
  const maxBucket = Math.max(1, ...(activeHist || [0]))

  return (
    <div className="tm-qor-layout">
      <div className="tm-card tm-qor-main">
        <div className="tm-card-head">
          <div>
            <h3>시나리오 · Path Group별 QoR 매트릭스</h3>
            <p className="tm-muted">행을 클릭하면 해당 시나리오/그룹의 위반 엔드포인트 테이블로 바로 이동합니다.</p>
          </div>
          <div className="tm-controls">
            <div className="tm-seg-group" role="group" aria-label="체크 타입 필터">
              {(['all', 'setup', 'hold'] as const).map(k => (
                <button
                  key={k}
                  type="button"
                  className={`tm-seg-btn${checkFilter === k ? ' is-active' : ''}`}
                  onClick={() => setCheckFilter(k)}
                >
                  {k === 'all' ? '전체' : k === 'setup' ? 'Setup' : 'Hold'}
                </button>
              ))}
            </div>
            <select
              className="tm-select"
              aria-label="시나리오 필터"
              value={scenarioFilter}
              onChange={e => setScenarioFilter(e.target.value)}
            >
              <option value="ALL">전체 시나리오 ({detail.kpi.scenario_count})</option>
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
                <TableHead>시나리오 (Mode × Corner)</TableHead>
                <TableHead>체크</TableHead>
                <TableHead>Path Group</TableHead>
                <TableHead className="tm-num">WNS</TableHead>
                <TableHead className="tm-num">TNS</TableHead>
                <TableHead className="tm-num">NVP</TableHead>
                <TableHead className="tm-num">Target / Eff. Freq</TableHead>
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
                    <TableCell className={`tm-num tm-mono ${slackToneClass(row.wns_ps)}`}>{fmtPs(row.wns_ps)}</TableCell>
                    <TableCell className={`tm-num tm-mono ${slackToneClass(row.tns_ps)}`}>{fmtPs(row.tns_ps)}</TableCell>
                    <TableCell className="tm-num tm-mono">{row.nvp.toLocaleString()}</TableCell>
                    <TableCell className="tm-num tm-mono tm-muted">
                      {effMhz ? `${effMhz} / ${tgtMhz} MHz` : '—'}
                    </TableCell>
                  </TableRow>
                )
              })}
              {filteredQor.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="tm-empty-cell">조건에 맞는 QoR 행이 없습니다.</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      <div className="tm-qor-side">
        <div className="tm-card">
          <div className="tm-card-head">
            <h3><Gauge size={16} /> Slack 분포 히스토그램 ({checkFilter === 'hold' ? 'Hold' : 'Setup'})</h3>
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
              총 {detail.kpi.drv_total_count.toLocaleString()}건
            </Badge>
          </div>
          {detail.drv_rows.length === 0 ? (
            <p className="tm-muted">업로드된 DRV 요약이 없습니다.</p>
          ) : (
            <div className="tm-drv-list">
              {detail.drv_rows.map(drv => (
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
            </div>
          )}
        </div>

        <div className="tm-card">
          <div className="tm-card-head">
            <h3>목표 Spec 판정</h3>
            {detail.spec_eval.status === 'PASS' ? (
              <span className="tm-spec-pass"><CheckCircle2 size={15} /> PASS</span>
            ) : (
              <span className="tm-spec-fail"><AlertTriangle size={15} /> FAIL ({detail.spec_eval.violations.length})</span>
            )}
          </div>
          {detail.spec_eval.violations.length === 0 ? (
            <p className="tm-muted">{detail.spec_eval.has_spec ? '모든 설정된 Timing/DRV 목표를 충족합니다.' : '블록 Spec 미설정 상태입니다. 상단 Spec 설정 버튼으로 기준을 등록하세요.'}</p>
          ) : (
            <ul className="tm-spec-viol-list">
              {detail.spec_eval.violations.map(v => (
                <li key={v.metric}>
                  <span className="tm-mono">{v.metric}</span>
                  <span>
                    <b className="tm-val-crit">{v.actual}</b> / 목표 {v.limit} {v.unit}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}
