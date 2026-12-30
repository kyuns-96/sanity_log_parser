import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, LoaderCircle, Scissors } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatKoNumber as n } from '@/lib/utils'
import type { GroupAnatomy } from './workspaceApi'
import { getCachedGroupAnatomy, groupAnatomyCacheKey, loadGroupAnatomy } from './workbenchCache'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

// A group of thousands of logs is reviewed by its patterns, not row by row:
// the board lists the group's distribution, a row narrows the log table to that
// slice, and "분리" moves the slice into its own group with the same matcher.
export type FacetKind = 'pattern' | 'hierarchy' | 'mode' | 'code' | 'severity'
export type FacetSelection = { kind: FacetKind; value: string; label: string }
export type FacetSplitRequest = FacetSelection & { count: number }

const FACET_LABELS: Record<FacetKind, string> = { get pattern() { return i18n.t('패턴') }, get hierarchy() { return i18n.t('계층') }, get mode() { return i18n.t('모드 · 컨텍스트') }, get code() { return i18n.t('룰 코드') }, get severity() { return i18n.t('심각도') } }
const FACET_ORDER: FacetKind[] = ['pattern', 'hierarchy', 'mode', 'code', 'severity']

export function useGroupAnatomy(base: string, groupId: string, revision: number, eventId?: string | null, snippets = false) {
  const key = groupAnatomyCacheKey(base, groupId, revision, eventId, snippets)
  const [state, setState] = useState<{ key: string; data: GroupAnatomy | null; error: string }>({ key: '', data: null, error: '' })
  const cached = getCachedGroupAnatomy(base, groupId, revision, eventId, snippets)
  useEffect(() => {
    if (!groupId || revision < 1 || getCachedGroupAnatomy(base, groupId, revision, eventId, snippets)) return
    const controller = new AbortController()
    loadGroupAnatomy(base, groupId, revision, eventId, snippets, controller.signal)
      .then(data => { if (!controller.signal.aborted) setState({ key, data, error: '' }) })
      .catch(cause => { if (!controller.signal.aborted) setState({ key, data: null, error: cause instanceof Error ? cause.message : i18n.t('그룹 구성 요약을 불러오지 못했습니다.') }) })
    return () => controller.abort()
  }, [base, groupId, revision, eventId, snippets, key])
  if (cached) return { data: cached, error: '', loading: false }
  const current = state.key === key
  return { data: current ? state.data : null, error: current ? state.error : '', loading: !!groupId && revision >= 1 && !current }
}

export function anatomyIsMixed(data: GroupAnatomy | null) {
  return !!data && !(data.pattern_count <= 1 && data.homogeneity_pct === 100)
}

