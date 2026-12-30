import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ArrowRight, Check, ChevronDown, ChevronUp, CircuitBoard, Code2, Copy, Filter, GripVertical, X, LoaderCircle, Maximize2, Minimize2, Search } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { copyTextToClipboard } from '@/lib/clipboard'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatKoNumber as n } from '@/lib/utils'
import { Toast } from '@/components/ui/toast'
import type { LogMove, useLogDrag } from './useLogDrag'
import { toolResultStatus, workspaceLabels as labels, workspaceRequest as request } from './workspaceApi'
import type { GroupRecords, WorkspaceRecord } from './workspaceApi'
import { extractRecordCode, extractRecordContext, extractRecordTarget } from './sanityItemRegistry'
import type { FacetSelection } from './GroupPatternBoard'
import { getCachedGroupRecords, loadGroupRecords, queryLocalPackRecords, type IndexedLocalPack } from './workbenchCache'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

const facetParam: Record<FacetSelection['kind'], string> = { pattern: 'pattern_key', hierarchy: 'hierarchy_prefix', mode: 'mode', code: 'code', severity: 'severity' }
const fieldText = (value: unknown) => value == null ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value)

// Bottom dock of the log pane: the selected log's source is always the first tab;
// the workbench adds group-level evidence (composition proof, preserved files…)
// so none of them push the log table down.
export type RecordDockTab = { id: string; label: ReactNode; tone?: 'warn'; content: ReactNode }
export type RecordDock = { tabs: RecordDockTab[]; tab: string; open: boolean; onChange: (next: { tab: string; open: boolean }) => void }

export type RecordFilters = { search: string; code: string; mode: string; severity: string; diffStatus: '' | 'NEW' | 'CARRIED_OVER'; patternKey?: string; hierarchyPrefix?: string; facetLabel?: string }

const FACET_CHIP: Record<FacetSelection['kind'], string> = { get pattern() { return i18n.t('패턴') }, get hierarchy() { return i18n.t('계층') }, get mode() { return i18n.t('모드') }, get code() { return i18n.t('룰 코드') }, get severity() { return i18n.t('심각도') } }

// Violation-browser columns: parsed fields that actually tell this page's logs apart, so the
// grid shows pin / clock / value… side by side instead of one truncated message.
const NON_COLUMN_FIELDS = new Set(['message', 'raw', 'text', 'line', 'line_start', 'line_end', 'evaluation_status'])
const MAX_FIELD_COLUMNS = 4
type RowView = { value: WorkspaceRecord; target: string; code: string; ctx: { label: string; value: string }; preview: string }
function fieldStats(rows: RowView[]) {
  const stats = new Map<string, { present: number; shown: number; values: Set<string> }>()
  for (const row of rows) for (const [key, raw] of Object.entries(row.value.fields)) {
    if (NON_COLUMN_FIELDS.has(key) || raw == null || typeof raw === 'object') continue
    const text = String(raw).trim()
    if (!text) continue
    const stat = stats.get(key) || { present: 0, shown: 0, values: new Set<string>() }
    stat.present++; stat.values.add(text)
    if (text === row.target || text === row.code || text === row.ctx.value) stat.shown++
    stats.set(key, stat)
  }
  const usable = [...stats.entries()].filter(([, stat]) => stat.shown * 2 < stat.present && stat.present * 3 >= rows.length)
  // Same value on every row: say it once above the grid instead of repeating a column.
  const common = rows.length > 1 ? usable.filter(([, stat]) => stat.values.size === 1 && stat.present === rows.length).map(([key, stat]) => ({ key, value: [...stat.values][0] })) : []
  const columns = usable.filter(([key]) => !common.some(item => item.key === key))
    .sort(([a, x], [b, y]) => y.values.size - x.values.size || y.present - x.present || a.localeCompare(b))
    .slice(0, MAX_FIELD_COLUMNS).map(([key]) => key)
  return { columns, common }
}

