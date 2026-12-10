/**
 * Item-independent review status. The server assigns one `review_state` per report;
 * this module labels those states and derives one status per Sanity item.
 */
import type { GroupOutcome, ReviewState, WorkspaceItemGroup, WorkspaceReport } from './workspaceApi'
import { EXPECTED_SANITY_ITEMS, getSanityItemMeta, sanityItemOrder, type SanityItemMeta } from './sanityItemRegistry'

export type StatusTone = 'neutral' | 'info' | 'warning' | 'danger' | 'success'
type StatusMeta = { label: string; tone: StatusTone; hint: string }

export const REVIEW_STATE_META: Record<ReviewState, StatusMeta & { settled: boolean }> = {
  COMPLETE: { label: '검토 완료', tone: 'success', settled: true, hint: '모든 그룹의 PASS/FAIL 판정을 마쳤습니다.' },
  NO_LOGS: { label: '로그 없음', tone: 'neutral', settled: true, hint: '검토할 로그가 없는 보고서입니다.' },
  JUDGING: { label: '판정 중', tone: 'info', settled: false, hint: '그룹 분류를 확정했고 그룹별 판정이 남아 있습니다.' },
  GROUPING: { label: '그룹 확정 필요', tone: 'info', settled: false, hint: '분류 초안이 있습니다. 그룹 구성을 확정해야 판정을 시작합니다.' },
  STALE: { label: '재검토 필요', tone: 'warning', settled: false, hint: '분류가 바뀌어 이전 판정을 다시 확인해야 합니다.' },
  NOT_STARTED: { label: '분류 전', tone: 'neutral', settled: false, hint: '아직 로그 분류를 시작하지 않았습니다.' },
  BLOCKED: { label: '분석 불가', tone: 'warning', settled: false, hint: '보고서 해석이 완전하지 않아 검토를 시작할 수 없습니다.' },
  NOT_RECEIVED: { label: '보고서 미수신', tone: 'danger', settled: false, hint: '제출에 보고서 파일이 없습니다.' },
}

/** Progress-bar segment order: settled, in review, not started, problems. */
export const REVIEW_STATE_ORDER: readonly ReviewState[] = ['COMPLETE', 'NO_LOGS', 'JUDGING', 'GROUPING', 'STALE', 'NOT_STARTED', 'BLOCKED', 'NOT_RECEIVED']

export type ItemStatus = 'MISSING' | 'STALE' | 'COMPLETE' | 'NOT_STARTED' | 'IN_PROGRESS'

export const ITEM_STATUS_META: Record<ItemStatus, StatusMeta> = {
  MISSING: { label: '미제출', tone: 'danger', hint: '이 버전에서 받아야 하는 항목인데 보고서가 없습니다.' },
  STALE: { label: '재검토 필요', tone: 'warning', hint: '분류가 바뀌어 이전 판정을 다시 확인해야 하는 보고서가 있습니다.' },
  COMPLETE: { label: '검토 완료', tone: 'success', hint: '모든 보고서의 검토를 마쳤습니다.' },
  NOT_STARTED: { label: '시작 전', tone: 'neutral', hint: '아직 검토를 시작한 보고서가 없습니다.' },
  IN_PROGRESS: { label: '검토 중', tone: 'info', hint: '일부 보고서를 검토하고 있습니다.' },
}

/** Report states that block review; shown as a warning next to the item status. */
const ISSUE_STATES: readonly ReviewState[] = ['NOT_RECEIVED', 'BLOCKED']
const STARTED_STATES: readonly ReviewState[] = ['GROUPING', 'JUDGING', 'STALE', 'COMPLETE']

export type SanityItemRow = {
  itemId: string
  meta: SanityItemMeta
  group: WorkspaceItemGroup | null
  status: ItemStatus
  states: { state: ReviewState; count: number }[]
  /** Reports that cannot be reviewed (not received, unparsed). */
  issues: { state: ReviewState; count: number }[]
  /** Reports the server did not classify (listing cap); shown as unknown progress. */
  unknown: number
  settled: number
  total: number
  outcome: GroupOutcome
}

const NO_OUTCOME: GroupOutcome = { PASS: 0, FAIL: 0, DEFER: 0 }

/** Review progress of one item; unreviewable reports are reported separately as issues. */
export function itemStatus(group: WorkspaceItemGroup | null): ItemStatus {
  if (!group || !group.total) return 'MISSING'
  const counts = group.state_counts || {}
  const count = (state: ReviewState) => counts[state] || 0
  if (count('STALE')) return 'STALE'
  if (count('COMPLETE') + count('NO_LOGS') >= group.total) return 'COMPLETE'
  return STARTED_STATES.some(count) ? 'IN_PROGRESS' : 'NOT_STARTED'
}

function itemRow(itemId: string, group: WorkspaceItemGroup | null): SanityItemRow {
  const counts = group?.state_counts || {}
  const states = REVIEW_STATE_ORDER.map(state => ({ state, count: counts[state] || 0 })).filter(entry => entry.count > 0)
  const classified = states.reduce((total, entry) => total + entry.count, 0)
  const total = group?.total || 0
  return {
    itemId, group, states, total,
    issues: states.filter(entry => ISSUE_STATES.includes(entry.state)),
    meta: getSanityItemMeta(itemId, group?.families),
    status: itemStatus(group),
    unknown: Math.max(0, total - classified),
    settled: states.filter(entry => REVIEW_STATE_META[entry.state].settled).reduce((sum, entry) => sum + entry.count, 0),
    outcome: group?.outcome || NO_OUTCOME,
  }
}

/** Received items plus expected items that have no report, in declaration order. */
export function buildSanityItemRows(groups: WorkspaceItemGroup[]): SanityItemRow[] {
  const rows = groups.map(group => itemRow(group.item_id, group))
  const received = new Set(rows.map(row => row.meta.definition?.id ?? row.itemId))
  for (const definition of EXPECTED_SANITY_ITEMS) {
    if (!received.has(definition.id)) rows.push(itemRow(definition.id, null))
  }
  return rows.sort((a, b) => sanityItemOrder(a.itemId) - sanityItemOrder(b.itemId) || a.itemId.localeCompare(b.itemId))
}

/** One-line detail under a report's review state. */
export function reportStateDetail(report: Pick<WorkspaceReport, 'review_state' | 'group_review_summary'>): string {
  const summary = report.group_review_summary
  if (!summary) return ''
  switch (report.review_state) {
    case 'GROUPING': return `그룹 ${summary.total}개 초안`
    case 'JUDGING': return `판정 ${summary.reviewed} / ${summary.total} 그룹`
    case 'STALE': return `재검토 ${summary.stale}개 그룹 · 판정 ${summary.reviewed} / ${summary.total}`
    case 'COMPLETE': return outcomeText(summary.outcome)
    default: return ''
  }
}

/** Non-zero human group conclusions, FAIL first. */
export function outcomeParts(outcome?: GroupOutcome | null): { key: keyof GroupOutcome; label: string; count: number }[] {
  if (!outcome) return []
  return ([['FAIL', 'FAIL'], ['PASS', 'PASS'], ['DEFER', '보류']] as const)
    .map(([key, label]) => ({ key, label, count: outcome[key] || 0 }))
    .filter(part => part.count > 0)
}

export function outcomeText(outcome?: GroupOutcome | null): string {
  return outcomeParts(outcome).map(part => `${part.label} ${part.count.toLocaleString('ko-KR')}`).join(' · ')
}
