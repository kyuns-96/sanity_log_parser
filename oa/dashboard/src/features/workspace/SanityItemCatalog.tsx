import { useMemo, useState } from 'react'
import { CheckCircle2, Layers3, Search } from 'lucide-react'
import { Input } from '@/components/ui/input'
import type { WorkspaceItemGroup } from './workspaceApi'
import { formatFamilyLabel, getSanityItemMeta, SANITY_DOMAIN_META, type SanityDomain } from './sanityItemRegistry'

const n = (value: number) => value.toLocaleString('ko-KR')
const ITEM_FILTER_MIN = 8

type ItemQuickFilter = 'all' | 'fail' | 'pending'

interface SanityItemCatalogProps {
  groups: WorkspaceItemGroup[]
  selectedItemId: string | null
  onSelectItem: (itemId: string | null) => void
}

export function SanityItemCatalog({ groups, selectedItemId, onSelectItem }: SanityItemCatalogProps) {
  const [domainFilter, setDomainFilter] = useState<'ALL' | SanityDomain>('ALL')
  const [quickFilter, setQuickFilter] = useState<ItemQuickFilter>('all')
  const [query, setQuery] = useState('')

  const enriched = useMemo(() => {
    return groups.map(group => {
      const meta = getSanityItemMeta(group.item_id, group.families)
      const failCount = group.counts.FAIL || 0
      const unknownCount = group.counts.UNKNOWN || 0
      const missingCount = group.parse_counts.MISSING || 0
      const completeReports = group.review_counts?.complete || 0
      const inProgressReports = group.review_counts?.in_progress || 0
      const hasReviewCounts = Boolean(group.review_counts)
      const fullyReviewed = hasReviewCounts && group.total > 0 && completeReports >= group.total
      const hasAttention = failCount > 0 || unknownCount > 0 || missingCount > 0
      return {
        group,
        meta,
        failCount,
        unknownCount,
        missingCount,
        completeReports,
        inProgressReports,
        hasReviewCounts,
        fullyReviewed,
        hasAttention,
      }
    }).sort((a, b) => {
      // Surface items with FAIL first, then domain order, then item_id.
      if ((b.failCount > 0 ? 1 : 0) !== (a.failCount > 0 ? 1 : 0)) {
        return (b.failCount > 0 ? 1 : 0) - (a.failCount > 0 ? 1 : 0)
      }
      const domDiff = SANITY_DOMAIN_META[a.meta.domain].order - SANITY_DOMAIN_META[b.meta.domain].order
      if (domDiff !== 0) return domDiff
      return a.group.item_id.localeCompare(b.group.item_id)
    })
  }, [groups])

  const domains = useMemo(() => {
    const counts = new Map<SanityDomain, number>()
    for (const item of enriched) {
      counts.set(item.meta.domain, (counts.get(item.meta.domain) || 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => SANITY_DOMAIN_META[a[0]].order - SANITY_DOMAIN_META[b[0]].order)
      .map(([domain, count]) => ({ ...SANITY_DOMAIN_META[domain], count }))
  }, [enriched])

  const totals = useMemo(() => {
    let reports = 0
    let passReports = 0
    let failItems = 0
    let failReports = 0
    let unknownReports = 0
    let missingReports = 0
    let completeReports = 0
    let records = 0
    let hasReviewCounts = false
    for (const item of enriched) {
      reports += item.group.total
      passReports += item.group.counts.PASS || 0
      if (item.failCount > 0) failItems++
      failReports += item.failCount
      unknownReports += item.unknownCount
      missingReports += item.missingCount
      records += item.group.record_count || 0
      if (item.hasReviewCounts) {
        hasReviewCounts = true
        completeReports += item.completeReports
      }
    }
    return { reports, passReports, failItems, failReports, unknownReports, missingReports, completeReports, records, hasReviewCounts }
  }, [enriched])

  // Item filters only help once the picker no longer fits on one line; below that every item stays visible.
  const showItemFilters = groups.length >= ITEM_FILTER_MIN

  const visible = useMemo(() => {
    if (!showItemFilters) return enriched
    const q = query.trim().toLowerCase()
    return enriched.filter(item => {
      if (domainFilter !== 'ALL' && item.meta.domain !== domainFilter) return false
      if (quickFilter === 'fail' && item.failCount === 0) return false
      if (quickFilter === 'pending' && item.fullyReviewed) return false
      if (q) {
        const hay = `${item.meta.title} ${item.group.item_id} ${item.group.families.join(' ')} ${item.meta.domainLabel}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [enriched, showItemFilters, domainFilter, quickFilter, query])

  if (!groups.length) return null

  const multiItem = groups.length > 1

  return (
    <section className="ws-item-catalog ws-sanity-catalog" aria-label="Sanity 항목별 현황">
      <div className="ws-sanity-catalog-head">
        <div className="ws-item-heading">
          <h2>Sanity 항목</h2>
          <span className="ws-sanity-summary">
            <span>{n(groups.length)}개 항목 · 보고서 <b>{n(totals.reports)}</b></span>
            <span>PASS <b>{n(totals.passReports)}</b></span>
            <span className={totals.failReports > 0 ? 'ws-stat-fail' : undefined}>FAIL <b>{n(totals.failReports)}</b></span>
            <span>보류 <b>{n(totals.unknownReports)}</b></span>
            {totals.missingReports > 0 && <span>미수신 <b>{n(totals.missingReports)}</b></span>}
            {totals.records > 0 && <span>로그 <b>{n(totals.records)}</b></span>}
            {totals.hasReviewCounts && <span>검토 완료 <b>{n(totals.completeReports)}/{n(totals.reports)}</b></span>}
          </span>
        </div>

        {multiItem && showItemFilters && (
          <div className="ws-sanity-catalog-controls">
            <div className="ws-sanity-filter-pills" role="group" aria-label="항목 상태 필터">
              <button type="button" aria-pressed={quickFilter === 'all'} onClick={() => setQuickFilter('all')}>
                전체 {n(groups.length)}
              </button>
              <button type="button" aria-pressed={quickFilter === 'fail'} onClick={() => setQuickFilter('fail')}>
                FAIL 있음 {n(totals.failItems)}
              </button>
              {totals.hasReviewCounts && (
                <button type="button" aria-pressed={quickFilter === 'pending'} onClick={() => setQuickFilter('pending')}>
                  검토 미완료 {n(enriched.filter(i => !i.fullyReviewed).length)}
                </button>
              )}
            </div>
            {domains.length > 1 && (
              <div className="ws-sanity-filter-pills" role="group" aria-label="Sanity 영역 필터">
                <button type="button" aria-pressed={domainFilter === 'ALL'} onClick={() => setDomainFilter('ALL')}>모든 영역</button>
                {domains.map(dom => (
                  <button key={dom.id} type="button" aria-pressed={domainFilter === dom.id} onClick={() => setDomainFilter(dom.id)}>
                    {dom.label} {n(dom.count)}
                  </button>
                ))}
              </div>
            )}
            <div className="ws-sanity-item-search">
              <Search size={14} aria-hidden="true" />
              <Input
                aria-label="Sanity 항목 검색"
                value={query}
                placeholder="항목 · 도구 검색"
                onChange={e => setQuery(e.target.value)}
              />
            </div>
          </div>
        )}
      </div>

      {multiItem && (
        <div className="ws-sanity-tabs" role="group" aria-label="Sanity 항목 선택">
          <button
            type="button"
            className="ws-sanity-tab ws-sanity-tab-all"
            aria-label="모든 Sanity 항목 보기"
            aria-pressed={selectedItemId === null}
            onClick={() => onSelectItem(null)}
          >
            <span className="ws-sanity-tab-name"><Layers3 size={14} aria-hidden="true" />전체</span>
            <span className="ws-sanity-tab-count">{n(totals.reports)}</span>
          </button>

          {visible.map(item => {
            const { group, meta, failCount, unknownCount, missingCount, completeReports, hasReviewCounts, fullyReviewed } = item
            const selected = selectedItemId === group.item_id
            const progressPct = group.total > 0 ? Math.round((completeReports / group.total) * 100) : 0
            const detail = [meta.domainLabel, ...group.families.map(formatFamilyLabel), group.item_id].filter(Boolean).join(' · ')
            const stats = [`FAIL ${n(failCount)}`, `보류 ${n(unknownCount)}`, ...(missingCount > 0 ? [`미수신 ${n(missingCount)}`] : []), ...(hasReviewCounts ? [`완료 ${n(completeReports)}/${n(group.total)}`] : [])].join(' · ')
            return (
              <button
                key={group.item_id || '__unclassified'}
                type="button"
                className={`ws-sanity-tab${failCount > 0 ? ' has-fail' : ''}${fullyReviewed ? ' is-complete' : ''}`}
                aria-label={`${meta.title} 선택`}
                aria-pressed={selected}
                title={`${meta.title}\n${detail}\n${stats}`}
                onClick={() => onSelectItem(group.item_id)}
              >
                <span className="ws-sanity-tab-name">
                  {fullyReviewed && <CheckCircle2 size={13} className="ws-sanity-done-icon" aria-hidden="true" />}
                  {meta.title}
                </span>
                <span className="ws-sanity-tab-count">{n(group.total)}</span>
                {failCount > 0 && <span className="ws-sanity-tab-fail">FAIL {n(failCount)}</span>}
                {hasReviewCounts && group.total > 0 && (
                  <span className="ws-sanity-progress-track" aria-hidden="true">
                    <span className="ws-sanity-progress-fill" style={{ width: `${progressPct}%` }} />
                  </span>
                )}
              </button>
            )
          })}

          {visible.length === 0 && (
            <div className="ws-sanity-empty-filter">
              조건에 맞는 Sanity 항목이 없습니다.
              <button
                type="button"
                onClick={() => { setDomainFilter('ALL'); setQuickFilter('all'); setQuery('') }}
              >
                필터 초기화
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
