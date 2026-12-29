import { useEffect, useMemo, useState } from 'react'
import { Activity, FileCode2, GitBranch, Search } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type {
  DecodedTimingEndpoint,
  DecodedTimingPack,
  TimingCheckType,
  TimingSdcSnippet,
} from './types'

const PAGE_SIZE = 50

function shortPin(pin: string): string {
  if (pin.length <= 48) return pin
  return '…' + pin.slice(-46)
}

export function TimingEndpointsAndTrace({
  pack,
  loading,
  error,
  initialScenario,
  initialCheckType,
  initialPathGroup,
  onLookupSdc,
}: {
  pack: DecodedTimingPack | null
  loading: boolean
  error: string
  initialScenario?: string
  initialCheckType?: TimingCheckType | 'all'
  initialPathGroup?: string
  onLookupSdc: (ep: DecodedTimingEndpoint) => Promise<{ available: boolean; snippets: TimingSdcSnippet[]; reason?: string }>
}) {
  const [scenario, setScenario] = useState(initialScenario || 'ALL')
  const [checkType, setCheckType] = useState<string>(initialCheckType || 'all')
  const [pathGroup, setPathGroup] = useState(initialPathGroup || 'ALL')
  const [violOnly, setViolOnly] = useState(true)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null)
  const [sdcState, setSdcState] = useState<{
    loading: boolean
    loadedFor: number | null
    available: boolean
    snippets: TimingSdcSnippet[]
    reason?: string
    error?: string
  }>({ loading: false, loadedFor: null, available: false, snippets: [] })

  useEffect(() => {
    if (initialScenario) setScenario(initialScenario)
    if (initialCheckType) setCheckType(initialCheckType)
    if (initialPathGroup) setPathGroup(initialPathGroup)
    setPage(0)
  }, [initialScenario, initialCheckType, initialPathGroup])

  const filtered = useMemo(() => {
    if (!pack) return []
    const needle = query.trim().toLowerCase()
    return pack.endpoints.filter(ep => {
      if (violOnly && ep.slack_ps >= 0) return false
      if (scenario !== 'ALL' && ep.scenario !== scenario) return false
      if (checkType !== 'all' && ep.check_type !== checkType) return false
      if (pathGroup !== 'ALL' && ep.path_group !== pathGroup) return false
      if (needle) {
        const hay = `${ep.endpoint} ${ep.startpoint} ${ep.launch_clock} ${ep.capture_clock} ${ep.path_group}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [pack, scenario, checkType, pathGroup, violOnly, query])

  useEffect(() => {
    setPage(0)
    if (filtered.length > 0 && (selectedIdx === null || !filtered.some(e => e.index === selectedIdx))) {
      setSelectedIdx(filtered[0].index)
    }
  }, [filtered])

  const selectedEp = useMemo(
    () => (pack && selectedIdx !== null ? pack.endpoints[selectedIdx] ?? null : null),
    [pack, selectedIdx],
  )
  const selectedTrace = useMemo(
    () => (pack && selectedEp && selectedEp.trace_index !== null ? pack.traces[selectedEp.trace_index] ?? null : null),
    [pack, selectedEp],
  )

  useEffect(() => {
    setSdcState({ loading: false, loadedFor: null, available: false, snippets: [] })
  }, [selectedIdx])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const pageItems = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  async function triggerSdcLookup() {
    if (!selectedEp) return
    setSdcState({ loading: true, loadedFor: selectedEp.index, available: false, snippets: [] })
    try {
      const res = await onLookupSdc(selectedEp)
      setSdcState({
        loading: false,
        loadedFor: selectedEp.index,
        available: res.available,
        snippets: res.snippets,
        reason: res.reason,
      })
    } catch (err) {
      setSdcState({
        loading: false,
        loadedFor: selectedEp.index,
        available: false,
        snippets: [],
        error: err instanceof Error ? err.message : 'SDC 조회 실패',
      })
    }
  }

  if (loading) {
    return <div className="tm-card tm-state-box">DATIM1 바이너리 팩을 브라우저에서 해제하는 중입니다…</div>
  }
  if (error) {
    return <div className="tm-card tm-state-box tm-val-crit">{error}</div>
  }
  if (!pack) {
    return (
      <div className="tm-card tm-state-box">
        이 버전에는 업로드된 `DATIM1` 엔드포인트/패스 팩이 없습니다. `bin/timing --endpoints-csv ...` 또는 `--timing-report ...`로 업로드하면 OA 서버 부하 없이 브라우저에서 즉시 분석할 수 있습니다.
      </div>
    )
  }

  // Optional 2D die geometry coordinates for trace flyline preview
  const xyStages = selectedTrace?.stages.filter(s => s.x_um !== null && s.y_um !== null) || []
  let xyBox: { minX: number; minY: number; w: number; h: number } | null = null
  if (xyStages.length >= 2) {
    const xs = xyStages.map(s => s.x_um!)
    const ys = xyStages.map(s => s.y_um!)
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    xyBox = { minX: minX - 20, minY: minY - 20, w: Math.max(80, maxX - minX + 40), h: Math.max(80, maxY - minY + 40) }
  }
  const maxStageDelay = selectedTrace
    ? Math.max(1, ...selectedTrace.stages.map(s => Math.abs(s.cell_delay_ps) + Math.abs(s.net_delay_ps)))
    : 1

  return (
    <div className="tm-ep-layout">
      <div className="tm-card tm-ep-list-card">
        <div className="tm-card-head">
          <div>
            <h3>위반 엔드포인트 · 패스 탐색 ({filtered.length.toLocaleString()} / {pack.endpoints.length.toLocaleString()}건)</h3>
            <p className="tm-muted">
              브라우저 로컬 해제 완료 ({(pack.compressedBytes / 1024).toFixed(1)} KB → {(pack.uncompressedBytes / 1024).toFixed(1)} KB, {pack.decodeMs} ms · OA 서버 CPU 0%)
            </p>
          </div>
          <label className="tm-check-pill">
            <input type="checkbox" checked={violOnly} onChange={e => setViolOnly(e.target.checked)} />
            <span>위반(&lt; 0ps)만 표시</span>
          </label>
        </div>

        <div className="tm-filter-bar">
          <div className="tm-search-wrap">
            <Search size={14} />
            <Input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Endpoint / Startpoint / Clock 경로 검색…"
              aria-label="엔드포인트 검색"
            />
          </div>
          <select className="tm-select" value={scenario} onChange={e => setScenario(e.target.value)} aria-label="시나리오">
            <option value="ALL">전체 시나리오</option>
            {pack.scenarios.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <select className="tm-select" value={checkType} onChange={e => setCheckType(e.target.value)} aria-label="체크 타입">
            <option value="all">Setup + Hold</option>
            {pack.checkTypes.map(c => <option key={c} value={c}>{c.toUpperCase()}</option>)}
          </select>
          <select className="tm-select" value={pathGroup} onChange={e => setPathGroup(e.target.value)} aria-label="패스 그룹">
            <option value="ALL">전체 그룹</option>
            {pack.pathGroups.map(g => <option key={g} value={g}>{g}</option>)}
          </select>
        </div>

        <div className="tm-table-scroll">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="tm-num">Slack</TableHead>
                <TableHead>체크 / 그룹</TableHead>
                <TableHead>Endpoint (Capture)</TableHead>
                <TableHead className="tm-num">Depth</TableHead>
                <TableHead>Cell / Net 비중</TableHead>
                <TableHead className="tm-num">Skew</TableHead>
                <TableHead>Trace</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pageItems.map(ep => {
                const totDly = Math.max(0.1, ep.cell_delay_ps + ep.net_delay_ps)
                const netPct = Math.min(100, Math.max(0, Math.round((ep.net_delay_ps / totDly) * 100)))
                const isSel = selectedIdx === ep.index
                return (
                  <TableRow
                    key={ep.index}
                    className={`tm-clickable-row${isSel ? ' is-selected' : ''}`}
                    onClick={() => setSelectedIdx(ep.index)}
                  >
                    <TableCell className={`tm-num tm-mono ${ep.slack_ps < -50 ? 'tm-val-crit' : ep.slack_ps < 0 ? 'tm-val-warn' : 'tm-val-ok'}`}>
                      {ep.slack_ps > 0 ? '+' : ''}{ep.slack_ps.toFixed(1)} ps
                    </TableCell>
                    <TableCell>
                      <span className="tm-mono tm-xs">{ep.check_type.toUpperCase()}</span>
                      <div className="tm-muted tm-xs">{ep.path_group}</div>
                    </TableCell>
                    <TableCell title={`${ep.startpoint} → ${ep.endpoint}`}>
                      <div className="tm-mono tm-pin">{shortPin(ep.endpoint)}</div>
                      <div className="tm-muted tm-xs">{ep.scenario}</div>
                    </TableCell>
                    <TableCell className="tm-num tm-mono">{ep.logic_depth}</TableCell>
                    <TableCell>
                      <div className="tm-split-bar" title={`Cell ${ep.cell_delay_ps}ps (${100 - netPct}%) / Net ${ep.net_delay_ps}ps (${netPct}%)`}>
                        <div className="tm-split-cell" style={{ width: `${100 - netPct}%` }} />
                        <div className="tm-split-net" style={{ width: `${netPct}%` }} />
                      </div>
                      <div className="tm-muted tm-xs">Net {netPct}%</div>
                    </TableCell>
                    <TableCell className="tm-num tm-mono">{ep.skew_ps.toFixed(1)}</TableCell>
                    <TableCell>
                      {ep.trace_index !== null ? <Badge variant="secondary">상세</Badge> : <span className="tm-muted">—</span>}
                    </TableCell>
                  </TableRow>
                )
              })}
              {pageItems.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="tm-empty-cell">검색 조건에 맞는 엔드포인트가 없습니다.</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>

        <div className="tm-pager">
          <span className="tm-muted">페이지 {page + 1} / {totalPages}</span>
          <div className="tm-pager-btns">
            <Button variant="outline" size="sm" disabled={page <= 0} onClick={() => setPage(p => Math.max(0, p - 1))}>이전</Button>
            <Button variant="outline" size="sm" disabled={page + 1 >= totalPages} onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}>다음</Button>
          </div>
        </div>
      </div>

      <aside className="tm-card tm-trace-pane">
        {!selectedEp ? (
          <div className="tm-state-box">왼쪽 테이블에서 패스를 선택하면 Stage Breakdown과 SDC 연계를 확인할 수 있습니다.</div>
        ) : (
          <>
            <div className="tm-card-head">
              <div>
                <h3><GitBranch size={16} /> Critical Path 상세 분석</h3>
                <p className="tm-mono tm-xs tm-muted">{selectedEp.scenario} · {selectedEp.check_type.toUpperCase()} · {selectedEp.path_group}</p>
              </div>
              <Badge variant={selectedEp.slack_ps < 0 ? 'destructive' : 'secondary'}>
                Slack {selectedEp.slack_ps > 0 ? '+' : ''}{selectedEp.slack_ps.toFixed(1)} ps
              </Badge>
            </div>

            <div className="tm-path-endpoints">
              <div><span className="tm-ep-lbl">Startpoint</span><code className="tm-code-block">{selectedEp.startpoint}</code></div>
              <div><span className="tm-ep-lbl">Endpoint</span><code className="tm-code-block">{selectedEp.endpoint}</code></div>
            </div>

            <div className="tm-pill-grid">
              <div><span>Arrival</span><b>{selectedEp.arrival_ps.toFixed(1)} ps</b></div>
              <div><span>Required</span><b>{selectedEp.required_ps.toFixed(1)} ps</b></div>
              <div><span>Cell / Net</span><b>{selectedEp.cell_delay_ps.toFixed(0)} / {selectedEp.net_delay_ps.toFixed(0)} ps</b></div>
              <div><span>Skew / CRPR</span><b>{selectedEp.skew_ps.toFixed(1)} / {selectedEp.crpr_ps.toFixed(1)} ps</b></div>
              <div><span>Clocks</span><b>{selectedEp.launch_clock || '—'} → {selectedEp.capture_clock || '—'}</b></div>
              <div><span>Logic Depth</span><b>{selectedEp.logic_depth} stages</b></div>
            </div>

            {xyBox && xyStages.length >= 2 && (
              <div className="tm-geo-box">
                <div className="tm-section-title"><Activity size={14} /> 물리 경로 Flyline 미리보기 (X/Y 좌표)</div>
                <svg
                  className="tm-geo-svg"
                  viewBox={`${xyBox.minX} ${xyBox.minY} ${xyBox.w} ${xyBox.h}`}
                  preserveAspectRatio="xMidYMid meet"
                >
                  <polyline
                    fill="none"
                    stroke="var(--tm-accent, #2563eb)"
                    strokeWidth={Math.max(2, xyBox.w * 0.008)}
                    strokeOpacity={0.75}
                    points={xyStages.map(s => `${s.x_um},${s.y_um}`).join(' ')}
                  />
                  {xyStages.map((s, idx) => {
                    const hot = (s.cell_delay_ps + s.net_delay_ps) > maxStageDelay * 0.72
                    const isEnd = idx === 0 || idx === xyStages.length - 1
                    return (
                      <circle
                        key={idx}
                        cx={s.x_um!}
                        cy={s.y_um!}
                        r={Math.max(4, xyBox!.w * (isEnd ? 0.016 : hot ? 0.014 : 0.009))}
                        fill={idx === 0 ? '#16a34a' : idx === xyStages.length - 1 ? '#dc2626' : hot ? '#f97316' : '#2563eb'}
                      >
                        <title>{`${s.pin} (${s.cell_ref}) · Cell ${s.cell_delay_ps}ps + Net ${s.net_delay_ps}ps`}</title>
                      </circle>
                    )
                  })}
                </svg>
              </div>
            )}

            <div className="tm-section-title">Stage-by-Stage Delay Breakdown</div>
            {!selectedTrace ? (
              <p className="tm-muted">이 엔드포인트에는 상세 Stage Trace가 포함되지 않았습니다 (Top-K worst 패스에 포함).</p>
            ) : (
              <div className="tm-stage-list">
                {selectedTrace.stages.map((st, idx) => {
                  const total = Math.max(0, st.cell_delay_ps) + Math.max(0, st.net_delay_ps)
                  const cPct = Math.min(100, Math.round((Math.max(0, st.cell_delay_ps) / maxStageDelay) * 100))
                  const nPct = Math.min(100 - cPct, Math.round((Math.max(0, st.net_delay_ps) / maxStageDelay) * 100))
                  const isHot = total >= maxStageDelay * 0.72
                  return (
                    <div key={idx} className={`tm-stage-row${isHot ? ' is-hot' : ''}`}>
                      <div className="tm-stage-top">
                        <span className="tm-mono tm-stage-pin" title={st.pin}>{idx + 1}. {shortPin(st.pin)}</span>
                        <span className="tm-mono tm-stage-ref">{st.cell_ref || 'net'}</span>
                      </div>
                      <div className="tm-stage-bar-row">
                        <div className="tm-stage-bar-track">
                          <div className="tm-split-cell" style={{ width: `${cPct}%` }} />
                          <div className="tm-split-net" style={{ width: `${nPct}%` }} />
                        </div>
                        <span className="tm-mono tm-xs">
                          C:{st.cell_delay_ps.toFixed(1)} + N:{st.net_delay_ps.toFixed(1)} ps · Tran {st.tran_ps.toFixed(0)}ps · FO {st.fanout}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            <div className="tm-sdc-box">
              <div className="tm-sdc-head">
                <span className="tm-section-title"><FileCode2 size={14} /> SDC 제약 교차 확인</span>
                <Button variant="outline" size="sm" onClick={triggerSdcLookup} disabled={sdcState.loading}>
                  <StableLabel reserve="관련 SDC 스니펫 조회">{sdcState.loading ? '검색 중…' : '관련 SDC 스니펫 조회'}</StableLabel>
                </Button>
              </div>
              {sdcState.error && <p className="tm-val-crit tm-xs">{sdcState.error}</p>}
              {sdcState.loadedFor === selectedEp.index && !sdcState.loading && (
                sdcState.snippets.length === 0 ? (
                  <p className="tm-muted tm-xs">{sdcState.reason || '이 버전의 보존 SDC에서 일치하는 제약 라인을 찾지 못했습니다.'}</p>
                ) : (
                  <div className="tm-sdc-list">
                    {sdcState.snippets.map((sn, i) => (
                      <div key={`${sn.segment_id}-${i}`} className="tm-sdc-item">
                        <div className="tm-sdc-meta">
                          <span className="tm-mono">{sn.source_label}</span>
                          <span>L{sn.line_start}–{sn.line_end}</span>
                        </div>
                        <pre className="tm-sdc-pre">{sn.text}</pre>
                      </div>
                    ))}
                  </div>
                )
              )}
            </div>
          </>
        )}
      </aside>
    </div>
  )
}
