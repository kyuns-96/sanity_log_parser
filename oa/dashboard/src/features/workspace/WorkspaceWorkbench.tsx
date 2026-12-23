import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowRight, Check, CircuitBoard, FileDown, GripVertical, LoaderCircle, Pencil, X } from 'lucide-react'
import { formatKoNumber as n } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { PaginationBar } from '@/components/ui/pagination-bar'
import Records, { type RecordDockTab, type RecordFilters } from './Records'
import { WorkbenchGroupDialog } from './WorkbenchGroupDialog'
import { WorkbenchSupportDrawer } from './WorkbenchSupportDrawer'
import { WorkspaceAiNotices } from './WorkspaceAiNotices'
import WorkspaceReview from './WorkspaceReview'
import { useWorkspaceAiController } from './useWorkspaceAiController'
import UnknownBatchRecovery from '@/features/ai/UnknownBatchRecovery'
import GroupRationale, { rationaleLabels } from './GroupRationale'
import EvidenceSharing from './EvidenceSharing'
import PreservedSources, { PreservedCitations, preservedCitationsFor } from './PreservedSources'
import { NEW_LOG_GROUP, useLogDrag } from './useLogDrag'
import type { LogMove } from './useLogDrag'
import { aiExecutionLabel, aiJobMessage, aiValidationMessage, handleWorkspaceFailure, toolResultStatus, WorkspaceError, workspaceLabels as labels, workspaceRequest as request } from './workspaceApi'
import type { BatchGroupAIResult, BulkAdoptResult, BulkEvidenceResult, BulkSaveResult, CarryOverResult, CodexJob, GroupBrief, GroupDetailBundle, GroupRecords, PageResult, PipelineTask, ProfileAIClusterResult, QuickTriageResult, ReportDiff, WorkbenchBootstrap, WorkbenchView, WorkspaceReport, WorkspaceReports, WorkspaceSession } from './workspaceApi'
import { extractRecordTarget, getSanityItemMeta } from './sanityItemRegistry'
import { AnatomySamples, GroupPatternBoard, LazyAnatomySnippets, anatomyIsMixed, type FacetSelection, type FacetSplitRequest } from './GroupPatternBoard'
import {
  getCachedGroupAnatomy,
  getCachedGroupDetail,
  getCachedLocalPackResult,
  getLocalGroupSampleTargets,
  invalidateGroupReviewCache,
  invalidateLocalPackCache,
  loadGroupDetail,
  loadLocalPack,
  prefetchGroupDetail,
  seedGroupDetail,
  type LocalPackLoadResult,
} from './workbenchCache'
import { GroupTriageMatrix, type BulkHumanJudgmentInput } from './GroupTriageMatrix'
import { GcaSchematicDrawer } from './schematic/GcaSchematicDrawer'
import { TriageExportDialog } from './TriageExportDialog'
import { WorkbenchHeader } from './WorkbenchHeader'
import { WorkbenchDiffBar, WorkbenchTriageLaunchpad } from './WorkbenchTriageLaunchpad'
import {
  groupCode,
  groupMode,
  groupSeverity,
  severityRank,
  statusLabels,
  WorkbenchGroupTree,
  type ModeNode,
  type SeverityNode,
} from './WorkbenchGroupTree'
import './workspace-addons.css'

const activeTask = (task: PipelineTask | null) => !!task && ['PENDING', 'RUNNING', 'FAILED', 'STALE'].includes(task.status)
const DOCK_STORAGE_KEY = 'ws-log-dock-open'
function readDockOpen() { try { return localStorage.getItem(DOCK_STORAGE_KEY) !== '0' } catch { return true } }

