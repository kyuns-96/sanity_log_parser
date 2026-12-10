import { useEffect, useRef, useState } from 'react'
import { Activity, FileCode2, GitBranch, Search } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type {
  DecodedTimingEndpoint,
  DecodedTimingTrace,
  TimingCheckType,
  TimingEndpointsPageResponse,
  TimingPackRef,
  TimingSdcSnippet,
} from './types'

const PAGE_SIZE = 50

function shortPin(pin: string): string {
  if (pin.length <= 48) return pin
  return '…' + pin.slice(-46)
}

export function TimingEndpointsAndTrace({
  versionId,
  packMeta,
  initialScenario,
  initialCheckType,
  initialPathGroup,
  onQueryEndpoints,
  onLoadTrace,
  onLookupSdc,
}: {
  versionId: string
  packMeta: TimingPackRef | null | undefined
  initialScenario?: string
  initialCheckType?: TimingCheckType | 'all'
  initialPathGroup?: string
  onQueryEndpoints: (
    params: {
      scenario: string
      checkType: string
      pathGroup: string
      violOnly: boolean
      query: string
      offset: number
      limit: number
    },
    signal?: AbortSignal,
  ) => Promise<TimingEndpointsPageResponse>
  onLoadTrace: (traceIndex: number, signal?: AbortSignal) => Promise<DecodedTimingTrace | null>
  onLookupSdc: (ep: DecodedTimingEndpoint) => Promise<{ available: boolean; snippets: TimingSdcSnippet[]; reason?: string }>
}) {
  const [scenario, setScenario] = useState(initialScenario || 'ALL')
  const [checkType, setCheckType] = useState<string>(initialCheckType || 'all')
  const [pathGroup, setPathGroup] = useState(initialPathGroup || 'ALL')
  const [violOnly, setViolOnly] = useState(true)
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [page, setPage] = useState(0)
  const [pageData, setPageData] = useState<TimingEndpointsPageResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selectedEp, setSelectedEp] = useState<DecodedTimingEndpoint | null>(null)
  const [selectedTrace, setSelectedTrace] = useState<DecodedTimingTrace | null>(null)
  const [traceLoading, setTraceLoading] = useState(false)
  const traceCacheRef = useRef<Map<string, DecodedTimingTrace | null>>(new Map())
  const [sdcState, setSdcState] = useState<{
    loading: boolean
    loadedFor: number | null
    available: boolean
    snippets: TimingSdcSnippet[]
    reason?: string
    error?: string
  }>({ loading: false, loadedFor: null, available: false, snippets: [] })

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(query), 150)
    return () => window.clearTimeout(t)
  }, [query])

  useEffect(() => {
    if (initialScenario) setScenario(initialScenario)
    if (initialCheckType) setCheckType(initialCheckType)
    if (initialPathGroup) setPathGroup(initialPathGroup)
    setPage(0)
  }, [initialScenario, initialCheckType, initialPathGroup])

  useEffect(() => {
    setPage(0)
  }, [versionId, scenario, checkType, pathGroup, violOnly, debouncedQuery])

  useEffect(() => {
    traceCacheRef.current.clear()
    setSelectedEp(null)
    setSelectedTrace(null)
  }, [versionId])

  useEffect(() => {
    if (!packMeta) {
      setPageData(null)
      setSelectedEp(null)
      setError('')
      setLoading(false)
      return
    }
    const ctrl = new AbortController()
    setLoading(true)
    setError('')
    void onQueryEndpoints(
      {
        scenario,
        checkType,
        pathGroup,
        violOnly,
        query: debouncedQuery,
        offset: page * PAGE_SIZE,
        limit: PAGE_SIZE,
      },
      ctrl.signal,
    )
      .then(res => {
        if (ctrl.signal.aborted) return
        setPageData(res)
        setSelectedEp(prev => {
          if (prev && res.items.some(e => e.index === prev.index)) return prev
          return res.items[0] ?? null
        })
      })
      .catch(e => {
        if (ctrl.signal.aborted) return
        setError(e instanceof Error ? e.message : '엔드포인트 조회 실패')
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false)
      })
    return () => ctrl.abort()
  }, [packMeta, versionId, scenario, checkType, pathGroup, violOnly, debouncedQuery, page, onQueryEndpoints])

  useEffect(() => {
    setSdcState({ loading: false, loadedFor: null, available: false, snippets: [] })
    if (!selectedEp || selectedEp.trace_index === null) {
      setSelectedTrace(null)
      setTraceLoading(false)
      return
    }
    const cacheKey = `${versionId}:${selectedEp.trace_index}`
    if (traceCacheRef.current.has(cacheKey)) {
      setSelectedTrace(traceCacheRef.current.get(cacheKey) ?? null)
      setTraceLoading(false)
      return
    }
    const ctrl = new AbortController()
    setTraceLoading(true)
    void onLoadTrace(selectedEp.trace_index, ctrl.signal)
      .then(tr => {
        if (ctrl.signal.aborted) return
        traceCacheRef.current.set(cacheKey, tr)
        setSelectedTrace(tr)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setSelectedTrace(null)
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setTraceLoading(false)
      })
    return () => ctrl.abort()
  }, [versionId, selectedEp, onLoadTrace])

  const pageItems = pageData?.items || []
  const matchedCount = pageData?.matched_count ?? 0
  const totalEndpoints = pageData?.total_endpoints ?? packMeta?.endpoint_count ?? 0
  const totalPages = Math.max(1, Math.ceil(matchedCount / PAGE_SIZE))
  const scenarios = pageData?.scenarios?.length ? pageData.scenarios : (packMeta?.scenarios || [])
  const checkTypes = pageData?.check_types?.length ? pageData.check_types : (packMeta?.check_types || [])
  const pathGroups = pageData?.path_groups?.length ? pageData.path_groups : (packMeta?.path_groups || [])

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

  if (!packMeta) {
    return (
      <div className="tm-card tm-state-box">
        이 버전에는 업로드된 `DATIM1` 엔드포인트/패스 팩이 없습니다. `bin/timing --endpoints-csv ...` 또는 `--timing-report ...`로 업로드하면 필터링·페이지네이션 조회로 분석할 수 있습니다.
      </div>
    )
  }
  if (error) {
    return <div className="tm-card tm-state-box tm-val-crit">{error}</div>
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
            <h3>위반 엔드포인트 · 패스 탐색 ({matchedCount.toLocaleString()} / {totalEndpoints.toLocaleString()}건)</h3>
            <p className="tm-muted">
              {loading
                ? '서버 페이지 조회 중…'
                : `서버 필터 · 페이지네이션 조회 (${packMeta.endpoint_count.toLocaleString()} EP / ${packMeta.trace_count} Trace · 원본 팩 미노출)`}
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
            {scenarios.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <select className="tm-select" value={checkType} onChange={e => setCheckType(e.target.value)} aria-label="체크 타입">
            <option value="all">Setup + Hold</option>
            {checkTypes.map(c => <option key={c} value={c}>{c.toUpperCase()}</option>)}
          </select>
          <select className="tm-select" value={pathGroup} onChange={e => setPathGroup(e.target.value)} aria-label="패스 그룹">
            <option value="ALL">전체 그룹</option>
            {pathGroups.map(g => <option key={g} value={g}>{g}</option>)}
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
                const isSel = selectedEp?.index === ep.index
                return (
                  <TableRow
                    key={ep.index}
                    className={`tm-clickable-row${isSel ? ' is-selected' : ''}`}
                    onClick={() => setSelectedEp(ep)}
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
            {traceLoading ? (
              <p className="tm-muted">선택한 패스의 Stage Trace를 불러오는 중입니다…</p>
            ) : !selectedTrace ? (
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
                  {sdcState.loading ? '검색 중…' : '관련 SDC 스니펫 조회'}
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
