import { useEffect, useState } from 'react'
import { ArrowDownRight, ArrowUpRight, TrendingUp } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { TimingDiffResponse, TimingDiffStatus, TimingVersionItem } from './types'

function fmtNum(val: string | number | null | undefined, digits = 1): string {
  if (val === null || val === undefined || val === '') return '—'
  const n = Number(val)
  if (!Number.isFinite(n)) return String(val)
  return n.toLocaleString(undefined, { maximumFractionDigits: digits })
}

export function TimingTrendCompare({
  versions,
  currentId,
  baselineId,
  onSelectBaseline,
  onQueryDiff,
}: {
  versions: TimingVersionItem[]
  currentId: string
  baselineId: string
  onSelectBaseline: (id: string) => void
  onQueryDiff: (
    baselineVersionId: string,
    status: 'ALL' | TimingDiffStatus,
    signal?: AbortSignal,
  ) => Promise<TimingDiffResponse | null>
}) {
  const [diffFilter, setDiffFilter] = useState<'ALL' | TimingDiffStatus>('ALL')
  const [diffResult, setDiffResult] = useState<TimingDiffResponse | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState('')

  useEffect(() => {
    if (!currentId || !baselineId || currentId === baselineId) {
      setDiffResult(null)
      setDiffError('')
      setDiffLoading(false)
      return
    }
    const ctrl = new AbortController()
    setDiffLoading(true)
    setDiffError('')
    void onQueryDiff(baselineId, diffFilter, ctrl.signal)
      .then(res => {
        if (!ctrl.signal.aborted) setDiffResult(res)
      })
      .catch(e => {
        if (!ctrl.signal.aborted) {
          setDiffResult(null)
          setDiffError(e instanceof Error ? e.message : 'ECO Diff 조회 실패')
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDiffLoading(false)
      })
    return () => ctrl.abort()
  }, [currentId, baselineId, diffFilter, onQueryDiff])

  // SVG trend polyline for Setup WNS across stages
  const wnsPoints = versions.map(v => v.kpi.setup_wns_ps ?? 0)
  const minWns = Math.min(-20, ...wnsPoints)
  const maxWns = Math.max(10, ...wnsPoints)
  const chartW = 760
  const chartH = 150
  const padX = 48
  const padY = 20
  const mapX = (i: number) =>
    versions.length <= 1 ? chartW / 2 : padX + (i / (versions.length - 1)) * (chartW - padX * 2)
  const mapY = (v: number) =>
    padY + ((maxWns - v) / Math.max(1, maxWns - minWns)) * (chartH - padY * 2)
  const zeroY = mapY(0)

  const filteredDiff = diffResult?.items || []

  return (
    <div className="tm-trend-layout">
      <div className="tm-card">
        <div className="tm-card-head">
          <div>
            <h3><TrendingUp size={16} /> Stage · ECO 통합 PPA 추이 (Timing + Area + Power)</h3>
            <p className="tm-muted">동일 블록의 스테이지/ECO별 Setup·Hold WNS/TNS/DRV와 Area/Power 트레이드오프를 한눈에 비교합니다.</p>
          </div>
        </div>

        {versions.length >= 2 && (
          <div className="tm-chart-wrap">
            <svg viewBox={`0 0 ${chartW} ${chartH}`} className="tm-trend-svg" role="img" aria-label="Setup WNS 추이 그래프">
              <line x1={padX} x2={chartW - padX} y1={zeroY} y2={zeroY} stroke="#16a34a" strokeDasharray="4 4" strokeOpacity={0.6} />
              <text x={8} y={zeroY + 4} fontSize="10" fill="#16a34a">0 ps</text>
              <polyline
                fill="none"
                stroke="#2563eb"
                strokeWidth={2.5}
                points={versions.map((v, i) => `${mapX(i)},${mapY(v.kpi.setup_wns_ps ?? 0)}`).join(' ')}
              />
              {versions.map((v, i) => {
                const cx = mapX(i)
                const cy = mapY(v.kpi.setup_wns_ps ?? 0)
                const isCurr = v.id === currentId
                return (
                  <g key={v.id}>
                    <circle cx={cx} cy={cy} r={isCurr ? 6 : 4} fill={isCurr ? '#dc2626' : '#2563eb'} />
                    <text x={cx} y={chartH - 4} textAnchor="middle" fontSize="10" fill="currentColor">
                      {v.design_stage || v.eco_num || v.version_label}
                    </text>
                    <text x={cx} y={Math.max(12, cy - 9)} textAnchor="middle" fontSize="10" fill="currentColor">
                      {(v.kpi.setup_wns_ps ?? 0).toFixed(0)}ps
                    </text>
                  </g>
                )
              })}
            </svg>
          </div>
        )}

        <div className="tm-table-scroll">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>버전 · Stage</TableHead>
                <TableHead className="tm-num">Setup WNS</TableHead>
                <TableHead className="tm-num">Setup TNS (NVP)</TableHead>
                <TableHead className="tm-num">Hold WNS (NVP)</TableHead>
                <TableHead className="tm-num">DRV</TableHead>
                <TableHead className="tm-num">Area (um²)</TableHead>
                <TableHead className="tm-num">Power (mW)</TableHead>
                <TableHead>Spec</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {versions.map(v => (
                <TableRow key={v.id} className={v.id === currentId ? 'is-selected' : ''}>
                  <TableCell className="tm-mono">
                    {v.version_label}
                    {v.id === currentId && <Badge variant="secondary" className="tm-ml">현재</Badge>}
                  </TableCell>
                  <TableCell className={`tm-num tm-mono ${(v.kpi.setup_wns_ps ?? 0) < 0 ? 'tm-val-warn' : 'tm-val-ok'}`}>
                    {v.kpi.setup_wns_ps !== null ? `${v.kpi.setup_wns_ps.toFixed(1)} ps` : '—'}
                  </TableCell>
                  <TableCell className="tm-num tm-mono">
                    {v.kpi.setup_tns_ps !== null ? `${v.kpi.setup_tns_ps.toFixed(0)} ps (${v.kpi.setup_nvp})` : '—'}
                  </TableCell>
                  <TableCell className={`tm-num tm-mono ${(v.kpi.hold_wns_ps ?? 0) < 0 ? 'tm-val-crit' : 'tm-val-ok'}`}>
                    {v.kpi.hold_wns_ps !== null ? `${v.kpi.hold_wns_ps.toFixed(1)} ps (${v.kpi.hold_nvp})` : '—'}
                  </TableCell>
                  <TableCell className="tm-num tm-mono">{v.kpi.drv_total_count}</TableCell>
                  <TableCell className="tm-num tm-mono">{fmtNum(v.ppa?.total_area, 0)}</TableCell>
                  <TableCell className="tm-num tm-mono">{fmtNum(v.ppa?.pwr_all_total_mw, 1)}</TableCell>
                  <TableCell>
                    <Badge variant={v.spec_eval.status === 'PASS' ? 'secondary' : 'destructive'}>
                      {v.spec_eval.status}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </div>

      <div className="tm-card">
        <div className="tm-card-head">
          <div>
            <h3>ECO · 버전 간 엔드포인트 Diff</h3>
            <p className="tm-muted">기준 버전과 현재 버전의 위반 엔드포인트를 서버에서 대조해 상위 신규 위반·악화·개선·해소 패스를 분류합니다.</p>
          </div>
          <select
            className="tm-select"
            aria-label="비교 기준 버전"
            value={baselineId}
            onChange={e => onSelectBaseline(e.target.value)}
          >
            <option value="">기준 버전 선택…</option>
            {versions.filter(v => v.id !== currentId).map(v => (
              <option key={v.id} value={v.id}>{v.version_label}</option>
            ))}
          </select>
        </div>

        {diffError ? (
          <p className="tm-val-crit">{diffError}</p>
        ) : diffLoading && !diffResult ? (
          <p className="tm-muted">ECO 엔드포인트 Diff를 계산하는 중입니다…</p>
        ) : !diffResult ? (
          <p className="tm-muted">비교 기준 버전을 선택하면(양쪽 모두 `DATIM1` 팩 보유 시) 엔드포인트별 Slack 변화가 계산됩니다.</p>
        ) : (
          <>
            <div className="tm-diff-pills">
              {(['ALL', 'NEW', 'WORSENED', 'IMPROVED', 'FIXED'] as const).map(st => {
                const cnt = st === 'ALL' ? diffResult.total_all : diffResult.counts[st]
                return (
                  <button
                    key={st}
                    type="button"
                    className={`tm-diff-pill is-${st.toLowerCase()}${diffFilter === st ? ' is-active' : ''}`}
                    onClick={() => setDiffFilter(st)}
                  >
                    {st === 'ALL' ? '전체' : st === 'NEW' ? '신규 위반' : st === 'WORSENED' ? '악화' : st === 'IMPROVED' ? '개선' : '해소'} ({cnt})
                  </button>
                )
              })}
            </div>

            <div className="tm-table-scroll">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>상태</TableHead>
                    <TableHead>시나리오 · 그룹</TableHead>
                    <TableHead>Endpoint</TableHead>
                    <TableHead className="tm-num">기준 Slack</TableHead>
                    <TableHead className="tm-num">현재 Slack</TableHead>
                    <TableHead className="tm-num">변화량</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredDiff.map(r => (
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
                      <TableCell className="tm-num tm-mono">{r.base_slack_ps !== null ? `${r.base_slack_ps.toFixed(1)} ps` : '—'}</TableCell>
                      <TableCell className="tm-num tm-mono">{r.curr_slack_ps !== null ? `${r.curr_slack_ps.toFixed(1)} ps` : '—'}</TableCell>
                      <TableCell className={`tm-num tm-mono ${(r.delta_ps ?? 0) < 0 ? 'tm-val-crit' : 'tm-val-ok'}`}>
                        {r.delta_ps !== null ? (
                          <span className="tm-delta-inline">
                            {r.delta_ps < 0 ? <ArrowDownRight size={13} /> : <ArrowUpRight size={13} />}
                            {r.delta_ps > 0 ? '+' : ''}{r.delta_ps.toFixed(1)} ps
                          </span>
                        ) : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                  {filteredDiff.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="tm-empty-cell">해당 분류의 변화 패스가 없습니다.</TableCell>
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