export default function WorkspaceWorkbench({ reportId, blockId, versionId, session, context, siblingReports, onSelectReport, onBack, onExpired, onChanged }: {
  reportId: string; blockId: string; versionId: string; session: WorkspaceSession; context?: { projectName?: string; blockName?: string; porLabel?: string }; siblingReports?: WorkspaceReport[]; onSelectReport?: (reportId: string) => void; onBack: () => void; onExpired: () => void; onChanged: (value: WorkbenchView) => void
}) {
  const base = `/blocks/${blockId}/versions/${versionId}/reports/${reportId}`
  const circuitBase = `/blocks/${blockId}/versions/${versionId}`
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
  const refreshRef = useRef(0)
  refreshRef.current = refresh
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
  const [dock, setDockState] = useState(() => ({ tab: 'source', open: readDockOpen() }))
  const setDock = (next: { tab: string; open: boolean }) => {
    setDockState(next)
    try { localStorage.setItem(DOCK_STORAGE_KEY, next.open ? '1' : '0') } catch { /* storage can be disabled */ }
  }
  const [facetState, setFacetState] = useState<{ scope: string; value: FacetSelection | null }>({ scope: '', value: null })
  const [groupSort, setGroupSort] = useState<'' | 'COUNT'>('')
  const [openRules, setOpenRules] = useState<Set<string>>(new Set())
  const [activeMode, setActiveMode] = useState('')
  const [openSeverities, setOpenSeverities] = useState<Set<string>>(new Set())
  const [modeReports, setModeReports] = useState<WorkspaceReport[]>([])
  const [schematicOpen, setSchematicOpen] = useState(false)
  const [schematicTarget, setSchematicTarget] = useState('')
  const [schematicRule, setSchematicRule] = useState('')
  // Local-first report pack (records <= 50k + all-groups anatomy/rationale/review + diff) => 0 DB hits on click.
  const [localPackState, setLocalPackState] = useState<{
    key: string
    status: 'idle' | 'loading' | 'done' | 'failed'
    result: LocalPackLoadResult | null
  }>({ key: '', status: 'idle', result: null })
  const [localPackEpoch, setLocalPackEpoch] = useState(0)
  // Single composite GroupDetail bundle (anatomy + optional records + rationale/review) per active group.
  const [groupDetailState, setGroupDetailState] = useState<{ key: string; data: GroupDetailBundle | null; error: string }>({ key: '', data: null, error: '' })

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
  // Full unfiltered group list when total <= 200 (from bootstrap), enabling 0-DB group filter/sort/search.
  const allGroupsRef = useRef<{ revision: number; items: GroupBrief[]; total: number } | null>(null)
  const prevGroupSearchRef = useRef('')

  const fail = (err: unknown) => handleWorkspaceFailure(err, {
    alive: alive.current,
    onExpired,
    setError,
    conflictMessage: '분류 개정이 변경되었습니다. 최신 구성을 다시 조회하고 수정 내용을 확인하세요.',
    fallbackMessage: '작업을 완료하지 못했습니다.',
  })

  function applyBootstrap(boot: WorkbenchBootstrap) {
    const value = boot.workbench
    const revChanged = lastRevision.current !== value.revision
    const nextRefresh = revChanged ? refreshRef.current + 1 : refreshRef.current
    let chosenGid = groupId
    if (revChanged) {
      setSelectedGroups(new Map()); setMergeMode(false); setMergeDestination(''); setSelectedRecords(new Set()); selectionGroups.current.clear(); setMember(null); setNameEditing(false)
      setEditor(null); setSplitMove(null)
      setReason(''); setFields(value.current?.identity_fields || ['object', 'check_point', 'mode'])
      setCriteria(value.current?.criteria || ''); setReusable(value.current?.reusable || false)
      setCompatible(value.current?.compatible_versions || false)
      if (initialGroupParam.current && lastRevision.current === -1) {
        chosenGid = initialGroupParam.current
        setGroupId(chosenGid)
        if (value.summary.confirmed && !activeTask(value.task)) setStep(2)
        initialGroupParam.current = ''
      } else {
        chosenGid = boot.initial_group_id || ''
        setGroupId(chosenGid); setGroupOffset(0)
      }
      lastRevision.current = value.revision
    } else if (!groupId && boot.initial_group_id) {
      chosenGid = boot.initial_group_id
      setGroupId(chosenGid)
    }

    if (boot.groups) {
      const defaultParams = new URLSearchParams({
        expected_revision: String(value.revision),
        offset: '0',
        limit: '200',
        search: '',
        status: '',
        rationale_status: '',
      })
      groupsLoadedRef.current = { key: `${base}|${defaultParams.toString()}|${nextRefresh}`, at: Date.now() }
      allGroupsRef.current = boot.groups.total <= boot.groups.items.length
        ? { revision: value.revision, items: boot.groups.items, total: boot.groups.total }
        : null
      setGroups(boot.groups)
    } else if (revChanged) {
      allGroupsRef.current = null
      setGroups(null)
    }

    if (value.report.item_id) {
      const ik = `${value.report.item_id}\u0000${value.report.eco || ''}`
      modeReportsLoadedRef.current = { key: `${blockId}|${versionId}|${ik}`, at: Date.now() }
      setModeReports(boot.mode_reports || [])
    } else {
      setModeReports([])
    }

    if (boot.initial_group_detail) {
      seedGroupDetail(base, boot.initial_group_detail, null, true)
      const detailStep: 1 | 2 = boot.initial_group_detail.review ? 2 : 1
      const dKey = `${base}|${boot.initial_group_detail.group_id}|${value.revision}||s${detailStep}`
      setGroupDetailState({ key: dKey, data: boot.initial_group_detail, error: '' })
      if (boot.initial_group_detail.records && boot.initial_group_detail.group_id === chosenGid) {
        setMember(boot.initial_group_detail.records)
        setGroupName(boot.initial_group_detail.records.group?.label || '')
      }
    }

    setData(value); onChanged(value)
    if (revChanged) setRefresh(nextRefresh)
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
    invalidateLocalPackCache(base)
    const params = new URLSearchParams()
    const targetGid = initialGroupParam.current || groupId
    if (targetGid) params.set('initial_group_id', targetGid)
    if (step === 2) params.set('step', '2')
    const qs = params.toString()
    const boot = await request<WorkbenchBootstrap>(`${base}/workbench/bootstrap${qs ? `?${qs}` : ''}`, { signal })
    if (alive.current && !signal?.aborted && epoch === aiFetchEpoch.current) {
      workbenchLoadedRef.current = { base, at: Date.now() }
      setLocalPackEpoch(v => v + 1)
      applyBootstrap(boot)
    }
    return boot.workbench
  }

  const confirmed = !!data?.summary.confirmed && !activeTask(data.task) && !aiRunning
  const dirtyName = !!member?.group && groupName !== member.group.label
  const identityChanged = !!data?.current && JSON.stringify([...fields].sort()) !== JSON.stringify([...data.current.identity_fields].sort())
  const writable = !!data?.can_edit && !busy && !triageBusy && !groupNavigating && !historyEvent && !activeTask(data.task) && !aiRunning
  const drag = useLogDrag({ scope: panel, enabled: writable && step === 1 && !editor && !dirtyRationale, revision: data?.revision ?? -1, onDrop: moveLogs })

  // Local-first snapshot (records <= 50k + all-groups anatomy/rationale/review + diff in 1 single call).
  // Key strictly on explicit `baselineReportId` (never `diff?.baseline?.report_id`) so diff arrival never aborts & refires.
  const localPackEnabled = !!data?.current
  const localPackKey = localPackEnabled ? `${base}|${data!.revision}|${historyEvent || ''}|${baselineReportId}|${localPackEpoch}` : ''
  const cachedPackResult = localPackEnabled ? getCachedLocalPackResult(base, data!.revision, historyEvent, baselineReportId || null) : null
  const activePackResult = cachedPackResult ?? (localPackState.key === localPackKey ? localPackState.result : null)
  const localPack = activePackResult?.pack ?? null
  const groupsBundled = Boolean(activePackResult?.groupsBundled)
  const localPackFailed = Boolean(localPackEnabled && !cachedPackResult && localPackState.key === localPackKey && localPackState.status === 'failed')
  const localPackLoading = Boolean(localPackEnabled && !cachedPackResult && !localPackFailed && (localPackState.key !== localPackKey || localPackState.status !== 'done'))

  useEffect(() => {
    if (!localPackEnabled || !data) return
    const cached = getCachedLocalPackResult(base, data.revision, historyEvent, baselineReportId || null)
    if (cached) {
      if (cached.diff !== undefined) {
        const dKey = `${base}|${baselineReportId}|${data.revision}`
        diffLoadedRef.current = { key: dKey, at: Date.now() }
        setDiff(cached.diff ?? null)
      }
      setLocalPackState({ key: localPackKey, status: 'done', result: cached })
      return
    }
    const controller = new AbortController()
    setLocalPackState({ key: localPackKey, status: 'loading', result: null })
    loadLocalPack(base, data.revision, {
      eventId: historyEvent,
      baselineReportId: baselineReportId || null,
      includeDiff: production,
      includeGroups: true,
      signal: controller.signal,
    }).then(result => {
      if (controller.signal.aborted) return
      if (result.diff !== undefined) {
        const dKey = `${base}|${baselineReportId}|${data.revision}`
        diffLoadedRef.current = { key: dKey, at: Date.now() }
        setDiff(result.diff ?? null)
      }
      setLocalPackState({ key: localPackKey, status: 'done', result })
    }).catch(() => {
      if (!controller.signal.aborted) {
        setLocalPackState({ key: localPackKey, status: 'failed', result: null })
      }
    })
    return () => controller.abort()
  }, [base, localPackEnabled, data?.revision, historyEvent, baselineReportId, production, localPackKey])

  // Single composite GroupDetail fetch per active group (ONLY on fallback when not already in local-pack cache).
  const activeDetailRev = data?.revision ?? 0
  const activeDetailGroup = viewMode === 'detail' && data?.current ? groupId : ''
  const detailKey = activeDetailGroup && activeDetailRev >= 1
    ? `${base}|${activeDetailGroup}|${activeDetailRev}|${historyEvent || ''}|s${step}`
    : ''
  const needDetailRecords = !localPack
  const needDetailReview = step === 2 && confirmed && !historyEvent
  const cachedDetail = detailKey
    ? getCachedGroupDetail(base, activeDetailGroup, activeDetailRev, {
        step,
        eventId: historyEvent,
        needRecords: needDetailRecords,
        needReview: needDetailReview,
      })
    : null
  const activeDetail = cachedDetail ?? (groupDetailState.key === detailKey ? groupDetailState.data : null)
  const detailError = cachedDetail ? '' : (groupDetailState.key === detailKey ? groupDetailState.error : '')
  const detailLoading = Boolean(detailKey && !activeDetail && !detailError)

  useEffect(() => {
    if (!detailKey || !activeDetailGroup || activeDetailRev < 1) return
    if (cachedDetail) return
    // Wait for the single in-flight local-pack bundle instead of firing a competing /groups/{id}/detail DB request.
    if (localPackLoading) return
    const controller = new AbortController()
    loadGroupDetail(base, activeDetailGroup, activeDetailRev, {
      step,
      eventId: historyEvent,
      includeRecords: needDetailRecords,
      confirmed,
      production,
      signal: controller.signal,
    }).then(bundle => {
      if (!controller.signal.aborted) setGroupDetailState({ key: detailKey, data: bundle, error: '' })
    }).catch(err => {
      if (!controller.signal.aborted) {
        setGroupDetailState({
          key: detailKey,
          data: null,
          error: err instanceof Error ? err.message : '그룹 상세 정보를 불러오지 못했습니다.',
        })
      }
    })
    return () => controller.abort()
  }, [base, detailKey, activeDetailGroup, activeDetailRev, step, historyEvent, needDetailRecords, confirmed, production, cachedDetail, localPackLoading])

  const anatomyData = activeDetail?.anatomy ?? (activeDetailGroup && activeDetailRev >= 1 ? getCachedGroupAnatomy(base, activeDetailGroup, activeDetailRev, historyEvent, false) : null)
  const anatomy = { data: anatomyData, loading: detailLoading && !anatomyData, error: detailError }

  const facetScope = `${groupId}|${data?.revision ?? 0}|${historyEvent || ''}`
  const facet = facetState.scope === facetScope ? facetState.value : null
  const selectFacet = (value: FacetSelection | null) => setFacetState({ scope: facetScope, value })

  const groupSampleTargets = useMemo(() => {
    if (localPack && groupId) {
      const localTargets = getLocalGroupSampleTargets(localPack, groupId, extractRecordTarget, 48)
      if (localTargets.length > 0) return localTargets
    }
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
  }, [localPack, groupId, member])

  function beginJudgment() { setMergeMode(false); setSelectedGroups(new Map()); setGroupSearch(''); setGroupOffset(0); setFilter(''); setStep(2) }

  // Initial single-RTT bootstrap on report mount (skipped on <Activity> revisit within 30s).
  useEffect(() => {
    alive.current = true
    if (data !== null && workbenchLoadedRef.current && workbenchLoadedRef.current.base === base && Date.now() - workbenchLoadedRef.current.at < 30_000) {
      return () => { alive.current = false; run.current++ }
    }
    const controller = new AbortController()
    const epoch = aiFetchEpoch.current
    const qs = initialGroupParam.current ? `?initial_group_id=${encodeURIComponent(initialGroupParam.current)}` : ''
    request<WorkbenchBootstrap>(`${base}/workbench/bootstrap${qs}`, { signal: controller.signal }).then(boot => {
      if (!controller.signal.aborted && epoch === aiFetchEpoch.current) {
        workbenchLoadedRef.current = { base, at: Date.now() }
        applyBootstrap(boot)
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
    // When a classification exists, local-pack already delivers the full ReportDiff in the same single call;
    // only call standalone /diff for unclustered reports (launchpad) or if local-pack failed.
    if (data.current && !localPackFailed) return
    const key = `${base}|${baselineReportId}|${data.revision}`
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
  }, [base, production, baselineReportId, data?.revision, !!data?.current, localPackFailed])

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
    const activeStatus = step === 2 ? filter : ''
    const activeRationaleStatus = step === 1 ? rationaleFilter : ''
    const activeSort = viewMode === 'detail' ? groupSort : ''
    // Local-first group filtering/sorting/searching when all groups of this revision are already loaded.
    const allGroups = allGroupsRef.current
    if (
      !historyEvent
      && allGroups
      && allGroups.revision === data.revision
      && allGroups.total <= allGroups.items.length
      && (!groupSearch.trim() || localPack)
    ) {
      const needle = groupSearch.trim().toLowerCase()
      let items = allGroups.items.filter(group => {
        if (activeRationaleStatus) {
          const rs = group.rationale.status
          if (activeRationaleStatus === 'UNRESOLVED' ? rs === 'CONFIRMED' : rs !== activeRationaleStatus) return false
        }
        if (activeStatus) {
          const st = group.status
          if (activeStatus === 'UNREVIEWED' ? !['PENDING', 'STALE', 'DEFER'].includes(st) : st !== activeStatus) return false
        }
        if (needle) {
          if ((`${group.id} ${group.label}`).toLowerCase().includes(needle)) return true
          if (group.example && JSON.stringify(group.example).toLowerCase().includes(needle)) return true
          const rids = localPack?.group_record_ids?.[group.id]
          if (rids && rids.length > 0) {
            const firstRec = localPack.byId.get(rids[0])
            if (firstRec && JSON.stringify(firstRec.fields || {}).toLowerCase().includes(needle)) return true
            if (rids.some(rid => rid.toLowerCase().includes(needle))) return true
          }
          return false
        }
        return true
      })
      if (activeSort === 'COUNT') {
        items = [...items].sort((a, b) => (b.record_count - a.record_count) || ((a.ordinal ?? 0) - (b.ordinal ?? 0)))
      }
      const pageItems = items.slice(groupOffset, groupOffset + 200)
      const localPage: PageResult<GroupBrief> = { items: pageItems, total: items.length, offset: groupOffset, limit: 200 }
      setGroups(localPage)
      const filtered = Boolean(groupSearch || activeStatus || activeRationaleStatus)
      setGroupId(previous => {
        if (!pageItems.length) return filtered ? '' : previous
        if (previous && pageItems.some(g => g.id === previous)) return previous
        const first = pageItems.reduce((best, g) => severityRank(groupSeverity(g)) < severityRank(groupSeverity(best)) ? g : best, pageItems[0])
        return filtered ? first.id : (previous || first.id)
      })
      return
    }

    const params = new URLSearchParams({
      expected_revision: String(data.revision),
      offset: String(groupOffset),
      limit: '200',
      search: groupSearch,
      status: activeStatus,
      rationale_status: activeRationaleStatus,
    })
    if (activeSort) params.set('sort', activeSort)
    if (historyEvent) params.set('event_id', historyEvent)
    const key = `${base}|${params.toString()}|${refresh}`
    if (groups !== null && groupsLoadedRef.current && groupsLoadedRef.current.key === key && Date.now() - groupsLoadedRef.current.at < 30_000) return
    const controller = new AbortController()
    const runFetch = () => request<PageResult<GroupBrief>>(`${base}/clustering/groups?${params}`, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return
      groupsLoadedRef.current = { key, at: Date.now() }
      if (!historyEvent && !groupSearch && !activeStatus && !activeRationaleStatus && !activeSort && groupOffset === 0 && value.total <= value.items.length) {
        allGroupsRef.current = { revision: data.revision, items: value.items, total: value.total }
      }
      setGroups(value)
      const filtered = Boolean(groupSearch || activeStatus || activeRationaleStatus)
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
  }, [base, data?.revision, groupOffset, groupSearch, filter, rationaleFilter, step, historyEvent, refresh, viewMode, groupSort, localPack])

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
    }
    finally { if (alive.current) setBusy(false) }
  }

  async function driveTask(task: PipelineTask, resume = false) {
    const token = ++run.current
    let current = task
    while (alive.current && token === run.current && (['PENDING', 'RUNNING'].includes(current.status) || (resume && current.status === 'FAILED'))) {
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
    void mutate('/clustering/operations', { reason: auditReason, operation }, '그룹 구성과 변경 이력을 저장했습니다. 분류를 다시 확정하세요.', destination)
  }

  function selectionMove(id?: string, preview = ''): LogMove {
    const ids = id && !selectedRecords.has(id) ? [id] : [...selectedRecords]
    return { ids, sourceGroup: ids.every(record => (record === id && !selectedRecords.has(id) ? groupId : selectionGroups.current.get(record)) === groupId) ? groupId : '', revision: data!.revision, preview }
  }

  function moveLogs(move: LogMove, target: string) {
    if (!writable || !data || move.revision !== data.revision || !move.ids.length) return
    if (dirtyRationale) { setError('작성 중인 그룹 근거를 저장하거나 취소한 뒤 다른 그룹을 선택하세요.'); return }
    if (dirtyName) { setError('그룹 이름 변경을 저장하거나 취소한 뒤 로그를 이동하세요.'); return }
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
    const all = allGroupsRef.current
    if (!historyEvent && all && all.revision === data.revision && all.total <= all.items.length) {
      const items = all.items.filter(g => ['PENDING', 'STALE', 'DEFER'].includes(g.status))
      if (!items.length) {
        setNotice('현재 분류의 모든 그룹 판정을 확정했습니다.')
        return
      }
      const currentIdx = items.findIndex(group => group.id === groupId)
      const next = currentIdx >= 0 ? items[(currentIdx + 1) % items.length] : items[0]
      if (next.id !== groupId) setMember(null)
      setFilter('UNREVIEWED')
      setGroupOffset(0)
      setGroupId(next.id)
      setNotice(items.length === 1 && next.id === groupId ? '현재 그룹이 마지막 미검토 대상입니다.' : '다음 미검토·보류·재검토 그룹을 선택했습니다.')
      return
    }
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
      setGroupOffset(0)
      setGroupId(next.id)
      setNotice(value.items.length === 1 && next.id === groupId ? '현재 그룹이 마지막 미검토 대상입니다.' : '다음 미검토·보류·재검토 그룹을 선택했습니다.')
    } catch (value) { fail(value) }
    finally { if (alive.current) setGroupNavigating(false) }
  }

  function advance(kind: 1 | 2) {
    const idx = queueGroups.findIndex(group => group.id === groupId)
    const todo = (group: GroupBrief) => group.id !== groupId && (kind === 1 ? group.rationale.status !== 'CONFIRMED' : !['PASS', 'FAIL'].includes(group.status))
    const target = [...queueGroups.slice(idx + 1), ...queueGroups.slice(0, Math.max(0, idx))].find(todo)
    if (!target) { void (kind === 1 ? nextExplanation() : nextGroup()); return }
    setMember(null); setNameEditing(false); setGroupId(target.id)
  }

  async function nextExplanation() {
    if (!data || dirtyRationale || dirtyName) return
    const all = allGroupsRef.current
    if (!historyEvent && all && all.revision === data.revision && all.total <= all.items.length) {
      const items = all.items.filter(g => g.rationale.status !== 'CONFIRMED')
      if (!items.length) {
        setNotice('모든 그룹의 근거 검토가 완료되었습니다. 분류를 확정한 뒤 판정을 시작하세요.')
        return
      }
      const currentIdx = items.findIndex(group => group.id === groupId)
      const next = currentIdx >= 0 ? items[(currentIdx + 1) % items.length] : items[0]
      if (next.id !== groupId) setMember(null)
      setNotice(items.length === 1 && next.id === groupId ? '현재 그룹이 마지막 미검토 대상입니다. 분류 근거를 검토하세요.' : '다음 미검토 그룹을 선택했습니다.')
      setRationaleFilter('UNRESOLVED'); setGroupSearch('')
      setGroupOffset(0)
      setGroupId(next.id)
      return
    }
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
      setGroupOffset(0)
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

  // Warm the next group ONLY when all-groups local-pack is unavailable (e.g. >300 groups or failed).
  const anatomyReady = !!anatomy.data
  useEffect(() => {
    if (!anatomyReady || !groupId || !data?.revision || viewMode !== 'detail') return
    if (localPackLoading || groupsBundled) return
    const idx = queueGroups.findIndex(group => group.id === groupId)
    const todo = (group: GroupBrief) => group.id !== groupId && (step === 1 ? group.rationale.status !== 'CONFIRMED' : !['PASS', 'FAIL'].includes(group.status))
    const next = [...queueGroups.slice(idx + 1), ...queueGroups.slice(0, Math.max(0, idx))].find(todo) || queueGroups[idx + 1]
    if (!next) return
    prefetchGroupDetail(base, next.id, data.revision, {
      step,
      eventId: historyEvent,
      includeRecords: !localPack,
      confirmed,
      production,
    })
  }, [anatomyReady, groupId, data?.revision, viewMode, queueGroups, step, base, historyEvent, confirmed, production, localPack, localPackLoading, groupsBundled])

  const selectedPath = useMemo(() => {
    for (const m of modeTree) for (const bucket of m.codes) if (bucket.items.some(g => g.id === groupId)) return { mode: m.mode, key: bucket.key, severity: bucket.severity }
    return null
  }, [modeTree, groupId])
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
  const confirmBlocked = !writable || !data.ready || dirtyName || identityChanged || dirtyRationale || !!missing || !!stale || data.stale || (reusable && !criteria.trim())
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

  const rationale = groupId && (
    <GroupRationale
      key={`rationale:${groupId}:${data.revision}:${historyEvent}`}
      base={base}
      groupId={groupId}
      report={data.report}
      version={data.version}
      revision={data.revision}
      eventId={historyEvent}
      editable={step === 1 && writable}
      busy={busy}
      selected={selectedRecords}
      prefetched={activeDetail?.rationale}
      detailPending={detailLoading}
      onDirty={setDirtyRationale}
      onError={fail}
      onAccepted={() => advance(1)}
      strip={step === 1}
      onSave={body => mutate(`/groups/${groupId}/rationale`, body, '선택 그룹의 분류 근거를 저장했습니다.', groupId)}
    />
  )
  const groupCitations = preservedCitationsFor(data.current?.model_metadata?.preserved_citations, groupId || undefined)
  const dockTabs: RecordDockTab[] = groupId ? [
    {
      id: 'distribution',
      tone: anatomyIsMixed(anatomy.data) ? 'warn' : undefined,
      label: <>분포{anatomy.data && <small>{anatomyIsMixed(anatomy.data) ? `혼합 ${n(anatomy.data.pattern_count)}종` : '단일'}</small>}</>,
      content: (
        <GroupPatternBoard
          data={anatomy.data}
          loading={anatomy.loading}
          error={anatomy.error}
          selected={facet}
          onSelect={selectFacet}
          canSplit={(step === 1 || (step === 2 && confirmed)) && writable && !historyEvent}
          busy={busy}
          onSplit={splitGroupByFacet}
          collapsed={false}
          onToggleCollapsed={() => {}}
          embedded
        />
      ),
    },
    { id: 'samples', label: <>대표·경계 샘플{anatomy.data && <small>{n(anatomy.data.outlier_samples.length)}</small>}</>, content: <AnatomySamples data={anatomy.data} /> },
    ...(data.report.preserved_sources?.some(file => file.content_available_to_ai)
      ? [{ id: 'snippets', label: '관련 SDC', content: <LazyAnatomySnippets key={`${groupId}:${data.revision}:${historyEvent}`} base={base} groupId={groupId} revision={data.revision} eventId={historyEvent} active={dock.open && dock.tab === 'snippets'} /> }]
      : []),
    ...(data.report.preserved_sources?.length
      ? [{ id: 'preserved', label: <>보존 근거 파일<small>{n(data.report.preserved_sources.length)}</small></>, content: <PreservedSources inline files={data.report.preserved_sources} base={production ? base : undefined} /> }]
      : []),
    ...(groupCitations.length
      ? [{ id: 'citations', label: 'AI 인용 근거', content: <PreservedCitations inline files={data.report.preserved_sources} citations={data.current?.model_metadata?.preserved_citations} sources={data.current?.model_metadata?.preserved_citation_sources} target={groupId} /> }]
      : []),
  ] : []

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

  const childPatterns = anatomy.data && anatomy.data.pattern_count > 1 ? anatomy.data.facets.pattern : []
  const patternChildren = viewMode === 'detail' && (anatomy.loading || childPatterns.length > 0) && (
    <div className="ws-group-patterns" role="group" aria-label="선택 그룹의 패턴">
      {anatomy.loading ? <span className="ws-group-patterns-loading"><LoaderCircle size={11} className="spin" />패턴 분석 중</span> : childPatterns.map(pattern => {
        const active = facet?.kind === 'pattern' && facet.value === pattern.value
        const label = pattern.label || pattern.value
        const choose = () => selectFacet(active ? null : { kind: 'pattern', value: pattern.value, label })
        return (
          <div key={pattern.value} role="button" tabIndex={0} aria-pressed={active} title={pattern.sample_object ? `${label}\n예: ${pattern.sample_object}` : label} className="ws-group-pattern"
            onClick={choose} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose() } }}>
            <span>{label}</span><b>{n(pattern.count)}</b><small>{pattern.pct}%</small>
          </div>
        )
      })}
      {!anatomy.loading && anatomy.data && anatomy.data.pattern_count > childPatterns.length && (
        <span className="ws-group-patterns-more">외 {n(anatomy.data.pattern_count - childPatterns.length)}종</span>
      )}
    </div>
  )

  const records = groupId && (
    <Records
      dock={{ tabs: dockTabs, tab: dock.tab, open: true, onChange: next => setDock({ tab: next.tab, open: true }) }}
      facet={facet}
      onClearFacet={() => selectFacet(null)}
      key={`${groupId}:${data.revision}:${historyEvent}`}
      base={base}
      revision={data.revision}
      eventId={historyEvent}
      groupId={groupId}
      localPack={localPack}
      prefetched={activeDetail?.records}
      detailPending={detailLoading}
      selectEnabled={step === 1 && writable}
      selected={selectedRecords}
      drag={step === 1 && writable ? drag : undefined}
      moveForRecord={selectionMove}
      diffAvailable={!!diff?.available}
      baselineReportId={diff?.baseline?.report_id}
      onMoveMatching={(step === 1 || (step === 2 && confirmed)) && writable && !historyEvent ? moveMatchingToNewGroup : undefined}
      onOpenSchematic={(t, r) => openSchematic(t, r)}
      onSelect={(ids, checked) => select(ids, checked, 'records')}
      onLoaded={value => { setMember(value); if (!nameEditing) setGroupName(value.group?.label || '') }}
      onError={fail}
    />
  )

  return (
    <section ref={panel} className={`ws-panel ws-workbench ws-studio-workbench${drag.drag ? ' ws-dragging-logs' : ''}`} data-step={step} aria-label="Sanity item 순차 검토">
      <WorkbenchHeader
        base={base}
        inputId={inputId}
        reportId={reportId}
        data={data}
        itemMeta={itemMeta}
        context={context}
        siblingReports={siblingReports}
        siblingGroups={siblingGroups}
        siblingIndex={siblingIndex}
        hasSiblingSwitcher={hasSiblingSwitcher}
        onSelectReport={onSelectReport}
        onBack={onBack}
        step={step}
        setStep={setStep}
        viewMode={viewMode}
        onChangeViewMode={mode => { setViewMode(mode); setGroupOffset(0) }}
        production={production}
        confirmed={confirmed}
        confirmedReasons={confirmedReasons}
        historyEvent={historyEvent}
        writable={writable}
        busy={busy}
        bulkBusy={bulkBusy}
        triageBusy={triageBusy}
        aiRunning={aiRunning}
        aiSubmitting={aiSubmitting}
        recoverableUnknown={recoverableUnknown}
        dirtyName={dirtyName}
        dirtyRationale={dirtyRationale}
        transitionBlocked={transitionBlocked}
        confirmBlocked={confirmBlocked}
        connectionId={connectionId}
        choice={choice}
        modelId={modelId}
        schematicOpen={schematicOpen}
        onConnectionChange={chooseConnection}
        onModelChange={setSelectedModel}
        onBeginMerge={beginMerge}
        onBeginJudgment={beginJudgment}
        onConfirmCluster={() => void mutate('/clustering?compact=true', { action: 'CONFIRM', reason, reusable, compatible_versions: reusable && compatible, criteria: reusable ? criteria : '' }, '전체 분류를 확정했습니다. 그룹별 사용자 판정을 저장하세요.')}
        onRunQuickTriage={() => void runQuickTriage()}
        onProposeAI={() => void proposeAI()}
        onProposeEngine={() => void propose()}
        onRunBatchReviewAI={() => void runBatchReviewAI()}
        onRunBulkAdopt={reg => void runBulkAdopt(reg)}
        onRunBulkEvidence={(stage, enabled) => void runBulkEvidence(stage, enabled)}
        onOpenExport={() => setExportOpen(true)}
        onToggleSchematic={() => schematicOpen ? setSchematicOpen(false) : openSchematic()}
        onReload={() => { resetPoll(); load().catch(fail) }}
      />
      {!(data.current && viewMode === 'detail') && <PreservedSources files={data.report.preserved_sources} base={production ? base : undefined} />}
      {!(data.current && viewMode === 'detail') && <PreservedCitations files={data.report.preserved_sources} citations={data.current?.model_metadata?.preserved_citations} sources={data.current?.model_metadata?.preserved_citation_sources} target={groupId || undefined} />}
      {error && <p className="ws-error" role="alert">{error}</p>}
      {notice && <p className="ws-notice" role="status"><Check size={14} />{notice}</p>}
      {historyEvent && <p className="ws-notice">이전 개정의 구성을 조회 중입니다. 읽기 전용입니다. <button type="button" onClick={() => { setHistoryEvent(null); setGroupId(''); setGroupOffset(0) }}>현재 구성으로 돌아가기</button></p>}
      {data.stale && !activeTask(task) && !aiRunning && <p className="ws-error">참고 분류가 변경되었습니다. 새 초안을 받거나 구성을 검토·저장한 뒤 다시 확정하세요.</p>}
      {step === 1 && blockedHint && <p className="ws-step-hint" id={`${inputId}-step-hint`}>{blockedHint}</p>}
      {step === 1 && !confirmed && !blockedHint && <span id={`${inputId}-step-hint`} className="sr-only">전체 분류를 확정한 뒤 그룹별 판정을 진행할 수 있습니다.</span>}
      {!data.can_edit && <p className="ws-step-hint">조회 전용 · 현재 분류 및 사용자 판정을 변경할 권한이 없습니다.</p>}
      {!data.current && (
        <WorkbenchTriageLaunchpad
          data={data}
          production={production}
          historyEvent={historyEvent}
          writable={writable}
          busy={busy}
          triageBusy={triageBusy}
          aiRunning={aiRunning}
          aiSubmitting={aiSubmitting}
          recoverableUnknown={recoverableUnknown}
          dirtyName={dirtyName}
          dirtyRationale={dirtyRationale}
          autoConfirmTriage={autoConfirmTriage}
          onAutoConfirmChange={setAutoConfirmTriage}
          diff={diff}
          oaDirectConn={oaDirectConn}
          choice={choice}
          modelId={modelId}
          onRunQuickTriage={() => void runQuickTriage()}
          onRunProfileAI={() => void runProfileAI()}
          onProposeAI={() => void proposeAI()}
        />
      )}
      {production && !data.ai?.enabled && !data.current && !data.can_edit && <p className="ws-notice" role="status">OA AI가 아직 설정되지 않았습니다. 운영 담당자가 모델 연결을 설정한 뒤 AI 분류를 시작할 수 있습니다.</p>}
      <WorkspaceAiNotices production={production} ai={data.ai} choice={choice} stage="분류" />
      {production && data.can_edit && data.ai?.enabled && !data.ai.supported && <p className="ws-notice" role="status">AI 분류 요청 조건을 충족하지 못했습니다. 보고서 수신·파싱과 전체 로그의 준비 상태를 확인해 주세요.</p>}
      {pollPaused && aiRunning && <p className="ws-notice" role="status">상태 자동 조회를 잠시 멈췄습니다. 서버 작업은 계속됩니다. ‘최신 구성 다시 조회’로 상태 확인을 이어가세요.</p>}
      {production && diff && (
        <WorkbenchDiffBar
          diff={diff}
          confirmed={confirmed}
          canEdit={data.can_edit}
          historyEvent={historyEvent}
          complete={data.summary.complete}
          busy={busy}
          bulkBusy={bulkBusy}
          triageBusy={triageBusy}
          carryOverCounts={carryOverCounts}
          newOnlyGroups={newOnlyGroups}
          onSelectBaseline={setBaselineReportId}
          onRunCarryOver={mode => void runCarryOver(mode)}
          onToggleNewOnly={setNewOnlyGroups}
        />
      )}
      {data.ai?.job && data.ai.job.status !== 'COMPLETED' && (
        <div role="status" aria-live="polite" className={['FAILED', 'STALE', 'UNKNOWN', 'SAVE_FAILED'].includes(data.ai.job.status) ? 'ws-error' : 'ws-notice'}>
          <div className="ws-inline-job-row">
            <span>{production ? `${aiExecutionLabel(data.ai.job)} · ${aiJobMessage(data.ai.job)}` : aiRunning ? 'AI가 전체 로그와 확정 사례로 분류 초안을 생성·저장하고 있습니다. 새로고침 후에도 상태를 확인할 수 있습니다.' : data.ai.job.status === 'UNKNOWN' ? 'AI 호출 결과를 확인하지 못했습니다. 자동 재호출하지 않습니다. 새 요청은 추가 사용량이 발생할 수 있습니다.' : data.ai.job.status === 'SAVE_FAILED' ? '받은 AI 결과를 저장하지 못했습니다. 모델을 다시 호출하지 않고 저장을 재시도할 수 있습니다.' : data.ai.job.status === 'STALE' ? '검토 개정이나 참고 사례가 바뀌어 AI 결과를 적용하지 않았습니다. 최신 상태를 확인하고 새 초안을 요청하세요.' : `AI 분류를 완료하지 못했습니다. 기존 구성은 유지됩니다. (${data.ai.job.error || 'AI_CALL_FAILED'})`}</span>
            <div className="ws-inline-job-actions">
              {data.ai.job.status === 'SAVE_FAILED' && data.can_edit && <Button variant="outline" size="sm" disabled={busy} onClick={() => void proposeAI(true)}>받은 AI 결과 저장</Button>}
              {production && aiRunning && data.can_edit && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void controlClusterJob('cancel')}>작업 취소</Button>}
              {production && data.ai.job.resumable && ['FAILED', 'CANCELLED'].includes(data.ai.job.status) && data.can_edit && <Button variant="outline" size="sm" disabled={busy} onClick={() => void controlClusterJob('resume')}>중단 지점부터 재개</Button>}
            </div>
          </div>
          {production && aiRunning && data.ai.job.progress?.round_total ? <progress className="ws-inline-ai-progress" max={data.ai.job.progress.round_total} value={data.ai.job.progress.round_completed ?? 0} /> : null}
        </div>
      )}
      {production && data.ai?.job && aiValidationMessage(data.ai.job) && <p className="ws-notice" role="status">{aiValidationMessage(data.ai.job)}</p>}
      {production && data.ai?.job && <UnknownBatchRecovery job={data.ai.job} disabled={!data.can_edit || busy} onAccessDenied={() => { bumpEpoch(); setData(null) }} onRefresh={() => { bumpEpoch(); void load().catch(fail) }} />}
      {!data.ready && <p className="ws-notice">원문 수신·파싱과 필수 근거가 준비되어야 분류를 확정할 수 있습니다.</p>}
      {identityChanged && <p className="ws-notice">분류 필드를 변경했습니다. 새 초안을 생성하거나 필드를 현재 분류 기준으로 되돌린 뒤 진행하세요.</p>}
      {task && activeTask(task) && <div className="ws-workbench-task" aria-label="전체 로그 분류 진행"><div><strong>{task.status === 'FAILED' ? '분류 작업 실패' : task.status === 'STALE' ? '참조 변경 · 작업 재검토' : '전체 로그 분류 진행'}</strong><span>{n(task.processed)} / {n(task.record_count)}건</span></div><progress max={Math.max(task.record_count, 1)} value={task.processed} />{task.error && <p>{task.error} · 부분 결과는 확정되지 않았습니다.</p>}{busy && ['PENDING', 'RUNNING'].includes(task.status) ? <Button variant="outline" onClick={() => { run.current++ }}>현재 작업 뒤 일시정지</Button> : !busy && data.can_edit && activeTask(task) && <div><Button variant="outline" disabled={task.status === 'STALE'} onClick={() => void propose(true)}>저장한 위치에서 이어서 처리</Button><Button variant="outline" onClick={() => void cancelTask()}>분류 작업 취소</Button></div>}</div>}
      {step === 2 && data.summary.complete && <div className="ws-review-complete" role="status"><Check size={20} /><div><strong>{n(data.summary.total)}개 그룹의 판정을 완료했습니다.</strong><p>판정은 검토 이력으로 저장됩니다. AI 참고에는 등록한 근거만 사용합니다.</p></div><div className="ws-review-complete-actions">{production && <Button variant="outline" onClick={() => setExportOpen(true)}><FileDown size={15} />산출물 내보내기</Button>}<Button onClick={onBack}>보고서 목록으로<ArrowRight size={15} /></Button></div></div>}
      {schematicOpen && (
        <GcaSchematicDrawer
          base={base}
          circuitBase={circuitBase}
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
          <div className="ws-workbench-filter ws-matrix-filter-bar">
            <label><span className="sr-only">그룹 검색</span><div className="ws-group-search"><Input aria-label="그룹 검색" value={groupSearch} maxLength={100} placeholder="그룹·룰·계층 검색" onChange={event => { setGroupSearch(event.target.value); setGroupOffset(0) }} />{groupSearch && <button type="button" aria-label="그룹 검색 지우기" onClick={() => { setGroupSearch(''); setGroupOffset(0) }}><X size={13} /></button>}</div></label>
            {step === 1 && <label><span className="sr-only">근거 상태</span><select aria-label="그룹 근거 필터" value={rationaleFilter} onChange={event => { setRationaleFilter(event.target.value); setGroupOffset(0) }}><option value="">전체 그룹</option><option value="UNRESOLVED">미검토·재검토</option>{Object.entries(rationaleLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>}
            {step === 2 && <label><span className="sr-only">판정 상태</span><select aria-label="그룹 판정 필터" value={filter} onChange={event => { setFilter(event.target.value); setGroupOffset(0) }}><option value="">모든 판정</option><option value="UNREVIEWED">미검토·보류·재검토</option>{['PASS', 'FAIL', 'DEFER', 'STALE'].map(key => <option key={key} value={key}>{statusLabels[key]}</option>)}</select></label>}
          </div>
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
      {data.current && viewMode === 'detail' && (
        <div className="ws-workbench-columns ws-studio-columns ws-gca-layout" role="region" aria-label={step === 1 ? '1단계 전체 로그 분류' : '2단계 확정 그룹별 판정'}>
          <WorkbenchGroupTree
            step={step}
            canEdit={data.can_edit}
            writable={writable}
            busy={busy}
            historyEvent={historyEvent}
            totalSummaryGroups={data.summary.total}
            dirtyName={dirtyName}
            dirtyRationale={dirtyRationale}
            modeTree={modeTree}
            activeNode={activeNode}
            onSelectReport={onSelectReport}
            onSelectMode={setActiveMode}
            mergeMode={mergeMode}
            selectedGroups={selectedGroups}
            mergeGroups={mergeGroups}
            mergeRecordCount={mergeRecordCount}
            mergeConflict={mergeConflict}
            onToggleMergeMode={() => { if (mergeMode) { setMergeMode(false); setSelectedGroups(new Map()) } else beginMerge() }}
            onSelectGroups={(ids, checked) => select(ids, checked, 'groups')}
            onOpenMergeEditor={openMergeEditor}
            groupSearch={groupSearch}
            onGroupSearchChange={val => { setGroupSearch(val); setGroupOffset(0) }}
            rationaleFilter={rationaleFilter}
            filter={filter}
            queueChips={queueChips}
            onFilterChange={value => {
              if (step === 1) { setRationaleFilter(value); setGroupOffset(0); setGroupId('') }
              else { setFilter(value); setGroupOffset(0) }
            }}
            groupSort={groupSort}
            onToggleGroupSort={() => { setGroupSort(groupSort === 'COUNT' ? '' : 'COUNT'); setGroupOffset(0) }}
            openSeverities={openSeverities}
            onToggleSeverity={sev => setOpenSeverities(prev => { const next = new Set(prev); if (next.has(sev)) next.delete(sev); else next.add(sev); return next })}
            openRules={openRules}
            onToggleRule={key => setOpenRules(prev => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })}
            visibleGroups={visibleGroups}
            groups={groups}
            groupOffset={groupOffset}
            onGroupOffsetChange={setGroupOffset}
            groupId={groupId}
            onSelectGroup={id => {
              if (dirtyRationale) { setError('작성 중인 그룹 근거를 저장하거나 취소한 뒤 다른 그룹을 선택하세요.'); return }
              if (dirtyName) { setError('그룹 이름 변경을 저장하거나 취소한 뒤 다른 그룹을 선택하세요.'); return }
              if (id !== groupId) setMember(null)
              setGroupId(id); setNameEditing(false)
            }}
            diff={diff}
            drag={drag}
            patternChildren={patternChildren}
            selectedRecordsCount={selectedRecords.size}
            onSplitSelectedToNewGroup={() => {
              if (!selectedRecords.size) { setNotice('새 그룹으로 옮길 로그를 먼저 선택하거나 이곳으로 끌어다 놓으세요.'); return }
              moveLogs(selectionMove(), NEW_LOG_GROUP)
            }}
            onError={setError}
          />
          <section className="ws-workbench-detail ws-studio-evidence" aria-label="선택 그룹 상세">
            {groupId ? (
              <>
                <header className="ws-selected-group-header">
                  <div>
                    <h2>{chosen?.label || '선택 그룹 조회 중…'}</h2>
                    <span>
                      {chosen ? `로그 ${n(chosen.record_count)}건` : '로그 조회 중'}
                      {chosen && <> · 도구 판정 <Badge variant="outline" className={`ws-status ws-status-${chosen.check_status.toLowerCase()}`}>{labels[toolResultStatus({ ...data.report, check_status: chosen.check_status })]}</Badge></>}
                    </span>
                  </div>
                  <div className="ws-selected-group-actions">
                    {production && groupId && !historyEvent && (
                      <EvidenceSharing
                        key={`evidence:${groupId}:${data.revision}`}
                        base={`${base}/groups/${groupId}`}
                        stage="CLUSTER"
                        initialChoice={selectedBrief?.evidence_choice}
                        onUpdated={nextChoice => {
                          if (allGroupsRef.current) {
                            allGroupsRef.current = {
                              ...allGroupsRef.current,
                              items: allGroupsRef.current.items.map(g => g.id === groupId ? { ...g, evidence_choice: nextChoice } : g),
                            }
                          }
                          setGroups(prev => prev ? { ...prev, items: prev.items.map(g => g.id === groupId ? { ...g, evidence_choice: nextChoice } : g) } : prev)
                        }}
                        disabled={busy || dirtyName || dirtyRationale || aiRunning}
                        onError={fail}
                      />
                    )}
                    <Button variant={schematicOpen ? 'default' : 'outline'} size="sm" onClick={() => openSchematic()}>
                      <CircuitBoard size={14} />회로도 보기
                    </Button>
                    {step === 1 && data.can_edit && chosen && !historyEvent && (
                      <Button variant="ghost" size="sm" disabled={!writable || dirtyRationale} onClick={() => { setEditReason(reason); setEditor('rename') }}>
                        <Pencil size={14} />이름 변경
                      </Button>
                    )}
                  </div>
                </header>
                {(() => {
                  const brief = groups?.items.find(group => group.id === groupId)
                  const line = brief?.rationale.summary || brief?.rationale.reason
                  return step === 2 && line ? <p className="ws-group-headline" title={line}><b>분류 근거</b>{line}</p> : null
                })()}
                {step === 1 && selectedRecords.size > 0 && (
                  <div className="ws-workbench-edit">
                    <span>로그 {n(selectedRecords.size)}건 선택 · 페이지 간 선택 유지</span>
                    <div>
                      <Button variant="outline" size="sm" disabled={!writable || dirtyRationale} onClick={() => moveLogs(selectionMove(), groupId)}>선택 로그를 이 그룹으로 이동</Button>
                      <Button variant="outline" size="sm" disabled={!writable || dirtyRationale} onClick={() => moveLogs(selectionMove(), NEW_LOG_GROUP)}>새 그룹</Button>
                      <Button variant="ghost" size="icon" aria-label="로그 선택 해제" disabled={busy} onClick={() => { setSelectedRecords(new Set()); selectionGroups.current.clear() }}><X size={14} /></Button>
                    </div>
                  </div>
                )}
                <div className="ws-decide-slot">
                  {step === 1 ? rationale : confirmed && (groupNavigating || !chosen ? (
                    <p role="status" className="ws-loading-status"><LoaderCircle size={16} className="spin" aria-hidden="true" />선택 그룹을 조회 중입니다.</p>
                  ) : (
                    <WorkspaceReview
                      key={`${groupId}:${data.revision}`}
                      compact
                      strip
                      report={reviewReport}
                      version={data.version}
                      session={session}
                      group={{ id: groupId, cluster_revision: data.revision }}
                      baselineReportId={diff?.baseline?.report_id || baselineReportId || undefined}
                      prefetched={activeDetail?.review}
                      detailPending={detailLoading}
                      onExpired={onExpired}
                      onSaved={savedEvent => {
                        const prevStatus = (allGroupsRef.current?.items.find(g => g.id === groupId) ?? groups?.items.find(g => g.id === groupId))?.status
                        const nextStatus = savedEvent.conclusion
                        if (allGroupsRef.current) {
                          allGroupsRef.current = {
                            ...allGroupsRef.current,
                            items: allGroupsRef.current.items.map(g => g.id === groupId ? { ...g, status: nextStatus, revision: savedEvent.revision } : g),
                          }
                        }
                        setGroups(prev => prev ? {
                          ...prev,
                          items: prev.items.map(g => g.id === groupId ? { ...g, status: nextStatus, revision: savedEvent.revision } : g),
                        } : prev)
                        if (prevStatus && prevStatus !== nextStatus) {
                          setData(prev => {
                            if (!prev) return prev
                            const counts = { ...prev.summary.counts }
                            if (counts[prevStatus] != null) counts[prevStatus] = Math.max(0, counts[prevStatus] - 1)
                            counts[nextStatus] = (counts[nextStatus] || 0) + 1
                            const reviewed = (counts.PASS || 0) + (counts.FAIL || 0)
                            const pending = Math.max(0, prev.summary.total - reviewed)
                            const complete = Boolean(prev.summary.confirmed && prev.summary.total > 0 && reviewed >= prev.summary.total)
                            const nextData: WorkbenchView = {
                              ...prev,
                              summary: { ...prev.summary, counts, reviewed, pending, complete },
                            }
                            onChanged(nextData)
                            return nextData
                          })
                        }
                        if (nextStatus === 'PASS' || nextStatus === 'FAIL') {
                          setDiff(prev => {
                            if (!prev?.by_group?.[groupId]) return prev
                            return {
                              ...prev,
                              by_group: {
                                ...prev.by_group,
                                [groupId]: { ...prev.by_group[groupId], carry_over_pending: false },
                              },
                            }
                          })
                        }
                      }}
                      onAdvance={() => advance(2)}
                    />
                  ))}
                </div>
                {records}
              </>
            ) : <p className="ws-muted">왼쪽에서 검토할 그룹을 선택하세요.</p>}
          </section>
        </div>
      )}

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
        onWithdraw={() => void mutate('/clustering?compact=true', { action: 'WITHDRAW', reason }, '분류 확정을 해제했습니다. 이전 판정은 이력으로 보존됩니다.')}
        onProposeAI={() => void proposeAI()}
        onProposeEngine={() => void propose()}
        onSelectHistoryEvent={eventId => { setHistoryEvent(eventId); setGroupId(''); setGroupOffset(0); setStep(1) }}
        onReload={() => load().catch(fail)}
        onExpired={onExpired}
        onError={fail}
      />
      <p id={drag.helpId} className="sr-only">손잡이에서 Space 또는 Enter로 로그를 집고, 방향키로 그룹을 선택한 다음 Enter로 이동합니다. Escape로 취소합니다.</p>
      <p role="status" aria-live="polite" className="sr-only">{drag.announcement}</p>
      {drag.drag && (
        <div
          className={`ws-log-drag-preview${drag.drag.keyboard ? ' ws-log-keyboard-preview' : ''}`}
          style={drag.drag.keyboard ? undefined : { left: Math.max(8, Math.min(drag.drag.x + 14, window.innerWidth - 238)), top: Math.max(8, Math.min(drag.drag.y + 14, window.innerHeight - 80)) }}
          aria-hidden="true"
        >
          <GripVertical size={17} />
          <div>
            <strong>{n(drag.drag.ids.length)}건 이동</strong>
            <span>{drag.drag.keyboard ? '↑ ↓ 그룹 선택 · Enter 이동 · Esc 취소' : drag.drag.target === NEW_LOG_GROUP ? '놓아서 새 그룹 만들기' : drag.drag.target && drag.drag.target !== drag.drag.sourceGroup ? '놓아서 이 그룹으로 이동' : '왼쪽 그룹에 놓으세요'}</span>
          </div>
        </div>
      )}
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
  )
}
