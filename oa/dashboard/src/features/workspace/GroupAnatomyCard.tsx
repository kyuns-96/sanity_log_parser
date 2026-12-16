import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, FileCode2, LoaderCircle, Scissors, Sparkles } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { formatKoNumber as n } from '@/lib/utils'
import { workspaceRequest as request } from './workspaceApi'
import type { GroupAnatomy, GroupAnatomyFacet } from './workspaceApi'

export type FacetSplitRequest = {
  kind: 'hierarchy' | 'pattern' | 'code' | 'mode' | 'severity'
  value: string
  label: string
  count: number
}

type FacetTab = 'hierarchy' | 'pattern' | 'mode' | 'code' | 'severity'

const FACET_LABELS: Record<FacetTab, string> = {
  hierarchy: '계층 분포',
  pattern: '패턴 종류',
  mode: '모드 · 컨텍스트',
  code: '룰 코드',
  severity: '심각도',
}

interface GroupAnatomyCardProps {
  base: string
  groupId: string
  revision: number
  eventId?: string | null
  expanded: boolean
  onToggleExpanded: () => void
  canSplit: boolean
  busy?: boolean
  onSplitFacet?: (req: FacetSplitRequest) => void
  /** Rendered as a workbench dock tab: always open, no fold header. */
  docked?: boolean
  /** Reports the loaded summary so the dock tab can flag mixed groups. */
  onSummary?: (summary: { mixed: boolean; label: string } | null) => void
}

