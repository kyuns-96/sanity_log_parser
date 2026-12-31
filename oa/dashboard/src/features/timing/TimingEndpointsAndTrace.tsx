import { useEffect, useMemo, useState } from 'react'
import { Activity, ChevronDown, ChevronRight, FileCode2, GitBranch, LayoutGrid, Search, Star } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  isIoEndpoint,
  type DecodedTimingEndpoint,
  type DecodedTimingPack,
  type DecodedTimingStage,
  type TimingCheckType,
  type TimingSdcSnippet,
} from './types'
import { useTranslation } from 'react-i18next'
import { dataText } from '@/lib/dataText'
import { formatPsAsNs } from './timingUnits'

const PAGE_SIZE = 50

function shortPin(pin: string): string {
  if (pin.length <= 48) return pin
  return '…' + pin.slice(-46)
}

function StageRowItem({
  st,
  idx,
  maxStageDelay,
  sectionKind,
}: {
  st: DecodedTimingStage
  idx: number
  maxStageDelay: number
  sectionKind: 'launch' | 'data' | 'capture'
}) {
  const { t } = useTranslation()
  const total = Math.max(0, st.cell_delay_ps) + Math.max(0, st.net_delay_ps)
  const cPct = Math.min(100, Math.round((Math.max(0, st.cell_delay_ps) / maxStageDelay) * 100))
  const nPct = Math.min(100 - cPct, Math.round((Math.max(0, st.net_delay_ps) / maxStageDelay) * 100))
  const isHot = sectionKind === 'data' && total >= maxStageDelay * 0.72
  return (
    <div className={`tm-stage-row is-${sectionKind}${isHot ? ' is-hot' : ''}${st.is_common_point ? ' is-common' : ''}`}>
      <div className="tm-stage-top">
        <span className="tm-mono tm-stage-pin" title={st.pin}>
          {st.is_common_point && <Star size={11} className="tm-common-star" aria-label={t('CRPR 공통 분기점')} />}
          {idx + 1}. {shortPin(st.pin)}
        </span>
        <span className="tm-mono tm-stage-ref">
          {st.cell_ref || 'net'} {st.is_rising ? 'r' : 'f'}
        </span>
      </div>
      <div className="tm-stage-bar-row">
        <div className="tm-stage-bar-track">
          <div className="tm-split-cell" style={{ width: `${cPct}%` }} />
          <div className="tm-split-net" style={{ width: `${nPct}%` }} />
        </div>
        <span className="tm-mono tm-xs">
          C:{formatPsAsNs(st.cell_delay_ps, { unit: false })} + N:{formatPsAsNs(st.net_delay_ps, { unit: false })} · Arr {formatPsAsNs(st.arrival_ps, { space: false })}
          {st.tran_ps > 0 ? ` · Tran ${formatPsAsNs(st.tran_ps, { space: false })}` : ''}
          {st.cap_ff > 0 ? ` · Cap ${st.cap_ff.toFixed(1)}fF` : ''}
          {st.fanout > 0 ? ` · FO ${st.fanout}` : ''}
        </span>
      </div>
    </div>
  )
}

export interface TimingEndpointUiSnapshot {
  scenario: string
  checkType: string
  pathGroup: string
  violOnly: boolean
  query: string
  endpoint: string
  showLaunchClk: boolean
  showCaptureClk: boolean
}