export function GroupPatternBoard({ data, loading, error, selected, onSelect, canSplit, busy, onSplit, collapsed, onToggleCollapsed, embedded = false }: {
  data: GroupAnatomy | null; loading: boolean; error: string
  selected: FacetSelection | null; onSelect: (value: FacetSelection | null) => void
  canSplit: boolean; busy: boolean; onSplit?: (request: FacetSplitRequest) => void
  collapsed: boolean; onToggleCollapsed: () => void
  /** Inside the workbench dock: the tab names the panel, so no fold header. */
  embedded?: boolean
}) {
  const { t } = useTranslation()
  const [kind, setKind] = useState<FacetKind>('pattern')
  const available = data ? FACET_ORDER.filter(key => (data.facets[key]?.length || 0) > 0) : []
  const activeKind = selected?.kind || (available.includes(kind) ? kind : available[0] || 'pattern')
  const facets = data?.facets[activeKind] || []
  const mixed = anatomyIsMixed(data)
  return <section className={`ws-pattern-board${mixed ? ' is-mixed' : ''}${collapsed ? ' is-collapsed' : ''}`} aria-label={t('그룹 구성 증명서')}>
    <header className="ws-pattern-board-head">
      {!embedded && <button type="button" className="ws-pattern-board-toggle" aria-expanded={!collapsed} onClick={onToggleCollapsed}>
        {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}<strong>{t('구성 증명서')}</strong>
      </button>}
      {loading ? <span className="ws-pattern-board-status"><LoaderCircle size={13} className="spin" />{t('분석 중…')}</span>
        : error ? <span className="ws-pattern-board-status">{error}</span>
        : data && <>
          <span className={`ws-pattern-verdict${mixed ? ' is-mixed' : ''}`}>{mixed ? <AlertTriangle size={12} /> : <CheckCircle2 size={12} />}{mixed ? t('주 패턴 {{homogeneityPct}}% · 혼합 {{count}}종', { homogeneityPct: data.homogeneity_pct, count: n(data.pattern_count) }) : t('단일 패턴 100%')}</span>
          <span className="ws-pattern-fields" title={[...data.fixed_fields.map(f => `${f.key}=${f.value}`), ...data.varying_fields.map(f => t('{{key}} {{distinctCount}}{{count}}종', { key: f.key, distinctCount: f.distinct_count, count: f.overflow ? '+' : '' }))].join(' · ')}>
            {data.fixed_fields.slice(0, 4).map(f => <code key={f.key} className="is-fixed">{f.key}={f.value}</code>)}
            {data.varying_fields.slice(0, 4).map(f => <code key={f.key}>{t('{{key}} {{distinctCount}}{{count}}종', { key: f.key, distinctCount: n(f.distinct_count), count: f.overflow ? '+' : '' })}</code>)}
          </span>
        </>}
      {!collapsed && available.length > 0 && <div className="ws-pattern-kinds" role="tablist" aria-label={t('분포 기준')}>
        {available.map(key => <button key={key} type="button" role="tab" aria-selected={activeKind === key} onClick={() => { setKind(key); if (selected && selected.kind !== key) onSelect(null) }}>
          {FACET_LABELS[key]}<small>{data!.facets[key].length}</small>
        </button>)}
      </div>}
    </header>
    {!collapsed && data && <div className="ws-pattern-rows" role="listbox" aria-label={t('{{facetLabels}}별 로그 분포', { facetLabels: FACET_LABELS[activeKind] })}>
      <div role="option" aria-selected={!selected} className="ws-pattern-row is-all" tabIndex={0} onClick={() => onSelect(null)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(null) } }}>
        <span className="ws-pattern-label">{t('전체 로그')}</span><span className="ws-pattern-count">{n(data.record_count)}</span><span className="ws-pattern-bar"><i style={{ width: '100%' }} /></span><span className="ws-pattern-pct">100%</span><span className="ws-pattern-action" />
      </div>
      {facets.map(facet => {
        const label = facet.label || facet.value
        const isSelected = selected?.kind === activeKind && selected.value === facet.value
        const splittable = canSplit && !!onSplit && facet.count > 0 && facet.count < data.record_count
        const choose = () => onSelect(isSelected ? null : { kind: activeKind, value: facet.value, label })
        return <div key={facet.value} role="option" aria-selected={isSelected} className="ws-pattern-row" tabIndex={0} title={facet.sample_object ? t('{{label}}\n예: {{sampleObject}}', { label, sampleObject: facet.sample_object }) : label}
          onClick={choose} onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); choose() } }}>
          <span className="ws-pattern-label">{label}</span>
          <span className="ws-pattern-count">{n(facet.count)}</span>
          <span className="ws-pattern-bar"><i style={{ width: `${Math.max(facet.pct, 1)}%` }} /></span>
          <span className="ws-pattern-pct">{facet.pct}%</span>
          <span className="ws-pattern-action">{splittable && <Button type="button" variant="outline" size="sm" disabled={busy} aria-label={t('{{label}} {{count}}건 새 그룹으로 분리', { label, count: n(facet.count) })}
            onClick={event => { event.stopPropagation(); onSplit({ kind: activeKind, value: facet.value, label, count: facet.count }) }}><Scissors size={12} />{t('분리')}</Button>}</span>
        </div>
      })}
      {activeKind === 'pattern' && data.pattern_count > facets.length && <p className="ws-pattern-more">{t('상위 {{facetCount}}개 패턴 표시 · 나머지 {{patternCount}}종은 로그 검색으로 확인', { facetCount: n(facets.length), patternCount: n(data.pattern_count - facets.length) })}</p>}
    </div>}
  </section>
}

export function AnatomySamples({ data }: { data: GroupAnatomy | null }) {
  const { t } = useTranslation()
  if (!data?.outlier_samples.length) return <p className="ws-muted ws-dock-empty">{t('표시할 샘플이 없습니다.')}</p>
  return <div className="ws-dock-cards">{data.outlier_samples.map(sample => <article key={sample.id} className="ws-anatomy-sample-box">
    <div className="ws-anatomy-sample-meta"><strong>{dataText(sample.role)} · {sample.target}</strong><span>{sample.code ? `${sample.code} · ` : ''}{sample.mode ? `${sample.mode} · ` : ''}L{sample.line_start}{sample.line_end !== sample.line_start ? `–${sample.line_end}` : ''}</span></div>
    <pre>{sample.raw || sample.preview}</pre>
  </article>)}</div>
}

/** Matched SDC/report lines: the full preserved-source scan runs only once this tab is opened. */
export function LazyAnatomySnippets({ base, groupId, revision, eventId, active }: { base: string; groupId: string; revision: number; eventId?: string | null; active: boolean }) {
  const { t } = useTranslation()
  const [opened, setOpened] = useState(active)
  if (active && !opened) setOpened(true)
  const value = useGroupAnatomy(base, opened ? groupId : '', revision, eventId, true)
  if (!opened || value.loading) return <p className="ws-muted ws-dock-empty" role="status"><LoaderCircle size={13} className="spin" aria-hidden="true" />{t('보존 원문에서 이 그룹 구간을 찾는 중…')}</p>
  if (value.error) return <p className="ws-error ws-dock-empty" role="alert">{value.error}</p>
  return <AnatomySnippets data={value.data} />
}

export function AnatomySnippets({ data }: { data: GroupAnatomy | null }) {
  const { t } = useTranslation()
  if (!data?.preserved_snippets.length) return <p className="ws-muted ws-dock-empty">{t('이 그룹과 일치하는 보존 원문 구간이 없습니다.')}</p>
  return <div className="ws-dock-cards">{data.preserved_snippets.map(snip => <article key={`${snip.segment_id}:${snip.line_start}`} className="ws-anatomy-sdc-item">
    <header><strong>{snip.source_label}</strong><span>L{snip.line_start}–L{snip.line_end}</span></header>
    <pre>{snip.text}</pre>
  </article>)}</div>
}
