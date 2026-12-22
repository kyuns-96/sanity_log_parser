import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, CheckCheck, ChevronDown, ChevronLeft, ChevronRight, CircuitBoard, Cpu, Download, FileDown, GitCompareArrows, GitMerge, GripVertical, Layers3, LayoutList, LoaderCircle, Pencil, Plus, RefreshCw, Sparkles, TableProperties, X, Zap } from 'lucide-react'
import { appUrl } from '@/lib/appUrl'
import { formatKoNumber as n } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { PaginationBar } from '@/components/ui/pagination-bar'
import Records, { type RecordDockTab, type RecordFilters } from './Records'
import { WorkbenchGroupDialog } from './WorkbenchGroupDialog'
import { WorkbenchSupportDrawer } from './WorkbenchSupportDrawer'
import { WorkspaceAiNotices } from './WorkspaceAiNotices'
import WorkspaceReview from './WorkspaceReview'
import { useWorkspaceAiController } from './useWorkspaceAiController'
import AiModelSelect from '@/features/ai/AiModelSelect'
import UnknownBatchRecovery from '@/features/ai/UnknownBatchRecovery'
import GroupRationale, { rationaleLabels } from './GroupRationale'
import EvidenceSharing from './EvidenceSharing'
import PreservedSources, { PreservedCitations, preservedCitationsFor } from './PreservedSources'
import { NEW_LOG_GROUP, useLogDrag } from './useLogDrag'
import type { LogMove } from './useLogDrag'
import { reportDisplayName, aiJobMessage, aiValidationMessage, aiExecutionLabel, handleWorkspaceFailure, workspaceApiBase, WorkspaceError, toolResultStatus, workspaceLabels as labels, workspaceRequest as request } from './workspaceApi'
import type { BatchGroupAIResult, BulkAdoptResult, BulkEvidenceResult, BulkSaveResult, CarryOverResult, CodexJob, GroupBrief, GroupRecords, PageResult, PipelineTask, ProfileAIClusterResult, QuickTriageResult, ReportDiff, WorkbenchView, WorkspaceReport, WorkspaceReports, WorkspaceSession } from './workspaceApi'
import { extractRecordTarget, formatFamilyLabel, getSanityItemMeta } from './sanityItemRegistry'
import { AnatomySamples, GroupPatternBoard, LazyAnatomySnippets, anatomyIsMixed, prefetchGroupAnatomy, useGroupAnatomy, type FacetSelection, type FacetSplitRequest } from './GroupPatternBoard'
import { invalidateGroupReviewCache, prefetchGroupRationale, prefetchGroupRecords, prefetchGroupReview } from './workbenchCache'
import { GroupTriageMatrix, type BulkHumanJudgmentInput } from './GroupTriageMatrix'
import { GcaSchematicDrawer } from './schematic/GcaSchematicDrawer'
import { TriageExportDialog } from './TriageExportDialog'
import './workspace-addons.css'

const activeTask = (task: PipelineTask | null) => !!task && ['PENDING', 'RUNNING', 'FAILED', 'STALE'].includes(task.status)
const DOCK_STORAGE_KEY = 'ws-log-dock-open'
// Titles drop the leading hierarchy every path title of the same code shares,
// keeping at least two segments; titles without a full path are left as they are.
function trimCommonPrefix(titles: string[]) {
  const parts = titles.map(t => t.startsWith('…/') || !t.includes('/') ? null : t.split('/'))
  const paths = parts.filter((p): p is string[] => !!p)
  if (paths.length < 2) return titles
  let common = 0
  while (paths.every(p => p.length - common > 2 && p[common] === paths[0][common] && p[common] !== '*')) common++
  return common ? titles.map((t, i) => parts[i] ? parts[i]!.slice(common).join('/') : t) : titles
}
// Severity is the first triage axis: Fatal/Error groups are listed and walked before warnings.
const SEVERITY_ORDER = ['FATAL', 'ERROR', 'WARNING', 'INFO']
const SEVERITY_LABEL: Record<string, string> = { FATAL: 'Fatal', ERROR: 'Error', WARNING: 'Warning', INFO: 'Info' }
const groupSeverity = (group: GroupBrief) => {
  const value = String(group.severity ?? group.example?.severity ?? '').trim().toUpperCase()
  return value === 'ERR' ? 'ERROR' : value === 'WARN' ? 'WARNING' : value
}
const severityRank = (value: string) => { const index = SEVERITY_ORDER.indexOf(value); return index < 0 ? SEVERITY_ORDER.length : index }
type CodeBucket = { rule: string; key: string; severity: string; items: GroupBrief[]; totalRecords: number; todo: number }
type SeverityNode = { severity: string; codes: CodeBucket[]; groups: number; records: number; todo: number }
type ModeNode = { mode: string; report?: WorkspaceReport; codes: CodeBucket[]; severities: SeverityNode[]; groups: number; records: number; todo: number }
// Groups are bounded by error code and mode; both drive the sidebar tree.
const groupCode = (group: GroupBrief) => (group.rule_code || String(group.example?.code || '')).trim()
const groupMode = (group: GroupBrief) => String(group.example?.mode || '').trim()
const shortLabel = (label: string, code: string) => label.startsWith(`${code} · `) ? label.slice(code.length + 3) : label
function readDockOpen() { try { return localStorage.getItem(DOCK_STORAGE_KEY) !== '0' } catch { return true } }
const statusLabels: Record<string, string> = { PENDING: '미검토', STALE: '재검토', PASS: 'PASS', FAIL: 'FAIL', DEFER: '보류' }