export default function Records({ base, revision, groupId, eventId, selected, selectEnabled = false, drag, moveForRecord, diffAvailable = false, baselineReportId, dock, facet, onClearFacet, onSelect, onMoveMatching, onOpenSchematic, onLoaded, onError, localPack, prefetched, detailPending = false }: {
  base: string; revision: number; groupId?: string; eventId?: string | null; selected: Set<string>; selectEnabled?: boolean;
  drag?: ReturnType<typeof useLogDrag>; moveForRecord?: (id: string, preview: string) => LogMove;
  diffAvailable?: boolean; baselineReportId?: string | null; dock?: RecordDock;
  facet?: FacetSelection | null; onClearFacet?: () => void;
  onSelect: (ids: string[], checked: boolean) => void;
  onMoveMatching?: (filters: RecordFilters, count: number) => void;
  onOpenSchematic?: (target: string, rule?: string) => void;
  onLoaded?: (value: GroupRecords) => void; onError: (value: unknown) => void;
  localPack?: IndexedLocalPack | null;
  prefetched?: GroupRecords | null;
  detailPending?: boolean;
}) {
  const { t } = useTranslation()
  const initialLocal = localPack ? queryLocalPackRecords(localPack, { groupId, offset: 0, limit: 50 }) : null
  const initialCached = initialLocal ?? prefetched ?? getCachedGroupRecords(base, groupId, revision, eventId)
  const [data, setData] = useState<GroupRecords | null>(() => initialCached)
  const [offset, setOffset] = useState(0)
  const facetKey = facet ? `${facet.kind}:${facet.value}` : ''
  const [lastFacetKey, setLastFacetKey] = useState(facetKey)
  if (facetKey !== lastFacetKey) { setLastFacetKey(facetKey); setOffset(0) }
  const [search, setSearch] = useState('')
  const [codeFilter, setCodeFilter] = useState('')
  const [modeFilter, setModeFilter] = useState('')
  const [severityFilter, setSeverityFilter] = useState('')
  const [diffFilter, setDiffFilter] = useState<'' | 'NEW' | 'CARRIED_OVER'>('')
  const [expandedRaw, setExpandedRaw] = useState(false)
  const [recordId, setRecordId] = useState(() => initialCached?.items[0]?.id || '')
  const [loading, setLoading] = useState(() => !initialCached)
  const [loadFailed, setLoadFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [copyResult, setCopyResult] = useState<'' | 'copied' | 'blocked'>('')
  const copyNotice = copyResult === 'copied' ? t('표시된 원문을 복사했습니다.') : copyResult === 'blocked' ? t('복사를 허용하지 않았습니다. 아래 원문을 선택해 복사할 수 있습니다.') : ''
  const loaded = useRef(onLoaded)
  loaded.current = onLoaded
  const prevTyped = useRef({ search: '', codeFilter: '', modeFilter: '' })
  useEffect(() => {
    const typedChanged =
      prevTyped.current.search !== search
      || prevTyped.current.codeFilter !== codeFilter
      || prevTyped.current.modeFilter !== modeFilter
    prevTyped.current = { search, codeFilter, modeFilter }

    // Tier 1: Local-first report pack (<= 10k records) — 0ms synchronous filter/search/facet/pagination, 0 DB calls!
    if (localPack) {
      const localResult = queryLocalPackRecords(localPack, {
        groupId,
        offset,
        limit: 50,
        search,
        code: facet?.kind === 'code' ? facet.value : codeFilter,
        mode: facet?.kind === 'mode' ? facet.value : modeFilter,
        severity: facet?.kind === 'severity' ? facet.value : severityFilter,
        diffStatus: diffFilter,
        hierarchyPrefix: facet?.kind === 'hierarchy' ? facet.value : '',
        patternKey: facet?.kind === 'pattern' ? facet.value : '',
      })
      if (localResult) {
        setData(localResult)
        setRecordId(previous => localResult.items.some(record => record.id === previous) ? previous : localResult.items[0]?.id || '')
        setLoading(false)
        setLoadFailed(false)
        loaded.current?.(localResult)
        return
      }
    }

    const isDefaultGroupPage = Boolean(
      groupId && offset === 0 && !search && !codeFilter.trim() && !modeFilter.trim()
      && !severityFilter && !diffFilter && !facet && retry === 0,
    )
    if (isDefaultGroupPage) {
      const hit = prefetched ?? getCachedGroupRecords(base, groupId, revision, eventId)
      if (hit) {
        setData(hit)
        setRecordId(previous => hit.items.some(record => record.id === previous) ? previous : hit.items[0]?.id || '')
        setLoading(false)
        setLoadFailed(false)
        loaded.current?.(hit)
        return
      }
      // Parent's single composite GET .../groups/{id}/detail is already fetching records; don't fire a duplicate call.
      if (detailPending) {
        setLoading(true)
        setLoadFailed(false)
        return
      }
      const controller = new AbortController()
      setLoading(true)
      setLoadFailed(false)
      loadGroupRecords(base, groupId!, revision, eventId, controller.signal).then(value => {
        if (controller.signal.aborted) return
        setData(value)
        setRecordId(previous => value.items.some(record => record.id === previous) ? previous : value.items[0]?.id || '')
        setLoading(false)
        loaded.current?.(value)
      }).catch(value => {
        if (!controller.signal.aborted) { setData(null); setRecordId(''); setLoading(false); setLoadFailed(true); onError(value) }
      })
      return () => controller.abort()
    }

    const controller = new AbortController()
    const params = new URLSearchParams({ expected_revision: String(revision), offset: String(offset), limit: '50', search })
    if (groupId) params.set('group_id', groupId)
    if (eventId) params.set('event_id', eventId)
    if (codeFilter.trim()) params.set('code', codeFilter.trim())
    if (modeFilter.trim()) params.set('mode', modeFilter.trim())
    if (severityFilter) params.set('severity', severityFilter)
    // The composition-proof selection narrows on top of the typed filters (it wins on the same field).
    if (facet) params.set(facetParam[facet.kind], facet.value)
    if (diffFilter) params.set('diff_status', diffFilter)
    if (baselineReportId && diffFilter) params.set('baseline_report_id', baselineReportId)
    setLoading(true)
    setLoadFailed(false)
    const run = () => request<GroupRecords>(`${base}/clustering/records?${params}`, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return
      setData(value)
      setRecordId(previous => value.items.some(record => record.id === previous) ? previous : value.items[0]?.id || '')
      setLoading(false)
      loaded.current?.(value)
    }).catch(value => { if (!controller.signal.aborted) { setData(null); setRecordId(''); setLoading(false); setLoadFailed(true); onError(value) } })
    if (!typedChanged) {
      void run()
      return () => controller.abort()
    }
    const timer = setTimeout(run, 120)
    return () => { clearTimeout(timer); controller.abort() }
  }, [base, revision, groupId, eventId, offset, search, codeFilter, modeFilter, severityFilter, diffFilter, baselineReportId, retry, facet?.kind, facet?.value, localPack, prefetched, detailPending])
  useEffect(() => {
    setCopyResult('')
  }, [recordId])
  const record = data?.items.find(value => value.id === recordId)
  const pageSelection = data?.items.filter(value => selected.has(value.id)).length || 0
  const allSelected = !!data?.items.length && pageSelection === data.items.length
  const label = groupId ? t('그룹 원문') : t('전체 원문')
  const items = data?.items || []
  const hasFilters = Boolean(search.trim() || codeFilter.trim() || modeFilter.trim() || severityFilter || diffFilter || facet)
  const rows: RowView[] = items.map(value => ({ value, target: extractRecordTarget(value.fields, value.id), code: extractRecordCode(value.fields), ctx: extractRecordContext(value.fields),
    preview: String(value.fields.message || value.raw.split('\n').find(line => line.trim()) || value.fields.object || value.id).slice(0, 240) }))
  const { columns, common } = fieldStats(rows)
  const showCode = rows.some(row => row.code && row.code !== row.target)
  // One click on a cell's funnel narrows the grid to that value (rule/mode use their exact filters).
  function filterBy(kind: 'code' | 'mode' | 'text', text: string) {
    const value = kind === 'text' ? text.slice(0, 100) : text
    const current = kind === 'code' ? codeFilter : kind === 'mode' ? modeFilter : search
    // Same value again: nothing would reload, so don't flip into the loading state.
    if (!text || text === '—' || current === value) return
    setLoading(true); setOffset(0)
    if (kind === 'code') setCodeFilter(value)
    else if (kind === 'mode') setModeFilter(value)
    else setSearch(value)
  }
  const cellFilter = (kind: 'code' | 'mode' | 'text', text: string, label: string) => text && text !== '—' ? <button type="button" className="ws-cell-filter" aria-label={t('{{label}} {{text}} 값만 보기', { label, text })} title={t('{{text}} 값만 보기', { text })} onClick={event => { event.stopPropagation(); filterBy(kind, text) }}><Filter size={11} /></button> : null
  function moveRow(from: string, step: number) {
    const index = items.findIndex(item => item.id === from)
    const next = items[index + step]
    if (!next) return
    setRecordId(next.id)
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.ws-paged-record[data-record-id="${CSS.escape(next.id)}"]`)?.focus())
  }
  const activeFilters: { label: string; clear: () => void }[] = [
    ...(search.trim() ? [{ label: `"${search.trim()}"`, clear: () => setSearch('') }] : []),
    ...(codeFilter.trim() ? [{ label: t('룰 {{codeFilter}}', { codeFilter: codeFilter.trim() }), clear: () => setCodeFilter('') }] : []),
    ...(modeFilter.trim() ? [{ label: t('모드 {{modeFilter}}', { modeFilter: modeFilter.trim() }), clear: () => setModeFilter('') }] : []),
    ...(severityFilter ? [{ label: severityFilter, clear: () => setSeverityFilter('') }] : []),
  ]

  async function copyOriginal() {
    if (!record || loading) return
    if (await copyTextToClipboard(record.raw)) {
      setCopyResult('copied')
    } else {
      setCopyResult('blocked')
    }
  }

  const dockTab = dock && (dock.tab === 'source' || dock.tabs.some(tab => tab.id === dock.tab)) ? dock.tab : 'source'
  const chooseDockTab = (id: string) => dock?.onChange({ tab: id, open: !(dock.open && dockTab === id) })
  const pager = <PaginationBar
        className="ws-pagination"
        size="icon-sm"
        label={label}
        offset={data?.offset ?? offset}
        limit={data?.limit ?? 50}
        total={data ? data.total : null}
        disabled={loading || !data}
        onChange={nextOffset => { if (data) { setLoading(true); setOffset(nextOffset) } }}
      />
  return <div className={`ws-record-pages${expandedRaw ? ' ws-record-raw-expanded' : ''}${dock ? ` ws-record-docked${dock.open ? ' ws-record-dock-open' : ''}` : ''}`} aria-busy={loading} data-loading={loading}>
    <header>
      <div><h3>{groupId ? t('로그 목록') : t('원본 로그')}<span className="ws-log-pane-count">{!loading && data ? n(data.total) : loading ? '…' : '—'}</span></h3></div>
      <div className="ws-record-filter-row">
        <label className="ws-record-search"><Search size={15} aria-hidden="true" /><span className="sr-only">{t('로그 검색')}</span><Input aria-label={groupId ? t('그룹 원문 검색') : t('전체 원문 검색')} value={search} maxLength={100} placeholder={t('대상 · 모드 · 로그 검색')} onChange={event => { setLoading(true); setSearch(event.target.value); setOffset(0) }} /></label>
        <Input className="ws-record-mini-filter" aria-label={t('룰 코드 필터')} value={codeFilter} maxLength={100} placeholder={t('룰 코드')} onChange={event => { setLoading(true); setCodeFilter(event.target.value); setOffset(0) }} />
        <Input className="ws-record-mini-filter" aria-label={t('모드 필터')} value={modeFilter} maxLength={100} placeholder={t('모드')} onChange={event => { setLoading(true); setModeFilter(event.target.value); setOffset(0) }} />
        <select className="ws-record-mini-select" aria-label={t('심각도 필터')} value={severityFilter} onChange={event => { setLoading(true); setSeverityFilter(event.target.value); setOffset(0) }}>
          <option value="">{t('심각도 전체')}</option>
          <option value="ERROR">ERROR</option>
          <option value="WARNING">WARNING</option>
          <option value="INFO">INFO</option>
          <option value="FATAL">FATAL</option>
        </select>
        {diffAvailable && <select className="ws-record-mini-select" aria-label={t('버전 Diff 필터')} value={diffFilter} onChange={event => { setLoading(true); setDiffFilter(event.target.value as '' | 'NEW' | 'CARRIED_OVER'); setOffset(0) }}>
          <option value="">{t('전체 (Diff)')}</option>
          <option value="NEW">{t('신규 위반만')}</option>
          <option value="CARRIED_OVER">{t('기존 유지')}</option>
        </select>}
      </div>
      <div className="ws-record-active-filters">
        {activeFilters.map(chip => <span key={chip.label} className="ws-record-facet-chip ws-record-filter-chip" title={chip.label}><span>{chip.label}</span><button type="button" aria-label={t('{{label}} 필터 해제', { label: chip.label })} onClick={() => { setLoading(true); setOffset(0); chip.clear() }}><X size={12} /></button></span>)}
        {facet && <span className="ws-record-facet-chip" title={facet.label}><b>{FACET_CHIP[facet.kind]}</b><span>{facet.label}</span>{onClearFacet && <button type="button" aria-label={t('구성 증명서 선택 해제')} onClick={onClearFacet}><X size={12} /></button>}</span>}
      </div>
    </header>
      <div className="ws-record-table-caption">
        {!loading && common.length > 0 && <span className="ws-record-common" title={common.map(item => `${item.key}=${item.value}`).join(' · ')}>{t('공통')} {common.map(item => <code key={item.key}>{item.key}={item.value}</code>)}</span>}
        <span className="ws-record-caption-text">{loading ? t('로그 목록과 원문 조회') : loadFailed ? t('로그 조회 실패') : hasFilters ? t('필터/검색 조건 일치 결과') : groupId ? t('선택 그룹의 전체 로그') : t('보고서의 전체 로그')}{!loading && data ? ` ${t('· {{count}}건', { count: n(data.total) })}` : ''}</span>
        <div className="ws-record-caption-actions">
          {!loading && selectEnabled && hasFilters && data && data.total > 0 && onMoveMatching && (
            <Button variant="outline" size="sm" onClick={() => onMoveMatching({ search: search.trim(), code: facet?.kind === 'code' ? facet.value : codeFilter.trim(), mode: facet?.kind === 'mode' ? facet.value : modeFilter.trim(), severity: facet?.kind === 'severity' ? facet.value : severityFilter, diffStatus: diffFilter, patternKey: facet?.kind === 'pattern' ? facet.value : '', hierarchyPrefix: facet?.kind === 'hierarchy' ? facet.value : '', facetLabel: facet?.label }, data.total)}>
              {t('필터 일치 {{count}}건 새 그룹으로 분리', { count: n(data.total) })}<ArrowRight size={13} />
            </Button>
          )}
          {loading ? <span className="ws-record-loading-status" role="status"><LoaderCircle size={13} className="spin" aria-hidden="true" />{t('로그와 원문을 가져오는 중…')}</span> : selectEnabled && data && <span className="ws-record-page-select">{t('현재 페이지 {{itemCount}}건 · 선택 {{pageSelection}}건', { itemCount: data.items.length, pageSelection })}</span>}
          {dock && pager}
        </div>
      </div>
      <div className="ws-record-list-region">
      <div className="ws-paged-record-list">
        <Table className="ws-record-table" aria-label={groupId ? t('선택 그룹 로그 목록') : t('전체 원본 로그 목록')}>
          <TableHeader><TableRow>
            {drag && moveForRecord && <TableHead className="ws-record-table-grip"><span className="sr-only">{t('로그 이동')}</span></TableHead>}
            {selectEnabled && <TableHead className="ws-record-table-check"><Checkbox aria-label={t('현재 페이지 로그 50건 이하 선택')} checked={allSelected || (pageSelection ? 'indeterminate' : false)} disabled={loading || !items.length} onCheckedChange={value => { if (!loading) onSelect(items.map(value => value.id), value === true) }} /></TableHead>}
            {showCode && <TableHead className="ws-record-table-code">{t('룰')}</TableHead>}
            <TableHead className="ws-record-table-target">{t('대상')}</TableHead>
            {columns.map(key => <TableHead key={key} className="ws-record-table-field" title={key}>{key}</TableHead>)}
            <TableHead className="ws-record-table-msg">{t('메시지')}</TableHead>
            <TableHead className="ws-record-table-mode">{items.some(v => v.fields.mode) ? t('모드') : t('컨텍스트')}</TableHead><TableHead className="ws-record-table-line">{t('원문 행')}</TableHead><TableHead className="ws-record-table-result">{t('도구 판정')}</TableHead>
          </TableRow></TableHeader>
          <TableBody>{!data && loading ? Array.from({ length: 6 }, (_, index) => <TableRow key={index} className="ws-record-loading-skeleton" aria-hidden="true">
            {drag && moveForRecord && <TableCell className="ws-record-table-grip"><span className="ws-record-skeleton" /></TableCell>}
            {selectEnabled && <TableCell className="ws-record-table-check"><span className="ws-record-skeleton" /></TableCell>}
            <TableCell className="ws-record-table-target"><span className="ws-record-skeleton" /></TableCell><TableCell className="ws-record-table-mode"><span className="ws-record-skeleton" /></TableCell><TableCell className="ws-record-table-line"><span className="ws-record-skeleton" /></TableCell><TableCell className="ws-record-table-result"><span className="ws-record-skeleton" /></TableCell>
          </TableRow>) : rows.map(({ value, target, code, ctx, preview }) => {
            return <TableRow key={value.id} data-record-id={value.id} aria-label={t('{{id}} 원문 보기', { id: value.id })} aria-selected={value.id === recordId} aria-disabled={loading || undefined} tabIndex={loading ? -1 : 0} className={`ws-paged-record${value.id === recordId ? ' ws-record-active' : ''}${selected.has(value.id) ? ' ws-record-selected' : ''}${drag?.drag?.ids.includes(value.id) ? ' ws-record-dragged' : ''}`} onClick={() => { if (!loading) setRecordId(value.id) }} onKeyDown={event => { if (loading || event.currentTarget !== event.target) return; if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setRecordId(value.id) } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); moveRow(value.id, event.key === 'ArrowDown' ? 1 : -1) } }}>
              {drag && moveForRecord && <TableCell className="ws-record-table-grip"><button type="button" className="ws-log-grip" aria-label={t('{{id}} 로그 이동', { id: value.id })} aria-describedby={drag.helpId} disabled={loading} onClick={event => event.stopPropagation()} onPointerDown={event => { if (!loading) drag.pointerDown(event, moveForRecord(value.id, preview)) }} onKeyDown={event => { if (!loading) drag.keyDown(event, moveForRecord(value.id, preview)) }}><GripVertical size={16} /></button></TableCell>}
              {selectEnabled && <TableCell className="ws-record-table-check" onClick={event => event.stopPropagation()}><Checkbox aria-label={t('{{id}} 로그 선택', { id: value.id })} checked={selected.has(value.id)} disabled={loading} onCheckedChange={checked => { if (!loading) onSelect([value.id], checked === true) }} /></TableCell>}
              {showCode && <TableCell className="ws-record-table-code" title={code}><span className="ws-cell-text">{code && code !== target ? code : ''}</span>{code && code !== target && cellFilter('code', code, t('룰'))}</TableCell>}
              <TableCell className="ws-record-table-target"><div className="ws-record-line"><strong title={target}>{target}{value.diff && <Badge variant={value.diff.status === 'NEW' ? 'destructive' : 'secondary'} className="ws-diff-chip">{value.diff.status === 'NEW' ? t('신규') : value.diff.prior?.conclusion ? t('기존 · {{conclusion}}', { conclusion: value.diff.prior.conclusion }) : t('기존')}</Badge>}</strong></div>{cellFilter('text', target, t('대상'))}</TableCell>
              {columns.map(key => { const text = value.fields[key] == null ? '' : String(value.fields[key]); return <TableCell key={key} className="ws-record-table-field" title={text}><span className="ws-cell-text">{text}</span>{cellFilter('text', text, key)}</TableCell> })}
              <TableCell className="ws-record-table-msg"><span className="ws-record-table-message ws-log-preview" title={preview}>{preview}</span></TableCell>
              <TableCell className="ws-record-table-mode" title={`${ctx.label}: ${ctx.value}`}><span className="ws-cell-text">{ctx.value}</span>{cellFilter(ctx.label === t('모드') ? 'mode' : 'text', ctx.value, ctx.label)}</TableCell>
              <TableCell className="ws-record-table-line">{value.line_start === value.line_end ? n(value.line_start) : `${n(value.line_start)}–${n(value.line_end)}`}</TableCell>
              <TableCell className="ws-record-table-result"><Badge variant="outline" className={`ws-status ws-status-${value.check_status.toLowerCase()}`}>{labels[toolResultStatus(value)] || value.check_status}</Badge></TableCell>
            </TableRow>
          })}</TableBody>
        </Table>
      </div>
        {data && loading && <div className="ws-record-table-pending" aria-hidden="true"><LoaderCircle size={20} className="spin" /></div>}
        {loadFailed && <div className="ws-record-load-error" role="alert"><p>{t('로그와 원문을 가져오지 못했습니다.')}</p><Button variant="outline" size="sm" onClick={() => { setLoading(true); setRetry(value => value + 1) }}>{t('로그 다시 조회')}</Button></div>}
      </div>
      {data && !loading && !data.total && <p className="ws-muted">{t('검색 조건에 맞는 로그가 없습니다.')}</p>}
      {!dock && pager}
      {dock && <div className="ws-log-dock-tabs" role="tablist" aria-label={t('로그 상세 도구')}>
        <button type="button" role="tab" data-dock-tab="source" aria-selected={dock.open && dockTab === 'source'} onClick={() => chooseDockTab('source')}><Code2 size={13} />{t('원문')}{record && <small>{record.line_start === record.line_end ? t('{{count}}행', { count: n(record.line_start) }) : t('{{lineStart}}–{{count}}행', { lineStart: n(record.line_start), count: n(record.line_end) })}</small>}</button>
        {dock.tabs.map(tab => <button key={tab.id} type="button" role="tab" data-dock-tab={tab.id} data-tone={tab.tone} aria-selected={dock.open && dockTab === tab.id} onClick={() => chooseDockTab(tab.id)}>{tab.label}</button>)}
        <span className="ws-log-dock-actions">
          {dock.open && <Button variant="ghost" size="icon-sm" aria-label={expandedRaw ? t('상세 영역 축소') : t('상세 영역 확대')} onClick={() => setExpandedRaw(v => !v)}>{expandedRaw ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</Button>}
          <Button variant="ghost" size="icon-sm" aria-label={dock.open ? t('상세 영역 접기') : t('상세 영역 펼치기')} aria-expanded={dock.open} onClick={() => dock.onChange({ tab: dockTab, open: !dock.open })}>{dock.open ? <ChevronDown size={15} /> : <ChevronUp size={15} />}</Button>
        </span>
      </div>}
      {dock && dock.tabs.map(tab => <div key={tab.id} role="tabpanel" className="ws-log-dock-panel" aria-label={typeof tab.label === 'string' ? tab.label : tab.id} hidden={!dock.open || dockTab !== tab.id}>{tab.content}</div>)}
      <section hidden={!!dock && (!dock.open || dockTab !== 'source')} className="ws-record-original" aria-label={t('선택 로그 원문')} data-loading={loading}>
        <header className="ws-record-original-toolbar"><div><Code2 size={15} /><h3>{t('원문 보기')}</h3>{loading ? <span className="ws-record-original-loading" aria-hidden="true"><LoaderCircle size={13} className="spin" />{t('가져오는 중')}</span> : record && <span>{record.line_start === record.line_end ? t('{{count}}행', { count: n(record.line_start) }) : t('{{lineStart}}–{{count}}행', { lineStart: n(record.line_start), count: n(record.line_end) })}</span>}</div><div className="ws-record-original-btns">{onOpenSchematic && record && !loading && <Button variant="outline" size="sm" onClick={() => onOpenSchematic(extractRecordTarget(record.fields, record.id), extractRecordCode(record.fields))}><CircuitBoard size={13} />{t('이 로그 회로도')}</Button>}{!dock && <Button variant="ghost" size="icon-sm" aria-label={expandedRaw ? t('원문 축소') : t('원문 확대')} onClick={() => setExpandedRaw(v => !v)}>{expandedRaw ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</Button>}<Button variant="ghost" size="icon-sm" aria-label={t('선택 로그 원문 복사')} disabled={!record || loading} onClick={copyOriginal}>{copyResult === 'copied' ? <Check size={15} /> : <Copy size={15} />}</Button></div></header>
        {record ? <><code className="ws-record-original-id">{record.id}</code><pre tabIndex={loading ? -1 : 0} className="ws-record-numbered">{record.raw.split('\n').map((line, index, lines) => <span key={index} data-n={record.line_start + index}>{line}{index < lines.length - 1 ? '\n' : ''}</span>)}</pre>{record.raw_display_truncated && <p className="ws-record-truncation" role="note">{t('화면 표시 한도를 초과했습니다. 생략된 부분은 원본 보고서에서 확인하세요. AI의 전체 입력 처리 범위와 별개입니다.')}</p>}<div className="ws-record-original-meta" aria-label={t('파싱된 필드와 도구 근거')}><h4>{t('파싱된 필드')}</h4><dl>{Object.entries(record.fields).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{fieldText(value)}</dd></div>)}</dl>{record.reasons?.map((reason, index) => <p key={index}>{dataText(reason)}</p>)}</div></> : <p className="ws-muted">{loading ? t('로그 목록과 함께 원문을 불러오고 있습니다.') : loadFailed ? t('로그 조회를 다시 시도하세요.') : t('목록에서 로그를 선택하면 해당 원문을 확인할 수 있습니다.')}</p>}
        <Toast message={copyNotice} onDismiss={() => setCopyResult('')} />
      </section>
  </div>
}