export function TimingEndpointsAndTrace({
  pack,
  loading,
  error,
  availableScenarios,
  hasEnvelope,
  loadedScope,
  onSelectScenarioScope,
  initialScenario,
  initialCheckType,
  initialPathGroup,
  initialPathClass,
  initialEndpoint,
  initialViolOnly,
  initialQuery,
  initialShowLaunchClk,
  initialShowCaptureClk,
  onStateChange,
  onLookupSdc,
  onOpenInFloorplan,
}: {
  pack: DecodedTimingPack | null
  loading: boolean
  error: string
  availableScenarios: string[]
  hasEnvelope: boolean
  loadedScope: 'envelope' | 'all' | string
  onSelectScenarioScope: (scope: 'envelope' | 'all' | string) => void
  initialScenario?: string
  initialCheckType?: TimingCheckType | 'all'
  initialPathGroup?: string
  initialPathClass?: 'all' | 'io' | 'r2r'
  initialEndpoint?: string
  initialViolOnly?: boolean
  initialQuery?: string
  initialShowLaunchClk?: boolean
  initialShowCaptureClk?: boolean
  onStateChange?: (snap: TimingEndpointUiSnapshot) => void
  onLookupSdc: (ep: DecodedTimingEndpoint) => Promise<{ available: boolean; snippets: TimingSdcSnippet[]; reason?: string }>
  onOpenInFloorplan?: (ep: DecodedTimingEndpoint) => void
}) {
  const { t } = useTranslation()
  const [scenario, setScenario] = useState(initialScenario || (hasEnvelope ? '__ALL_WORST__' : 'ALL'))
  const [checkType, setCheckType] = useState<string>(initialCheckType || 'all')
  const [pathGroup, setPathGroup] = useState(initialPathGroup || 'ALL')
  const [pathClass, setPathClass] = useState<'all' | 'io' | 'r2r'>(initialPathClass || 'all')
  const [violOnly, setViolOnly] = useState(initialViolOnly ?? true)
  const [query, setQuery] = useState(initialQuery ?? '')
  const [page, setPage] = useState(0)
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null)
  const [showLaunchClk, setShowLaunchClk] = useState(initialShowLaunchClk ?? true)
  const [showCaptureClk, setShowCaptureClk] = useState(initialShowCaptureClk ?? true)
  const [pendingEndpoint, setPendingEndpoint] = useState(initialEndpoint || '')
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
    if (initialPathClass) setPathClass(initialPathClass)
    if (initialEndpoint) setPendingEndpoint(initialEndpoint)
    if (typeof initialViolOnly === 'boolean') setViolOnly(initialViolOnly)
    if (typeof initialQuery === 'string') setQuery(initialQuery)
    if (typeof initialShowLaunchClk === 'boolean') setShowLaunchClk(initialShowLaunchClk)
    if (typeof initialShowCaptureClk === 'boolean') setShowCaptureClk(initialShowCaptureClk)
    setPage(0)
  }, [initialScenario, initialCheckType, initialPathGroup, initialPathClass, initialEndpoint, initialViolOnly, initialQuery, initialShowLaunchClk, initialShowCaptureClk])

  const scenarioOptions = availableScenarios.length > 0 ? availableScenarios : (pack?.scenarios || [])

  const filtered = useMemo(() => {
    if (!pack) return []
    const needle = query.trim().toLowerCase()
    return pack.endpoints.filter(ep => {
      if (violOnly && ep.slack_ps >= 0) return false
      if (scenario !== 'ALL' && scenario !== '__ALL_WORST__' && ep.scenario !== scenario) return false
      if (checkType !== 'all' && ep.check_type !== checkType) return false
      if (pathGroup !== 'ALL' && ep.path_group !== pathGroup) return false
      if (pathClass !== 'all') {
        const io = isIoEndpoint(ep.path_group, ep.startpoint, ep.endpoint)
        if (pathClass === 'io' && !io) return false
        if (pathClass === 'r2r' && io) return false
      }
      if (needle) {
        const hay = `${ep.endpoint} ${ep.startpoint} ${ep.launch_clock} ${ep.capture_clock} ${ep.path_group} ${ep.scenario}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [pack, scenario, checkType, pathGroup, pathClass, violOnly, query])

  useEffect(() => {
    setPage(0)
    if (pendingEndpoint && filtered.length > 0) {
      const hitIdx = filtered.findIndex(e => e.endpoint === pendingEndpoint)
      if (hitIdx >= 0) {
        setSelectedIdx(filtered[hitIdx].index)
        setPage(Math.floor(hitIdx / PAGE_SIZE))
        setPendingEndpoint('')
        return
      }
      setPendingEndpoint('')
    }
    if (filtered.length > 0 && (selectedIdx === null || !filtered.some(e => e.index === selectedIdx))) {
      setSelectedIdx(filtered[0].index)
    }
  }, [filtered, pendingEndpoint])

  const selectedEp = useMemo(
    () => (pack && selectedIdx !== null ? pack.endpoints[selectedIdx] ?? null : null),
    [pack, selectedIdx],
  )

  useEffect(() => {
    onStateChange?.({
      scenario,
      checkType,
      pathGroup,
      violOnly,
      query,
      endpoint: selectedEp?.endpoint || pendingEndpoint || '',
      showLaunchClk,
      showCaptureClk,
    })
  }, [scenario, checkType, pathGroup, violOnly, query, selectedEp?.endpoint, pendingEndpoint, showLaunchClk, showCaptureClk])
  const selectedTrace = useMemo(
    () => (pack && selectedEp && selectedEp.trace_index !== null ? pack.traces[selectedEp.trace_index] ?? null : null),
    [pack, selectedEp],
  )

  const splitStages = useMemo(() => {
    if (!selectedTrace) return { launch: [] as DecodedTimingStage[], data: [] as DecodedTimingStage[], capture: [] as DecodedTimingStage[], commonPin: '' }
    const launch: DecodedTimingStage[] = []
    const data: DecodedTimingStage[] = []
    const capture: DecodedTimingStage[] = []
    let commonPin = ''
    for (const st of selectedTrace.stages) {
      if (st.is_common_point && !commonPin) commonPin = st.pin
      if (st.is_clock_path && st.is_capture_clock) capture.push(st)
      else if (st.is_clock_path) launch.push(st)
      else data.push(st)
    }
    return { launch, data, capture, commonPin }
  }, [selectedTrace])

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
        error: err instanceof Error ? err.message : t('SDC 조회 실패'),
      })
    }
  }

  function handleScenarioDropdownChange(val: string) {
    setScenario(val)
    if (val === '__ALL_WORST__') {
      onSelectScenarioScope('envelope')
    } else if (val === 'ALL') {
      onSelectScenarioScope('all')
    } else {
      onSelectScenarioScope(val)
    }
  }

  if (loading) {
    return <div className="tm-card tm-state-box">{t('DATIM2 바이너리 청크를 브라우저에서 해제하는 중입니다…')}</div>
  }
  if (error) {
    return <div className="tm-card tm-state-box tm-val-crit">{error}</div>
  }
  if (!pack) {
    return (
      <div className="tm-card tm-state-box">
        {t('이 버전에는 업로드된 `DATIM2` 엔드포인트/패스 팩이 없습니다. `bin/timing --sta-dir ...` 또는 `--timing-report ...`로 업로드하면 OA 서버 부하 없이 브라우저에서 즉시 분석할 수 있습니다.')}
      </div>
    )
  }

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
            <h3>
              {t('위반 엔드포인트 · 패스 탐색 ({{filteredCount}} / {{count}}건)', { filteredCount: filtered.length.toLocaleString(), count: pack.endpoints.length.toLocaleString() })}
              {pack.isEnvelope && <Badge variant="secondary" className="tm-env-badge">{t('전 시나리오 최악 Envelope')}</Badge>}
            </h3>
            <p className="tm-muted">
              {t('On-Demand 브라우저 해제 ({{compressedBytes}} KB → {{uncompressedBytes}} KB, {{decodeMs}} ms · 범위: {{loadedScope}})', { compressedBytes: (pack.compressedBytes / 1024).toFixed(1), uncompressedBytes: (pack.uncompressedBytes / 1024).toFixed(1), decodeMs: pack.decodeMs, loadedScope: loadedScope === 'envelope' ? 'ALL_WORST' : loadedScope })}
            </p>
          </div>
          <label className="tm-check-pill">
            <input type="checkbox" checked={violOnly} onChange={e => setViolOnly(e.target.checked)} />
            <span>{t('위반(< 0ns)만 표시')}</span>
          </label>
        </div>

        <div className="tm-filter-bar">
          <div className="tm-search-wrap">
            <Search size={14} />
            <Input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={t('Endpoint / Startpoint / Clock / 시나리오 검색…')}
              aria-label={t('엔드포인트 검색')}
            />
          </div>
          <select
            className="tm-select"
            value={scenario}
            onChange={e => handleScenarioDropdownChange(e.target.value)}
            aria-label={t('시나리오')}
          >
            {hasEnvelope && <option value="__ALL_WORST__">{t('★ 전 시나리오 최악 (ALL_WORST)')}</option>}
            <option value="ALL">{t('전체 시나리오 모두 로드 ({{scenarioOptionCount}})', { scenarioOptionCount: scenarioOptions.length })}</option>
            {scenarioOptions.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <select className="tm-select" value={checkType} onChange={e => setCheckType(e.target.value)} aria-label={t('체크 타입')}>
            <option value="all">Setup + Hold</option>
            {pack.checkTypes.map(c => <option key={c} value={c}>{c.toUpperCase()}</option>)}
          </select>
          <select className="tm-select" value={pathClass} onChange={e => setPathClass(e.target.value as 'all' | 'io' | 'r2r')} aria-label={t('IO / R2R 분류')}>
            <option value="all">{t('전체 (IO + R2R)')}</option>
            <option value="r2r">R2R</option>
            <option value="io">IO</option>
          </select>
          <select className="tm-select" value={pathGroup} onChange={e => setPathGroup(e.target.value)} aria-label={t('패스 그룹')}>
            <option value="ALL">{t('전체 그룹')}</option>
            {pack.pathGroups.map(g => <option key={g} value={g}>{g}</option>)}
          </select>
        </div>

        <div className="tm-table-scroll">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="tm-num">Slack</TableHead>
                <TableHead>{t('체크 / 그룹')}</TableHead>
                <TableHead>Endpoint (Capture)</TableHead>
                <TableHead className="tm-num">Depth</TableHead>
                <TableHead>{t('Cell / Net 비중')}</TableHead>
                <TableHead className="tm-num">Skew (ns)</TableHead>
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
                      {formatPsAsNs(ep.slack_ps, { showPlus: true })}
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
                      <div className="tm-split-bar" title={`Cell ${formatPsAsNs(ep.cell_delay_ps, { space: false })} (${100 - netPct}%) / Net ${formatPsAsNs(ep.net_delay_ps, { space: false })} (${netPct}%)`}>
                        <div className="tm-split-cell" style={{ width: `${100 - netPct}%` }} />
                        <div className="tm-split-net" style={{ width: `${netPct}%` }} />
                      </div>
                      <div className="tm-muted tm-xs">Net {netPct}%</div>
                    </TableCell>
                    <TableCell className="tm-num tm-mono">{formatPsAsNs(ep.skew_ps, { unit: false })}</TableCell>
                    <TableCell>
                      {ep.trace_index !== null ? <Badge variant="secondary">{t('상세')}</Badge> : <span className="tm-muted">—</span>}
                    </TableCell>
                  </TableRow>
                )
              })}
              {pageItems.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="tm-empty-cell">{t('검색 조건에 맞는 엔드포인트가 없습니다.')}</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>

        <div className="tm-pager">
          <span className="tm-muted">{t('페이지 {{page}} / {{totalPages}}', { page: page + 1, totalPages })}</span>
          <div className="tm-pager-btns">
            <Button variant="outline" size="sm" disabled={page <= 0} onClick={() => setPage(p => Math.max(0, p - 1))}>{t('이전')}</Button>
            <Button variant="outline" size="sm" disabled={page + 1 >= totalPages} onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}>{t('다음')}</Button>
          </div>
        </div>
      </div>

      <aside className="tm-card tm-trace-pane">
        {!selectedEp ? (
          <div className="tm-state-box">{t('왼쪽 테이블에서 패스를 선택하면 Launch Clock · Data · Capture Clock 전체 경로와 SDC 연계를 확인할 수 있습니다.')}</div>
        ) : (
          <>
            <div className="tm-card-head">
              <div>
                <h3><GitBranch size={16} /> {t('Critical Path 상세 분석')}</h3>
                <p className="tm-mono tm-xs tm-muted">{selectedEp.scenario} · {selectedEp.check_type.toUpperCase()} · {selectedEp.path_group}</p>
              </div>
              <div className="tm-trace-head-acts">
                {onOpenInFloorplan && (
                  <Button variant="outline" size="sm" onClick={() => onOpenInFloorplan(selectedEp)}>
                    <LayoutGrid size={13} /> {t('Floorplan에서 보기')}
                  </Button>
                )}
                <Badge variant={selectedEp.slack_ps < 0 ? 'destructive' : 'secondary'}>
                  Slack {formatPsAsNs(selectedEp.slack_ps, { showPlus: true })}
                </Badge>
              </div>
            </div>

            <div className="tm-path-endpoints">
              <div><span className="tm-ep-lbl">Startpoint</span><code className="tm-code-block">{selectedEp.startpoint}</code></div>
              <div><span className="tm-ep-lbl">Endpoint</span><code className="tm-code-block">{selectedEp.endpoint}</code></div>
              {splitStages.commonPin && (
                <div><span className="tm-ep-lbl">CRPR Common</span><code className="tm-code-block is-common">{splitStages.commonPin}</code></div>
              )}
            </div>

            <div className="tm-pill-grid">
              <div><span>Arrival</span><b>{formatPsAsNs(selectedEp.arrival_ps)}</b></div>
              <div><span>Required</span><b>{formatPsAsNs(selectedEp.required_ps)}</b></div>
              <div><span>Cell / Net</span><b>{formatPsAsNs(selectedEp.cell_delay_ps, { unit: false })} / {formatPsAsNs(selectedEp.net_delay_ps)}</b></div>
              <div><span>Skew / CRPR</span><b>{formatPsAsNs(selectedEp.skew_ps, { unit: false })} / {formatPsAsNs(selectedEp.crpr_ps)}</b></div>
              <div><span>Clocks</span><b>{selectedEp.launch_clock || '—'} → {selectedEp.capture_clock || '—'}</b></div>
              <div><span>Logic Depth</span><b>{selectedEp.logic_depth} stages</b></div>
            </div>

            {xyBox && xyStages.length >= 2 && (
              <div className="tm-geo-box">
                <div className="tm-section-title"><Activity size={14} /> {t('물리 경로 Flyline 미리보기 (X/Y 좌표)')}</div>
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
                        <title>{`${s.pin} (${s.cell_ref}) · Cell ${formatPsAsNs(s.cell_delay_ps, { space: false })} + Net ${formatPsAsNs(s.net_delay_ps, { space: false })}`}</title>
                      </circle>
                    )
                  })}
                </svg>
              </div>
            )}

            <div className="tm-section-title">Stage-by-Stage Delay Breakdown (Launch · Data · Capture)</div>
            {!selectedTrace ? (
              <p className="tm-muted">{t('이 엔드포인트에는 상세 Stage Trace가 포함되지 않았습니다.')}</p>
            ) : (
              <div className="tm-stage-sections">
                {splitStages.launch.length > 0 && (
                  <div className="tm-stage-group">
                    <button
                      type="button"
                      className="tm-stage-group-hdr is-launch"
                      onClick={() => setShowLaunchClk(v => !v)}
                    >
                      {showLaunchClk ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>Launch Clock Path ({splitStages.launch.length} stages)</span>
                    </button>
                    {showLaunchClk && (
                      <div className="tm-stage-list">
                        {splitStages.launch.map((st, idx) => (
                          <StageRowItem key={`lc-${idx}`} st={st} idx={idx} maxStageDelay={maxStageDelay} sectionKind="launch" />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className="tm-stage-group">
                  <div className="tm-stage-group-hdr is-data">
                    <span>Data Path ({splitStages.data.length} stages)</span>
                  </div>
                  <div className="tm-stage-list">
                    {splitStages.data.map((st, idx) => (
                      <StageRowItem key={`dt-${idx}`} st={st} idx={idx} maxStageDelay={maxStageDelay} sectionKind="data" />
                    ))}
                  </div>
                </div>

                {splitStages.capture.length > 0 && (
                  <div className="tm-stage-group">
                    <button
                      type="button"
                      className="tm-stage-group-hdr is-capture"
                      onClick={() => setShowCaptureClk(v => !v)}
                    >
                      {showCaptureClk ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>Capture Clock Path ({splitStages.capture.length} stages)</span>
                    </button>
                    {showCaptureClk && (
                      <div className="tm-stage-list">
                        {splitStages.capture.map((st, idx) => (
                          <StageRowItem key={`cc-${idx}`} st={st} idx={idx} maxStageDelay={maxStageDelay} sectionKind="capture" />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="tm-sdc-box">
              <div className="tm-sdc-head">
                <span className="tm-section-title"><FileCode2 size={14} /> {t('SDC 제약 교차 확인')}</span>
                <Button variant="outline" size="sm" onClick={triggerSdcLookup} disabled={sdcState.loading}>
                  <StableLabel reserve={t('관련 SDC 스니펫 조회')}>{sdcState.loading ? t('검색 중…') : t('관련 SDC 스니펫 조회')}</StableLabel>
                </Button>
              </div>
              {sdcState.error && <p className="tm-val-crit tm-xs">{sdcState.error}</p>}
              {sdcState.loadedFor === selectedEp.index && !sdcState.loading && (
                sdcState.snippets.length === 0 ? (
                  <p className="tm-muted tm-xs">{dataText(sdcState.reason) || t('이 버전의 보존 SDC에서 일치하는 제약 라인을 찾지 못했습니다.')}</p>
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
