import { Fragment, useMemo, useState } from 'react'
import { ArrowUpRight, Check, ChevronDown, ChevronRight, GitMerge, Layers3, Sparkles } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import type { GroupBrief, Judgment, ReportDiff } from './workspaceApi'

const n = (value: number) => value.toLocaleString('ko-KR')
const statusLabels: Record<string, string> = { PENDING: '미검토', STALE: '재검토', PASS: 'PASS', FAIL: 'FAIL', DEFER: '보류' }

export type BulkHumanJudgmentInput = {
  group_ids: string[]
  conclusion: Judgment
  reason: string
  register_evidence: boolean
  overwrite_existing: boolean
}

interface GroupTriageMatrixProps {
  groups: GroupBrief[]
  step: 1 | 2
  confirmed: boolean
  writable: boolean
  production: boolean
  busy: boolean
  diff: ReportDiff | null
  activeGroupId: string
  onInspectGroup: (groupId: string) => void
  onBulkHumanJudge: (input: BulkHumanJudgmentInput) => Promise<boolean>
  onBulkAdoptSelected: (groupIds: string[], registerEvidence: boolean) => Promise<void>
  onMergeSelected?: (selected: GroupBrief[]) => void
}

export function GroupTriageMatrix({
  groups,
  step,
  confirmed,
  writable,
  production,
  busy,
  diff,
  activeGroupId,
  onInspectGroup,
  onBulkHumanJudge,
  onBulkAdoptSelected,
  onMergeSelected,
}: GroupTriageMatrixProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [groupByRule, setGroupByRule] = useState(true)
  const [collapsedRules, setCollapsedRules] = useState<Set<string>>(new Set())
  const [conclusion, setConclusion] = useState<Judgment>('PASS')
  const [reason, setReason] = useState('')
  const [registerEvidence, setRegisterEvidence] = useState(true)
  const [overwriteExisting, setOverwriteExisting] = useState(false)

  const validSelected = useMemo(() => {
    const present = new Set(groups.map(g => g.id))
    return new Set([...selectedIds].filter(id => present.has(id)))
  }, [selectedIds, groups])

  const selectedGroups = useMemo(
    () => groups.filter(g => validSelected.has(g.id)),
    [groups, validSelected],
  )
  const selectedRecordCount = useMemo(
    () => selectedGroups.reduce((acc, g) => acc + g.record_count, 0),
    [selectedGroups],
  )
  const eligibleProposalIds = useMemo(
    () => selectedGroups.filter(g => g.proposal && !g.proposal.stale && (g.proposal.conclusion === 'PASS' || g.proposal.conclusion === 'FAIL')).map(g => g.id),
    [selectedGroups],
  )
  const mergeSameRule = useMemo(() => {
    if (selectedGroups.length < 2) return false
    const codes = new Set(selectedGroups.map(g => g.rule_code || String(g.example?.code || '')).filter(Boolean))
    return codes.size <= 1
  }, [selectedGroups])

  const ruleBuckets = useMemo(() => {
    if (!groupByRule) return [{ rule: '', items: groups, totalRecords: groups.reduce((a, b) => a + b.record_count, 0) }]
    const map = new Map<string, { rule: string; items: GroupBrief[]; totalRecords: number }>()
    for (const g of groups) {
      const rule = g.rule_code || String(g.example?.code || '') || '규칙 미분류'
      const bucket = map.get(rule) || { rule, items: [], totalRecords: 0 }
      bucket.items.push(g)
      bucket.totalRecords += g.record_count
      map.set(rule, bucket)
    }
    return [...map.values()].sort((a, b) => b.totalRecords - a.totalRecords)
  }, [groups, groupByRule])

  function toggleOne(id: string, checked: boolean) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function toggleMany(ids: string[], checked: boolean) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  function toggleRuleCollapse(rule: string) {
    setCollapsedRules(prev => {
      const next = new Set(prev)
      if (next.has(rule)) next.delete(rule)
      else next.add(rule)
      return next
    })
  }

  async function submitBulkJudgment() {
    if (!validSelected.size || !reason.trim()) return
    const ok = await onBulkHumanJudge({
      group_ids: [...validSelected],
      conclusion,
      reason: reason.trim(),
      register_evidence: registerEvidence && production && conclusion !== 'DEFER',
      overwrite_existing: overwriteExisting,
    })
    if (ok) {
      setSelectedIds(new Set())
      setReason('')
    }
  }

  return (
    <section className="ws-triage-matrix" aria-label="그룹 일괄 검토 매트릭스">
      <div className="ws-triage-toolbar">
        <div className="ws-triage-quick-select">
          <strong>조건 선택</strong>
          <Button type="button" variant="outline" size="sm" onClick={() => setSelectedIds(new Set(groups.filter(g => g.status !== 'PASS' && g.status !== 'FAIL').map(g => g.id)))}>
            미판정 전체 ({n(groups.filter(g => g.status !== 'PASS' && g.status !== 'FAIL').length)})
          </Button>
          {diff?.available && (
            <Button type="button" variant="outline" size="sm" onClick={() => setSelectedIds(new Set(groups.filter(g => (diff.by_group[g.id]?.new_count || 0) > 0).map(g => g.id)))}>
              신규 포함 ({n(groups.filter(g => (diff.by_group[g.id]?.new_count || 0) > 0).length)})
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" onClick={() => setSelectedIds(new Set(groups.filter(g => g.proposal && !g.proposal.stale && g.proposal.conclusion === 'PASS').map(g => g.id)))}>
            AI PASS 제안 ({n(groups.filter(g => g.proposal && !g.proposal.stale && g.proposal.conclusion === 'PASS').length)})
          </Button>
          {validSelected.size > 0 && (
            <Button type="button" variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>
              선택 해제 ({n(validSelected.size)})
            </Button>
          )}
        </div>
        <label className="ws-diff-toggle">
          <input type="checkbox" checked={groupByRule} onChange={e => setGroupByRule(e.target.checked)} />
          룰 코드별 묶기
        </label>
      </div>

      {validSelected.size > 0 && writable && (
        <div className="ws-triage-bulk-panel" role="region" aria-label="선택 그룹 일괄 작업">
          <div className="ws-triage-bulk-head">
            <span>
              <Layers3 size={14} />
              <strong>{n(validSelected.size)}개 그룹 선택</strong>
              <small>(총 로그 {n(selectedRecordCount)}건)</small>
            </span>
            {step === 1 && onMergeSelected && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || !mergeSameRule}
                title={mergeSameRule ? '선택한 동일 룰 그룹을 병합합니다' : '서로 다른 룰 코드 그룹은 병합할 수 없습니다'}
                onClick={() => onMergeSelected(selectedGroups)}
              >
                <GitMerge size={14} />선택 {n(validSelected.size)}개 그룹 병합
              </Button>
            )}
            {step === 2 && confirmed && eligibleProposalIds.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void onBulkAdoptSelected(eligibleProposalIds, registerEvidence && production)}
              >
                <Sparkles size={14} />선택 AI 제안 {n(eligibleProposalIds.length)}개 채택
              </Button>
            )}
          </div>

          {step === 2 && confirmed && (
            <div className="ws-triage-judge-form">
              <div className="ws-triage-conclusion-group" role="group" aria-label="일괄 최초 판정 선택">
                {(['PASS', 'FAIL', 'DEFER'] as Judgment[]).map(val => (
                  <button
                    key={val}
                    type="button"
                    className={`ws-triage-verdict-btn ws-verdict-${val.toLowerCase()}`}
                    aria-pressed={conclusion === val}
                    onClick={() => setConclusion(val)}
                  >
                    {val === 'DEFER' ? '보류 (DEFER)' : val}
                  </button>
                ))}
              </div>
              <Input
                className="ws-triage-reason-input"
                aria-label="선택 그룹 공통 판정 근거"
                value={reason}
                maxLength={2000}
                placeholder="동일 원인에 대한 공통 최초 판정 근거를 입력하세요 (예: SRAM 매크로 내부 더미 핀 예외 확인)"
                onChange={e => setReason(e.target.value)}
              />
              <div className="ws-triage-judge-opts">
                {production && conclusion !== 'DEFER' && (
                  <label className="ws-diff-toggle">
                    <input type="checkbox" checked={registerEvidence} onChange={e => setRegisterEvidence(e.target.checked)} />
                    AI 참고 사례로 함께 등록
                  </label>
                )}
                <label className="ws-diff-toggle">
                  <input type="checkbox" checked={overwriteExisting} onChange={e => setOverwriteExisting(e.target.checked)} />
                  이미 판정된 그룹도 덮어쓰기
                </label>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || !reason.trim()}
                  onClick={() => void submitBulkJudgment()}
                >
                  <Check size={14} />선택 {n(validSelected.size)}개 동시 확정
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="ws-table-scroll ws-triage-table-wrap">
        <table className="ws-triage-table">
          <thead>
            <tr>
              <th className="ws-triage-col-check">
                <Checkbox
                  aria-label="현재 목록 전체 선택"
                  checked={groups.length > 0 && validSelected.size === groups.length ? true : validSelected.size > 0 ? 'indeterminate' : false}
                  onCheckedChange={checked => toggleMany(groups.map(g => g.id), checked === true)}
                />
              </th>
              {diff?.available && <th>Diff</th>}
              <th>룰 코드</th>
              <th>그룹 · 계층 패턴</th>
              <th>로그 수</th>
              <th>AI 제안</th>
              <th>분류 근거 요약</th>
              <th>판정 상태</th>
              <th>상세</th>
            </tr>
          </thead>
          <tbody>
            {ruleBuckets.map(bucket => {
              const collapsed = groupByRule && collapsedRules.has(bucket.rule)
              const bucketIds = bucket.items.map(g => g.id)
              const bucketSelected = bucketIds.filter(id => validSelected.has(id)).length
              const bucketUnreviewed = bucket.items.filter(g => g.status !== 'PASS' && g.status !== 'FAIL').length
              return (
                <Fragment key={`bucket:${bucket.rule || 'all'}`}>
                  {groupByRule && (
                    <tr key={`rule:${bucket.rule}`} className="ws-triage-rule-row">
                      <td className="ws-triage-col-check">
                        <Checkbox
                          aria-label={`${bucket.rule} 그룹 전체 선택`}
                          checked={bucketSelected === bucketIds.length && bucketIds.length > 0 ? true : bucketSelected > 0 ? 'indeterminate' : false}
                          onCheckedChange={checked => toggleMany(bucketIds, checked === true)}
                        />
                      </td>
                      <td colSpan={diff?.available ? 8 : 7}>
                        <button type="button" className="ws-triage-rule-toggle" onClick={() => toggleRuleCollapse(bucket.rule)}>
                          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                          <strong>{bucket.rule}</strong>
                          <span>{n(bucket.items.length)}개 그룹 · 로그 {n(bucket.totalRecords)}건</span>
                          {bucketUnreviewed > 0 && <Badge variant="outline">미판정 {n(bucketUnreviewed)}</Badge>}
                        </button>
                      </td>
                    </tr>
                  )}
                  {!collapsed && bucket.items.map(g => {
                    const gdiff = diff?.available ? diff.by_group[g.id] : undefined
                    const checked = validSelected.has(g.id)
                    const ruleCode = g.rule_code || String(g.example?.code || '')
                    return (
                      <tr key={g.id} className={`${checked ? 'is-checked' : ''} ${g.id === activeGroupId ? 'is-active' : ''}`}>
                        <td className="ws-triage-col-check">
                          <Checkbox
                            aria-label={`${g.label} 선택`}
                            checked={checked}
                            onCheckedChange={val => toggleOne(g.id, val === true)}
                          />
                        </td>
                        {diff?.available && (
                          <td>
                            {gdiff ? (
                              <Badge variant={gdiff.status === 'NEW' ? 'destructive' : gdiff.status === 'MIXED' ? 'outline' : 'secondary'}>
                                {gdiff.status === 'NEW' ? `신규 ${gdiff.new_count}` : gdiff.status === 'MIXED' ? `신규+${gdiff.new_count}` : '기존 유지'}
                              </Badge>
                            ) : <span className="ws-muted">—</span>}
                          </td>
                        )}
                        <td><code className="ws-record-code-chip">{ruleCode || '—'}</code></td>
                        <td>
                          <button type="button" className="ws-triage-label-btn" onClick={() => onInspectGroup(g.id)}>
                            <strong>{g.label}</strong>
                            {g.hierarchy_prefix && <small>{g.hierarchy_prefix}</small>}
                          </button>
                        </td>
                        <td className="tabular-nums"><strong>{n(g.record_count)}</strong>건</td>
                        <td>
                          {g.proposal ? (
                            <span className="ws-triage-prop" title={g.proposal.reason}>
                              <Badge variant={g.proposal.stale ? 'outline' : g.proposal.conclusion === 'FAIL' ? 'destructive' : 'secondary'}>
                                {g.proposal.conclusion}{g.proposal.stale ? ' (구)' : ''}
                              </Badge>
                              <small>{g.proposal.reason}</small>
                            </span>
                          ) : <span className="ws-muted">제안 없음</span>}
                        </td>
                        <td className="ws-triage-rationale-cell" title={g.rationale.reason}>
                          {g.rationale.summary || g.rationale.reason || <span className="ws-muted">근거 없음</span>}
                        </td>
                        <td>
                          <Badge variant="outline" className={`ws-status ws-status-${g.status.toLowerCase()}`}>
                            {statusLabels[g.status] || g.status}
                          </Badge>
                        </td>
                        <td>
                          <Button type="button" variant="ghost" size="sm" onClick={() => onInspectGroup(g.id)}>
                            확인<ArrowUpRight size={13} />
                          </Button>
                        </td>
                      </tr>
                    )
                  })}
                </Fragment>
              )
            })}
            {groups.length === 0 && (
              <tr><td colSpan={diff?.available ? 9 : 8} className="ws-muted" style={{ textAlign: 'center', padding: '24px' }}>조건에 맞는 그룹이 없습니다.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  )
}
