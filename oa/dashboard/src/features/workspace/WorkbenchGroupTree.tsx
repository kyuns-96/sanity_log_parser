import type { ReactNode } from 'react'
import { ChevronDown, ChevronRight, Plus, X } from 'lucide-react'
import { formatKoNumber as n } from '@/lib/utils'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { rationaleLabels } from './GroupRationale'
import { NEW_LOG_GROUP, type useLogDrag } from './useLogDrag'
import type { GroupBrief, PageResult, ReportDiff, WorkspaceReport } from './workspaceApi'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

// Titles drop the leading hierarchy every path title of the same code shares,
// keeping at least two segments; titles without a full path are left as they are.
export function trimCommonPrefix(titles: string[]) {
  const parts = titles.map(t => t.startsWith('…/') || !t.includes('/') ? null : t.split('/'))
  const paths = parts.filter((p): p is string[] => !!p)
  if (paths.length < 2) return titles
  let common = 0
  while (paths.every(p => p.length - common > 2 && p[common] === paths[0][common] && p[common] !== '*')) common++
  return common ? titles.map((t, i) => parts[i] ? parts[i]!.slice(common).join('/') : t) : titles
}

// Severity is the first triage axis: Fatal/Error groups are listed and walked before warnings.
export const SEVERITY_ORDER = ['FATAL', 'ERROR', 'WARNING', 'INFO']
export const SEVERITY_LABEL: Record<string, string> = { FATAL: 'Fatal', ERROR: 'Error', WARNING: 'Warning', INFO: 'Info' }
export const groupSeverity = (group: GroupBrief) => {
  const value = String(group.severity ?? group.example?.severity ?? '').trim().toUpperCase()
  return value === 'ERR' ? 'ERROR' : value === 'WARN' ? 'WARNING' : value
}
export const severityRank = (value: string) => { const index = SEVERITY_ORDER.indexOf(value); return index < 0 ? SEVERITY_ORDER.length : index }
export type CodeBucket = { rule: string; key: string; severity: string; items: GroupBrief[]; totalRecords: number; todo: number }
export type SeverityNode = { severity: string; codes: CodeBucket[]; groups: number; records: number; todo: number }
export type ModeNode = { mode: string; report?: WorkspaceReport; codes: CodeBucket[]; severities: SeverityNode[]; groups: number; records: number; todo: number }
export const groupCode = (group: GroupBrief) => (group.rule_code || String(group.example?.code || '')).trim()
export const groupMode = (group: GroupBrief) => String(group.example?.mode || '').trim()
export const shortLabel = (label: string, code: string) => label.startsWith(`${code} · `) ? label.slice(code.length + 3) : label
export const statusLabels: Record<string, string> = { get PENDING() { return i18n.t('미검토') }, get STALE() { return i18n.t('재검토') }, PASS: 'PASS', FAIL: 'FAIL', get DEFER() { return i18n.t('보류') } }

export type WorkbenchGroupTreeProps = {
  step: 1 | 2
  canEdit: boolean
  writable: boolean
  busy: boolean
  historyEvent: string | null
  totalSummaryGroups: number
  dirtyName: boolean
  dirtyRationale: boolean
  modeTree: ModeNode[]
  activeNode?: ModeNode
  onSelectReport?: (reportId: string) => void
  onSelectMode: (mode: string) => void
  mergeMode: boolean
  selectedGroups: Map<string, GroupBrief>
  mergeGroups: GroupBrief[]
  mergeRecordCount: number
  mergeConflict: boolean
  onToggleMergeMode: () => void
  onSelectGroups: (ids: string[], checked: boolean) => void
  onOpenMergeEditor: () => void
  groupSearch: string
  onGroupSearchChange: (value: string) => void
  rationaleFilter: string
  filter: string
  queueChips: { value: string; label: string; count: number; tone?: string }[]
  onFilterChange: (value: string) => void
  groupSort: '' | 'COUNT'
  onToggleGroupSort: () => void
  openSeverities: Set<string>
  onToggleSeverity: (severity: string) => void
  openRules: Set<string>
  onToggleRule: (key: string) => void
  visibleGroups: GroupBrief[]
  groups: PageResult<GroupBrief> | null
  groupOffset: number
  onGroupOffsetChange: (offset: number) => void
  groupId: string
  onSelectGroup: (id: string) => void
  diff: ReportDiff | null
  drag: ReturnType<typeof useLogDrag>
  patternChildren: ReactNode
  selectedRecordsCount: number
  onSplitSelectedToNewGroup: () => void
  onError: (msg: string) => void
}

