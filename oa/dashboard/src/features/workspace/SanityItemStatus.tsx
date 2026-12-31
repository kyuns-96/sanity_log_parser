import { useMemo, useState } from 'react'
import { Layers3, Search, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatKoNumber as n } from '@/lib/utils'
import type { WorkspaceItemGroup, WorkspaceReport } from './workspaceApi'
import { workspaceLabels } from './workspaceApi'
import { formatFamilyLabel, SANITY_DOMAIN_META } from './sanityItemRegistry'
import {
  buildSanityItemRows, ITEM_STATUS_META, outcomeParts, reportStateDetail, REVIEW_STATE_META,
  type SanityItemRow, type StatusTone,
} from './sanityReviewStatus'
import { Trans, useTranslation } from 'react-i18next'

// Item filters help once the table no longer fits at a glance.
const ITEM_FILTER_MIN = 8
const TOOL_RESULTS = ['FAIL', 'PASS', 'UNKNOWN'] as const

export function StatusBadge({ tone, label, hint }: { tone: StatusTone; label: string; hint?: string }) {
  return <span className={`ws-state ws-state-${tone}`} title={hint}><i aria-hidden="true" />{label}</span>
}

export function ReportReviewState({ report }: { report: Pick<WorkspaceReport, 'review_state' | 'group_review_summary'> }) {
  const meta = REVIEW_STATE_META[report.review_state || 'NOT_STARTED']
  const detail = reportStateDetail(report)
  return <div className="ws-report-state"><StatusBadge tone={meta.tone} label={meta.label} hint={meta.hint} />{detail && <small>{detail}</small>}</div>
}

function StateBar({ row }: { row: SanityItemRow }) {
  const { t } = useTranslation()
  if (!row.total) return <span className="ws-muted">—</span>
  const parts = row.states.map(({ state, count }) => `${REVIEW_STATE_META[state].label} ${n(count)}`)
  if (row.unknown) parts.push(t('집계 제외 {{unknown}}', { unknown: n(row.unknown) }))
  return <div className="ws-state-progress">
    <div className="ws-state-bar" role="img" aria-label={t('보고서 {{count}}건 중 {{parts}}', { count: n(row.total), parts: parts.join(', ') })}>
      {row.states.map(({ state, count }) => <span key={state} className={`ws-state-seg ws-seg-${state.toLowerCase()}`} style={{ flexGrow: count }} title={t('{{label}} {{count}}건 · {{hint}}', { label: REVIEW_STATE_META[state].label, count: n(count), hint: REVIEW_STATE_META[state].hint })} />)}
      {row.unknown > 0 && <span className="ws-state-seg ws-seg-unknown" style={{ flexGrow: row.unknown }} />}
    </div>
    <span className="ws-state-progress-text"><b>{t('완료 {{settled}} / {{total}}', { settled: n(row.settled), total: n(row.total) })}</b><small>{parts.join(' · ')}</small></span>
  </div>
}

function ToolResults({ group }: { group: WorkspaceItemGroup | null }) {
  if (!group) return <span className="ws-muted">—</span>
  const entries = TOOL_RESULTS.map(key => [key, group.counts[key] || 0] as const).filter(([, count]) => count > 0)
  if (!entries.length) return <span className="ws-muted">—</span>
  return <span className="ws-sanity-counts">{entries.map(([key, count]) => <span key={key} className={key === 'FAIL' ? 'ws-count-fail' : undefined}>{workspaceLabels[key]} <b>{n(count)}</b></span>)}</span>
}

function Outcome({ row }: { row: SanityItemRow }) {
  const parts = outcomeParts(row.outcome)
  if (!parts.length) return <span className="ws-muted">—</span>
  return <span className="ws-sanity-counts">{parts.map(part => <span key={part.key} className={part.key === 'FAIL' ? 'ws-count-fail' : undefined}>{part.label} <b>{n(part.count)}</b></span>)}</span>
}

type QuickFilter = 'all' | 'action' | 'open'
const needsAction = (row: SanityItemRow) => row.status === 'MISSING' || row.status === 'STALE' || row.issues.length > 0

