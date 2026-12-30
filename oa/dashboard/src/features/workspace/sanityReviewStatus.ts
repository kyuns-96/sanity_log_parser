/**
 * Item-independent review status. The server assigns one `review_state` per report;
 * this module labels those states and derives one status per Sanity item.
 */
import type { GroupOutcome, ReviewState, WorkspaceItemGroup, WorkspaceReport } from './workspaceApi'
import { EXPECTED_SANITY_ITEMS, getSanityItemMeta, sanityItemOrder, type SanityItemMeta } from './sanityItemRegistry'
import i18n from '@/lib/i18n'

export type StatusTone = 'neutral' | 'info' | 'warning' | 'danger' | 'success'
type StatusMeta = { label: string; tone: StatusTone; hint: string }

export const REVIEW_STATE_META: Record<ReviewState, StatusMeta & { settled: boolean }> = {
  COMPLETE: { get label() { return i18n.t('검토 완료') }, tone: 'success', settled: true, get hint() { return i18n.t('모든 그룹의 PASS/FAIL 판정을 마쳤습니다.') } },
  NO_LOGS: { get label() { return i18n.t('로그 없음') }, tone: 'neutral', settled: true, get hint() { return i18n.t('검토할 로그가 없는 보고서입니다.') } },
  JUDGING: { get label() { return i18n.t('판정 중') }, tone: 'info', settled: false, get hint() { return i18n.t('그룹 분류를 확정했고 그룹별 판정이 남아 있습니다.') } },
  GROUPING: { get label() { return i18n.t('그룹 확정 필요') }, tone: 'info', settled: false, get hint() { return i18n.t('분류 초안이 있습니다. 그룹 구성을 확정해야 판정을 시작합니다.') } },
  STALE: { get label() { return i18n.t('재검토 필요') }, tone: 'warning', settled: false, get hint() { return i18n.t('분류가 바뀌어 이전 판정을 다시 확인해야 합니다.') } },
  NOT_STARTED: { get label() { return i18n.t('분류 전') }, tone: 'neutral', settled: false, get hint() { return i18n.t('아직 로그 분류를 시작하지 않았습니다.') } },
  BLOCKED: { get label() { return i18n.t('분석 불가') }, tone: 'warning', settled: false, get hint() { return i18n.t('보고서 해석이 완전하지 않아 검토를 시작할 수 없습니다.') } },
  NOT_RECEIVED: { get label() { return i18n.t('보고서 미수신') }, tone: 'danger', settled: false, get hint() { return i18n.t('제출에 보고서 파일이 없습니다.') } },
}

/** Progress-bar segment order: settled, in review, not started, problems. */
export const REVIEW_STATE_ORDER: readonly ReviewState[] = ['COMPLETE', 'NO_LOGS', 'JUDGING', 'GROUPING', 'STALE', 'NOT_STARTED', 'BLOCKED', 'NOT_RECEIVED']

export type ItemStatus = 'MISSING' | 'STALE' | 'COMPLETE' | 'NOT_STARTED' | 'IN_PROGRESS'

export const ITEM_STATUS_META: Record<ItemStatus, StatusMeta> = {
  MISSING: { get label() { return i18n.t('미제출') }, tone: 'danger', get hint() { return i18n.t('이 버전에서 받아야 하는 항목인데 보고서가 없습니다.') } },
  STALE: { get label() { return i18n.t('재검토 필요') }, tone: 'warning', get hint() { return i18n.t('분류가 바뀌어 이전 판정을 다시 확인해야 하는 보고서가 있습니다.') } },
  COMPLETE: { get label() { return i18n.t('검토 완료') }, tone: 'success', get hint() { return i18n.t('모든 보고서의 검토를 마쳤습니다.') } },
  NOT_STARTED: { get label() { return i18n.t('시작 전') }, tone: 'neutral', get hint() { return i18n.t('아직 검토를 시작한 보고서가 없습니다.') } },
  IN_PROGRESS: { get label() { return i18n.t('검토 중') }, tone: 'info', get hint() { return i18n.t('일부 보고서를 검토하고 있습니다.') } },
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
    case 'GROUPING': return i18n.t('그룹 {{count}}개 초안', { count: summary.total })
    case 'JUDGING': return i18n.t('판정 {{reviewed}} / {{total}} 그룹', { reviewed: summary.reviewed, total: summary.total })
    case 'STALE': return i18n.t('재검토 {{count}}개 그룹 · 판정 {{reviewed}} / {{total}}', { count: summary.stale, reviewed: summary.reviewed, total: summary.total })
    case 'COMPLETE': return outcomeText(summary.outcome)
    default: return ''
  }
}

/** Non-zero human group conclusions, FAIL first. */
export function outcomeParts(outcome?: GroupOutcome | null): { key: keyof GroupOutcome; label: string; count: number }[] {
  if (!outcome) return []
  return ([['FAIL', 'FAIL'], ['PASS', 'PASS'], ['DEFER', i18n.t('보류')]] as const)
    .map(([key, label]) => ({ key, label, count: outcome[key] || 0 }))
    .filter(part => part.count > 0)
}

export function outcomeText(outcome?: GroupOutcome | null): string {
  return outcomeParts(outcome).map(part => `${part.label} ${part.count.toLocaleString(i18n.language)}`).join(' · ')
}
