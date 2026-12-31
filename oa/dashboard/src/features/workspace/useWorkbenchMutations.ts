import { useMemo, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { selectedAiConnection } from '@/features/ai/AiModelSelect'
import { formatKoNumber as n } from '@/lib/utils'
import type { FacetSplitRequest } from './GroupPatternBoard'
import type { BulkHumanJudgmentInput } from './GroupTriageMatrix'
import type { RecordFilters } from './Records'
import { NEW_LOG_GROUP, type LogMove } from './useLogDrag'
import type { AllGroupsSnapshot } from './useWorkbenchLocalPackData'
import { invalidateGroupReviewCache } from './workbenchCache'
import {
  WorkspaceError,
  workspaceRequest as request,
  type BatchGroupAIResult,
  type BulkAdoptResult,
  type BulkEvidenceResult,
  type BulkSaveResult,
  type CarryOverResult,
  type CodexJob,
  type GroupBrief,
  type GroupRecords,
  type PageResult,
  type PipelineTask,
  type ProfileAIClusterResult,
  type QuickTriageResult,
  type ReportDiff,
  type WorkbenchView,
  type WorkspaceSession,
} from './workspaceApi'
import { useTranslation } from 'react-i18next'

export interface UseWorkbenchMutationsParams {
  base: string
  session: WorkspaceSession
  production: boolean
  data: WorkbenchView | null
  setData: Dispatch<SetStateAction<WorkbenchView | null>>
  confirmed: boolean
  writable: boolean
  dirtyName: boolean
  dirtyRationale: boolean
  step: 1 | 2
  setStep: Dispatch<SetStateAction<1 | 2>>
  setViewMode: Dispatch<SetStateAction<'detail' | 'matrix'>>
  historyEvent: string | null
  groups: PageResult<GroupBrief> | null
  queueGroups: GroupBrief[]
  allGroupsRef: MutableRefObject<AllGroupsSnapshot | null>
  groupId: string
  setGroupId: Dispatch<SetStateAction<string>>
  groupOffset: number
  setGroupOffset: Dispatch<SetStateAction<number>>
  groupSearch: string
  setGroupSearch: Dispatch<SetStateAction<string>>
  setFilter: Dispatch<SetStateAction<string>>
  setRationaleFilter: Dispatch<SetStateAction<string>>
  member: GroupRecords | null
  setMember: Dispatch<SetStateAction<GroupRecords | null>>
  chosenLabel: string | undefined
  groupName: string
  setGroupName: Dispatch<SetStateAction<string>>
  setNameEditing: Dispatch<SetStateAction<boolean>>
  newName: string
  setNewName: Dispatch<SetStateAction<string>>
  reason: string
  fields: string[]
  selectedRecords: Set<string>
  setSelectedRecords: Dispatch<SetStateAction<Set<string>>>
  selectionGroups: MutableRefObject<Map<string, string>>
  selectedGroups: Map<string, GroupBrief>
  setSelectedGroups: Dispatch<SetStateAction<Map<string, GroupBrief>>>
  setMergeMode: Dispatch<SetStateAction<boolean>>
  mergeDestination: string
  setMergeDestination: Dispatch<SetStateAction<string>>
  mergeRecordCount: number
  editor: 'rename' | 'split' | 'merge' | null
  setEditor: Dispatch<SetStateAction<'rename' | 'split' | 'merge' | null>>
  editReason: string
  setEditReason: Dispatch<SetStateAction<string>>
  splitMove: LogMove | null
  setSplitMove: Dispatch<SetStateAction<LogMove | null>>
  busy: boolean
  setBusy: Dispatch<SetStateAction<boolean>>
  setGroupNavigating: Dispatch<SetStateAction<boolean>>
  setAiSubmitting: Dispatch<SetStateAction<boolean>>
  setBulkBusy: Dispatch<SetStateAction<string>>
  setTriageBusy: Dispatch<SetStateAction<'' | 'quick' | 'profile-ai' | 'carry-over'>>
  autoConfirmTriage: boolean
  diff: ReportDiff | null
  baselineReportId: string
  setRefresh: Dispatch<SetStateAction<number>>
  setError: Dispatch<SetStateAction<string>>
  setNotice: Dispatch<SetStateAction<string>>
  recoverableUnknown: boolean
  connectionId: string
  choice: ReturnType<typeof selectedAiConnection>
  modelId: string
  resetPoll: (jobId?: string) => void
  alive: MutableRefObject<boolean>
  run: MutableRefObject<number>
  load: (signal?: AbortSignal) => Promise<WorkbenchView>
  fail: (err: unknown) => void
}

export function useWorkbenchMutations({
  base,
  session,
  production,
  data,
  setData,
  confirmed,
  writable,
  dirtyName,
  dirtyRationale,
  step,
  setStep,
  setViewMode,
  historyEvent,
  groups,
  queueGroups,
  allGroupsRef,
  groupId,
  setGroupId,
  groupOffset,
  setGroupOffset,
  groupSearch,
  setGroupSearch,
  setFilter,
  setRationaleFilter,
  member,
  setMember,
  chosenLabel,
  groupName,
  setGroupName,
  setNameEditing,
  newName,
  setNewName,
  reason,
  fields,
  selectedRecords,
  setSelectedRecords,
  selectionGroups,
  selectedGroups,
  setSelectedGroups,
  setMergeMode,
  mergeDestination,
  setMergeDestination,
  mergeRecordCount,
  editor,
  setEditor,
  editReason,
  setEditReason,
  splitMove,
  setSplitMove,
  busy,
  setBusy,
  setGroupNavigating,
  setAiSubmitting,
  setBulkBusy,
  setTriageBusy,
  autoConfirmTriage,
  diff,
  baselineReportId,
  setRefresh,
  setError,
  setNotice,
  recoverableUnknown,
  connectionId,
  choice,
  modelId,
  resetPoll,
  alive,
  run,
  load,
  fail,
}: UseWorkbenchMutationsParams) {
  const { t } = useTranslation()
  const pending = useRef<{ key: string; id: string } | null>(null)
  const newGroup = useRef<string | null>(null)

  const oaDirectConn = useMemo<{ id: string; model: string; label: string } | null>(() => {
    if (choice && choice.execution_site !== 'vwp' && choice.available) {
      const id = String('id' in choice ? choice.id : (choice.connection_id || connectionId || ''))
      const label = String('label' in choice ? choice.label : (choice.connection_label || 'OA AI'))
      return { id, model: modelId || choice.model, label }
    }
    const alt = (data?.ai?.connections || []).find(c => c.execution_site !== 'vwp' && c.available && c.enabled && c.credential_ready !== false)
    if (alt) return { id: alt.id, model: alt.model, label: alt.label }
    if (data?.ai?.enabled && data?.ai?.available && data?.ai?.execution_site !== 'vwp' && (!data?.ai?.connections || !data.ai.connections.length)) {
      return { id: '', model: modelId || data.ai.model, label: data.ai.connection_label || 'OA AI' }
    }
    return null
  }, [choice, connectionId, modelId, data?.ai])

  function beginJudgment() {
    setMergeMode(false)
    setSelectedGroups(new Map())
    setGroupSearch('')
    setGroupOffset(0)
    setFilter('')
    setStep(2)
  }

  async function mutate(path: string, body: Record<string, unknown>, success: string, destination?: string) {
    if (!data) return false
    const command = { ...body, expected_revision: data.revision }
    const key = JSON.stringify([path, command])
    if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() }
    setBusy(true); setError(''); setNotice('')
    try {
      await request(`${base}${path}`, { csrf: session.csrf, body: { ...command, request_id: pending.current.id } })
      pending.current = null; newGroup.current = null
      const value = await load()
      if (alive.current) {
        setNotice(success)
        if (destination) {
          setGroupId(destination)
          const operation = body.operation as Record<string, unknown> | undefined
          if (operation?.new_group_id || (operation?.kind === 'RENAME' && groupSearch)) {
            setGroupSearch(String(operation.label).slice(0, 100)); setGroupOffset(0)
          } else if (operation?.kind === 'MERGE') {
            setGroupSearch(''); setRationaleFilter(''); setGroupOffset(0)
          } else setGroupOffset(groupOffset)
        }
        if (body.action === 'CONFIRM' && value.summary.confirmed) beginJudgment()
      }
      return true
    } catch (value) {
      fail(value)
      if (value instanceof WorkspaceError && value.code === 'REVISION_CONFLICT') {
        try { await load() } catch (refreshError) { fail(refreshError) }
      }
      return false
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function driveTask(task: PipelineTask, resume = false) {
    const token = ++run.current
    let current = task
    while (alive.current && token === run.current && (['PENDING', 'RUNNING'].includes(current.status) || (resume && current.status === 'FAILED'))) {
      current = await request<PipelineTask>(`${base}/clustering/tasks/step`, {
        csrf: session.csrf,
        body: {
          task_id: current.id,
          expected_chunk: current.next_chunk,
          action: resume ? 'RESUME' : 'ADVANCE',
        },
      })
      resume = false
      if (alive.current && current.status !== 'COMPLETED') setData(previous => previous ? { ...previous, task: current } : previous)
    }
    if (alive.current) {
      await load()
      if (current.status === 'COMPLETED') setNotice(t('전체 로그의 분류 초안을 저장했습니다. 그룹 구성을 확인하고 확정하세요.'))
      if (['FAILED', 'STALE'].includes(current.status)) setError(t('분류 작업을 완료하지 못했습니다. 실패 범위를 확인하고 명시적으로 이어서 처리하거나 취소하세요. 일부 결과는 확정되지 않았습니다.'))
    }
  }

  async function propose(resume = false) {
    if (!data) return
    setBusy(true); setError(''); setNotice('')
    try {
      let task = data.task
      if (!resume) {
        setData(previous => previous ? { ...previous, task: null } : previous)
        const body = { expected_revision: data.revision, identity_fields: fields, mode: 'CRITERIA' }
        const key = JSON.stringify(body)
        if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() }
        task = await request<PipelineTask>(`${base}/clustering/tasks`, { csrf: session.csrf, body: { ...body, request_id: pending.current.id } })
        pending.current = null
      }
      if (task) {
        setData(previous => previous ? { ...previous, task } : previous)
        await driveTask(task, resume)
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBusy(false) }
  }

  async function cancelTask() {
    if (!data?.task) return
    setBusy(true); setError('')
    try {
      await request(`${base}/clustering/tasks/step`, {
        csrf: session.csrf,
        body: { task_id: data.task.id, expected_chunk: data.task.next_chunk, action: 'CANCEL' },
      })
      await load()
    } catch (value) { fail(value) }
    finally { if (alive.current) setBusy(false) }
  }

  async function proposeAI(saveOnly = false) {
    if (!data?.ai || (!saveOnly && recoverableUnknown)) return
    const previous = data.ai.job
    const command = {
      expected_revision: saveOnly && previous ? previous.expected_revision : data.revision,
      ...(production && choice?.models?.length ? { model_id: modelId } : {}),
      ...(production && connectionId ? { connection_id: connectionId } : {}),
    }
    const key = `AI:${JSON.stringify(command)}`
    if (saveOnly && previous) pending.current = { key, id: previous.id }
    else if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() }
    setBusy(true); setAiSubmitting(true); setError(''); setNotice(''); resetPoll()
    try {
      const job = await request<CodexJob>(`${base}/clustering/ai`, { csrf: session.csrf, body: { ...command, request_id: pending.current.id } })
      pending.current = null
      await load()
      if (alive.current && job.status === 'COMPLETED') setNotice(t('AI 분류 초안을 저장했습니다. 그룹 구성·이름을 검토하고 확정하세요.'))
    } catch (value) { fail(value) }
    finally { if (alive.current) { setBusy(false); setAiSubmitting(false) } }
  }

  function select(ids: string[], checked: boolean, kind: 'records' | 'groups') {
    if (kind === 'records') {
      setSelectedGroups(new Map())
      ids.forEach(id => checked ? selectionGroups.current.set(id, groupId) : selectionGroups.current.delete(id))
      setSelectedRecords(previous => {
        const next = new Set(previous)
        ids.forEach(id => checked ? next.add(id) : next.delete(id))
        return next
      })
    } else {
      setSelectedRecords(new Set()); selectionGroups.current.clear()
      setSelectedGroups(previous => {
        const next = new Map(previous)
        ids.forEach(id => {
          const group = groups?.items.find(value => value.id === id)
          if (checked && group) next.set(id, group)
          else next.delete(id)
        })
        return next
      })
    }
  }

  function beginMerge() {
    if (!writable || dirtyName || dirtyRationale) return
    const current = groups?.items.find(group => group.id === groupId)
    setStep(1); setGroupSearch(''); setRationaleFilter(''); setFilter(''); setGroupOffset(0)
    setSelectedRecords(new Set()); selectionGroups.current.clear()
    setSelectedGroups(current ? new Map([[current.id, current]]) : new Map())
    setMergeMode(true); setError(''); setNotice('')
  }

  function openMergeEditor() {
    if (!writable || dirtyName || dirtyRationale || selectedGroups.size < 2) return
    setMergeDestination(selectedGroups.has(groupId) ? groupId : selectedGroups.keys().next().value || '')
    setEditReason(reason); setError(''); setEditor('merge')
  }

  function editGroup(operation: Record<string, unknown>, auditReason = reason, destination?: string) {
    if (dirtyName && operation.kind !== 'RENAME') {
      setError(t('그룹 이름 변경을 저장하거나 취소한 뒤 구성을 수정하세요.'))
      return
    }
    void mutate('/clustering/operations', { reason: auditReason, operation }, t('그룹 구성과 변경 이력을 저장했습니다. 분류를 다시 확정하세요.'), destination)
  }

  function selectionMove(id?: string, preview = ''): LogMove {
    const ids = id && !selectedRecords.has(id) ? [id] : [...selectedRecords]
    return {
      ids,
      sourceGroup: ids.every(record => (record === id && !selectedRecords.has(id) ? groupId : selectionGroups.current.get(record)) === groupId) ? groupId : '',
      revision: data!.revision,
      preview,
    }
  }

  function moveLogs(move: LogMove, target: string) {
    if (!writable || !data || move.revision !== data.revision || !move.ids.length) return
    if (dirtyRationale) { setError(t('작성 중인 그룹 근거를 저장하거나 취소한 뒤 다른 그룹을 선택하세요.')); return }
    if (dirtyName) { setError(t('그룹 이름 변경을 저장하거나 취소한 뒤 로그를 이동하세요.')); return }
    if (target === move.sourceGroup) { setNotice(t('현재 그룹입니다. 로그 구성을 유지했습니다.')); return }
    if (target === NEW_LOG_GROUP) {
      setSplitMove(move); setNewName(''); setEditReason(reason); setEditor('split'); return
    }
    const destination = groups?.items.find(group => group.id === target) || (member?.group?.id === target ? member.group : null)
    if (!destination) return
    editGroup(
      { kind: 'MOVE', record_ids: move.ids, destination_id: target },
      reason.trim() || t('사용자가 로그 {{count}}건을 “{{label}}” 그룹으로 이동했습니다.', { count: n(move.ids.length), label: destination.label }),
      target,
    )
  }

  function closeEditor() {
    if (busy) return
    setEditor(null); setSplitMove(null); newGroup.current = null
    setGroupName(member?.group?.label || ''); setNameEditing(false)
  }

  function confirmGroupDialog() {
    if (!data) return
    if (editor === 'rename') {
      editGroup(
        { kind: 'RENAME', destination_id: groupId, label: groupName },
        editReason.trim() || t('사용자가 그룹 이름을 “{{groupName}}”(으)로 변경했습니다.', { groupName }),
        groupId,
      )
    } else if (editor === 'merge') {
      editGroup(
        { kind: 'MERGE', group_ids: [...selectedGroups.keys()], destination_id: mergeDestination },
        editReason.trim() || t('사용자가 {{selectedGroupCount}}개 그룹의 로그 {{mergeRecordCount}}건을 “{{label}}” 그룹으로 병합했습니다.', { selectedGroupCount: n(selectedGroups.size), mergeRecordCount: n(mergeRecordCount), label: selectedGroups.get(mergeDestination)?.label }),
        mergeDestination,
      )
    } else if (splitMove && splitMove.revision === data.revision) {
      const id = (newGroup.current ||= `manual-${crypto.randomUUID()}`)
      editGroup(
        { kind: 'MOVE', record_ids: splitMove.ids, new_group_id: id, label: newName },
        editReason.trim() || t('사용자가 로그 {{count}}건을 새 그룹 “{{newName}}”(으)로 분리했습니다.', { count: n(splitMove.ids.length), newName }),
        id,
      )
    }
  }

  async function nextGroup() {
    if (!data) return
    const all = allGroupsRef.current
    if (!historyEvent && all && all.revision === data.revision && all.total <= all.items.length) {
      const items = all.items.filter(g => ['PENDING', 'STALE', 'DEFER'].includes(g.status))
      if (!items.length) {
        setNotice(t('현재 분류의 모든 그룹 판정을 확정했습니다.'))
        return
      }
      const currentIdx = items.findIndex(group => group.id === groupId)
      const next = currentIdx >= 0 ? items[(currentIdx + 1) % items.length] : items[0]
      if (next.id !== groupId) setMember(null)
      setFilter('UNREVIEWED')
      setGroupOffset(0)
      setGroupId(next.id)
      setNotice(items.length === 1 && next.id === groupId ? t('현재 그룹이 마지막 미검토 대상입니다.') : t('다음 미검토·보류·재검토 그룹을 선택했습니다.'))
      return
    }
    setGroupNavigating(true)
    try {
      const value = await request<PageResult<GroupBrief>>(`${base}/clustering/groups?expected_revision=${data.revision}&status=UNREVIEWED&limit=100`)
      if (!value.items.length) {
        setNotice(t('현재 분류의 모든 그룹 판정을 확정했습니다.'))
        return
      }
      const currentIdx = value.items.findIndex(group => group.id === groupId)
      const next = currentIdx >= 0 ? value.items[(currentIdx + 1) % value.items.length] : value.items[0]
      if (next.id !== groupId) setMember(null)
      setFilter('UNREVIEWED')
      setGroupOffset(0)
      setGroupId(next.id)
      setNotice(value.items.length === 1 && next.id === groupId ? t('현재 그룹이 마지막 미검토 대상입니다.') : t('다음 미검토·보류·재검토 그룹을 선택했습니다.'))
    } catch (value) { fail(value) }
    finally { if (alive.current) setGroupNavigating(false) }
  }

  async function nextExplanation() {
    if (!data || dirtyRationale || dirtyName) return
    const all = allGroupsRef.current
    if (!historyEvent && all && all.revision === data.revision && all.total <= all.items.length) {
      const items = all.items.filter(g => g.rationale.status !== 'CONFIRMED')
      if (!items.length) {
        setNotice(t('모든 그룹의 근거 검토가 완료되었습니다. 분류를 확정한 뒤 판정을 시작하세요.'))
        return
      }
      const currentIdx = items.findIndex(group => group.id === groupId)
      const next = currentIdx >= 0 ? items[(currentIdx + 1) % items.length] : items[0]
      if (next.id !== groupId) setMember(null)
      setNotice(items.length === 1 && next.id === groupId ? t('현재 그룹이 마지막 미검토 대상입니다. 분류 근거를 검토하세요.') : t('다음 미검토 그룹을 선택했습니다.'))
      setRationaleFilter('UNRESOLVED'); setGroupSearch('')
      setGroupOffset(0)
      setGroupId(next.id)
      return
    }
    setGroupNavigating(true); setNotice('')
    try {
      const value = await request<PageResult<GroupBrief>>(`${base}/clustering/groups?expected_revision=${data.revision}&rationale_status=UNRESOLVED&limit=100`)
      if (!value.items.length) {
        setNotice(t('모든 그룹의 근거 검토가 완료되었습니다. 분류를 확정한 뒤 판정을 시작하세요.'))
        return
      }
      const currentIdx = value.items.findIndex(group => group.id === groupId)
      const next = currentIdx >= 0 ? value.items[(currentIdx + 1) % value.items.length] : value.items[0]
      if (next.id !== groupId) setMember(null)
      setNotice(value.items.length === 1 && next.id === groupId ? t('현재 그룹이 마지막 미검토 대상입니다. 분류 근거를 검토하세요.') : t('다음 미검토 그룹을 선택했습니다.'))
      setRationaleFilter('UNRESOLVED'); setGroupSearch('')
      setGroupOffset(0)
      setGroupId(next.id)
    } catch (value) { fail(value) }
    finally { if (alive.current) setGroupNavigating(false) }
  }

  function advance(kind: 1 | 2) {
    const idx = queueGroups.findIndex(group => group.id === groupId)
    const todo = (group: GroupBrief) => group.id !== groupId && (kind === 1 ? group.rationale.status !== 'CONFIRMED' : !['PASS', 'FAIL'].includes(group.status))
    const target = [...queueGroups.slice(idx + 1), ...queueGroups.slice(0, Math.max(0, idx))].find(todo)
    if (!target) {
      void (kind === 1 ? nextExplanation() : nextGroup())
      return
    }
    setMember(null); setNameEditing(false); setGroupId(target.id)
  }

  async function controlClusterJob(action: 'cancel' | 'resume') {
    const job = data?.ai?.job
    if (!job || !production) return
    setBusy(true); setError('')
    try {
      const body = action === 'resume' ? { request_id: crypto.randomUUID() } : {}
      await request(`/ai/jobs/${job.id}/${action}`, { csrf: session.csrf, body })
      resetPoll(job.id)
      await load()
      if (alive.current) setNotice(action === 'cancel' ? t('AI 분류 작업 취소를 요청했습니다.') : t('중단 지점부터 AI 분류를 재개했습니다.'))
    } catch (value) { fail(value) }
    finally { if (alive.current) setBusy(false) }
  }

  async function runBatchReviewAI() {
    if (!data || !production || !confirmed) return
    setBulkBusy('ai-batch'); setError(''); setNotice('')
    try {
      const result = await request<BatchGroupAIResult>(`${base}/groups/review/ai-batch`, {
        csrf: session.csrf,
        body: {
          expected_cluster_revision: data.revision,
          request_id: crypto.randomUUID(),
          only_unreviewed: true,
          ...(choice?.models?.length ? { model_id: modelId } : {}),
          ...(connectionId ? { connection_id: connectionId } : {}),
        },
      })
      await load()
      if (alive.current) {
        setNotice(t('미판정 그룹 {{count}}건의 AI 판정을 일괄 등록했습니다.{{skippedCount}}{{errorCount}}', { count: n(result.queued_count), skippedCount: result.skipped_count ? ` ${t('(건너뜀 {{count}}건)', { count: n(result.skipped_count) })}` : '', errorCount: result.error_count ? ` ${t('(오류 {{count}}건)', { count: n(result.error_count) })}` : '' }))
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBulkBusy('') }
  }

  async function runBulkAdopt(registerEvidence: boolean, groupIds?: string[]) {
    if (!data || !production || !confirmed) return
    setBulkBusy('bulk-adopt'); setError(''); setNotice('')
    try {
      const result = await request<BulkAdoptResult>(`${base}/groups/review/bulk-adopt`, {
        csrf: session.csrf,
        body: {
          expected_cluster_revision: data.revision,
          request_id: crypto.randomUUID(),
          ...(groupIds ? { group_ids: groupIds } : {}),
          conclusions: ['PASS', 'FAIL'],
          register_evidence: registerEvidence,
        },
      })
      await load()
      setRefresh(v => v + 1)
      if (alive.current) {
        setNotice(result.adopted_count
          ? t('유효한 AI 판정 제안 {{count}}건을 일괄 채택·확정했습니다.{{registerEvidence}}', { count: n(result.adopted_count), registerEvidence: registerEvidence ? ` ${t('(AI 참고 근거 함께 등록)')}` : '' })
          : t('일괄 채택할 수 있는 대기 중 AI 제안(PASS/FAIL)이 없습니다.'))
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBulkBusy('') }
  }

  async function runBulkHumanJudge(input: BulkHumanJudgmentInput): Promise<boolean> {
    if (!data || !confirmed) return false
    setBulkBusy('bulk-save'); setError(''); setNotice('')
    try {
      const result = await request<BulkSaveResult>(`${base}/groups/review/bulk-save`, {
        csrf: session.csrf,
        body: {
          expected_cluster_revision: data.revision,
          request_id: crypto.randomUUID(),
          group_ids: input.group_ids,
          conclusion: input.conclusion,
          reason: input.reason,
          register_evidence: input.register_evidence,
          overwrite_existing: input.overwrite_existing,
        },
      })
      await load()
      setRefresh(v => v + 1)
      if (alive.current) {
        setNotice(result.saved_count
          ? t('선택한 {{count}}개 그룹을 {{conclusion}}(으)로 동시 확정했습니다.{{skippedCount}}', { count: n(result.saved_count), conclusion: input.conclusion, skippedCount: result.skipped_count ? ` ${t('(건너뜀 {{count}}건)', { count: n(result.skipped_count) })}` : '' })
          : t('확정할 수 있는 대상 그룹이 없습니다.{{skippedCount}}', { skippedCount: result.skipped_count ? ` ${t('(건너뜀 {{count}}건)', { count: n(result.skipped_count) })}` : '' }))
      }
      return result.saved_count > 0
    } catch (value) { fail(value); return false }
    finally { if (alive.current) setBulkBusy('') }
  }

  async function runQuickTriage() {
    if (!data || !production) return
    setTriageBusy('quick'); setError(''); setNotice('')
    try {
      const result = await request<QuickTriageResult>(`${base}/clustering/quick-triage`, {
        csrf: session.csrf,
        body: {
          expected_revision: data.revision,
          request_id: crypto.randomUUID(),
          baseline_report_id: diff?.baseline?.report_id || baselineReportId || null,
          auto_confirm: autoConfirmTriage,
        },
      })
      await load()
      if (alive.current) {
        if (result.auto_confirmed) {
          setStep(2)
          if (result.triage_stats.group_count > 1) setViewMode('matrix')
        }
        const co = result.triage_stats.carry_over_groups
        setNotice(
          t('즉시 자동 정리 완료: 로그 {{totalRecords}}건 → {{groupCount}}개 그룹{{value}}{{autoConfirmed}}', { totalRecords: n(result.triage_stats.total_records), groupCount: n(result.triage_stats.group_count), value: co ? ` ${t('(이전 ECO 자동 매칭 {{value}}그룹 · {{count}}건)', { value: n(co), count: n(result.triage_stats.carry_over_records) })}` : '', autoConfirmed: result.auto_confirmed ? t('. 자동 확정되어 바로 판정을 시작할 수 있습니다.') : t('. 구성을 확인한 뒤 확정하세요.') }),
        )
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setTriageBusy('') }
  }

  async function runProfileAI() {
    if (!data || !production || !oaDirectConn) return
    setTriageBusy('profile-ai'); setError(''); setNotice('')
    try {
      const result = await request<ProfileAIClusterResult>(`${base}/clustering/profile-ai`, {
        csrf: session.csrf,
        body: {
          expected_revision: data.revision,
          request_id: crypto.randomUUID(),
          baseline_report_id: diff?.baseline?.report_id || baselineReportId || null,
          auto_confirm: autoConfirmTriage,
          ...(oaDirectConn.id ? { connection_id: oaDirectConn.id } : {}),
          ...(oaDirectConn.model ? { model_id: oaDirectConn.model } : {}),
        },
      })
      await load()
      if (alive.current) {
        if (result.auto_confirmed) {
          setStep(2)
          if (result.profile_meta.group_count > 1) setViewMode('matrix')
        }
        const m = result.profile_meta
        setNotice(
          t('프로파일 AI 분류 완료: 로그 {{totalRecords}}건 → {{groupCount}}개 그룹 (AI 호출 {{aiCalls}}회 · AI 규칙 {{aiRules}}개{{carryOverGroups}}).{{autoConfirmed}}', { totalRecords: n(m.total_records), groupCount: n(m.group_count), aiCalls: n(m.ai_calls), aiRules: n(m.ai_rules), carryOverGroups: m.carry_over_groups ? ` ${t('· 이전 ECO {{carryOverGroups}}그룹', { carryOverGroups: n(m.carry_over_groups) })}` : '', autoConfirmed: result.auto_confirmed ? ` ${t('자동 확정되어 바로 판정을 시작할 수 있습니다.')}` : ` ${t('구성을 확인한 뒤 확정하세요.')}` }),
        )
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setTriageBusy('') }
  }

  async function runCarryOver(matchMode: 'EXACT' | 'EXACT_OR_PATTERN') {
    if (!data || !production || !confirmed || !diff?.available || !diff.baseline) return
    setTriageBusy('carry-over'); setError(''); setNotice('')
    try {
      const result = await request<CarryOverResult>(`${base}/groups/review/carry-over`, {
        csrf: session.csrf,
        body: {
          expected_cluster_revision: data.revision,
          request_id: crypto.randomUUID(),
          baseline_report_id: diff.baseline.report_id,
          match_mode: matchMode,
          conclusions: ['PASS'],
          register_evidence: true,
        },
      })
      await load()
      setRefresh(v => v + 1)
      if (alive.current) {
        const baseName = [result.baseline.net_ver || result.baseline.version_id, result.baseline.revision, result.baseline.eco].filter(Boolean).join('/')
        setNotice(
          result.carried_count > 0
            ? t('이전 버전({{baseName}})의 동일 PASS 판정 {{carriedCount}}개 그룹({{carriedRecords}}건)을 일괄 승계·확정했습니다.{{skippedCount}}', { baseName, carriedCount: n(result.carried_count), carriedRecords: n(result.carried_records), skippedCount: result.skipped_count ? ` ${t('(건너뜀 {{count}}건)', { count: n(result.skipped_count) })}` : '' })
            : t('승계할 미판정 PASS 그룹이 없습니다.{{skippedCount}}', { skippedCount: result.skipped_count ? ` ${t('(이미 판정되었거나 신규/혼합 그룹 {{count}}건 건너뜀)', { count: n(result.skipped_count) })}` : '' }),
        )
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setTriageBusy('') }
  }

  async function splitGroupByFacet(req: FacetSplitRequest) {
    if (!data || !writable || !groupId) return
    const newId = `manual-${crypto.randomUUID()}`
    const prefix = chosenLabel?.split('·')[0].trim() || 'SPLIT'
    const label = `${req.kind === 'code' ? req.value : prefix} · ${req.label}`.slice(0, 120)
    const filterPayload: Record<string, unknown> = {}
    if (req.kind === 'hierarchy') filterPayload.hierarchy_prefix = req.value
    else if (req.kind === 'pattern') filterPayload.pattern_key = req.value
    else if (req.kind === 'code') filterPayload.code = req.value
    else if (req.kind === 'mode') filterPayload.mode = req.value
    else if (req.kind === 'severity') filterPayload.severity = req.value
    const keepConfirmed = step === 2 && confirmed
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await request<{ moved_count: number; auto_confirmed?: boolean }>(`${base}/clustering/move-matching`, {
        csrf: session.csrf,
        body: {
          expected_revision: data.revision,
          request_id: crypto.randomUUID(),
          reason: t('구성 증명서 분포({{kind}}: {{label}}) 일치 로그 {{count}}건을 새 그룹으로 분리', { kind: req.kind, label: req.label, count: n(req.count) }),
          source_group_id: groupId,
          ...filterPayload,
          new_group_id: newId,
          label,
          auto_confirm: keepConfirmed,
        },
      })
      await load()
      if (alive.current) {
        setGroupId(newId)
        setNotice(
          t('분포 조건 “{{label}}” 일치 로그 {{count}}건을 새 그룹으로 즉시 분리했습니다.{{autoConfirmed}}', { label: req.label, count: n(res.moved_count), autoConfirmed: res.auto_confirmed ? ` ${t('다른 그룹의 기존 판정은 그대로 유지되었습니다.')}` : '' }),
        )
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBusy(false) }
  }

  function mergeSelectedFromMatrix(list: GroupBrief[]) {
    if (list.length < 2) return
    const map = new Map(list.map(g => [g.id, g]))
    setSelectedGroups(map)
    setMergeMode(true)
    setMergeDestination(list[0].id)
    setEditReason(reason)
    setViewMode('detail')
    setEditor('merge')
  }

  async function runBulkEvidence(stage: 'CLUSTER' | 'REVIEW', enabled: boolean) {
    if (!data || !production) return
    setBulkBusy(`evidence-${stage}`); setError(''); setNotice('')
    try {
      const result = await request<BulkEvidenceResult>(`${base}/evidence/bulk`, {
        csrf: session.csrf,
        body: { stage, enabled, request_id: crypto.randomUUID() },
      })
      invalidateGroupReviewCache(base)
      setRefresh(v => v + 1)
      if (alive.current) {
        const label = stage === 'CLUSTER' ? t('분류 근거') : t('판정 근거')
        setNotice(result.updated_count
          ? t('{{label}} {{count}}개 그룹을 AI 참고 사례로 {{enabled}}했습니다.', { label, count: n(result.updated_count), enabled: enabled ? t('일괄 등록') : t('일괄 해제') })
          : t('변경할 수 있는 확정 {{label}} 그룹이 없습니다.', { label }))
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBulkBusy('') }
  }

  async function moveMatchingToNewGroup(filters: RecordFilters, count: number) {
    if (!data || !writable || !groupId) return
    const desc = [filters.facetLabel, filters.code, filters.mode, filters.severity, filters.diffStatus, filters.search].filter(Boolean).join(' · ')
    const newId = `manual-${crypto.randomUUID()}`
    const label = `${filters.code || (chosenLabel?.split('·')[0].trim() || 'FILTER')} · ${desc || t('필터 분리')}`.slice(0, 120)
    const keepConfirmed = step === 2 && confirmed
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await request<{ moved_count: number; auto_confirmed?: boolean }>(`${base}/clustering/move-matching`, {
        csrf: session.csrf,
        body: {
          expected_revision: data.revision,
          request_id: crypto.randomUUID(),
          reason: t('필터 조건({{desc}}) 일치 로그 {{count}}건을 새 그룹으로 일괄 분리', { desc: desc || t('검색'), count: n(count) }),
          source_group_id: groupId,
          search: filters.search,
          code: filters.code,
          mode: filters.mode,
          severity: filters.severity,
          diff_status: filters.diffStatus,
          hierarchy_prefix: filters.hierarchyPrefix || '',
          pattern_key: filters.patternKey || '',
          baseline_report_id: diff?.baseline?.report_id || null,
          new_group_id: newId,
          label,
          auto_confirm: keepConfirmed,
        },
      })
      await load()
      if (alive.current) {
        setGroupId(newId)
        setNotice(
          t('필터 일치 로그 {{count}}건을 새 그룹 “{{label}}”(으)로 일괄 분리했습니다.{{autoConfirmed}}', { count: n(res.moved_count), label, autoConfirmed: res.auto_confirmed ? ` ${t('다른 그룹의 기존 판정은 그대로 유지되었습니다.')}` : '' }),
        )
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBusy(false) }
  }

  return {
    oaDirectConn,
    beginJudgment,
    mutate,
    propose,
    cancelTask,
    proposeAI,
    select,
    beginMerge,
    openMergeEditor,
    selectionMove,
    moveLogs,
    closeEditor,
    confirmGroupDialog,
    advance,
    controlClusterJob,
    runBatchReviewAI,
    runBulkAdopt,
    runBulkHumanJudge,
    runQuickTriage,
    runProfileAI,
    runCarryOver,
    splitGroupByFacet,
    mergeSelectedFromMatrix,
    runBulkEvidence,
    moveMatchingToNewGroup,
  }
}