export function SanityItemStatusTable({ groups, selectedItemId, onSelectItem }: {
  groups: WorkspaceItemGroup[]
  selectedItemId: string | null
  onSelectItem: (itemId: string | null) => void
}) {
  const { t } = useTranslation()
  const rows = useMemo(() => buildSanityItemRows(groups), [groups, t])
  const [quickFilter, setQuickFilter] = useState<QuickFilter>('all')
  const [query, setQuery] = useState('')
  if (!rows.length) return null

  const showFilters = rows.length >= ITEM_FILTER_MIN
  const q = query.trim().toLowerCase()
  const visible = !showFilters ? rows : rows.filter(row => {
    if (quickFilter === 'action' && !needsAction(row)) return false
    if (quickFilter === 'open' && row.status === 'COMPLETE') return false
    return !q || `${row.meta.title} ${row.itemId} ${row.group?.families.join(' ') || ''} ${SANITY_DOMAIN_META[row.meta.domain].label}`.toLowerCase().includes(q)
  })
  const reports = rows.reduce((sum, row) => sum + row.total, 0)
  const settled = rows.reduce((sum, row) => sum + row.settled, 0)
  const missing = rows.filter(row => row.status === 'MISSING').length
  const actionable = rows.filter(needsAction).length
  const selectable = groups.length > 1

  return <section className="ws-item-catalog ws-sanity-status" aria-label={t('Sanity 항목별 현황')}>
    <header className="ws-sanity-status-head">
      <div className="ws-item-heading">
        <h2>{t('Sanity 항목 현황')}</h2>
        <span className="ws-sanity-summary">
          <span><Trans t={t} i18nKey="항목 <b>{{rowCount}}</b>" values={{ rowCount: n(rows.length) }} components={{ b: <b /> }} /></span>
          <span><Trans t={t} i18nKey="보고서 <b>{{reports}}</b>" values={{ reports: n(reports) }} components={{ b: <b /> }} /></span>
          <span>{t('검토 완료')} <b>{n(settled)}/{n(reports)}</b></span>
          {missing > 0 && <span className="ws-count-fail">{t('미제출')} <b>{n(missing)}</b></span>}
        </span>
      </div>
      <div className="ws-sanity-status-tools">
        {showFilters && <>
          <div className="ws-sanity-filter-pills" role="group" aria-label={t('항목 상태 필터')}>
            <button type="button" aria-pressed={quickFilter === 'all'} onClick={() => setQuickFilter('all')}>{t('전체 {{totalInView}}', { totalInView: n(rows.length) })}</button>
            <button type="button" aria-pressed={quickFilter === 'action'} onClick={() => setQuickFilter('action')}>{t('확인 필요 {{actionable}}', { actionable: n(actionable) })}</button>
            <button type="button" aria-pressed={quickFilter === 'open'} onClick={() => setQuickFilter('open')}>{t('미완료 {{rowCount}}', { rowCount: n(rows.filter(row => row.status !== 'COMPLETE').length) })}</button>
          </div>
          <div className="ws-sanity-item-search"><Search size={14} aria-hidden="true" /><Input aria-label={t('Sanity 항목 검색')} value={query} placeholder={t('항목 · 도구 검색')} onChange={event => setQuery(event.target.value)} /></div>
        </>}
        {selectable && selectedItemId !== null && <Button variant="outline" size="sm" onClick={() => onSelectItem(null)}><Layers3 size={14} />{t('전체 항목 보고서 보기')}</Button>}
      </div>
    </header>
    <div className="ws-table-scroll">
      <table className="ws-sanity-status-table">
        <thead><tr><th>{t('Sanity 항목')}</th><th>{t('상태')}</th><th>{t('검토 진행')}</th><th>{t('도구 결과')}</th><th title={t('사람이 확정한 그룹 판정 (현재 분류 기준)')}>{t('사람 판정 · 그룹')}</th><th>{t('보고서 · 로그')}</th></tr></thead>
        <tbody>
          {visible.map(row => {
            const selected = row.group !== null && selectedItemId === row.itemId
            const status = ITEM_STATUS_META[row.status]
            const tools = row.group?.families.length ? row.group.families : row.meta.definition?.families || []
            const choose = () => { if (row.group && selectable) onSelectItem(selected ? null : row.itemId) }
            return <tr key={row.itemId || '__unclassified'} data-item-id={row.itemId} className={`${selected ? 'is-selected' : ''}${row.group ? '' : ' is-missing'}`} onClick={choose}>
              <td>
                <button type="button" className="ws-sanity-item-link" aria-pressed={selected} disabled={!row.group || !selectable} aria-label={t('{{path}} 선택', { path: row.meta.title })} onClick={event => { event.stopPropagation(); choose() }}>
                  <strong>{row.meta.title}</strong>
                  <small>{[...tools.map(formatFamilyLabel), row.itemId].filter(Boolean).join(' · ')}</small>
                </button>
              </td>
              <td><div className="ws-item-status"><StatusBadge tone={status.tone} label={status.label} hint={status.hint} />{row.issues.length > 0 && <small className="ws-item-issues"><TriangleAlert size={12} aria-hidden="true" />{row.issues.map(({ state, count }) => `${REVIEW_STATE_META[state].label} ${n(count)}`).join(' · ')}</small>}</div></td>
              <td><StateBar row={row} /></td>
              <td><ToolResults group={row.group} /></td>
              <td><Outcome row={row} /></td>
              <td>{row.group ? <span className="ws-sanity-volume">{t('{{count}}건', { count: n(row.total) })}<small>{t('로그 {{recordCount}}', { recordCount: n(row.group.record_count || 0) })}</small></span> : <span className="ws-muted">—</span>}</td>
            </tr>
          })}
          {visible.length === 0 && <tr><td colSpan={6} className="ws-sanity-empty-filter">{t('조건에 맞는 Sanity 항목이 없습니다.')}<button type="button" onClick={() => { setQuickFilter('all'); setQuery('') }}>{t('필터 초기화')}</button></td></tr>}
        </tbody>
      </table>
    </div>
  </section>
}

