import { useMemo, useState } from 'react'
import { ArrowDownRight, ArrowUpRight, TrendingUp } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { DecodedTimingEndpoint, DecodedTimingPack, TimingVersionItem } from './types'
import { useTranslation } from 'react-i18next'

type DiffStatus = 'NEW' | 'WORSENED' | 'IMPROVED' | 'FIXED' | 'UNCHANGED'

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

export function TimingTrendCompare({
  versions,
  currentId,
  baselineId,
  onSelectBaseline,
  currentPack,
  baselinePack,
}: {
  versions: TimingVersionItem[]
  currentId: string
  baselineId: string
  onSelectBaseline: (id: string) => void
  currentPack: DecodedTimingPack | null
  baselinePack: DecodedTimingPack | null
}) {
  const { t } = useTranslation()
  const [diffFilter, setDiffFilter] = useState<'ALL' | DiffStatus>('ALL')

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

  const filteredDiff = useMemo(() => {
    if (!diffResult) return []
    return diffFilter === 'ALL' ? diffResult.rows : diffResult.rows.filter(r => r.status === diffFilter)
  }, [diffResult, diffFilter])

  return (
    <div className="tm-trend-layout">
      <div className="tm-card">
        <div className="tm-card-head">
          <div>
            <h3><TrendingUp size={16} /> {t('Stage · ECO 통합 PPA 추이 (Timing + Area + Power)')}</h3>
            <p className="tm-muted">{t('동일 블록의 스테이지/ECO별 Setup·Hold WNS/TNS/DRV와 Area/Power 트레이드오프를 한눈에 비교합니다.')}</p>
          </div>
        </div>

        {versions.length >= 2 && (
          <div className="tm-chart-wrap">
            <svg viewBox={`0 0 ${chartW} ${chartH}`} className="tm-trend-svg" role="img" aria-label={t('Setup WNS 추이 그래프')}>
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
                      <title>{v.design_stage || v.eco_num || v.version_label}</title>
                      {shortAxisLabel(v.design_stage || v.eco_num || v.version_label)}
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
                <TableHead>{t('버전 · Stage')}</TableHead>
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
                    <span className="tm-version-label" title={v.version_label}>{v.version_label}</span>
                    {v.id === currentId && <Badge variant="secondary" className="tm-ml">{t('현재')}</Badge>}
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
                      <TableCell className="tm-num tm-mono">{r.baseSlack !== null ? `${r.baseSlack.toFixed(1)} ps` : '—'}</TableCell>
                      <TableCell className="tm-num tm-mono">{r.currSlack !== null ? `${r.currSlack.toFixed(1)} ps` : '—'}</TableCell>
                      <TableCell className={`tm-num tm-mono ${(r.deltaPs ?? 0) < 0 ? 'tm-val-crit' : 'tm-val-ok'}`}>
                        {r.deltaPs !== null ? (
                          <span className="tm-delta-inline">
                            {r.deltaPs < 0 ? <ArrowDownRight size={13} /> : <ArrowUpRight size={13} />}
                            {r.deltaPs > 0 ? '+' : ''}{r.deltaPs.toFixed(1)} ps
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