export function GroupAnatomyCard({
  base,
  groupId,
  revision,
  eventId,
  expanded,
  onToggleExpanded,
  canSplit,
  busy = false,
  onSplitFacet,
  docked = false,
  onSummary,
}: GroupAnatomyCardProps) {
  const [data, setData] = useState<GroupAnatomy | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [facetTab, setFacetTab] = useState<FacetTab>('hierarchy')
  const [sampleIdx, setSampleIdx] = useState(0)
  const summary = useRef(onSummary)
  summary.current = onSummary

  useEffect(() => {
    if (!groupId || revision < 1) {
      setData(null)
      setLoading(false)
      return
    }
    const controller = new AbortController()
    summary.current?.(null)
    setLoading(true)
    setError('')
    setSampleIdx(0)
    const params = new URLSearchParams({ expected_revision: String(revision) })
    if (eventId) params.set('event_id', eventId)
    request<GroupAnatomy>(`${base}/groups/${groupId}/anatomy?${params}`, { signal: controller.signal })
      .then(val => {
        if (controller.signal.aborted) return
        setData(val)
        const homogeneous = val.pattern_count <= 1 && val.homogeneity_pct === 100
        summary.current?.({ mixed: !homogeneous, label: homogeneous ? '단일 패턴' : `혼합 ${n(val.pattern_count)}종` })
        // Pick the most actionable initial facet tab: mixed patterns first, else hierarchy, else mode.
        if (val.pattern_count > 1 && val.facets.pattern.length > 1) setFacetTab('pattern')
        else if (val.facets.hierarchy.length > 1) setFacetTab('hierarchy')
        else if (val.facets.mode.length > 1) setFacetTab('mode')
        else if (val.facets.hierarchy.length) setFacetTab('hierarchy')
        else setFacetTab('pattern')
      })
      .catch(cause => {
        if (!controller.signal.aborted) {
          setData(null)
          summary.current?.(null)
          setError(cause instanceof Error ? cause.message : '그룹 구성 요약을 불러오지 못했습니다.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [base, groupId, revision, eventId])

  if (!groupId) return null

  const availableTabs: FacetTab[] = data
    ? (['pattern', 'hierarchy', 'mode', 'code', 'severity'] as FacetTab[]).filter(
        key => (data.facets[key]?.length || 0) > 0,
      )
    : []
  const activeTab: FacetTab = availableTabs.includes(facetTab) ? facetTab : (availableTabs[0] || 'hierarchy')
  const activeFacets: GroupAnatomyFacet[] = data ? (data.facets[activeTab] || []) : []
  const isHomogeneous = !!data && data.pattern_count <= 1 && data.homogeneity_pct === 100
  const activeSample = data?.outlier_samples[sampleIdx] || data?.outlier_samples[0] || null

  return (
    <section className={`ws-anatomy-card${isHomogeneous ? ' is-homogeneous' : data ? ' is-mixed' : ''}`} aria-label="그룹 구성 증명서">
      {(() => { const Header = docked ? 'div' : 'button'; return <Header
        {...(docked ? {} : { type: 'button' as const, 'aria-expanded': expanded, onClick: onToggleExpanded })}
        className="ws-anatomy-header"
      >
        <span className="ws-anatomy-header-left">
          {!docked && (expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />)}
          <strong>구성 증명서</strong>
          {loading ? (
            <span className="ws-anatomy-loading"><LoaderCircle size={13} className="spin" />분석 중…</span>
          ) : data ? (
            <>
              <Badge variant={isHomogeneous ? 'secondary' : 'destructive'} className="ws-anatomy-badge">
                {isHomogeneous ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
                {isHomogeneous
                  ? `단일 패턴 100% (${n(data.record_count)}건)`
                  : `주 패턴 ${data.homogeneity_pct}% · 혼합 ${n(data.pattern_count)}종`}
              </Badge>
              {data.dominant_template && (
                <code className="ws-anatomy-template" title={data.dominant_template.object_template || data.dominant_template.message_template}>
                  {data.dominant_template.rule_code ? `${data.dominant_template.rule_code} · ` : ''}
                  {data.dominant_template.object_template || data.dominant_template.message_template || data.dominant_template.hierarchy_prefix}
                </code>
              )}
              {data.preserved_snippets.length > 0 && (
                <Badge variant="outline" className="ws-anatomy-sdc-pill">
                  <FileCode2 size={11} />관련 SDC {data.preserved_snippets.length}건
                </Badge>
              )}
            </>
          ) : error ? (
            <span className="ws-muted">{error}</span>
          ) : null}
        </span>
        {!docked && <span className="ws-anatomy-toggle-hint">{expanded ? '접기 (E)' : '펼치기 (E)'}</span>}
      </Header> })()}

      {(expanded || docked) && data && (
        <div className="ws-anatomy-body">
          {/* 1. Invariant vs Varying fields */}
          <div className="ws-anatomy-fields-row">
            <div className="ws-anatomy-field-group">
              <span className="ws-anatomy-sublabel">100% 고정 필드</span>
              <div className="ws-anatomy-chip-list">
                {data.fixed_fields.length ? data.fixed_fields.map(f => (
                  <span key={f.key} className="ws-anatomy-fixed-chip" title={`${f.key} = ${f.value}`}>
                    <b>{f.key}</b>={f.value}
                  </span>
                )) : <span className="ws-muted">완전 고정 필드 없음</span>}
              </div>
            </div>
            {data.varying_fields.length > 0 && (
              <div className="ws-anatomy-field-group">
                <span className="ws-anatomy-sublabel">가변 필드</span>
                <div className="ws-anatomy-chip-list">
                  {data.varying_fields.slice(0, 6).map(f => (
                    <span
                      key={f.key}
                      className="ws-anatomy-vary-chip"
                      title={f.samples.length ? `예시: ${f.samples.join(', ')}` : undefined}
                    >
                      <b>{f.key}</b> {f.overflow ? `${f.distinct_count}+종` : `${f.distinct_count}종`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 2. Facet distribution + 1-click split */}
          {availableTabs.length > 0 && (
            <div className="ws-anatomy-facets">
              <div className="ws-anatomy-facet-tabs" role="tablist" aria-label="분포 기준">
                {availableTabs.map(tab => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tab}
                    onClick={() => setFacetTab(tab)}
                  >
                    {FACET_LABELS[tab]} <span>{data.facets[tab].length}</span>
                  </button>
                ))}
                {canSplit && data.pattern_count > 1 && (
                  <span className="ws-anatomy-split-hint">
                    <Sparkles size={12} />혼합 항목은 오른쪽 ‘분리’로 즉시 새 그룹 생성
                  </span>
                )}
              </div>
              <ul className="ws-anatomy-facet-bars">
                {activeFacets.slice(0, 6).map(facet => {
                  const display = facet.label || facet.value
                  const splittable = canSplit && !!onSplitFacet && facet.count > 0 && facet.count < data.record_count
                  return (
                    <li key={facet.value}>
                      <div className="ws-anatomy-facet-label" title={facet.sample_object ? `${display} (예: ${facet.sample_object})` : display}>
                        <span>{display}</span>
                        <strong>{n(facet.count)}건 ({facet.pct}%)</strong>
                      </div>
                      <div className="ws-anatomy-facet-bar-row">
                        <span className="ws-anatomy-bar-track">
                          <span className="ws-anatomy-bar-fill" style={{ width: `${Math.max(facet.pct, 2)}%` }} />
                        </span>
                        {splittable && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="ws-anatomy-split-btn"
                            disabled={busy}
                            onClick={() => onSplitFacet({
                              kind: activeTab,
                              value: facet.value,
                              label: display,
                              count: facet.count,
                            })}
                          >
                            <Scissors size={12} />분리
                          </Button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {/* 3. Diagnostic outlier samples + Side-by-side matched preserved SDC snippets */}
          <div className={`ws-anatomy-evidence-grid${data.preserved_snippets.length ? ' has-sdc' : ''}`}>
            {data.outlier_samples.length > 0 && (
              <div className="ws-anatomy-samples">
                <div className="ws-anatomy-section-head">
                  <span className="ws-anatomy-sublabel">대표 · 경계 · 이상치 샘플</span>
                  <div className="ws-anatomy-sample-tabs" role="tablist">
                    {data.outlier_samples.map((s, idx) => (
                      <button
                        key={s.id}
                        type="button"
                        role="tab"
                        aria-selected={idx === sampleIdx}
                        onClick={() => setSampleIdx(idx)}
                      >
                        {s.role}
                      </button>
                    ))}
                  </div>
                </div>
                {activeSample && (
                  <div className="ws-anatomy-sample-box">
                    <div className="ws-anatomy-sample-meta">
                      <strong>{activeSample.target}</strong>
                      <span>
                        {activeSample.code ? `${activeSample.code} · ` : ''}
                        {activeSample.mode ? `${activeSample.mode} · ` : ''}
                        L{activeSample.line_start}{activeSample.line_end !== activeSample.line_start ? `–${activeSample.line_end}` : ''}
                      </span>
                    </div>
                    <pre>{activeSample.raw || activeSample.preview}</pre>
                  </div>
                )}
              </div>
            )}

            {data.preserved_snippets.length > 0 && (
              <div className="ws-anatomy-sdc-box">
                <div className="ws-anatomy-section-head">
                  <span className="ws-anatomy-sublabel"><FileCode2 size={12} />관련 보존 원문 · SDC 스니펫</span>
                </div>
                <div className="ws-anatomy-sdc-list">
                  {data.preserved_snippets.map(snip => (
                    <article key={`${snip.segment_id}:${snip.line_start}`} className="ws-anatomy-sdc-item">
                      <header>
                        <strong>{snip.source_label}</strong>
                        <span>L{snip.line_start}–L{snip.line_end}</span>
                      </header>
                      <pre>{snip.text}</pre>
                    </article>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