export default function WorkspaceWorkbench({ reportId, blockId, versionId, session, context, siblingReports, onSelectReport, onBack, onExpired, onChanged }: {
  reportId: string; blockId: string; versionId: string; session: WorkspaceSession; context?: { projectName?: string; blockName?: string; porLabel?: string }; siblingReports?: WorkspaceReport[]; onSelectReport?: (reportId: string) => void; onBack: () => void; onExpired: () => void; onChanged: (value: WorkbenchView) => void
}) {
  const base = `/blocks/${blockId}/versions/${versionId}/reports/${reportId}`
  const production = session.environment === 'PRODUCTION_SSO'
  const inputId = useId()
  const [data, setData] = useState<WorkbenchView | null>(null)
  const [step, setStep] = useState<1 | 2>(1)
  const [groups, setGroups] = useState<PageResult<GroupBrief> | null>(null)
  const [groupOffset, setGroupOffset] = useState(0)
  const [groupSearch, setGroupSearch] = useState('')
  const [filter, setFilter] = useState('')
  const [rationaleFilter, setRationaleFilter] = useState('')
  const [dirtyRationale, setDirtyRationale] = useState(false)
  const [groupId, setGroupId] = useState('')
  const [member, setMember] = useState<GroupRecords | null>(null)
  const [selectedRecords, setSelectedRecords] = useState<Set<string>>(new Set())
  const [selectedGroups, setSelectedGroups] = useState<Map<string, GroupBrief>>(new Map())
  const [mergeMode, setMergeMode] = useState(false)
  const [mergeDestination, setMergeDestination] = useState('')
  const [groupName, setGroupName] = useState('')
  const [newName, setNewName] = useState('새로 분리한 그룹')
  const [reason, setReason] = useState('')
  const [criteria, setCriteria] = useState('')
  const [reusable, setReusable] = useState(false)
  const [compatible, setCompatible] = useState(false)
  const [fields, setFields] = useState(['object', 'check_point', 'mode'])
  const [busy, setBusy] = useState(false)
  const [groupNavigating, setGroupNavigating] = useState(false)
  const [aiSubmitting, setAiSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [historyEvent, setHistoryEvent] = useState<string | null>(null)
  const panel = useRef<HTMLElement>(null)
  const [nameEditing, setNameEditing] = useState(false)
  const [editor, setEditor] = useState<'rename' | 'split' | 'merge' | null>(null)
  const [editReason, setEditReason] = useState('')
  const [splitMove, setSplitMove] = useState<LogMove | null>(null)
  const [diff, setDiff] = useState<ReportDiff | null>(null)
  const [baselineReportId, setBaselineReportId] = useState('')
  const [newOnlyGroups, setNewOnlyGroups] = useState(false)
  const [bulkBusy, setBulkBusy] = useState('')
  const [triageBusy, setTriageBusy] = useState<'' | 'quick' | 'profile-ai' | 'carry-over'>('')
  const [autoConfirmTriage, setAutoConfirmTriage] = useState(true)
  const [exportOpen, setExportOpen] = useState(false)
  const [viewMode, setViewMode] = useState<'detail' | 'matrix'>('detail')
  // Log pane dock (source · composition proof · preserved evidence); open state persists per browser.
  const [dock, setDockState] = useState(() => ({ tab: 'source', open: readDockOpen() }))
  const setDock = (next: { tab: string; open: boolean }) => {
    setDockState(next)
    try { localStorage.setItem(DOCK_STORAGE_KEY, next.open ? '1' : '0') } catch { /* storage can be disabled */ }
  }
  // Composition-proof slice narrowing the log table; scoped to one group and revision.
  const [facetState, setFacetState] = useState<{ scope: string; value: FacetSelection | null }>({ scope: '', value: null })
  const [groupSort, setGroupSort] = useState<'' | 'COUNT'>('')
  const anatomy = useGroupAnatomy(base, viewMode === 'detail' ? groupId : '', data?.revision ?? 0, historyEvent)
  const facetScope = `${groupId}|${data?.revision ?? 0}|${historyEvent || ''}`
  const facet = facetState.scope === facetScope ? facetState.value : null
  const selectFacet = (value: FacetSelection | null) => setFacetState({ scope: facetScope, value })
  const [openRules, setOpenRules] = useState<Set<string>>(new Set())
  const [activeMode, setActiveMode] = useState('')
  const [openSeverities, setOpenSeverities] = useState<Set<string>>(new Set())
  const [modeReports, setModeReports] = useState<WorkspaceReport[]>([])
  const [schematicOpen, setSchematicOpen] = useState(false)
  const [schematicTarget, setSchematicTarget] = useState('')
  const [schematicRule, setSchematicRule] = useState('')
  const groupSampleTargets = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const rec of member?.items || []) {
      const t = extractRecordTarget(rec.fields, rec.id).trim()
      if (t && !seen.has(t)) {
        seen.add(t)
        out.push(t)
        if (out.length >= 48) break
      }
    }
    return out
  }, [member])
  const initialGroupParam = useRef(new URLSearchParams(location.search).get('group') || '')
  const selectionGroups = useRef(new Map<string, string>())
  const alive = useRef(true)
  const run = useRef(0)
  const pending = useRef<{ key: string; id: string } | null>(null)
  const newGroup = useRef<string | null>(null)
  const lastRevision = useRef(-1)
  const workbenchLoadedRef = useRef<{ base: string; at: number } | null>(null)
  const diffLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const modeReportsLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const groupsLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const prevGroupSearchRef = useRef('')

  const fail = (err: unknown) => handleWorkspaceFailure(err, {
    alive: alive.current,
    onExpired,
    setError,
    conflictMessage: '분류 개정이 변경되었습니다. 최신 구성을 다시 조회하고 수정 내용을 확인하세요.',
    fallbackMessage: '작업을 완료하지 못했습니다.',
  })
  function initialize(value: WorkbenchView) {
    const revChanged = lastRevision.current !== value.revision
    if (revChanged) {
      setSelectedGroups(new Map()); setMergeMode(false); setMergeDestination(''); setSelectedRecords(new Set()); selectionGroups.current.clear(); setGroups(null); setMember(null); setNameEditing(false)
      setEditor(null); setSplitMove(null)
      setReason(''); setFields(value.current?.identity_fields || ['object', 'check_point', 'mode'])
      setCriteria(value.current?.criteria || ''); setReusable(value.current?.reusable || false)
      setCompatible(value.current?.compatible_versions || false)
      if (initialGroupParam.current && lastRevision.current === -1) {
        setGroupId(initialGroupParam.current)
        if (value.summary.confirmed && !activeTask(value.task)) setStep(2)
        initialGroupParam.current = ''
      } else {
        setGroupId(''); setGroupOffset(0)
      }
      lastRevision.current = value.revision
    }
    setData(value); onChanged(value)
    if (revChanged) setRefresh(previous => previous + 1)
    if (!value.summary.confirmed || activeTask(value.task)) setStep(1)
  }
  const {
    setSelectedModel,
    chooseConnection,
    pollPaused,
    aiFetchEpoch,
    bumpEpoch,
    resetPoll,
    aiRunning,
    recoverableUnknown,
    connectionId,
    choice,
    modelId,
  } = useWorkspaceAiController({
    ai: data?.ai,
    production,
    baseKey: base,
    pollEnabled: true,
    pollIntervalMs: production ? 2000 : 1000,
    pollTrigger: refresh,
    onPoll: signal => load(signal),
    onTokenChanged: async (signal, epoch) => {
      const value = await request<WorkbenchView>(`${base}/workbench`, { signal })
      if (!signal.aborted && epoch === aiFetchEpoch.current) {
        setData(previous => previous ? { ...previous, ai: value.ai } : previous)
      }
    },
    onError: fail,
  })
  async function load(signal?: AbortSignal) {
    const epoch = aiFetchEpoch.current
    invalidateGroupReviewCache(base)
    const value = await request<WorkbenchView>(`${base}/workbench`, { signal })
    if (alive.current && !signal?.aborted && epoch === aiFetchEpoch.current) {
      workbenchLoadedRef.current = { base, at: Date.now() }
      initialize(value)
    }
    return value
  }
  const confirmed = !!data?.summary.confirmed && !activeTask(data.task) && !aiRunning
  const dirtyName = !!member?.group && groupName !== member.group.label
  const identityChanged = !!data?.current && JSON.stringify([...fields].sort()) !== JSON.stringify([...data.current.identity_fields].sort())
  const writable = !!data?.can_edit && !busy && !triageBusy && !groupNavigating && !historyEvent && !activeTask(data.task) && !aiRunning
  const drag = useLogDrag({ scope: panel, enabled: writable && step === 1 && !editor && !dirtyRationale, revision: data?.revision ?? -1, onDrop: moveLogs })

  function beginJudgment() { setMergeMode(false); setSelectedGroups(new Map()); setGroupSearch(''); setGroupOffset(0); setFilter(''); setStep(2) }
  useEffect(() => {
    alive.current = true
    if (data !== null && workbenchLoadedRef.current && workbenchLoadedRef.current.base === base && Date.now() - workbenchLoadedRef.current.at < 30_000) {
      return () => { alive.current = false; run.current++ }
    }
    const controller = new AbortController()
    const epoch = aiFetchEpoch.current
    request<WorkbenchView>(`${base}/workbench`, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted && epoch === aiFetchEpoch.current) {
        workbenchLoadedRef.current = { base, at: Date.now() }
        initialize(value)
      }
    }).catch(fail)
    return () => { alive.current = false; run.current++; controller.abort() }
  }, [base])
  useEffect(() => { if (data) panel.current?.scrollIntoView({ block: 'start' }) }, [!!data])
  useEffect(() => {
    if (!groupId) return
    const row = panel.current?.querySelector<HTMLElement>(`.ws-workbench-group-list [data-log-drop="${CSS.escape(groupId)}"], .ws-workbench-group-list .ws-workbench-selected`)
    row?.scrollIntoView({ block: 'nearest' })
  }, [groupId, groups])
  useEffect(() => {
    if (!production || !data) return
    const key = `${base}|${baselineReportId}|${data.revision}|${data.summary.reviewed}`
    if (diff !== null && diffLoadedRef.current && diffLoadedRef.current.key === key && Date.now() - diffLoadedRef.current.at < 30_000) return
    const controller = new AbortController()
    const query = baselineReportId ? `?baseline_report_id=${encodeURIComponent(baselineReportId)}` : ''
    request<ReportDiff>(`${base}/diff${query}`, { signal: controller.signal })
      .then(value => {
        if (!controller.signal.aborted) {
          diffLoadedRef.current = { key, at: Date.now() }
          setDiff(value)
        }
      })
      .catch(() => { if (!controller.signal.aborted) setDiff(null) })
    return () => controller.abort()
  }, [base, production, baselineReportId, data?.revision, data?.summary.reviewed])

  // Each mode of a Sanity item arrives as its own report; list the item's current
  // reports so the tree can show every mode, even though one report is reviewed at a time.
  const itemKey = data ? `${data.report.item_id || ''}\u0000${data.report.eco || ''}` : ''
  useEffect(() => {
    if (!data?.report.item_id) { setModeReports([]); return }
    const key = `${blockId}|${versionId}|${itemKey}`
    if (modeReportsLoadedRef.current && modeReportsLoadedRef.current.key === key && Date.now() - modeReportsLoadedRef.current.at < 30_000) return
    const controller = new AbortController()
    const params = new URLSearchParams({ item_id: data.report.item_id, limit: '100' })
    if (data.report.eco) params.set('eco', data.report.eco)
    request<WorkspaceReports>(`/blocks/${blockId}/versions/${versionId}/reports?${params}`, { signal: controller.signal })
      .then(value => {
        if (!controller.signal.aborted) {
          modeReportsLoadedRef.current = { key, at: Date.now() }
          setModeReports(value.items.filter(r => r.is_current !== false && r.item_id === data.report.item_id))
        }
      })
      .catch(() => { if (!controller.signal.aborted) setModeReports([]) })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockId, versionId, itemKey])

  useEffect(() => {
    if (!data?.current) { setGroups(null); return }
    const searchChanged = prevGroupSearchRef.current !== groupSearch
    prevGroupSearchRef.current = groupSearch
    const pageSize = '200'
    const params = new URLSearchParams({ expected_revision: String(data.revision), offset: String(groupOffset), limit: pageSize, search: groupSearch, status: step === 2 ? filter : '', rationale_status: step === 1 ? rationaleFilter : '' })
    if (groupSort && viewMode === 'detail') params.set('sort', groupSort)
    if (historyEvent) params.set('event_id', historyEvent)
    const key = `${base}|${params.toString()}|${refresh}`
    if (groups !== null && groupsLoadedRef.current && groupsLoadedRef.current.key === key && Date.now() - groupsLoadedRef.current.at < 30_000) return
    const controller = new AbortController()
    const runFetch = () => request<PageResult<GroupBrief>>(`${base}/clustering/groups?${params}`, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return
      groupsLoadedRef.current = { key, at: Date.now() }
      setGroups(value)
      const filtered = Boolean(groupSearch || (step === 2 ? filter : rationaleFilter))
      setGroupId(previous => {
        if (!value.items.length) return filtered ? '' : previous
        if (previous && value.items.some(g => g.id === previous)) return previous
        const first = value.items.reduce((best, g) => severityRank(groupSeverity(g)) < severityRank(groupSeverity(best)) ? g : best, value.items[0])
        return filtered ? first.id : (previous || first.id)
      })
    }).catch(fail)
    if (!searchChanged) {
      void runFetch()
      return () => controller.abort()
    }
    const timer = setTimeout(runFetch, 120)
    return () => { clearTimeout(timer); controller.abort() }
  }, [base, data?.revision, groupOffset, groupSearch, filter, rationaleFilter, step, historyEvent, refresh, viewMode, groupSort])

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
          if (operation?.new_group_id || operation?.kind === 'RENAME' && groupSearch) {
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
    }
    finally { if (alive.current) setBusy(false) }
  }
  async function driveTask(task: PipelineTask, resume = false) {
    const token = ++run.current
    let current = task
    while (alive.current && token === run.current && (['PENDING', 'RUNNING'].includes(current.status) || resume && current.status === 'FAILED')) {
      current = await request<PipelineTask>(`${base}/clustering/tasks/step`, { csrf: session.csrf, body: {
        task_id: current.id, expected_chunk: current.next_chunk, action: resume ? 'RESUME' : 'ADVANCE',
      } })
      resume = false
      if (alive.current && current.status !== 'COMPLETED') setData(previous => previous ? { ...previous, task: current } : previous)
    }
    if (alive.current) {
      await load()
      if (current.status === 'COMPLETED') setNotice('전체 로그의 분류 초안을 저장했습니다. 그룹 구성을 확인하고 확정하세요.')
      if (['FAILED', 'STALE'].includes(current.status)) setError('분류 작업을 완료하지 못했습니다. 실패 범위를 확인하고 명시적으로 이어서 처리하거나 취소하세요. 일부 결과는 확정되지 않았습니다.')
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
      if (task) { setData(previous => previous ? { ...previous, task } : previous); await driveTask(task, resume) }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBusy(false) }
  }
  async function cancelTask() {
    if (!data?.task) return
    setBusy(true); setError('')
    try {
      await request(`${base}/clustering/tasks/step`, { csrf: session.csrf, body: { task_id: data.task.id, expected_chunk: data.task.next_chunk, action: 'CANCEL' } })
      await load()
    } catch (value) { fail(value) }
    finally { if (alive.current) setBusy(false) }
  }
  async function proposeAI(saveOnly = false) {
    if (!data?.ai || !saveOnly && recoverableUnknown) return
    const previous = data.ai.job
    const command = { expected_revision: saveOnly && previous ? previous.expected_revision : data.revision,
      ...(production && choice?.models?.length ? { model_id: modelId } : {}),
      ...(production && connectionId ? { connection_id: connectionId } : {}) }
    const key = `AI:${JSON.stringify(command)}`
    if (saveOnly && previous) pending.current = { key, id: previous.id }
    else if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() }
    setBusy(true); setAiSubmitting(true); setError(''); setNotice(''); resetPoll()
    try {
      const job = await request<CodexJob>(`${base}/clustering/ai`, { csrf: session.csrf,
        body: { ...command, request_id: pending.current.id } })
      pending.current = null
      await load()
      if (alive.current && job.status === 'COMPLETED') setNotice('AI 분류 초안을 저장했습니다. 그룹 구성·이름을 검토하고 확정하세요.')
    } catch (value) { fail(value) }
    finally { if (alive.current) { setBusy(false); setAiSubmitting(false) } }
  }
  function select(ids: string[], checked: boolean, kind: 'records' | 'groups') {
    if (kind === 'records') {
      setSelectedGroups(new Map())
      ids.forEach(id => checked ? selectionGroups.current.set(id, groupId) : selectionGroups.current.delete(id))
      setSelectedRecords(previous => { const next = new Set(previous); ids.forEach(id => checked ? next.add(id) : next.delete(id)); return next })
    } else {
      setSelectedRecords(new Set()); selectionGroups.current.clear()
      setSelectedGroups(previous => {
        const next = new Map(previous)
        ids.forEach(id => { const group = groups?.items.find(value => value.id === id); if (checked && group) next.set(id, group); else next.delete(id) })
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
    if (dirtyName && operation.kind !== 'RENAME') { setError('그룹 이름 변경을 저장하거나 취소한 뒤 구성을 수정하세요.'); return }
    mutate('/clustering/operations', { reason: auditReason, operation }, '그룹 구성과 변경 이력을 저장했습니다. 분류를 다시 확정하세요.', destination)
  }
  function selectionMove(id?: string, preview = ''): LogMove {
    const ids = id && !selectedRecords.has(id) ? [id] : [...selectedRecords]
    return { ids, sourceGroup: ids.every(record => (record === id && !selectedRecords.has(id) ? groupId : selectionGroups.current.get(record)) === groupId) ? groupId : '', revision: data!.revision, preview }
  }
  function moveLogs(move: LogMove, target: string) {
    if (!writable || !data || move.revision !== data.revision || !move.ids.length) return
    if (dirtyRationale) { setError('작성 중인 그룹 근거를 저장하거나 취소한 뒤 다른 그룹을 선택하세요.'); return } if (dirtyName) { setError('그룹 이름 변경을 저장하거나 취소한 뒤 로그를 이동하세요.'); return }
    if (target === move.sourceGroup) { setNotice('현재 그룹입니다. 로그 구성을 유지했습니다.'); return }
    if (target === NEW_LOG_GROUP) {
      setSplitMove(move); setNewName(''); setEditReason(reason); setEditor('split'); return
    }
    const destination = groups?.items.find(group => group.id === target) || (member?.group?.id === target ? member.group : null)
    if (!destination) return
    editGroup({ kind: 'MOVE', record_ids: move.ids, destination_id: target }, reason.trim() || `사용자가 로그 ${n(move.ids.length)}건을 “${destination.label}” 그룹으로 이동했습니다.`, target)
  }
  function closeEditor() {
    if (busy) return
    setEditor(null); setSplitMove(null); newGroup.current = null; setGroupName(member?.group?.label || ''); setNameEditing(false)
  }
  async function nextGroup() {
    if (!data) return
    setGroupNavigating(true)
    try {
      const value = await request<PageResult<GroupBrief>>(`${base}/clustering/groups?expected_revision=${data.revision}&status=UNREVIEWED&limit=100`)
      if (!value.items.length) {
        setNotice('현재 분류의 모든 그룹 판정을 확정했습니다.')
        return
      }
      const currentIdx = value.items.findIndex(group => group.id === groupId)
      const next = currentIdx >= 0 ? value.items[(currentIdx + 1) % value.items.length] : value.items[0]
      if (next.id !== groupId) setMember(null)
      setFilter('UNREVIEWED')
      setGroupOffset(0) // the filtered queue (≤100 here) fits in one 200-group page
      setGroupId(next.id)
      setNotice(value.items.length === 1 && next.id === groupId ? '현재 그룹이 마지막 미검토 대상입니다.' : '다음 미검토·보류·재검토 그룹을 선택했습니다.')
    } catch (value) { fail(value) }
    finally { if (alive.current) setGroupNavigating(false) }
  }
  // After a one-click decision, open the next group still to do in the queue's own order (wrapping),
  // falling back to the server query when the visible queue has none left.
  function advance(kind: 1 | 2) {
    const idx = queueGroups.findIndex(group => group.id === groupId)
    const todo = (group: GroupBrief) => group.id !== groupId && (kind === 1 ? group.rationale.status !== 'CONFIRMED' : !['PASS', 'FAIL'].includes(group.status))
    const target = [...queueGroups.slice(idx + 1), ...queueGroups.slice(0, Math.max(0, idx))].find(todo)
    if (!target) { void (kind === 1 ? nextExplanation() : nextGroup()); return }
    setMember(null); setNameEditing(false); setGroupId(target.id)
  }
  async function nextExplanation() {
    if (!data || dirtyRationale || dirtyName) return
    setGroupNavigating(true); setNotice('')
    try {
      const value = await request<PageResult<GroupBrief>>(`${base}/clustering/groups?expected_revision=${data.revision}&rationale_status=UNRESOLVED&limit=100`)
      if (!value.items.length) {
        setNotice('모든 그룹의 근거 검토가 완료되었습니다. 분류를 확정한 뒤 판정을 시작하세요.')
        return
      }
      const currentIdx = value.items.findIndex(group => group.id === groupId)
      const next = currentIdx >= 0 ? value.items[(currentIdx + 1) % value.items.length] : value.items[0]
      if (next.id !== groupId) setMember(null)
      setNotice(value.items.length === 1 && next.id === groupId ? '현재 그룹이 마지막 미검토 대상입니다. 분류 근거를 검토하세요.' : '다음 미검토 그룹을 선택했습니다.')
      setRationaleFilter('UNRESOLVED'); setGroupSearch('')
      setGroupOffset(0) // the filtered queue (≤100 here) fits in one 200-group page
      setGroupId(next.id)
    } catch (value) { fail(value) }
    finally { if (alive.current) setGroupNavigating(false) }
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
      if (alive.current) setNotice(action === 'cancel' ? 'AI 분류 작업 취소를 요청했습니다.' : '중단 지점부터 AI 분류를 재개했습니다.')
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
        setNotice(`미판정 그룹 ${n(result.queued_count)}건의 AI 판정을 일괄 등록했습니다.${result.skipped_count ? ` (건너뜀 ${n(result.skipped_count)}건)` : ''}${result.error_count ? ` (오류 ${n(result.error_count)}건)` : ''}`)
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
          ? `유효한 AI 판정 제안 ${n(result.adopted_count)}건을 일괄 채택·확정했습니다.${registerEvidence ? ' (AI 참고 근거 함께 등록)' : ''}`
          : '일괄 채택할 수 있는 대기 중 AI 제안(PASS/FAIL)이 없습니다.')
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
          ? `선택한 ${n(result.saved_count)}개 그룹을 ${input.conclusion}(으)로 동시 확정했습니다.${result.skipped_count ? ` (건너뜀 ${n(result.skipped_count)}건)` : ''}`
          : `확정할 수 있는 대상 그룹이 없습니다.${result.skipped_count ? ` (건너뜀 ${n(result.skipped_count)}건)` : ''}`)
      }
      return result.saved_count > 0
    } catch (value) { fail(value); return false }
    finally { if (alive.current) setBulkBusy('') }
  }
  const oaDirectConn = useMemo(() => {
    if (choice && choice.execution_site !== 'vwp' && choice.available) {
      const id = 'id' in choice ? choice.id : (choice.connection_id || connectionId || '')
      const label = 'label' in choice ? choice.label : (choice.connection_label || 'OA AI')
      return { id, model: modelId || choice.model, label }
    }
    const alt = (data?.ai?.connections || []).find(c => c.execution_site !== 'vwp' && c.available && c.enabled && c.credential_ready !== false)
    if (alt) return { id: alt.id, model: alt.model, label: alt.label }
    if (data?.ai?.enabled && data?.ai?.available && data?.ai?.execution_site !== 'vwp' && (!data?.ai?.connections || !data.ai.connections.length)) {
      return { id: '', model: modelId || data.ai.model, label: data.ai.connection_label || 'OA AI' }
    }
    return null
  }, [choice, connectionId, modelId, data?.ai])

  const carryOverCounts = useMemo(() => {
    if (!diff?.available || !diff.by_group) {
      return { exactGroups: 0, exactRecords: 0, patternGroups: 0, patternRecords: 0 }
    }
    let exactGroups = 0, exactRecords = 0, patternGroups = 0, patternRecords = 0
    for (const ginfo of Object.values(diff.by_group)) {
      if (ginfo.carry_over_eligible && ginfo.carry_over_pending !== false && ginfo.carry_over_conclusion === 'PASS') {
        patternGroups += 1
        patternRecords += ginfo.carried_over_count
        if (ginfo.carry_over_exact_only) {
          exactGroups += 1
          exactRecords += ginfo.carried_over_count
        }
      }
    }
    return { exactGroups, exactRecords, patternGroups, patternRecords }
  }, [diff])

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
          `즉시 자동 정리 완료: 로그 ${n(result.triage_stats.total_records)}건 → ${n(result.triage_stats.group_count)}개 그룹`
          + (co ? ` (이전 ECO 자동 매칭 ${n(co)}그룹 · ${n(result.triage_stats.carry_over_records)}건)` : '')
          + (result.auto_confirmed ? '. 자동 확정되어 바로 판정을 시작할 수 있습니다.' : '. 구성을 확인한 뒤 확정하세요.'),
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
          `프로파일 AI 분류 완료: 로그 ${n(m.total_records)}건 → ${n(m.group_count)}개 그룹 (AI 호출 ${n(m.ai_calls)}회 · AI 규칙 ${n(m.ai_rules)}개`
          + (m.carry_over_groups ? ` · 이전 ECO ${n(m.carry_over_groups)}그룹` : '')
          + `).${result.auto_confirmed ? ' 자동 확정되어 바로 판정을 시작할 수 있습니다.' : ' 구성을 확인한 뒤 확정하세요.'}`,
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
            ? `이전 버전(${baseName})의 동일 PASS 판정 ${n(result.carried_count)}개 그룹(${n(result.carried_records)}건)을 일괄 승계·확정했습니다.${result.skipped_count ? ` (건너뜀 ${n(result.skipped_count)}건)` : ''}`
            : `승계할 미판정 PASS 그룹이 없습니다.${result.skipped_count ? ` (이미 판정되었거나 신규/혼합 그룹 ${n(result.skipped_count)}건 건너뜀)` : ''}`,
        )
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setTriageBusy('') }
  }

  async function splitGroupByFacet(req: FacetSplitRequest) {
    if (!data || !writable || !groupId) return
    const newId = `manual-${crypto.randomUUID()}`
    const prefix = chosen?.label.split('·')[0].trim() || 'SPLIT'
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
          reason: `구성 증명서 분포(${req.kind}: ${req.label}) 일치 로그 ${n(req.count)}건을 새 그룹으로 분리`,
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
          `분포 조건 “${req.label}” 일치 로그 ${n(res.moved_count)}건을 새 그룹으로 즉시 분리했습니다.`
          + (res.auto_confirmed ? ' 다른 그룹의 기존 판정은 그대로 유지되었습니다.' : ''),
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
        const label = stage === 'CLUSTER' ? '분류 근거' : '판정 근거'
        setNotice(result.updated_count
          ? `${label} ${n(result.updated_count)}개 그룹을 AI 참고 사례로 ${enabled ? '일괄 등록' : '일괄 해제'}했습니다.`
          : `변경할 수 있는 확정 ${label} 그룹이 없습니다.`)
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBulkBusy('') }
  }
  async function moveMatchingToNewGroup(filters: RecordFilters, count: number) {
    if (!data || !writable || !groupId) return
    const desc = [filters.facetLabel, filters.code, filters.mode, filters.severity, filters.diffStatus, filters.search].filter(Boolean).join(' · ')
    const newId = `manual-${crypto.randomUUID()}`
    const label = `${filters.code || (chosen?.label.split('·')[0].trim() || 'FILTER')} · ${desc || '필터 분리'}`.slice(0, 120)
    const keepConfirmed = step === 2 && confirmed
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await request<{ moved_count: number; auto_confirmed?: boolean }>(`${base}/clustering/move-matching`, {
        csrf: session.csrf,
        body: {
          expected_revision: data.revision,
          request_id: crypto.randomUUID(),
          reason: `필터 조건(${desc || '검색'}) 일치 로그 ${n(count)}건을 새 그룹으로 일괄 분리`,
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
          `필터 일치 로그 ${n(res.moved_count)}건을 새 그룹 “${label}”(으)로 일괄 분리했습니다.`
          + (res.auto_confirmed ? ' 다른 그룹의 기존 판정은 그대로 유지되었습니다.' : ''),
        )
      }
    } catch (value) { fail(value) }
    finally { if (alive.current) setBusy(false) }
  }

  const siblingGroups = useMemo(() => {
    const list = siblingReports || []
    const byItem = new Map<string, { label: string; items: WorkspaceReport[] }>()
    for (const r of list) {
      const key = r.item_id || ''
      const meta = getSanityItemMeta(r.item_id, [r.family])
      const entry = byItem.get(key) || { label: meta.title, items: [] }
      entry.items.push(r)
      byItem.set(key, entry)
    }
    return [...byItem.values()]
  }, [siblingReports])
  const siblingIndex = useMemo(() => (siblingReports || []).findIndex(r => r.id === reportId), [siblingReports, reportId])
  const hasSiblingSwitcher = !!onSelectReport && (siblingReports?.length ?? 0) > 1
  const visibleGroups = useMemo(() => (groups?.items || []).filter(group => {
    if (!newOnlyGroups || !diff?.available) return true
    const gstat = diff.by_group[group.id]
    return !gstat || gstat.new_count > 0
  }), [groups?.items, newOnlyGroups, diff])
  // Groups never span modes or error codes, so the sidebar is a mode → code → group tree.
  // Modes of other reports of the same item are listed too and open that report.
  // Every queue walk (J/K, decide-and-next) follows the tree order.
  const reportMode = (data?.report.source?.mode || '').trim()
  const modeTree = useMemo(() => {
    const todo = (g: GroupBrief) => step === 1 ? g.rationale.status !== 'CONFIRMED' : !['PASS', 'FAIL'].includes(g.status)
    const modes = new Map<string, ModeNode>()
    const node = (mode: string) => modes.get(mode) || modes.set(mode, { mode, codes: [], severities: [], groups: 0, records: 0, todo: 0 }).get(mode)!
    if (data?.current) node(reportMode || '모드 없음')
    for (const g of visibleGroups) {
      const entry = node(groupMode(g) || reportMode || '모드 없음')
      const rule = groupCode(g) || '코드 없음'
      let bucket = entry.codes.find(c => c.rule === rule)
      if (!bucket) { bucket = { rule, key: `${entry.mode}\u0000${rule}`, severity: groupSeverity(g), items: [], totalRecords: 0, todo: 0 }; entry.codes.push(bucket) }
      if (severityRank(groupSeverity(g)) < severityRank(bucket.severity)) bucket.severity = groupSeverity(g)
      bucket.items.push(g); bucket.totalRecords += g.record_count; entry.groups++; entry.records += g.record_count
      if (todo(g)) { bucket.todo++; entry.todo++ }
    }
    for (const r of modeReports) {
      const mode = (r.source?.mode || '').trim() || '모드 없음'
      if (r.id !== reportId && !modes.has(mode)) modes.set(mode, { mode, report: r, codes: [], severities: [], groups: 0, records: r.record_count, todo: 0 })
    }
    for (const entry of modes.values()) {
      const bySeverity = new Map<string, SeverityNode>()
      for (const bucket of entry.codes) {
        const sev = bySeverity.get(bucket.severity) || bySeverity.set(bucket.severity, { severity: bucket.severity, codes: [], groups: 0, records: 0, todo: 0 }).get(bucket.severity)!
        sev.codes.push(bucket); sev.groups += bucket.items.length; sev.records += bucket.totalRecords; sev.todo += bucket.todo
      }
      entry.severities = [...bySeverity.values()].sort((x, y) => severityRank(x.severity) - severityRank(y.severity))
    }
    return [...modes.values()].sort((x, y) => x.mode.localeCompare(y.mode))
  }, [visibleGroups, step, modeReports, reportId, reportMode, data?.current])
  const queueGroups = useMemo(() => modeTree.flatMap(m => m.severities.flatMap(sev => sev.codes.flatMap(bucket => bucket.items))), [modeTree])
  // Warm the group A/J opens next once the current one is shown, so moving on doesn't wait on network/DB.
  const anatomyReady = !!anatomy.data
  useEffect(() => {
    if (!anatomyReady || !groupId || !data?.revision || viewMode !== 'detail') return
    const idx = queueGroups.findIndex(group => group.id === groupId)
    const todo = (group: GroupBrief) => group.id !== groupId && (step === 1 ? group.rationale.status !== 'CONFIRMED' : !['PASS', 'FAIL'].includes(group.status))
    const next = [...queueGroups.slice(idx + 1), ...queueGroups.slice(0, Math.max(0, idx))].find(todo) || queueGroups[idx + 1]
    if (!next) return
    prefetchGroupAnatomy(base, next.id, data.revision, historyEvent)
    prefetchGroupRecords(base, next.id, data.revision, historyEvent)
    if (step === 1) {
      prefetchGroupRationale(base, next.id, data.revision, historyEvent)
    } else if (confirmed && !historyEvent) {
      prefetchGroupReview(base, next.id, data.revision, production)
    }
  }, [anatomyReady, groupId, data?.revision, viewMode, queueGroups, step, base, historyEvent, confirmed, production])
  const selectedPath = useMemo(() => {
    for (const m of modeTree) for (const bucket of m.codes) if (bucket.items.some(g => g.id === groupId)) return { mode: m.mode, key: bucket.key, severity: bucket.severity }
    return null
  }, [modeTree, groupId])
  // Accordion: the selected group's mode and code are open; other codes stay one summary row each.
  useEffect(() => { if (selectedPath) { setOpenRules(new Set([selectedPath.key])); setActiveMode(selectedPath.mode); setOpenSeverities(prev => prev.has(selectedPath.severity) ? prev : new Set([...prev, selectedPath.severity])) } }, [selectedPath?.key, selectedPath?.mode, selectedPath?.severity])
  const activeNode = modeTree.find(m => !m.report && m.mode === activeMode) || modeTree.find(m => !m.report)

  useEffect(() => {
    if (!data?.current) return
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || editor) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable) return
      const key = e.key.toLowerCase()
      if (key === 'm') {
        e.preventDefault()
        setViewMode(prev => prev === 'detail' ? 'matrix' : 'detail')
        setGroupOffset(0)
      } else if (key === 'e' && viewMode === 'detail' && groupId) {
        e.preventDefault()
        setDock({ tab: dock.tab === 'distribution' ? 'source' : 'distribution', open: true })
      } else if ((key === 'j' || key === 'k') && viewMode === 'detail' && queueGroups.length > 0 && !dirtyRationale && !dirtyName) {
        e.preventDefault()
        const idx = queueGroups.findIndex(g => g.id === groupId)
        const nextIdx = key === 'j'
          ? (idx < 0 || idx >= queueGroups.length - 1 ? 0 : idx + 1)
          : (idx <= 0 ? queueGroups.length - 1 : idx - 1)
        const target = queueGroups[nextIdx]
        if (target && target.id !== groupId) {
          setMember(null)
          setGroupId(target.id)
          setNameEditing(false)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [data?.current, editor, viewMode, groupId, queueGroups, dirtyRationale, dirtyName, dock.open, dock.tab])

  if (!data) return <section className="ws-panel ws-workbench ws-studio-workbench"><p role={error ? 'alert' : 'status'} className="ws-loading-status">{!error && <LoaderCircle size={16} className="spin" aria-hidden="true" />}{error || '전체 입력과 현재 분류 상태를 확인하고 있습니다.'}</p><Button variant="outline" onClick={onBack}>보고서 목록</Button></section>
  const itemMeta = getSanityItemMeta(data.report.item_id, [data.report.family])
  const task = data.task
  const mergeGroups = [...selectedGroups.values()]
  const mergeRecordCount = mergeGroups.reduce((total, group) => total + group.record_count, 0)
  const mergeConflict = new Set(mergeGroups.map(group => `${groupCode(group)}\u0000${groupMode(group)}`)).size > 1
  const selectedBrief = groups?.items.find(group => group.id === groupId) ?? null
  const chosen = (member?.group && member.group.id === groupId ? member.group : null) ?? (selectedBrief ? {
    id: selectedBrief.id,
    label: selectedBrief.label,
    record_count: selectedBrief.record_count,
    check_status: selectedBrief.check_status || data.report.check_status || 'UNKNOWN',
  } : null)
  const reviewReport = { ...data.report, check_status: chosen?.check_status || 'UNKNOWN' }
  const transitionBlocked = !confirmed || dirtyName || dirtyRationale || identityChanged || !!historyEvent || busy || groupNavigating || aiRunning
  const missing = data.summary.rationale_counts.MISSING
  const stale = data.summary.rationale_counts.STALE
  const confirmedReasons = data.summary.rationale_counts.CONFIRMED
  const confirmBlocked = !writable || !data.ready || dirtyName || identityChanged || dirtyRationale || !!missing || !!stale || data.stale || reusable && !criteria.trim()
  const blockedHint = dirtyRationale || dirtyName ? '작성 중인 내용을 저장하거나 취소하세요.'
    : aiRunning && production && data.ai?.job ? aiJobMessage(data.ai.job)
    : activeTask(task) || aiRunning ? '분류 초안을 생성 중입니다.'
    : !data.ready ? '보고서 수신·파싱 완료 후 확정할 수 있습니다.'
    : missing || stale ? `${missing ? `근거가 누락된 그룹 ${n(missing)}개` : ''}${missing && stale ? ' · ' : ''}${stale ? `재검토가 필요한 그룹 ${n(stale)}개` : ''}를 먼저 검토하세요.`
    : data.stale ? '참고 분류가 변경되었습니다. 현재 구성을 재검토하세요.'
    : identityChanged ? '변경한 분류 기준으로 초안을 다시 생성하세요.'
    : reusable && !criteria.trim() ? '재사용할 분류 기준을 입력하세요.' : ''
  function openSchematic(target?: string, rule?: string) {
    const fallbackTarget = target?.trim() || groupSampleTargets[0] || ''
    setSchematicTarget(fallbackTarget)
    setSchematicRule(rule?.trim() || data?.report.rule || '')
    setSchematicOpen(true)
  }

  const rationale = groupId && <GroupRationale key={`rationale:${groupId}:${data.revision}:${historyEvent}`} base={base} groupId={groupId} report={data.report} version={data.version} revision={data.revision} eventId={historyEvent} editable={step === 1 && writable} busy={busy} selected={selectedRecords} onDirty={setDirtyRationale} onError={fail} onAccepted={() => advance(1)} strip={step === 1} onSave={body => mutate(`/groups/${groupId}/rationale`, body, '선택 그룹의 분류 근거를 저장했습니다.', groupId)} />
  const groupCitations = preservedCitationsFor(data.current?.model_metadata?.preserved_citations, groupId || undefined)
  const dockTabs: RecordDockTab[] = groupId ? [
    { id: 'distribution', tone: anatomyIsMixed(anatomy.data) ? 'warn' : undefined, label: <>분포{anatomy.data && <small>{anatomyIsMixed(anatomy.data) ? `혼합 ${n(anatomy.data.pattern_count)}종` : '단일'}</small>}</>,
      content: <GroupPatternBoard data={anatomy.data} loading={anatomy.loading} error={anatomy.error} selected={facet} onSelect={selectFacet}
        canSplit={(step === 1 || (step === 2 && confirmed)) && writable && !historyEvent} busy={busy} onSplit={splitGroupByFacet} collapsed={false} onToggleCollapsed={() => {}} embedded /> },
    { id: 'samples', label: <>대표·경계 샘플{anatomy.data && <small>{n(anatomy.data.outlier_samples.length)}</small>}</>, content: <AnatomySamples data={anatomy.data} /> },
    ...(data.report.preserved_sources?.some(file => file.content_available_to_ai) ? [{ id: 'snippets', label: '관련 SDC', content: <LazyAnatomySnippets key={`${groupId}:${data.revision}:${historyEvent}`} base={base} groupId={groupId} revision={data.revision} eventId={historyEvent} active={dock.open && dock.tab === 'snippets'} /> }] : []),
    ...(data.report.preserved_sources?.length ? [{ id: 'preserved', label: <>보존 근거 파일<small>{n(data.report.preserved_sources.length)}</small></>,
      content: <PreservedSources inline files={data.report.preserved_sources} base={production ? base : undefined} /> }] : []),
    ...(groupCitations.length ? [{ id: 'citations', label: 'AI 인용 근거',
      content: <PreservedCitations inline files={data.report.preserved_sources} citations={data.current?.model_metadata?.preserved_citations} sources={data.current?.model_metadata?.preserved_citation_sources} target={groupId} /> }] : []),
  ] : []
  // Queue summary: status counts double as one-click filters for 100–200 groups.
  const rc = data.summary.rationale_counts
  const queueChips: { value: string; label: string; count: number; tone?: string }[] = step === 1 ? [
    { value: '', label: '전체', count: data.summary.total },
    { value: 'UNRESOLVED', label: '미검토', count: Math.max(0, data.summary.total - (rc.CONFIRMED || 0)), tone: 'todo' },
    { value: 'CONFIRMED', label: '검토 완료', count: rc.CONFIRMED || 0, tone: 'ok' },
    ...(rc.STALE ? [{ value: 'STALE', label: '재검토', count: rc.STALE, tone: 'warn' }] : []),
    ...(rc.MISSING ? [{ value: 'MISSING', label: '근거 누락', count: rc.MISSING, tone: 'warn' }] : []),
  ] : [
    { value: '', label: '전체', count: data.summary.total },
    { value: 'UNREVIEWED', label: '미검토', count: data.summary.pending, tone: 'todo' },
    { value: 'PASS', label: 'PASS', count: data.summary.counts.PASS || 0, tone: 'ok' },
    { value: 'FAIL', label: 'FAIL', count: data.summary.counts.FAIL || 0, tone: 'fail' },
    ...(data.summary.counts.DEFER ? [{ value: 'DEFER', label: '보류', count: data.summary.counts.DEFER, tone: 'warn' }] : []),
    ...(data.summary.counts.STALE ? [{ value: 'STALE', label: '재검토', count: data.summary.counts.STALE, tone: 'warn' }] : []),
  ]
  // Tree level under the selected group: its patterns, like a rule → violation browser.
  const childPatterns = anatomy.data && anatomy.data.pattern_count > 1 ? anatomy.data.facets.pattern : []
  const patternChildren = viewMode === 'detail' && (anatomy.loading || childPatterns.length > 0) && <div className="ws-group-patterns" role="group" aria-label="선택 그룹의 패턴">
    {anatomy.loading ? <span className="ws-group-patterns-loading"><LoaderCircle size={11} className="spin" />패턴 분석 중</span> : childPatterns.map(pattern => {
      const active = facet?.kind === 'pattern' && facet.value === pattern.value
      const label = pattern.label || pattern.value
      const choose = () => selectFacet(active ? null : { kind: 'pattern', value: pattern.value, label })
      return <div key={pattern.value} role="button" tabIndex={0} aria-pressed={active} title={pattern.sample_object ? `${label}\n예: ${pattern.sample_object}` : label} className="ws-group-pattern"
        onClick={choose} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose() } }}>
        <span>{label}</span><b>{n(pattern.count)}</b><small>{pattern.pct}%</small>
      </div>
    })}
    {!anatomy.loading && anatomy.data && anatomy.data.pattern_count > childPatterns.length && <span className="ws-group-patterns-more">외 {n(anatomy.data.pattern_count - childPatterns.length)}종</span>}
  </div>
  const records = groupId && <Records dock={{ tabs: dockTabs, tab: dock.tab, open: true, onChange: next => setDock({ tab: next.tab, open: true }) }} facet={facet} onClearFacet={() => selectFacet(null)} key={`${groupId}:${data.revision}:${historyEvent}`} base={base} revision={data.revision} eventId={historyEvent} groupId={groupId} selectEnabled={step === 1 && writable} selected={selectedRecords} drag={step === 1 && writable ? drag : undefined} moveForRecord={selectionMove} diffAvailable={!!diff?.available} baselineReportId={diff?.baseline?.report_id} onMoveMatching={(step === 1 || (step === 2 && confirmed)) && writable && !historyEvent ? moveMatchingToNewGroup : undefined} onOpenSchematic={(t, r) => openSchematic(t, r)} onSelect={(ids, checked) => select(ids, checked, 'records')} onLoaded={value => { setMember(value); if (!nameEditing) setGroupName(value.group?.label || '') }} onError={fail} />
  return <section ref={panel} className={`ws-panel ws-workbench ws-studio-workbench${drag.drag ? ' ws-dragging-logs' : ''}`} data-step={step} aria-label="Sanity item 순차 검토">
    <div className="ws-workbench-topline">
    <header className="ws-workbench-header">
      <div className="ws-workbench-title"><Button variant="ghost" size="sm" className="ws-workbench-back" onClick={onBack}><ArrowLeft size={14} />보고서 목록</Button><div><div className="ws-workbench-heading-line"><h1>Sanity 검토</h1><Badge variant="secondary" className="ws-workbench-item-badge" title={itemMeta.title}>{itemMeta.title}</Badge>{!itemMeta.title.toLowerCase().includes(formatFamilyLabel(data.report.family).toLowerCase()) && <Badge variant="outline" className="ws-workbench-family-badge">{formatFamilyLabel(data.report.family)}</Badge>}{!hasSiblingSwitcher && <span className="ws-workbench-report-name" title={data.report.id}>{reportDisplayName(data.report)}</span>}</div><div className="ws-workbench-context-line"><span className="ws-caption" title={[context?.projectName, context?.blockName, itemMeta.domainLabel, data.version.net_ver, data.version.layout, data.version.revision, data.report.eco && `ECO ${data.report.eco}`].filter(Boolean).join(' · ')}>{[context?.projectName, context?.blockName].filter(Boolean).join(' / ')}{(context?.projectName || context?.blockName) && ' · '}{data.version.net_ver} · {data.version.layout}{data.report.eco && ` · ECO ${data.report.eco}`}</span><span className="ws-caption ws-workbench-por">PoR {context?.porLabel || '미지정'}</span><span className="ws-caption">{data.can_edit ? '검토 가능' : '조회 전용'}</span></div></div></div>
      <div className="ws-workbench-header-right">
        {hasSiblingSwitcher && onSelectReport && siblingReports && (
          <div className="ws-workbench-switcher" aria-label="Sanity 보고서 빠른 전환">
            <Button variant="ghost" size="icon-sm" aria-label="이전 보고서" disabled={busy || siblingIndex <= 0} onClick={() => siblingIndex > 0 && onSelectReport(siblingReports[siblingIndex - 1].id)}><ChevronLeft size={15} /></Button>
            <select aria-label="검토할 Sanity 보고서 전환" value={reportId} disabled={busy} onChange={e => e.target.value && onSelectReport(e.target.value)}>
              {siblingGroups.map(grp => (
                <optgroup key={grp.label} label={grp.label}>
                  {grp.items.map(r => {
                    const prog = r.group_review_summary?.confirmed ? ` (${r.group_review_summary.reviewed}/${r.group_review_summary.total})` : ''
                    return <option key={r.id} value={r.id}>[{toolResultStatus(r)}] {reportDisplayName(r)}{prog}</option>
                  })}
                </optgroup>
              ))}
            </select>
            <Button variant="ghost" size="icon-sm" aria-label="다음 보고서" disabled={busy || siblingIndex < 0 || siblingIndex >= siblingReports.length - 1} onClick={() => siblingIndex >= 0 && siblingIndex < siblingReports.length - 1 && onSelectReport(siblingReports[siblingIndex + 1].id)}><ChevronRight size={15} /></Button>
          </div>
        )}
        {data.report.source_storage === 'PARTS_V2' ? <span className="ws-muted">원본 파일은 VWP에 보관 · 추출 로그는 아래에서 조회</span> : <a className="ws-source-download" href={appUrl(`${workspaceApiBase()}${base}/source`)}><Download size={16} />원본 내려받기</a>}
      </div>
    </header>
    <div className="ws-review-progress" aria-label="현재 검토 진행 상황">
      <span>로그 <strong>{n(data.record_count)}건</strong><ArrowRight size={13} /><strong>{n(data.summary.total)}개 그룹</strong></span>
      {data.current && <span className="ws-current-progress">{step === 1 ? '근거 검토' : '판정 완료'}<progress max={Math.max(data.summary.total, 1)} value={step === 1 ? confirmedReasons : data.summary.reviewed} /><strong>{n(step === 1 ? confirmedReasons : data.summary.reviewed)} / {n(data.summary.total)}</strong></span>}
      {data.current && (
        <div className="ws-view-mode-wrap">
          <div className="ws-view-mode-toggle" role="group" aria-label="검토 보기 전환">
            <button type="button" aria-pressed={viewMode === 'detail'} onClick={() => { setViewMode('detail'); setGroupOffset(0) }}><LayoutList size={13} />상세 검토</button>
            <button type="button" aria-pressed={viewMode === 'matrix'} onClick={() => { setViewMode('matrix'); setGroupOffset(0) }}><TableProperties size={13} />일괄 매트릭스</button>
          </div>
          <span className="ws-shortcut-hint" title="키보드 단축키: J/K 그룹 이동 · E 하단 구성 증명서 열기/접기 · M 상세/매트릭스 전환">J/K 이동 · E 증명서 · M 매트릭스</span>
        </div>
      )}
      {step === 1 && data.current && !confirmed && <span className="ws-bulk-confirm-note" id={`${inputId}-confirm-hint`}>분류 확정 시 전체 {n(data.summary.total)}개 그룹의 유효한 근거 초안을 일괄 채택합니다.</span>}
      <details><summary>상세 현황</summary><div className="ws-workbench-counts"><span>원문 <strong>{n(data.raw_line_count)}행</strong></span><span>분류 개정 <strong>{data.revision}</strong></span><span>판정 PASS <strong>{n(data.summary.counts.PASS)}</strong></span><span>판정 FAIL <strong>{n(data.summary.counts.FAIL)}</strong></span><span>보류 <strong>{n(data.summary.counts.DEFER)}</strong></span><span>판정 재검토 <strong>{n(data.summary.counts.STALE)}</strong></span></div>{data.current && <div className="ws-rationale-progress" aria-label="분류 근거 검토 현황">{Object.entries(data.summary.rationale_counts).map(([status, count]) => <span key={status}>{rationaleLabels[status as keyof typeof rationaleLabels]} <strong>{n(count)}</strong></span>)}</div>}</details>
    </div>
    <div className="ws-workbench-toolbar">
      <nav className="ws-pipeline-steps" aria-label="순차 검토 단계">
        <button type="button" aria-current={step === 1 ? 'step' : undefined} onClick={() => setStep(1)}><b>{confirmed ? <Check size={16} /> : '1'}</b><span>로그 분류</span><small>{confirmed ? '확정' : '검토 중'}</small></button>
        <ArrowRight size={15} />
        <button type="button" aria-current={step === 2 ? 'step' : undefined} disabled={transitionBlocked} aria-describedby={transitionBlocked && step === 1 && !confirmed ? `${inputId}-step-hint` : undefined} onClick={beginJudgment}><b>2</b><span>그룹별 판정</span><small>{n(data.summary.reviewed)}/{n(data.summary.total)}</small></button>
      </nav>
      <div className="ws-workbench-stage-actions">
        {production && step === 1 && !data.current && data.can_edit && !historyEvent && <AiModelSelect ai={data.ai} connectionValue={connectionId} onConnectionChange={chooseConnection} value={modelId} onChange={setSelectedModel} disabled={!writable || !data.ready || aiSubmitting} label="분류 AI 모델" />}
        {data.current && data.can_edit && !historyEvent && <Button variant="outline" className="ws-icon-action" title="그룹 병합" disabled={!writable || dirtyName || dirtyRationale || data.summary.total < 2} onClick={beginMerge}><GitMerge size={15} />그룹 병합</Button>}
        {step === 1 && confirmed && <Button disabled={transitionBlocked} onClick={beginJudgment}>{data.can_edit ? '그룹 판정 계속' : '판정 보기'}<ArrowRight size={16} /></Button>}
        {step === 1 && data.current && data.can_edit && !historyEvent && !confirmed && <Button aria-describedby={`${inputId}-confirm-hint`} disabled={confirmBlocked} onClick={() => mutate('/clustering?compact=true', { action: 'CONFIRM', reason, reusable, compatible_versions: reusable && compatible, criteria: reusable ? criteria : '' }, '전체 분류를 확정했습니다. 그룹별 사용자 판정을 저장하세요.')}>분류 확정 · 판정 시작<ArrowRight size={16} /></Button>}
        {step === 1 && !data.current && data.can_edit && !historyEvent && <>
          {production ? (
            <Button disabled={!writable || !data.ready || dirtyName || dirtyRationale} onClick={() => void runQuickTriage()}>
              {triageBusy === 'quick' ? <LoaderCircle size={15} className="animate-spin" /> : <Zap size={15} />}
              {triageBusy === 'quick' ? '자동 정리 중…' : '즉시 자동 정리 · 시작'}
            </Button>
          ) : data.ai?.enabled && data.ai.supported ? <div className="ws-workbench-ai"><Button disabled={!writable || !data.ready || !choice?.available || dirtyName || dirtyRationale || recoverableUnknown} onClick={() => proposeAI()}>{aiRunning || aiSubmitting ? <LoaderCircle size={15} className="animate-spin" /> : <Layers3 size={15} />}{aiRunning || aiSubmitting ? 'AI 분류 중…' : 'AI로 그룹 만들기'}</Button><span>합성 보고서 전용</span></div> : <Button disabled={!writable || !data.ready || dirtyRationale} onClick={() => propose()}><Layers3 size={15} />그룹 초안 만들기</Button>}
        </>}
        {production && confirmed && data.can_edit && !historyEvent && <details className="ws-bulk-menu"><summary>일괄 작업</summary><div className="ws-bulk-review-bar" role="region" aria-label="일괄 검토 작업">
          {step === 2 ? <>
            <Button variant="outline" size="sm" disabled={!!bulkBusy || busy || !choice?.available} onClick={() => void runBatchReviewAI()}><Sparkles size={14} />{bulkBusy === 'ai-batch' ? '일괄 요청 중…' : '미판정 그룹 전체 AI 판정'}</Button>
            <Button variant="outline" size="sm" disabled={!!bulkBusy || busy} onClick={() => void runBulkAdopt(false)}><Check size={14} />{bulkBusy === 'bulk-adopt' ? '채택 중…' : 'AI 제안 일괄 채택'}</Button>
            <Button variant="ghost" size="sm" disabled={!!bulkBusy || busy} onClick={() => void runBulkAdopt(true)}>일괄 채택 + AI 근거 등록</Button>
            <Button variant="ghost" size="sm" disabled={!!bulkBusy || busy} onClick={() => void runBulkEvidence('REVIEW', true)}>{bulkBusy === 'evidence-REVIEW' ? '등록 중…' : '확정 판정 전체 AI 등록'}</Button>
          </> : (
            <Button variant="ghost" size="sm" disabled={!!bulkBusy || busy} onClick={() => void runBulkEvidence('CLUSTER', true)}>{bulkBusy === 'evidence-CLUSTER' ? '등록 중…' : '확정 분류 근거 전체 AI 등록'}</Button>
          )}
        </div></details>}
        {production && data.current && <Button variant="outline" size="sm" className="ws-icon-action" title="산출물 내보내기" onClick={() => setExportOpen(true)}><FileDown size={15} />산출물 내보내기</Button>}
        <Button variant={schematicOpen ? 'default' : 'outline'} size="sm" className="ws-icon-action" title="회로도(Schematic)" onClick={() => schematicOpen ? setSchematicOpen(false) : openSchematic()}><CircuitBoard size={15} />회로도(Schematic)</Button>
        <Button variant="ghost" size="icon" aria-label="최신 구성 다시 조회" disabled={busy} onClick={() => { resetPoll(); load().catch(fail) }}><RefreshCw size={15} /></Button>
      </div>
    </div>
    </div>
    {!(data.current && viewMode === 'detail') && <PreservedSources files={data.report.preserved_sources} base={production ? base : undefined} />}
    {!(data.current && viewMode === 'detail') && <PreservedCitations files={data.report.preserved_sources} citations={data.current?.model_metadata?.preserved_citations} sources={data.current?.model_metadata?.preserved_citation_sources} target={groupId || undefined} />}
    {error && <p className="ws-error" role="alert">{error}</p>}{notice && <p className="ws-notice" role="status"><Check size={14} />{notice}</p>}
    {historyEvent && <p className="ws-notice">이전 개정의 구성을 조회 중입니다. 읽기 전용입니다. <button type="button" onClick={() => { setHistoryEvent(null); setGroupId(''); setGroupOffset(0) }}>현재 구성으로 돌아가기</button></p>}
    {data.stale && !activeTask(task) && !aiRunning && <p className="ws-error">참고 분류가 변경되었습니다. 새 초안을 받거나 구성을 검토·저장한 뒤 다시 확정하세요.</p>}
    {step === 1 && blockedHint && <p className="ws-step-hint" id={`${inputId}-step-hint`}>{blockedHint}</p>}
    {step === 1 && !confirmed && !blockedHint && <span id={`${inputId}-step-hint`} className="sr-only">전체 분류를 확정한 뒤 그룹별 판정을 진행할 수 있습니다.</span>}
    {!data.can_edit && <p className="ws-step-hint">조회 전용 · 현재 분류 및 사용자 판정을 변경할 권한이 없습니다.</p>}
    {!data.current && (production && data.can_edit && !historyEvent ? (
      <section className="ws-triage-launchpad" aria-label="Sanity 검토 시작 방식 선택">
        <header className="ws-triage-launchpad-head">
          <div>
            <h2>로그 {n(data.record_count)}건 — 어떻게 검토를 시작할까요?</h2>
            <p>AI 대기 없이 0.1초 만에 자동 분류해 바로 판정하거나, 규칙별 프로파일 요약으로 빠르게 AI 분류를 받을 수 있습니다.</p>
          </div>
          <label className="ws-triage-autoconfirm">
            <input type="checkbox" checked={autoConfirmTriage} disabled={!!triageBusy || busy} onChange={e => setAutoConfirmTriage(e.target.checked)} />
            <span>분류 완료 후 자동 확정하고 바로 판정(2단계) 시작</span>
          </label>
        </header>
        <div className="ws-triage-mode-grid">
          <article className="ws-triage-mode-card is-recommended">
            <div className="ws-triage-mode-top">
              <span className="ws-triage-mode-icon"><Zap size={18} /></span>
              <Badge variant="default">추천 · 즉시 0.1초</Badge>
            </div>
            <h3>즉시 자동 정리 &amp; 검토 시작</h3>
            <p>이전 ECO 확정 그룹은 그대로 재사용하고, 신규 로그는 규칙·모드·계층·패턴으로 즉시 묶습니다. 대기 시간과 파티션 실패가 없습니다.</p>
            {diff?.available && (
              <div className="ws-triage-mode-meta">
                이전 ECO Diff 자동 반영 · 기존 유지 {n(diff.summary.carried_over)}건 / 신규 {n(diff.summary.new)}건
              </div>
            )}
            <Button
              disabled={!writable || !data.ready || dirtyName || dirtyRationale}
              onClick={() => void runQuickTriage()}
            >
              {triageBusy === 'quick' ? <LoaderCircle size={15} className="animate-spin" /> : <Zap size={15} />}
              {triageBusy === 'quick' ? '자동 정리 중…' : autoConfirmTriage ? '즉시 분류 · 바로 판정 시작' : '즉시 분류 초안 만들기'}
            </Button>
          </article>

          <article className="ws-triage-mode-card">
            <div className="ws-triage-mode-top">
              <span className="ws-triage-mode-icon"><Sparkles size={18} /></span>
              <Badge variant="secondary">고속 AI · ~15초</Badge>
            </div>
            <h3>프로파일 기반 AI 스마트 분류</h3>
            <p>복잡한 규칙만 통계·패턴 프로파일 1회 호출로 AI가 의미 그룹 규칙을 설계하고, 서버가 100% 결정적으로 배정합니다. 파티션 오류 0%.</p>
            <div className="ws-triage-mode-meta">
              {oaDirectConn
                ? `OA 직접 AI 사용 · ${oaDirectConn.label} (${oaDirectConn.model})`
                : 'OA 직접 AI 연결이 필요합니다 (VWP 전용 환경은 즉시 정리 또는 정밀 배치 사용)'}
            </div>
            <Button
              variant="outline"
              disabled={!writable || !data.ready || !oaDirectConn || dirtyName || dirtyRationale}
              onClick={() => void runProfileAI()}
            >
              {triageBusy === 'profile-ai' ? <LoaderCircle size={15} className="animate-spin" /> : <Sparkles size={15} />}
              {triageBusy === 'profile-ai' ? '프로파일 AI 분석 중…' : '프로파일 AI 분류 실행'}
            </Button>
          </article>

          <article className="ws-triage-mode-card">
            <div className="ws-triage-mode-top">
              <span className="ws-triage-mode-icon"><Cpu size={18} /></span>
              <Badge variant="outline">정밀 배치</Badge>
            </div>
            <h3>정밀 전체 배치 AI</h3>
            <p>원문 로그 전체와 보존 본문(SDC)을 분할 배치로 정밀 검토합니다. 대용량 보고서는 백그라운드에서 실행됩니다.</p>
            <div className="ws-triage-mode-meta">
              {choice?.available ? `${('label' in choice ? choice.label : choice.connection_label) || 'AI'} · ${modelId}` : !data.ai?.enabled ? 'AI 연결 설정 필요' : 'AI 연결/토큰 상태 확인 필요'}
            </div>
            <Button
              variant="outline"
              disabled={!writable || !data.ready || !choice?.available || dirtyName || dirtyRationale || recoverableUnknown}
              onClick={() => proposeAI()}
            >
              {aiRunning || aiSubmitting ? <LoaderCircle size={15} className="animate-spin" /> : <Layers3 size={15} />}
              {aiRunning || aiSubmitting ? '배치 AI 실행 중…' : '정밀 배치 AI 시작'}
            </Button>
          </article>
        </div>
      </section>
    ) : (
      <section className="ws-workbench-empty"><Layers3 size={28} /><h2>분류 초안을 생성하세요</h2><p>{production || data.ai?.enabled && data.ai.supported ? 'AI가 전체 로그와 확정 사례를 바탕으로 초기 그룹과 분류 근거를 제안합니다. 첫 보고서도 과거 사례 없이 시작할 수 있습니다.' : '참고 엔진이 원본 필드와 확정 사례를 바탕으로 그룹 초안을 생성합니다. 사내 AI는 미연결 상태입니다.'}</p></section>
    ))}
    {production && !data.ai?.enabled && !data.current && !data.can_edit && <p className="ws-notice" role="status">OA AI가 아직 설정되지 않았습니다. 운영 담당자가 모델 연결을 설정한 뒤 AI 분류를 시작할 수 있습니다.</p>}
    <WorkspaceAiNotices production={production} ai={data.ai} choice={choice} stage="분류" />
    {production && data.can_edit && data.ai?.enabled && !data.ai.supported && <p className="ws-notice" role="status">AI 분류 요청 조건을 충족하지 못했습니다. 보고서 수신·파싱과 전체 로그의 준비 상태를 확인해 주세요.</p>}
    {pollPaused && aiRunning && <p className="ws-notice" role="status">상태 자동 조회를 잠시 멈췄습니다. 서버 작업은 계속됩니다. ‘최신 구성 다시 조회’로 상태 확인을 이어가세요.</p>}
    {production && diff?.available && diff.baseline && <div className="ws-diff-bar" role="region" aria-label="버전/ECO 위반 비교">
      <div className="ws-diff-bar-left">
        <GitCompareArrows size={15} aria-hidden="true" />
        <strong>버전 Diff</strong>
        <select aria-label="비교 기준 버전 선택" value={diff.baseline.report_id} onChange={e => setBaselineReportId(e.target.value)}>
          {diff.baselines.map(b => <option key={b.report_id} value={b.report_id}>{b.is_por ? '[PoR] ' : ''}{b.net_ver || b.version_id} / {b.revision || ''} · {b.layout || ''}{b.eco ? ` · ${b.eco}` : ''} ({n(b.record_count)}건)</option>)}
        </select>
        <Badge variant="destructive">신규 {n(diff.summary.new)}건</Badge>
        <Badge variant="secondary">기존 유지 {n(diff.summary.carried_over)}건</Badge>
        <Badge variant="outline">해소 {n(diff.summary.resolved)}건</Badge>
      </div>
      <div className="ws-diff-bar-right">
        {confirmed && data.can_edit && !historyEvent && !data.summary.complete && carryOverCounts.exactGroups > 0 && (
          <Button
            variant="default"
            size="sm"
            disabled={busy || !!bulkBusy || !!triageBusy}
            onClick={() => void runCarryOver('EXACT')}
          >
            {triageBusy === 'carry-over' ? <LoaderCircle size={14} className="animate-spin" /> : <CheckCheck size={14} />}
            {triageBusy === 'carry-over' ? '승계 중…' : `이전 PASS 일괄 승계 (EXACT ${n(carryOverCounts.exactGroups)}그룹 · ${n(carryOverCounts.exactRecords)}건)`}
          </Button>
        )}
        {confirmed && data.can_edit && !historyEvent && !data.summary.complete && carryOverCounts.patternGroups > carryOverCounts.exactGroups && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !!bulkBusy || !!triageBusy}
            onClick={() => void runCarryOver('EXACT_OR_PATTERN')}
          >
            패턴 포함 승계 ({n(carryOverCounts.patternGroups)}그룹)
          </Button>
        )}
        <label className="ws-diff-toggle"><input type="checkbox" checked={newOnlyGroups} onChange={e => setNewOnlyGroups(e.target.checked)} />신규 위반 포함 그룹만 보기</label>
      </div>
    </div>}
    {data.ai?.job && data.ai.job.status !== 'COMPLETED' && <div role="status" aria-live="polite" className={['FAILED', 'STALE', 'UNKNOWN', 'SAVE_FAILED'].includes(data.ai.job.status) ? 'ws-error' : 'ws-notice'}>
      <div className="ws-inline-job-row">
        <span>{production ? `${aiExecutionLabel(data.ai.job)} · ${aiJobMessage(data.ai.job)}` : aiRunning ? 'AI가 전체 로그와 확정 사례로 분류 초안을 생성·저장하고 있습니다. 새로고침 후에도 상태를 확인할 수 있습니다.' : data.ai.job.status === 'UNKNOWN' ? 'AI 호출 결과를 확인하지 못했습니다. 자동 재호출하지 않습니다. 새 요청은 추가 사용량이 발생할 수 있습니다.' : data.ai.job.status === 'SAVE_FAILED' ? '받은 AI 결과를 저장하지 못했습니다. 모델을 다시 호출하지 않고 저장을 재시도할 수 있습니다.' : data.ai.job.status === 'STALE' ? '검토 개정이나 참고 사례가 바뀌어 AI 결과를 적용하지 않았습니다. 최신 상태를 확인하고 새 초안을 요청하세요.' : `AI 분류를 완료하지 못했습니다. 기존 구성은 유지됩니다. (${data.ai.job.error || 'AI_CALL_FAILED'})`}</span>
        <div className="ws-inline-job-actions">
          {data.ai.job.status === 'SAVE_FAILED' && data.can_edit && <Button variant="outline" size="sm" disabled={busy} onClick={() => proposeAI(true)}>받은 AI 결과 저장</Button>}
          {production && aiRunning && data.can_edit && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void controlClusterJob('cancel')}>작업 취소</Button>}
          {production && data.ai.job.resumable && ['FAILED', 'CANCELLED'].includes(data.ai.job.status) && data.can_edit && <Button variant="outline" size="sm" disabled={busy} onClick={() => void controlClusterJob('resume')}>중단 지점부터 재개</Button>}
        </div>
      </div>
      {production && aiRunning && data.ai.job.progress?.round_total ? <progress className="ws-inline-ai-progress" max={data.ai.job.progress.round_total} value={data.ai.job.progress.round_completed ?? 0} /> : null}
    </div>}
    {production && data.ai?.job && aiValidationMessage(data.ai.job) && <p className="ws-notice" role="status">{aiValidationMessage(data.ai.job)}</p>}
    {production && data.ai?.job && <UnknownBatchRecovery job={data.ai.job} disabled={!data.can_edit || busy} onAccessDenied={() => { bumpEpoch(); setData(null) }} onRefresh={() => { bumpEpoch(); void load().catch(fail) }} />}
    {!data.ready && <p className="ws-notice">원문 수신·파싱과 필수 근거가 준비되어야 분류를 확정할 수 있습니다.</p>}
    {identityChanged && <p className="ws-notice">분류 필드를 변경했습니다. 새 초안을 생성하거나 필드를 현재 분류 기준으로 되돌린 뒤 진행하세요.</p>}
    {task && activeTask(task) && <div className="ws-workbench-task" aria-label="전체 로그 분류 진행"><div><strong>{task.status === 'FAILED' ? '분류 작업 실패' : task.status === 'STALE' ? '참조 변경 · 작업 재검토' : '전체 로그 분류 진행'}</strong><span>{n(task.processed)} / {n(task.record_count)}건</span></div><progress max={Math.max(task.record_count, 1)} value={task.processed} />{task.error && <p>{task.error} · 부분 결과는 확정되지 않았습니다.</p>}{busy && ['PENDING', 'RUNNING'].includes(task.status) ? <Button variant="outline" onClick={() => { run.current++ }}>현재 작업 뒤 일시정지</Button> : !busy && data.can_edit && activeTask(task) && <div><Button variant="outline" disabled={task.status === 'STALE'} onClick={() => propose(true)}>저장한 위치에서 이어서 처리</Button><Button variant="outline" onClick={cancelTask}>분류 작업 취소</Button></div>}</div>}
    {step === 2 && data.summary.complete && <div className="ws-review-complete" role="status"><Check size={20} /><div><strong>{n(data.summary.total)}개 그룹의 판정을 완료했습니다.</strong><p>판정은 검토 이력으로 저장됩니다. AI 참고에는 등록한 근거만 사용합니다.</p></div><div className="ws-review-complete-actions">{production && <Button variant="outline" onClick={() => setExportOpen(true)}><FileDown size={15} />산출물 내보내기</Button>}<Button onClick={onBack}>보고서 목록으로<ArrowRight size={15} /></Button></div></div>}
    {schematicOpen && (
      <GcaSchematicDrawer
        base={base}
        csrf={session.csrf}
        groupId={groupId || undefined}
        groupLabel={chosen?.label || undefined}
        gcaRule={schematicRule || data.report.rule}
        initialTarget={schematicTarget || groupSampleTargets[0] || ''}
        groupTargets={groupSampleTargets}
        connectionId={connectionId || undefined}
        modelId={modelId || undefined}
        onClose={() => setSchematicOpen(false)}
      />
    )}
    {data.current && viewMode === 'matrix' && (
      <div className="ws-matrix-container">
        <div className="ws-workbench-filter ws-matrix-filter-bar"><label><span className="sr-only">그룹 검색</span><div className="ws-group-search"><Input aria-label="그룹 검색" value={groupSearch} maxLength={100} placeholder="그룹·룰·계층 검색" onChange={event => { setGroupSearch(event.target.value); setGroupOffset(0) }} />{groupSearch && <button type="button" aria-label="그룹 검색 지우기" onClick={() => { setGroupSearch(''); setGroupOffset(0) }}><X size={13} /></button>}</div></label>{step === 1 && <label><span className="sr-only">근거 상태</span><select aria-label="그룹 근거 필터" value={rationaleFilter} onChange={event => { setRationaleFilter(event.target.value); setGroupOffset(0) }}><option value="">전체 그룹</option><option value="UNRESOLVED">미검토·재검토</option>{Object.entries(rationaleLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>}{step === 2 && <label><span className="sr-only">판정 상태</span><select aria-label="그룹 판정 필터" value={filter} onChange={event => { setFilter(event.target.value); setGroupOffset(0) }}><option value="">모든 판정</option><option value="UNREVIEWED">미검토·보류·재검토</option>{['PASS', 'FAIL', 'DEFER', 'STALE'].map(key => <option key={key} value={key}>{statusLabels[key]}</option>)}</select></label>}</div>
        <GroupTriageMatrix
          groups={visibleGroups}
          step={step}
          confirmed={confirmed}
          writable={writable}
          production={production}
          busy={busy || !!bulkBusy}
          diff={diff}
          activeGroupId={groupId}
          onInspectGroup={gid => { setMember(null); setGroupId(gid); setNameEditing(false); setViewMode('detail'); setGroupOffset(0) }}
          onBulkHumanJudge={runBulkHumanJudge}
          onBulkAdoptSelected={(ids, reg) => runBulkAdopt(reg, ids)}
          onMergeSelected={mergeSelectedFromMatrix}
        />
        {groups && groups.total > groups.limit && <PaginationBar className="ws-pagination" offset={groups.offset} limit={groups.limit} total={groups.total} label="그룹" onChange={setGroupOffset} />}
      </div>
    )}
    {data.current && viewMode === 'detail' && <div className="ws-workbench-columns ws-studio-columns ws-gca-layout" role="region" aria-label={step === 1 ? '1단계 전체 로그 분류' : '2단계 확정 그룹별 판정'}>
      <section className="ws-workbench-groups ws-studio-groups" aria-label="분류 그룹 목록">
        {modeTree.length > 0 && <div className="ws-mode-tabs" role="tablist" aria-label="모드">
          {modeTree.map(m => {
            const summary = m.report?.group_review_summary
            const state = m.report
              ? (summary ? (summary.confirmed ? `${n(summary.reviewed)}/${n(summary.total)}` : `${n(summary.total)}`) : '–')
              : (m.todo ? n(m.todo) : '✓')
            return <button key={m.mode} type="button" role="tab" aria-selected={activeNode?.mode === m.mode} data-other={m.report ? true : undefined}
              disabled={!!m.report && (!onSelectReport || busy)}
              title={m.report ? `${m.mode} 모드 보고서로 전환 · 로그 ${n(m.records)}건 · ${summary ? (summary.confirmed ? `판정 ${n(summary.reviewed)}/${n(summary.total)}` : `${n(summary.total)}그룹 분류 중`) : '분류 전'}` : `${m.mode} · ${n(m.groups)}그룹 · 로그 ${n(m.records)}건 · 남음 ${n(m.todo)}`}
              onClick={() => {
                if (m.report) { if (dirtyRationale || dirtyName) { setError('작성 중인 내용을 저장하거나 취소한 뒤 다른 모드로 이동하세요.'); return } onSelectReport?.(m.report.id); return }
                setActiveMode(m.mode)
              }}><strong>{m.mode}</strong><i data-done={(m.report ? summary?.confirmed && summary.reviewed >= summary.total : m.todo === 0) || undefined}>{state}</i></button>
          })}
        </div>}
        {step === 1 && mergeMode && !historyEvent && <div className="ws-merge-selection" aria-label="그룹 병합 선택">
          <p>같은 에러 코드·모드의 그룹을 2개 이상 선택하세요. 검색·페이지를 바꿔도 선택이 유지됩니다.</p>
          <strong role="status">{n(selectedGroups.size)}개 그룹 · 로그 {n(mergeRecordCount)}건 선택</strong>
          {!!selectedGroups.size && <ul aria-label="병합할 그룹">{mergeGroups.map(group => <li key={group.id}><span>{group.label}<small>로그 {n(group.record_count)}건</small></span><Button variant="ghost" size="icon" aria-label={`${group.label} 병합 선택 해제`} disabled={!writable} onClick={() => select([group.id], false, 'groups')}><X size={13} /></Button></li>)}</ul>}
          {mergeConflict && <p role="alert" className="ws-error">에러 코드나 모드가 다른 그룹은 병합할 수 없습니다.</p>}
          <Button className="ws-group-merge" variant="outline" disabled={!writable || dirtyName || dirtyRationale || selectedGroups.size < 2 || mergeConflict} onClick={openMergeEditor}>선택한 {selectedGroups.size}개 그룹 병합</Button>
        </div>}
        <div className="ws-tree-toolbar">
          <label><span className="sr-only">그룹 검색</span><div className="ws-group-search"><Input aria-label="그룹 검색" disabled={dirtyRationale || dirtyName} value={groupSearch} maxLength={100} placeholder="그룹 검색" onChange={event => { setGroupSearch(event.target.value); setGroupOffset(0) }} />{groupSearch && <button type="button" aria-label="그룹 검색 지우기" disabled={dirtyRationale || dirtyName} onClick={() => { setGroupSearch(''); setGroupOffset(0) }}><X size={13} /></button>}</div></label>
          <select aria-label={step === 1 ? '근거 상태별 그룹' : '판정 상태별 그룹'} disabled={dirtyRationale || dirtyName} value={step === 1 ? rationaleFilter : filter}
            onChange={event => { const value = event.target.value; if (step === 1) { setRationaleFilter(value); setGroupOffset(0); setGroupId('') } else { setFilter(value); setGroupOffset(0) } }}>
            {queueChips.map(chip => <option key={chip.value || 'all'} value={chip.value} disabled={!chip.count && !!chip.value}>{chip.label} {n(chip.count)}</option>)}
          </select>
          {step === 1 && data.can_edit && !historyEvent && <Button variant="ghost" size="sm" aria-expanded={mergeMode} disabled={!writable || dirtyName || dirtyRationale || data.summary.total < 2} onClick={() => { if (mergeMode) { setMergeMode(false); setSelectedGroups(new Map()) } else beginMerge() }}>{mergeMode ? '취소' : '병합'}</Button>}
        </div>
        <div className="ws-tree-columns" aria-hidden="true"><span>대상</span><button type="button" tabIndex={-1} aria-pressed={groupSort === 'COUNT'} title="로그 많은 순 정렬" onClick={() => { if (dirtyRationale || dirtyName) return; setGroupSort(groupSort === 'COUNT' ? '' : 'COUNT'); setGroupOffset(0) }}>로그{groupSort === 'COUNT' ? ' ↓' : ''}</button><span>{step === 1 ? '근거' : '판정'}</span></div>
        <div className="ws-workbench-group-list">
          {activeNode?.severities.map(sev => {
            const sevOpen = openSeverities.has(sev.severity)
            return <div key={`sev:${sev.severity}`} className="ws-sev-section" data-severity={sev.severity || 'NONE'} role="group" aria-label={`${SEVERITY_LABEL[sev.severity] || '심각도 미표기'} 코드`}>
              <button type="button" className="ws-sev-head" aria-expanded={sevOpen} title={`${SEVERITY_LABEL[sev.severity] || '심각도 미표기'} · 코드 ${sev.codes.length} · 그룹 ${n(sev.groups)} · 로그 ${n(sev.records)}건 · 남음 ${n(sev.todo)}`}
                onClick={() => setOpenSeverities(prev => { const next = new Set(prev); if (next.has(sev.severity)) next.delete(sev.severity); else next.add(sev.severity); return next })}>
                {sevOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<b aria-hidden="true" />
                <strong>{SEVERITY_LABEL[sev.severity] || '미표기'}<small>{n(sev.groups)}</small></strong>
                <span>{n(sev.records)}</span>
                <i data-done={sev.todo === 0 || undefined}>{sev.todo ? n(sev.todo) : '✓'}</i>
              </button>
              {sevOpen && sev.codes.map(bucket => {
            const titles = trimCommonPrefix(bucket.items.map(g => g.target_pattern || ''))
            const collapsed = !openRules.has(bucket.key)
            return <div key={`code:${bucket.key}`} className="ws-rule-tree-bucket" role="group" aria-label={`${bucket.rule} 그룹`}>
              <button type="button" className="ws-rule-tree-head" aria-expanded={!collapsed} title={`${bucket.rule} · ${bucket.items.length}그룹 · 로그 ${n(bucket.totalRecords)}건`} onClick={() => setOpenRules(prev => { const next = new Set(prev); if (next.has(bucket.key)) next.delete(bucket.key); else next.add(bucket.key); return next })}>
                {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <strong>{bucket.rule}<small>{n(bucket.items.length)}</small></strong>
                <span>{n(bucket.totalRecords)}</span>
                <i data-done={bucket.todo === 0 || undefined} title={bucket.todo ? `남은 그룹 ${n(bucket.todo)}` : '모두 완료'}>{bucket.todo ? n(bucket.todo) : '✓'}</i>
              </button>
              {!collapsed && bucket.items.map(group => {
                const index = visibleGroups.indexOf(group)
                const ordinal = (group as GroupBrief & { ordinal?: number }).ordinal ?? (!groupSearch && !rationaleFilter && !filter ? groupOffset + index + 1 : null)
                const gdiff = diff?.available ? diff.by_group[group.id] : undefined
                return <div key={group.id} data-log-drop={step === 1 && writable && !dirtyRationale ? group.id : undefined} data-diff={gdiff && gdiff.status !== 'CARRIED_OVER' ? gdiff.status : undefined} className={[group.id === groupId ? 'ws-workbench-selected' : '', drag.drag?.target === group.id ? 'ws-log-drop-active' : ''].join(' ')}>
                  {step === 1 && mergeMode && data.can_edit && !historyEvent && <Checkbox aria-label={`${group.label} 그룹 전체 선택`} checked={selectedGroups.has(group.id)} disabled={!writable || dirtyName || dirtyRationale} onCheckedChange={checked => select([group.id], checked === true, 'groups')} />}
                  <button type="button" data-log-drop={step === 1 && writable && !dirtyRationale ? group.id : undefined} data-drop-label={group.label} title={[group.label, ...(group.target_patterns || []).map(t => `${t.pattern} · ${n(t.count)}건`), group.target_variants && (group.target_patterns?.length || 0) <= group.target_variants ? `외 ${n(group.target_variants + 1 - (group.target_patterns?.length || 0))}종` : ''].filter(Boolean).join('\n')} aria-pressed={group.id === groupId} aria-describedby={drag.drag ? drag.helpId : undefined} onClick={() => { if (dirtyRationale) { setError('작성 중인 그룹 근거를 저장하거나 취소한 뒤 다른 그룹을 선택하세요.'); return } if (dirtyName) { setError('그룹 이름 변경을 저장하거나 취소한 뒤 다른 그룹을 선택하세요.'); return } if (group.id !== groupId) setMember(null); setGroupId(group.id); setNameEditing(false) }}><span className="ws-group-ordinal" aria-hidden="true">{ordinal === null ? '·' : String(ordinal).padStart(2, '0')}</span><div><strong className="ws-group-pattern-title"><bdi>{titles[bucket.items.indexOf(group)] || shortLabel(group.label, bucket.rule)}</bdi></strong>{!!group.target_variants && <em className="ws-group-variants" aria-label={`다른 경로 ${group.target_variants}종 포함`}>+{n(group.target_variants)}</em>}<span className={`ws-group-rationale ws-rationale-${group.rationale.status.toLowerCase()}`}><b>{n(group.record_count)}</b><i data-state={step === 1 ? group.rationale.status : group.status} data-ai={step === 2 && group.status === 'PENDING' && group.proposal && !group.proposal.stale ? group.proposal.conclusion : undefined} title={step === 1 ? rationaleLabels[group.rationale.status] : `${statusLabels[group.status]}${group.status === 'PENDING' && group.proposal && !group.proposal.stale ? ` · AI 제안 ${statusLabels[group.proposal.conclusion] || group.proposal.conclusion}` : ''}`}>{step === 1 ? rationaleLabels[group.rationale.status] : statusLabels[group.status]}</i>{gdiff && <> · <em className={`ws-gdiff-${gdiff.status.toLowerCase()}`}>{gdiff.status === 'NEW' ? '신규' : gdiff.status === 'MIXED' ? `신규 ${n(gdiff.new_count)}` : gdiff.prior_sample?.conclusion ? `기존 ${gdiff.prior_sample.conclusion}` : '기존'}</em></>}</span></div></button>
                  {group.id === groupId && patternChildren}
                </div>
              })}
            </div>
          })}
            </div>
          })}
        </div>
        {groups && !groups.total && <p className="ws-muted">검색 결과가 없습니다.</p>}
        {step === 1 && data.can_edit && !historyEvent && (selectedRecords.size > 0 || !!drag.drag) && <button type="button" className={`ws-log-new-group${drag.drag?.target === NEW_LOG_GROUP ? ' ws-log-drop-active' : ''}`} data-log-drop={writable ? NEW_LOG_GROUP : undefined} data-drop-label="새 그룹" disabled={!writable || dirtyRationale} onClick={() => { if (!selectedRecords.size) { setNotice('새 그룹으로 옮길 로그를 먼저 선택하거나 이곳으로 끌어다 놓으세요.'); return } moveLogs(selectionMove(), NEW_LOG_GROUP) }}><Plus size={15} />새 그룹으로 분리</button>}
        {groups && groups.total > groups.limit && <PaginationBar className="ws-pagination" offset={groups.offset} limit={groups.limit} total={groups.total} label="그룹" onChange={offset => { if (dirtyRationale || dirtyName) { setError('작성 중인 내용을 저장하거나 취소한 뒤 그룹 페이지를 변경하세요.'); return } setGroupOffset(offset) }} />}
      </section>
      <section className="ws-workbench-detail ws-studio-evidence" aria-label="선택 그룹 상세">
        {groupId ? <>
          <header className="ws-selected-group-header"><div><h2>{chosen?.label || '선택 그룹 조회 중…'}</h2><span>{chosen ? `로그 ${n(chosen.record_count)}건` : '로그 조회 중'}{chosen && <> · 도구 판정 <Badge variant="outline" className={`ws-status ws-status-${chosen.check_status.toLowerCase()}`}>{labels[toolResultStatus({ ...data.report, check_status: chosen.check_status })]}</Badge></>}</span></div><div className="ws-selected-group-actions">{production && groupId && !historyEvent && <EvidenceSharing key={`evidence:${groupId}:${data.revision}`} base={`${base}/groups/${groupId}`} stage="CLUSTER" initialChoice={selectedBrief?.evidence_choice} onUpdated={nextChoice => setGroups(prev => prev ? { ...prev, items: prev.items.map(g => g.id === groupId ? { ...g, evidence_choice: nextChoice } : g) } : prev)} disabled={busy || dirtyName || dirtyRationale || aiRunning} onError={fail} />}<Button variant={schematicOpen ? 'default' : 'outline'} size="sm" onClick={() => openSchematic()}><CircuitBoard size={14} />회로도 보기</Button>{step === 1 && data.can_edit && chosen && !historyEvent && <Button variant="ghost" size="sm" disabled={!writable || dirtyRationale} onClick={() => { setEditReason(reason); setEditor('rename') }}><Pencil size={14} />이름 변경</Button>}</div></header>
          {(() => { const brief = groups?.items.find(group => group.id === groupId); const line = brief?.rationale.summary || brief?.rationale.reason; return step === 2 && line ? <p className="ws-group-headline" title={line}><b>분류 근거</b>{line}</p> : null })()}
          {step === 1 && selectedRecords.size > 0 && <div className="ws-workbench-edit"><span>로그 {n(selectedRecords.size)}건 선택 · 페이지 간 선택 유지</span><div><Button variant="outline" size="sm" disabled={!writable || dirtyRationale} onClick={() => moveLogs(selectionMove(), groupId)}>선택 로그를 이 그룹으로 이동</Button><Button variant="outline" size="sm" disabled={!writable || dirtyRationale} onClick={() => moveLogs(selectionMove(), NEW_LOG_GROUP)}>새 그룹</Button><Button variant="ghost" size="icon" aria-label="로그 선택 해제" disabled={busy} onClick={() => { setSelectedRecords(new Set()); selectionGroups.current.clear() }}><X size={14} /></Button></div></div>}
          <div className="ws-decide-slot">{step === 1 ? rationale : confirmed && (groupNavigating || !chosen ? <p role="status" className="ws-loading-status"><LoaderCircle size={16} className="spin" aria-hidden="true" />선택 그룹을 조회 중입니다.</p> : <><WorkspaceReview key={`${groupId}:${data.revision}`} compact strip report={reviewReport} version={data.version} session={session} group={{ id: groupId, cluster_revision: data.revision }} baselineReportId={diff?.baseline?.report_id || baselineReportId || undefined} onExpired={onExpired} onSaved={savedEvent => { setGroups(prev => prev ? { ...prev, items: prev.items.map(g => g.id === groupId ? { ...g, status: savedEvent.conclusion, revision: savedEvent.revision } : g) } : prev); load().catch(fail) }} onAdvance={() => advance(2)} /></>)}</div>
          {records}
        </> : <p className="ws-muted">왼쪽에서 검토할 그룹을 선택하세요.</p>}
      </section>
    </div>}

    <WorkbenchSupportDrawer
      base={base}
      inputId={inputId}
      data={data}
      session={session}
      production={production}
      step={step}
      historyEvent={historyEvent}
      writable={writable}
      confirmed={confirmed}
      busy={busy}
      aiRunning={aiRunning}
      recoverableUnknown={recoverableUnknown}
      dirtyName={dirtyName}
      dirtyRationale={dirtyRationale}
      connectionId={connectionId}
      choice={choice}
      modelId={modelId}
      reason={reason}
      reusable={reusable}
      compatible={compatible}
      criteria={criteria}
      fields={fields}
      refresh={refresh}
      onConnectionChange={chooseConnection}
      onModelChange={setSelectedModel}
      onReasonChange={setReason}
      onReusableChange={checked => { setReusable(checked); if (!checked) setCompatible(false) }}
      onCompatibleChange={setCompatible}
      onCriteriaChange={setCriteria}
      onFieldsChange={setFields}
      onWithdraw={() => mutate('/clustering?compact=true', { action: 'WITHDRAW', reason }, '분류 확정을 해제했습니다. 이전 판정은 이력으로 보존됩니다.')}
      onProposeAI={() => proposeAI()}
      onProposeEngine={() => propose()}
      onSelectHistoryEvent={eventId => { setHistoryEvent(eventId); setGroupId(''); setGroupOffset(0); setStep(1) }}
      onReload={() => load().catch(fail)}
      onExpired={onExpired}
      onError={fail}
    />
    <p id={drag.helpId} className="sr-only">손잡이에서 Space 또는 Enter로 로그를 집고, 방향키로 그룹을 선택한 다음 Enter로 이동합니다. Escape로 취소합니다.</p><p role="status" aria-live="polite" className="sr-only">{drag.announcement}</p>
    {drag.drag && <div className={`ws-log-drag-preview${drag.drag.keyboard ? ' ws-log-keyboard-preview' : ''}`} style={drag.drag.keyboard ? undefined : { left: Math.max(8, Math.min(drag.drag.x+14, window.innerWidth-238)), top: Math.max(8, Math.min(drag.drag.y+14, window.innerHeight-80)) }} aria-hidden="true"><GripVertical size={17} /><div><strong>{n(drag.drag.ids.length)}건 이동</strong><span>{drag.drag.keyboard ? '↑ ↓ 그룹 선택 · Enter 이동 · Esc 취소' : drag.drag.target === NEW_LOG_GROUP ? '놓아서 새 그룹 만들기' : drag.drag.target && drag.drag.target !== drag.drag.sourceGroup ? '놓아서 이 그룹으로 이동' : '왼쪽 그룹에 놓으세요'}</span></div></div>}
    <WorkbenchGroupDialog
      editor={editor}
      busy={busy}
      writable={writable}
      error={error}
      revision={data.revision}
      groupId={groupId}
      groupName={groupName}
      dirtyName={dirtyName}
      newName={newName}
      editReason={editReason}
      splitMove={splitMove}
      selectedGroups={selectedGroups}
      mergeGroups={mergeGroups}
      mergeRecordCount={mergeRecordCount}
      mergeConflict={mergeConflict}
      mergeDestination={mergeDestination}
      onMergeDestinationChange={setMergeDestination}
      onGroupNameChange={value => { setNameEditing(true); setGroupName(value) }}
      onNewNameChange={setNewName}
      onEditReasonChange={setEditReason}
      onClose={closeEditor}
      onConfirm={() => {
        if (editor === 'rename') editGroup({ kind: 'RENAME', destination_id: groupId, label: groupName }, editReason.trim() || `사용자가 그룹 이름을 “${groupName}”(으)로 변경했습니다.`, groupId)
        else if (editor === 'merge') editGroup({ kind: 'MERGE', group_ids: [...selectedGroups.keys()], destination_id: mergeDestination }, editReason.trim() || `사용자가 ${n(selectedGroups.size)}개 그룹의 로그 ${n(mergeRecordCount)}건을 “${selectedGroups.get(mergeDestination)?.label}” 그룹으로 병합했습니다.`, mergeDestination)
        else if (splitMove && splitMove.revision === data.revision) {
          const id = (newGroup.current ||= `manual-${crypto.randomUUID()}`)
          editGroup({ kind: 'MOVE', record_ids: splitMove.ids, new_group_id: id, label: newName }, editReason.trim() || `사용자가 로그 ${n(splitMove.ids.length)}건을 새 그룹 “${newName}”(으)로 분리했습니다.`, id)
        }
      }}
    />
    {exportOpen && (
      <TriageExportDialog
        base={base}
        baselineReportId={diff?.baseline?.report_id || baselineReportId || undefined}
        onClose={() => setExportOpen(false)}
      />
    )}
  </section>
}