export function WorkbenchGroupTree({
  step,
  canEdit,
  writable,
  busy,
  historyEvent,
  totalSummaryGroups,
  dirtyName,
  dirtyRationale,
  modeTree,
  activeNode,
  onSelectReport,
  onSelectMode,
  mergeMode,
  selectedGroups,
  mergeGroups,
  mergeRecordCount,
  mergeConflict,
  onToggleMergeMode,
  onSelectGroups,
  onOpenMergeEditor,
  groupSearch,
  onGroupSearchChange,
  rationaleFilter,
  filter,
  queueChips,
  onFilterChange,
  groupSort,
  onToggleGroupSort,
  openSeverities,
  onToggleSeverity,
  openRules,
  onToggleRule,
  visibleGroups,
  groups,
  groupOffset,
  onGroupOffsetChange,
  groupId,
  onSelectGroup,
  diff,
  drag,
  patternChildren,
  selectedRecordsCount,
  onSplitSelectedToNewGroup,
  onError,
}: WorkbenchGroupTreeProps) {
  const { t } = useTranslation()
  return (
    <section className="ws-workbench-groups ws-studio-groups" aria-label={t('분류 그룹 목록')}>
      {modeTree.length > 0 && (
        <div className="ws-mode-tabs" role="tablist" aria-label={t('모드')}>
          {modeTree.map(m => {
            const modeName = m.mode || t('모드 없음')
            const summary = m.report?.group_review_summary
            const state = m.report
              ? (summary ? (summary.confirmed ? `${n(summary.reviewed)}/${n(summary.total)}` : `${n(summary.total)}`) : '–')
              : (m.todo ? n(m.todo) : '✓')
            return (
              <button
                key={m.mode}
                type="button"
                role="tab"
                aria-selected={activeNode?.mode === m.mode}
                data-other={m.report ? true : undefined}
                disabled={!!m.report && (!onSelectReport || busy)}
                title={m.report
                  ? t('{{mode}} 모드 보고서로 전환 · 로그 {{count}}건 · {{reviewed}}', { mode: modeName, count: n(m.records), reviewed: summary ? (summary.confirmed ? t('판정 {{reviewed}}/{{total}}', { reviewed: n(summary.reviewed), total: n(summary.total) }) : t('{{total}}그룹 분류 중', { total: n(summary.total) })) : t('분류 전') })
                  : t('{{mode}} · {{groups}}그룹 · 로그 {{count}}건 · 남음 {{todo}}', { mode: modeName, groups: n(m.groups), count: n(m.records), todo: n(m.todo) })}
                onClick={() => {
                  if (m.report) {
                    if (dirtyRationale || dirtyName) {
                      onError(t('작성 중인 내용을 저장하거나 취소한 뒤 다른 모드로 이동하세요.'))
                      return
                    }
                    onSelectReport?.(m.report.id)
                    return
                  }
                  onSelectMode(m.mode)
                }}
              >
                <strong>{modeName}</strong>
                <i data-done={(m.report ? summary?.confirmed && summary.reviewed >= summary.total : m.todo === 0) || undefined}>{state}</i>
              </button>
            )
          })}
        </div>
      )}
      <div className="ws-tree-toolbar">
        <label>
          <span className="sr-only">{t('그룹 검색')}</span>
          <div className="ws-group-search">
            <Input
              aria-label={t('그룹 검색')}
              disabled={dirtyRationale || dirtyName}
              value={groupSearch}
              maxLength={100}
              placeholder={t('그룹 검색')}
              onChange={event => onGroupSearchChange(event.target.value)}
            />
            {groupSearch && (
              <button
                type="button"
                aria-label={t('그룹 검색 지우기')}
                disabled={dirtyRationale || dirtyName}
                onClick={() => onGroupSearchChange('')}
              >
                <X size={13} />
              </button>
            )}
          </div>
        </label>
        <select
          aria-label={step === 1 ? t('근거 상태별 그룹') : t('판정 상태별 그룹')}
          disabled={dirtyRationale || dirtyName}
          value={step === 1 ? rationaleFilter : filter}
          onChange={event => onFilterChange(event.target.value)}
        >
          {queueChips.map(chip => (
            <option key={chip.value || 'all'} value={chip.value} disabled={!chip.count && !!chip.value}>
              {chip.label} {n(chip.count)}
            </option>
          ))}
        </select>
        {step === 1 && canEdit && !historyEvent && (
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={mergeMode}
            disabled={!writable || dirtyName || dirtyRationale || totalSummaryGroups < 2}
            onClick={onToggleMergeMode}
          >
            <StableLabel reserve={[t('병합'), t('취소')]}>{mergeMode ? t('취소') : t('병합')}</StableLabel>
          </Button>
        )}
      </div>
      <div className="ws-tree-columns" aria-hidden="true">
        <span>{t('대상')}</span>
        <button
          type="button"
          tabIndex={-1}
          aria-pressed={groupSort === 'COUNT'}
          title={t('로그 많은 순 정렬')}
          onClick={() => { if (!dirtyRationale && !dirtyName) onToggleGroupSort() }}
        >
          {t('로그{{groupSort}}', { groupSort: groupSort === 'COUNT' ? ' ↓' : '' })}
        </button>
        <span>{step === 1 ? t('근거') : t('판정')}</span>
      </div>
      <div className="ws-workbench-group-list">
        {activeNode?.severities.map(sev => {
          const sevOpen = openSeverities.has(sev.severity)
          return (
            <div
              key={`sev:${sev.severity}`}
              className="ws-sev-section"
              data-severity={sev.severity || 'NONE'}
              role="group"
              aria-label={t('{{severityLabel}} 코드', { severityLabel: SEVERITY_LABEL[sev.severity] || t('심각도 미표기') })}
            >
              <button
                type="button"
                className="ws-sev-head"
                aria-expanded={sevOpen}
                title={t('{{severityLabel}} · 코드 {{codeCount}} · 그룹 {{groups}} · 로그 {{count}}건 · 남음 {{todo}}', { severityLabel: SEVERITY_LABEL[sev.severity] || t('심각도 미표기'), codeCount: sev.codes.length, groups: n(sev.groups), count: n(sev.records), todo: n(sev.todo) })}
                onClick={() => onToggleSeverity(sev.severity)}
              >
                {sevOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <b aria-hidden="true" />
                <strong>{SEVERITY_LABEL[sev.severity] || t('미표기')}<small>{n(sev.groups)}</small></strong>
                <span>{n(sev.records)}</span>
                <i data-done={sev.todo === 0 || undefined}>{sev.todo ? n(sev.todo) : '✓'}</i>
              </button>
              {sevOpen && sev.codes.map(bucket => {
                const titles = trimCommonPrefix(bucket.items.map(g => g.target_pattern || ''))
                const collapsed = !openRules.has(bucket.key)
                return (
                  <div key={`code:${bucket.key}`} className="ws-rule-tree-bucket" role="group" aria-label={t('{{rule}} 그룹', { rule: bucket.rule || t('코드 없음') })}>
                    <button
                      type="button"
                      className="ws-rule-tree-head"
                      aria-expanded={!collapsed}
                      title={t('{{rule}} · {{itemCount}}그룹 · 로그 {{count}}건', { rule: bucket.rule || t('코드 없음'), itemCount: bucket.items.length, count: n(bucket.totalRecords) })}
                      onClick={() => onToggleRule(bucket.key)}
                    >
                      {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                      <strong>{bucket.rule || t('코드 없음')}<small>{n(bucket.items.length)}</small></strong>
                      <span>{n(bucket.totalRecords)}</span>
                      <i data-done={bucket.todo === 0 || undefined} title={bucket.todo ? t('남은 그룹 {{todo}}', { todo: n(bucket.todo) }) : t('모두 완료')}>
                        {bucket.todo ? n(bucket.todo) : '✓'}
                      </i>
                    </button>
                    {!collapsed && bucket.items.map(group => {
                      const index = visibleGroups.indexOf(group)
                      const ordinal = (group as GroupBrief & { ordinal?: number }).ordinal ?? (!groupSearch && !rationaleFilter && !filter ? groupOffset + index + 1 : null)
                      const gdiff = diff?.available ? diff.by_group[group.id] : undefined
                      return (
                        <div
                          key={group.id}
                          data-log-drop={step === 1 && writable && !dirtyRationale ? group.id : undefined}
                          data-diff={gdiff && gdiff.status !== 'CARRIED_OVER' ? gdiff.status : undefined}
                          className={[group.id === groupId ? 'ws-workbench-selected' : '', drag.drag?.target === group.id ? 'ws-log-drop-active' : ''].join(' ')}
                        >
                          {step === 1 && mergeMode && canEdit && !historyEvent && (
                            <Checkbox
                              aria-label={t('{{rule}} 그룹 전체 선택', { rule: dataText(group.label) })}
                              checked={selectedGroups.has(group.id)}
                              disabled={!writable || dirtyName || dirtyRationale}
                              onCheckedChange={checked => onSelectGroups([group.id], checked === true)}
                            />
                          )}
                          <button
                            type="button"
                            data-log-drop={step === 1 && writable && !dirtyRationale ? group.id : undefined}
                            data-drop-label={group.label}
                            title={[
                              group.label,
                              ...(group.target_patterns || []).map(t => i18n.t('{{title}} · {{count}}건', { title: t.pattern, count: n(t.count) })),
                              group.target_variants && (group.target_patterns?.length || 0) <= group.target_variants
                                ? t('외 {{count}}종', { count: n(group.target_variants + 1 - (group.target_patterns?.length || 0)) })
                                : '',
                            ].filter(Boolean).join('\n')}
                            aria-pressed={group.id === groupId}
                            aria-describedby={drag.drag ? drag.helpId : undefined}
                            onClick={() => onSelectGroup(group.id)}
                          >
                            <span className="ws-group-ordinal" aria-hidden="true">
                              {ordinal === null ? '·' : String(ordinal).padStart(2, '0')}
                            </span>
                            <div>
                              <strong className="ws-group-pattern-title">
                                <bdi>{titles[bucket.items.indexOf(group)] || shortLabel(group.label, bucket.rule)}</bdi>
                              </strong>
                              {!!group.target_variants && (
                                <em className="ws-group-variants" aria-label={t('다른 경로 {{count}}종 포함', { count: group.target_variants })}>
                                  +{n(group.target_variants)}
                                </em>
                              )}
                              <span className={`ws-group-rationale ws-rationale-${group.rationale.status.toLowerCase()}`}>
                                <b>{n(group.record_count)}</b>
                                <i
                                  data-state={step === 1 ? group.rationale.status : group.status}
                                  data-ai={step === 2 && group.status === 'PENDING' && group.proposal && !group.proposal.stale ? group.proposal.conclusion : undefined}
                                  title={step === 1
                                    ? rationaleLabels[group.rationale.status]
                                    : `${statusLabels[group.status]}${group.status === 'PENDING' && group.proposal && !group.proposal.stale ? ` ${t('· AI 제안 {{statusLabels}}', { statusLabels: statusLabels[group.proposal.conclusion] || group.proposal.conclusion })}` : ''}`}
                                >
                                  {step === 1 ? rationaleLabels[group.rationale.status] : statusLabels[group.status]}
                                </i>
                                {gdiff && (
                                  <>
                                    {' · '}
                                    <em className={`ws-gdiff-${gdiff.status.toLowerCase()}`}>
                                      {gdiff.status === 'NEW'
                                        ? t('신규')
                                        : gdiff.status === 'MIXED'
                                          ? t('신규 {{newCount}}', { newCount: n(gdiff.new_count) })
                                          : gdiff.prior_sample?.conclusion
                                            ? t('기존 {{conclusion}}', { conclusion: gdiff.prior_sample.conclusion })
                                            : t('기존')}
                                    </em>
                                  </>
                                )}
                              </span>
                            </div>
                          </button>
                          {group.id === groupId && patternChildren}
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>
      {groups && !groups.total && <p className="ws-muted">{t('검색 결과가 없습니다.')}</p>}
      {step === 1 && mergeMode && !historyEvent && (
        <div className="ws-merge-selection" aria-label={t('그룹 병합 선택')}>
          <p>{t('같은 에러 코드·모드의 그룹을 2개 이상 선택하세요. 검색·페이지를 바꿔도 선택이 유지됩니다.')}</p>
          <strong role="status">{t('{{selectedGroupCount}}개 그룹 · 로그 {{mergeRecordCount}}건 선택', { selectedGroupCount: n(selectedGroups.size), mergeRecordCount: n(mergeRecordCount) })}</strong>
          {!!selectedGroups.size && (
            <ul aria-label={t('병합할 그룹')}>
              {mergeGroups.map(group => (
                <li key={group.id}>
                  <span>{dataText(group.label)}<small>{t('로그 {{count}}건', { count: n(group.record_count) })}</small></span>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t('{{label}} 병합 선택 해제', { label: dataText(group.label) })}
                    disabled={!writable}
                    onClick={() => onSelectGroups([group.id], false)}
                  >
                    <X size={13} />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {mergeConflict && <p role="alert" className="ws-error">{t('에러 코드나 모드가 다른 그룹은 병합할 수 없습니다.')}</p>}
          <Button
            className="ws-group-merge"
            variant="outline"
            disabled={!writable || dirtyName || dirtyRationale || selectedGroups.size < 2 || mergeConflict}
            onClick={onOpenMergeEditor}
          >
            {t('선택한 {{count}}개 그룹 병합', { count: selectedGroups.size })}
          </Button>
        </div>
      )}
      {step === 1 && canEdit && !historyEvent && (selectedRecordsCount > 0 || !!drag.drag) && (
        <button
          type="button"
          className={`ws-log-new-group${drag.drag?.target === NEW_LOG_GROUP ? ' ws-log-drop-active' : ''}`}
          data-log-drop={writable ? NEW_LOG_GROUP : undefined}
          data-drop-label={t('새 그룹')}
          disabled={!writable || dirtyRationale}
          onClick={onSplitSelectedToNewGroup}
        >
          <Plus size={15} />{t('새 그룹으로 분리')}
        </button>
      )}
      {groups && groups.total > groups.limit && (
        <PaginationBar
          className="ws-pagination"
          offset={groups.offset}
          limit={groups.limit}
          total={groups.total}
          label={t('그룹')}
          onChange={offset => {
            if (dirtyRationale || dirtyName) {
              onError(t('작성 중인 내용을 저장하거나 취소한 뒤 그룹 페이지를 변경하세요.'))
              return
            }
            onGroupOffsetChange(offset)
          }}
        />
      )}
    </section>
  )
}
