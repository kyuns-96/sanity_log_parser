import { isTypingTarget, shortcutKey } from '@/lib/shortcuts'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowRight, Check, CircuitBoard, FileDown, GripVertical, LoaderCircle, Pencil, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PaginationBar } from '@/components/ui/pagination-bar'
import UnknownBatchRecovery from '@/features/ai/UnknownBatchRecovery'
import { formatKoNumber as n } from '@/lib/utils'
import { Toast } from '@/components/ui/toast'
import EvidenceSharing from './EvidenceSharing'
import { AnatomySamples, GroupPatternBoard, LazyAnatomySnippets, anatomyIsMixed, type FacetSelection } from './GroupPatternBoard'
import GroupRationale, { rationaleLabels } from './GroupRationale'
import { GroupTriageMatrix } from './GroupTriageMatrix'
import PreservedSources, { PreservedCitations, preservedCitationsFor } from './PreservedSources'
import Records, { type RecordDockTab } from './Records'
import { getSanityItemMeta } from './sanityItemRegistry'
import { GcaSchematicDrawer } from './schematic/GcaSchematicDrawer'
import { TriageExportDialog } from './TriageExportDialog'
import { NEW_LOG_GROUP, useLogDrag, type LogMove } from './useLogDrag'
import { isWorkbenchTaskActive, useWorkbenchLocalPackData } from './useWorkbenchLocalPackData'
import { useWorkbenchMutations } from './useWorkbenchMutations'
import { useWorkspaceAiController } from './useWorkspaceAiController'
import { WorkbenchDiffBar, WorkbenchTriageLaunchpad } from './WorkbenchTriageLaunchpad'
import { WorkbenchGroupDialog } from './WorkbenchGroupDialog'
import { groupCode, groupMode, statusLabels, WorkbenchGroupTree } from './WorkbenchGroupTree'
import { WorkbenchHeader } from './WorkbenchHeader'
import { WorkbenchSupportDrawer } from './WorkbenchSupportDrawer'
import {
  aiExecutionLabel,
  aiJobMessage,
  aiValidationMessage,
  handleWorkspaceFailure,
  toolResultStatus,
  workspaceLabels as labels,
  workspaceRequest as request,
  type GroupBrief,
  type WorkbenchView,
  type WorkspaceReport,
  type WorkspaceSession,
} from './workspaceApi'
import { WorkspaceAiNotices } from './WorkspaceAiNotices'
import WorkspaceReview from './WorkspaceReview'
import './workspace-addons.css'
import { useTranslation } from 'react-i18next'
import { dataText } from '@/lib/dataText'

const DOCK_STORAGE_KEY = 'ws-log-dock-open'
function readDockOpen() { try { return localStorage.getItem(DOCK_STORAGE_KEY) !== '0' } catch { return true } }

export default function WorkspaceWorkbench({ reportId, blockId, versionId, session, context, siblingReports, onSelectReport, onActiveGroupChange, requestedGroupId, shareCaptureRef, initialSharedState, onConsumeSharedState, onBack, onExpired, onChanged }: {
  reportId: string; blockId: string; versionId: string; session: WorkspaceSession; context?: { projectName?: string; blockName?: string; porLabel?: string }; siblingReports?: WorkspaceReport[]; onSelectReport?: (reportId: string) => void; onActiveGroupChange?: (groupId: string) => void; requestedGroupId?: string; shareCaptureRef?: React.MutableRefObject<(() => Record<string, unknown>) | null>; initialSharedState?: Record<string, unknown> | null; onConsumeSharedState?: () => void; onBack: () => void; onExpired: () => void; onChanged: (value: WorkbenchView) => void
}) {
  const { t } = useTranslation()
  const base = `/blocks/${blockId}/versions/${versionId}/reports/${reportId}`
  const circuitBase = `/blocks/${blockId}/versions/${versionId}`
  const production = session.environment === 'PRODUCTION_SSO'
  const inputId = useId()
  const panel = useRef<HTMLElement>(null)

  const [data, setData] = useState<WorkbenchView | null>(null)
  const [step, setStep] = useState<1 | 2>(1)
  const [dirtyRationale, setDirtyRationale] = useState(false)
  const [selectedRecords, setSelectedRecords] = useState<Set<string>>(new Set())
  const [selectedGroups, setSelectedGroups] = useState<Map<string, GroupBrief>>(new Map())
  const [mergeMode, setMergeMode] = useState(false)
  const [mergeDestination, setMergeDestination] = useState('')
  const [newName, setNewName] = useState(t('새로 분리한 그룹'))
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
  const [editor, setEditor] = useState<'rename' | 'split' | 'merge' | null>(null)
  const [editReason, setEditReason] = useState('')
  const [splitMove, setSplitMove] = useState<LogMove | null>(null)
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
  const [schematicOpen, setSchematicOpen] = useState(false)
  const [schematicFocus, setSchematicFocus] = useState({ groupId: '', target: '', rule: '' })

  const selectionGroups = useRef(new Map<string, string>())
  const alive = useRef(true)
  const run = useRef(0)
  const loadRef = useRef<(signal?: AbortSignal) => Promise<unknown>>(() => Promise.resolve(null))

  const fail = (err: unknown) => handleWorkspaceFailure(err, {
    alive: alive.current,
    onExpired,
    setError,
    conflictMessage: t('분류 개정이 변경되었습니다. 최신 구성을 다시 조회하고 수정 내용을 확인하세요.'),
    fallbackMessage: t('작업을 완료하지 못했습니다.'),
  })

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
    onPoll: signal => loadRef.current(signal),
    onTokenChanged: async (signal, epoch) => {
      const value = await request<WorkbenchView>(`${base}/workbench`, { signal })
      if (!signal.aborted && epoch === aiFetchEpoch.current) {
        setData(previous => previous ? { ...previous, ai: value.ai } : previous)
      }
    },
    onError: fail,
  })

  const {
    confirmed,
    load,
    groups,
    groupOffset,
    setGroupOffset,
    groupSearch,
    setGroupSearch,
    filter,
    setFilter,
    rationaleFilter,
    setRationaleFilter,
    groupSort,
    setGroupSort,
    groupId,
    setGroupId,
    member,
    setMember,
    groupName,
    setGroupName,
    nameEditing,
    setNameEditing,
    diff,
    baselineReportId,
    setBaselineReportId,
    newOnlyGroups,
    setNewOnlyGroups,
    openRules,
    setOpenRules,
    setActiveMode,
    openSeverities,
    setOpenSeverities,
    localPack,
    activeDetail,
    detailLoading,
    anatomy,
    visibleGroups,
    modeTree,
    queueGroups,
    activeNode,
    groupSampleTargets,
    carryOverCounts,
    selectedBrief,
    chosen,
    allGroupsRef,
    updateCachedGroupEvidence,
    applySavedGroupReview,
  } = useWorkbenchLocalPackData({
    base,
    blockId,
    versionId,
    reportId,
    production,
    data,
    setData,
    step,
    setStep,
    viewMode,
    historyEvent,
    refresh,
    setRefresh,
    aiRunning,
    aiFetchEpoch,
    alive,
    run,
    onChanged,
    onResetRevisionDraft: value => {
      setSelectedGroups(new Map())
      setMergeMode(false)
      setMergeDestination('')
      setSelectedRecords(new Set())
      selectionGroups.current.clear()
      setEditor(null)
      setSplitMove(null)
      setReason('')
      setFields(value.current?.identity_fields || ['object', 'check_point', 'mode'])
      setCriteria(value.current?.criteria || '')
      setReusable(value.current?.reusable || false)
      setCompatible(value.current?.compatible_versions || false)
    },
    fail,
  })
  loadRef.current = load

  useEffect(() => {
    if (groupId && onActiveGroupChange) onActiveGroupChange(groupId)
  }, [groupId, onActiveGroupChange])

  useEffect(() => {
    if (requestedGroupId && requestedGroupId !== groupId && groups?.items.some(g => g.id === requestedGroupId)) {
      setGroupId(requestedGroupId)
    }
  }, [requestedGroupId, groups?.items])

  useEffect(() => {
    if (!shareCaptureRef) return
    shareCaptureRef.current = () => ({
      groupId,
      step,
      viewMode,
      groupSearch,
      filter,
      rationaleFilter,
      groupSort,
    })
    return () => { shareCaptureRef.current = null }
  }, [shareCaptureRef, groupId, step, viewMode, groupSearch, filter, rationaleFilter, groupSort])

  useEffect(() => {
    if (!initialSharedState || !data) return
    if (initialSharedState.step === 1 || initialSharedState.step === 2) setStep(initialSharedState.step)
    if (initialSharedState.viewMode === 'detail' || initialSharedState.viewMode === 'matrix') setViewMode(initialSharedState.viewMode)
    if (typeof initialSharedState.groupSearch === 'string') setGroupSearch(initialSharedState.groupSearch)
    if (typeof initialSharedState.filter === 'string') setFilter(initialSharedState.filter)
    if (typeof initialSharedState.rationaleFilter === 'string') setRationaleFilter(initialSharedState.rationaleFilter)
    if (typeof initialSharedState.groupSort === 'string') setGroupSort(initialSharedState.groupSort as typeof groupSort)
    if (typeof initialSharedState.groupId === 'string' && initialSharedState.groupId) setGroupId(initialSharedState.groupId)
    onConsumeSharedState?.()
  }, [initialSharedState, data, onConsumeSharedState])

  const dirtyName = !!member?.group && groupName !== member.group.label
  const identityChanged = !!data?.current && JSON.stringify([...fields].sort()) !== JSON.stringify([...data.current.identity_fields].sort())
  const writable = !!data?.can_edit && !busy && !triageBusy && !groupNavigating && !historyEvent && !isWorkbenchTaskActive(data.task) && !aiRunning
  const mergeGroups = [...selectedGroups.values()]
  const mergeRecordCount = mergeGroups.reduce((total, group) => total + group.record_count, 0)
  const mergeConflict = new Set(mergeGroups.map(group => `${groupCode(group)}\u0000${groupMode(group)}`)).size > 1

  const {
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
  } = useWorkbenchMutations({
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
    chosenLabel: chosen?.label,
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
  })

  const drag = useLogDrag({
    scope: panel,
    enabled: writable && step === 1 && !editor && !dirtyRationale,
    revision: data?.revision ?? -1,
    onDrop: moveLogs,
  })

  const facetScope = `${groupId}|${data?.revision ?? 0}|${historyEvent || ''}`
  const facet = facetState.scope === facetScope ? facetState.value : null
  const selectFacet = (value: FacetSelection | null) => setFacetState({ scope: facetScope, value })

  useEffect(() => { if (data) panel.current?.scrollIntoView({ block: 'start' }) }, [!!data])
  useEffect(() => {
    if (!groupId) return
    const row = panel.current?.querySelector<HTMLElement>(`.ws-workbench-group-list [data-log-drop="${CSS.escape(groupId)}"], .ws-workbench-group-list .ws-workbench-selected`)
    row?.scrollIntoView({ block: 'nearest' })
  }, [groupId, groups])

  useEffect(() => {
    if (!data?.current) return
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || editor) return
      if (isTypingTarget(e)) return
      const key = shortcutKey(e)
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.current, editor, viewMode, groupId, queueGroups, dirtyRationale, dirtyName, dock.open, dock.tab])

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
  }, [siblingReports, t])
  const siblingIndex = useMemo(() => (siblingReports || []).findIndex(r => r.id === reportId), [siblingReports, reportId])
  const hasSiblingSwitcher = !!onSelectReport && (siblingReports?.length ?? 0) > 1

  if (!data) {
    return (
      <section className="ws-panel ws-workbench ws-studio-workbench">
        <p role={error ? 'alert' : 'status'} className="ws-loading-status">
          {!error && <LoaderCircle size={16} className="spin" aria-hidden="true" />}
          {error || t('전체 입력과 현재 분류 상태를 확인하고 있습니다.')}
        </p>
        <Button variant="outline" onClick={onBack}>{t('보고서 목록')}</Button>
      </section>
    )
  }

  const itemMeta = getSanityItemMeta(data.report.item_id, [data.report.family])
  const task = data.task
  const reviewReport = { ...data.report, check_status: chosen?.check_status || 'UNKNOWN' }
  const transitionBlocked = !confirmed || dirtyName || dirtyRationale || identityChanged || !!historyEvent || busy || groupNavigating || aiRunning
  const missing = data.summary.rationale_counts.MISSING
  const stale = data.summary.rationale_counts.STALE
  const confirmedReasons = data.summary.rationale_counts.CONFIRMED
  const confirmBlocked = !writable || !data.ready || dirtyName || identityChanged || dirtyRationale || !!missing || !!stale || data.stale || (reusable && !criteria.trim())
  const blockedHint = dirtyRationale || dirtyName ? t('작성 중인 내용을 저장하거나 취소하세요.')
    : aiRunning && production && data.ai?.job ? aiJobMessage(data.ai.job)
    : isWorkbenchTaskActive(task) || aiRunning ? t('분류 초안을 생성 중입니다.')
    : !data.ready ? t('보고서 수신·파싱 완료 후 확정할 수 있습니다.')
    : missing || stale ? t('{{missing}}{{stale}}{{stale2}}를 먼저 검토하세요.', { missing: missing ? t('근거가 누락된 그룹 {{count}}개', { count: n(missing) }) : '', stale: missing && stale ? ' · ' : '', stale2: stale ? t('재검토가 필요한 그룹 {{count}}개', { count: n(stale) }) : '' })
    : data.stale ? t('참고 분류가 변경되었습니다. 현재 구성을 재검토하세요.')
    : identityChanged ? t('변경한 분류 기준으로 초안을 다시 생성하세요.')
    : reusable && !criteria.trim() ? t('재사용할 분류 기준을 입력하세요.') : ''

  function openSchematic(target?: string, rule?: string) {
    setSchematicFocus({ groupId, target: target?.trim() || '', rule: rule?.trim() || '' })
    setSchematicOpen(true)
    // With a classification it opens beside the log source, so nothing above the dock moves.
    if (data?.current) { setViewMode('detail'); setDock({ tab: 'schematic', open: true }) }
  }
  function closeSchematic() {
    setSchematicOpen(false)
    if (dock.tab === 'schematic') setDock({ tab: 'source', open: true })
  }
  const docked = !!data.current && viewMode === 'detail' && !!groupId
  const schematicActive = docked ? dock.tab === 'schematic' : schematicOpen
  const schematicFocused = schematicFocus.groupId === groupId ? schematicFocus : null
  const schematic = (
    <GcaSchematicDrawer
      base={base}
      circuitBase={circuitBase}
      csrf={session.csrf}
      groupId={groupId || undefined}
      groupLabel={chosen?.label || undefined}
      gcaRule={schematicFocused?.rule || data.report.rule}
      initialTarget={schematicFocused?.target || groupSampleTargets[0] || ''}
      groupTargets={groupSampleTargets}
      connectionId={connectionId || undefined}
      modelId={modelId || undefined}
      onClose={closeSchematic}
    />
  )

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
      onSave={body => mutate(`/groups/${groupId}/rationale`, body, t('선택 그룹의 분류 근거를 저장했습니다.'), groupId)}
    />
  )
  const groupCitations = preservedCitationsFor(data.current?.model_metadata?.preserved_citations, groupId || undefined)
  const dockTabs: RecordDockTab[] = groupId ? [
    {
      id: 'distribution',
      tone: anatomyIsMixed(anatomy.data) ? 'warn' : undefined,
      label: <>{t('분포')}{anatomy.data && <small>{anatomyIsMixed(anatomy.data) ? t('혼합 {{count}}종', { count: n(anatomy.data.pattern_count) }) : t('단일')}</small>}</>,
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
    { id: 'samples', label: <>{t('대표·경계 샘플')}{anatomy.data && <small>{n(anatomy.data.outlier_samples.length)}</small>}</>, content: <AnatomySamples data={anatomy.data} /> },
    // Mounted once asked for: it loads the netlist.
    { id: 'schematic', label: <><CircuitBoard size={13} />{t('회로도')}</>, content: schematicOpen && (dock.tab === 'schematic' || schematicFocused) && schematic },
    ...(data.report.preserved_sources?.some(file => file.content_available_to_ai)
      ? [{ id: 'snippets', label: t('관련 SDC'), content: <LazyAnatomySnippets key={`${groupId}:${data.revision}:${historyEvent}`} base={base} groupId={groupId} revision={data.revision} eventId={historyEvent} active={dock.open && dock.tab === 'snippets'} /> }]
      : []),
    ...(data.report.preserved_sources?.length
      ? [{ id: 'preserved', label: <>{t('보존 근거 파일')}<small>{n(data.report.preserved_sources.length)}</small></>, content: <PreservedSources inline files={data.report.preserved_sources} base={production ? base : undefined} /> }]
      : []),
    ...(groupCitations.length
      ? [{ id: 'citations', label: t('AI 인용 근거'), content: <PreservedCitations inline files={data.report.preserved_sources} citations={data.current?.model_metadata?.preserved_citations} sources={data.current?.model_metadata?.preserved_citation_sources} target={groupId} /> }]
      : []),
  ] : []

  const rc = data.summary.rationale_counts
  const queueChips: { value: string; label: string; count: number; tone?: string }[] = step === 1 ? [
    { value: '', label: t('전체'), count: data.summary.total },
    { value: 'UNRESOLVED', label: t('미검토'), count: Math.max(0, data.summary.total - (rc.CONFIRMED || 0)), tone: 'todo' },
    { value: 'CONFIRMED', label: t('검토 완료'), count: rc.CONFIRMED || 0, tone: 'ok' },
    ...(rc.STALE ? [{ value: 'STALE', label: t('재검토'), count: rc.STALE, tone: 'warn' }] : []),
    ...(rc.MISSING ? [{ value: 'MISSING', label: t('근거 누락'), count: rc.MISSING, tone: 'warn' }] : []),
  ] : [
    { value: '', label: t('전체'), count: data.summary.total },
    { value: 'UNREVIEWED', label: t('미검토'), count: data.summary.pending, tone: 'todo' },
    { value: 'PASS', label: 'PASS', count: data.summary.counts.PASS || 0, tone: 'ok' },
    { value: 'FAIL', label: 'FAIL', count: data.summary.counts.FAIL || 0, tone: 'fail' },
    ...(data.summary.counts.DEFER ? [{ value: 'DEFER', label: t('보류'), count: data.summary.counts.DEFER, tone: 'warn' }] : []),
    ...(data.summary.counts.STALE ? [{ value: 'STALE', label: t('재검토'), count: data.summary.counts.STALE, tone: 'warn' }] : []),
  ]

  const childPatterns = anatomy.data && anatomy.data.pattern_count > 1 ? anatomy.data.facets.pattern : []
  const patternChildren = viewMode === 'detail' && (anatomy.loading || childPatterns.length > 0) && (
    <div className="ws-group-patterns" role="group" aria-label={t('선택 그룹의 패턴')}>
      {anatomy.loading ? <span className="ws-group-patterns-loading"><LoaderCircle size={11} className="spin" />{t('패턴 분석 중')}</span> : childPatterns.map(pattern => {
        const active = facet?.kind === 'pattern' && facet.value === pattern.value
        const label = pattern.label || pattern.value
        const choose = () => selectFacet(active ? null : { kind: 'pattern', value: pattern.value, label })
        return (
          <div key={pattern.value} role="button" tabIndex={0} aria-pressed={active} title={pattern.sample_object ? t('{{label}}\n예: {{sampleObject}}', { label, sampleObject: pattern.sample_object }) : label} className="ws-group-pattern"
            onClick={choose} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose() } }}>
            <span>{label}</span><b>{n(pattern.count)}</b><small>{pattern.pct}%</small>
          </div>
        )
      })}
      {!anatomy.loading && anatomy.data && anatomy.data.pattern_count > childPatterns.length && (
        <span className="ws-group-patterns-more">{t('외 {{count}}종', { count: n(anatomy.data.pattern_count - childPatterns.length) })}</span>
      )}
    </div>
  )

  const records = groupId && (
    <Records
      dock={{ tabs: dockTabs, tab: dock.tab, open: true, onChange: next => { if (next.tab === 'schematic' && !(schematicOpen && schematicFocused)) openSchematic(); else setDock({ tab: next.tab, open: true }) } }}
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
    <section ref={panel} className={`ws-panel ws-workbench ws-studio-workbench${drag.drag ? ' ws-dragging-logs' : ''}`} data-step={step} aria-label={t('Sanity item 순차 검토')}>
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
        schematicOpen={schematicActive}
        onConnectionChange={chooseConnection}
        onModelChange={setSelectedModel}
        onBeginMerge={beginMerge}
        onBeginJudgment={beginJudgment}
        onConfirmCluster={() => void mutate('/clustering?compact=true', { action: 'CONFIRM', reason, reusable, compatible_versions: reusable && compatible, criteria: reusable ? criteria : '' }, t('전체 분류를 확정했습니다. 그룹별 사용자 판정을 저장하세요.'))}
        onRunQuickTriage={() => void runQuickTriage()}
        onProposeAI={() => void proposeAI()}
        onProposeEngine={() => void propose()}
        onRunBatchReviewAI={() => void runBatchReviewAI()}
        onRunBulkAdopt={reg => void runBulkAdopt(reg)}
        onRunBulkEvidence={(stage, enabled) => void runBulkEvidence(stage, enabled)}
        onOpenExport={() => setExportOpen(true)}
        onToggleSchematic={() => schematicActive ? closeSchematic() : openSchematic()}
        onReload={() => { resetPoll(); load().catch(fail) }}
      />
      {!(data.current && viewMode === 'detail') && <PreservedSources files={data.report.preserved_sources} base={production ? base : undefined} />}
      {!(data.current && viewMode === 'detail') && <PreservedCitations files={data.report.preserved_sources} citations={data.current?.model_metadata?.preserved_citations} sources={data.current?.model_metadata?.preserved_citation_sources} target={groupId || undefined} />}
      <Toast tone="error" message={error} onDismiss={() => setError('')} />
      <Toast message={notice} onDismiss={() => setNotice('')} />
      {historyEvent && <p className="ws-notice">{t('이전 개정의 구성을 조회 중입니다. 읽기 전용입니다.')} <button type="button" onClick={() => { setHistoryEvent(null); setGroupId(''); setGroupOffset(0) }}>{t('현재 구성으로 돌아가기')}</button></p>}
      {data.stale && !isWorkbenchTaskActive(task) && !aiRunning && <p className="ws-error">{t('참고 분류가 변경되었습니다. 새 초안을 받거나 구성을 검토·저장한 뒤 다시 확정하세요.')}</p>}
      {step === 1 && blockedHint && <p className="ws-step-hint" id={`${inputId}-step-hint`}>{blockedHint}</p>}
      {step === 1 && !confirmed && !blockedHint && <span id={`${inputId}-step-hint`} className="sr-only">{t('전체 분류를 확정한 뒤 그룹별 판정을 진행할 수 있습니다.')}</span>}
      {!data.can_edit && <p className="ws-step-hint">{t('조회 전용 · 현재 분류 및 사용자 판정을 변경할 권한이 없습니다.')}</p>}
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
      {production && !data.ai?.enabled && !data.current && !data.can_edit && <p className="ws-notice" role="status">{t('OA AI가 아직 설정되지 않았습니다. 운영 담당자가 모델 연결을 설정한 뒤 AI 분류를 시작할 수 있습니다.')}</p>}
      <WorkspaceAiNotices production={production} ai={data.ai} choice={choice} stage="cluster" />
      {production && data.can_edit && data.ai?.enabled && !data.ai.supported && <p className="ws-notice" role="status">{t('AI 분류 요청 조건을 충족하지 못했습니다. 보고서 수신·파싱과 전체 로그의 준비 상태를 확인해 주세요.')}</p>}
      {pollPaused && aiRunning && <p className="ws-notice" role="status">{t('상태 자동 조회를 잠시 멈췄습니다. 서버 작업은 계속됩니다. ‘최신 구성 다시 조회’로 상태 확인을 이어가세요.')}</p>}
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
            <span>{production ? `${aiExecutionLabel(data.ai.job)} · ${aiJobMessage(data.ai.job)}` : aiRunning ? t('AI가 전체 로그와 확정 사례로 분류 초안을 생성·저장하고 있습니다. 새로고침 후에도 상태를 확인할 수 있습니다.') : data.ai.job.status === 'UNKNOWN' ? t('AI 호출 결과를 확인하지 못했습니다. 자동 재호출하지 않습니다. 새 요청은 추가 사용량이 발생할 수 있습니다.') : data.ai.job.status === 'SAVE_FAILED' ? t('받은 AI 결과를 저장하지 못했습니다. 모델을 다시 호출하지 않고 저장을 재시도할 수 있습니다.') : data.ai.job.status === 'STALE' ? t('검토 개정이나 참고 사례가 바뀌어 AI 결과를 적용하지 않았습니다. 최신 상태를 확인하고 새 초안을 요청하세요.') : t('AI 분류를 완료하지 못했습니다. 기존 구성은 유지됩니다. ({{error}})', { error: data.ai.job.error || 'AI_CALL_FAILED' })}</span>
            <div className="ws-inline-job-actions">
              {data.ai.job.status === 'SAVE_FAILED' && data.can_edit && <Button variant="outline" size="sm" disabled={busy} onClick={() => void proposeAI(true)}>{t('받은 AI 결과 저장')}</Button>}
              {production && aiRunning && data.can_edit && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void controlClusterJob('cancel')}>{t('작업 취소')}</Button>}
              {production && data.ai.job.resumable && ['FAILED', 'CANCELLED'].includes(data.ai.job.status) && data.can_edit && <Button variant="outline" size="sm" disabled={busy} onClick={() => void controlClusterJob('resume')}>{t('중단 지점부터 재개')}</Button>}
            </div>
          </div>
          {production && aiRunning && data.ai.job.progress?.round_total ? <progress className="ws-inline-ai-progress" max={data.ai.job.progress.round_total} value={data.ai.job.progress.round_completed ?? 0} /> : null}
        </div>
      )}
      {production && data.ai?.job && aiValidationMessage(data.ai.job) && <p className="ws-notice" role="status">{aiValidationMessage(data.ai.job)}</p>}
      {production && data.ai?.job && <UnknownBatchRecovery job={data.ai.job} disabled={!data.can_edit || busy} onAccessDenied={() => { bumpEpoch(); setData(null) }} onRefresh={() => { bumpEpoch(); void load().catch(fail) }} />}
      {!data.ready && <p className="ws-notice">{t('원문 수신·파싱과 필수 근거가 준비되어야 분류를 확정할 수 있습니다.')}</p>}
      {identityChanged && <p className="ws-notice">{t('분류 필드를 변경했습니다. 새 초안을 생성하거나 필드를 현재 분류 기준으로 되돌린 뒤 진행하세요.')}</p>}
      {task && isWorkbenchTaskActive(task) && <div className="ws-workbench-task" aria-label={t('전체 로그 분류 진행')}><div><strong>{task.status === 'FAILED' ? t('분류 작업 실패') : task.status === 'STALE' ? t('참조 변경 · 작업 재검토') : t('전체 로그 분류 진행')}</strong><span>{t('{{processed}} / {{count}}건', { processed: n(task.processed), count: n(task.record_count) })}</span></div><progress max={Math.max(task.record_count, 1)} value={task.processed} />{task.error && <p>{t('{{error}} · 부분 결과는 확정되지 않았습니다.', { error: task.error })}</p>}{busy && ['PENDING', 'RUNNING'].includes(task.status) ? <Button variant="outline" onClick={() => { run.current++ }}>{t('현재 작업 뒤 일시정지')}</Button> : !busy && data.can_edit && isWorkbenchTaskActive(task) && <div><Button variant="outline" disabled={task.status === 'STALE'} onClick={() => void propose(true)}>{t('저장한 위치에서 이어서 처리')}</Button><Button variant="outline" onClick={() => void cancelTask()}>{t('분류 작업 취소')}</Button></div>}</div>}
      {step === 2 && data.summary.complete && <div className="ws-review-complete" role="status"><Check size={20} /><div><strong>{t('{{count}}개 그룹의 판정을 완료했습니다.', { count: n(data.summary.total) })}</strong><p>{t('판정은 검토 이력으로 저장됩니다. AI 참고에는 등록한 근거만 사용합니다.')}</p></div><div className="ws-review-complete-actions">{production && <Button variant="outline" onClick={() => setExportOpen(true)}><FileDown size={15} />{t('산출물 내보내기')}</Button>}<Button onClick={onBack}>{t('보고서 목록으로')}<ArrowRight size={15} /></Button></div></div>}
      {schematicOpen && !docked && schematic}
      {data.current && viewMode === 'matrix' && (
        <div className="ws-matrix-container">
          <div className="ws-workbench-filter ws-matrix-filter-bar">
            <label><span className="sr-only">{t('그룹 검색')}</span><div className="ws-group-search"><Input aria-label={t('그룹 검색')} value={groupSearch} maxLength={100} placeholder={t('그룹·룰·계층 검색')} onChange={event => { setGroupSearch(event.target.value); setGroupOffset(0) }} />{groupSearch && <button type="button" aria-label={t('그룹 검색 지우기')} onClick={() => { setGroupSearch(''); setGroupOffset(0) }}><X size={13} /></button>}</div></label>
            {step === 1 && <label><span className="sr-only">{t('근거 상태')}</span><select aria-label={t('그룹 근거 필터')} value={rationaleFilter} onChange={event => { setRationaleFilter(event.target.value); setGroupOffset(0) }}><option value="">{t('전체 그룹')}</option><option value="UNRESOLVED">{t('미검토·재검토')}</option>{Object.entries(rationaleLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>}
            {step === 2 && <label><span className="sr-only">{t('판정 상태')}</span><select aria-label={t('그룹 판정 필터')} value={filter} onChange={event => { setFilter(event.target.value); setGroupOffset(0) }}><option value="">{t('모든 판정')}</option><option value="UNREVIEWED">{t('미검토·보류·재검토')}</option>{['PASS', 'FAIL', 'DEFER', 'STALE'].map(key => <option key={key} value={key}>{statusLabels[key]}</option>)}</select></label>}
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
          {groups && groups.total > groups.limit && <PaginationBar className="ws-pagination" offset={groups.offset} limit={groups.limit} total={groups.total} label={t('그룹')} onChange={setGroupOffset} />}
        </div>
      )}
      {data.current && viewMode === 'detail' && (
        <div className="ws-workbench-columns ws-studio-columns ws-gca-layout" role="region" aria-label={step === 1 ? t('1단계 전체 로그 분류') : t('2단계 확정 그룹별 판정')}>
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
              if (dirtyRationale) { setError(t('작성 중인 그룹 근거를 저장하거나 취소한 뒤 다른 그룹을 선택하세요.')); return }
              if (dirtyName) { setError(t('그룹 이름 변경을 저장하거나 취소한 뒤 다른 그룹을 선택하세요.')); return }
              if (id !== groupId) setMember(null)
              setGroupId(id); setNameEditing(false)
            }}
            diff={diff}
            drag={drag}
            patternChildren={patternChildren}
            selectedRecordsCount={selectedRecords.size}
            onSplitSelectedToNewGroup={() => {
              if (!selectedRecords.size) { setNotice(t('새 그룹으로 옮길 로그를 먼저 선택하거나 이곳으로 끌어다 놓으세요.')); return }
              moveLogs(selectionMove(), NEW_LOG_GROUP)
            }}
            onError={setError}
          />
          <section className="ws-workbench-detail ws-studio-evidence" aria-label={t('선택 그룹 상세')}>
            {groupId ? (
              <>
                <header className="ws-selected-group-header">
                  <div>
                    <h2>{dataText(chosen?.label) || t('선택 그룹 조회 중…')}</h2>
                    <span>
                      {chosen ? t('로그 {{count}}건', { count: n(chosen.record_count) }) : t('로그 조회 중')}
                      {chosen && <> {t('· 도구 판정')} <Badge variant="outline" className={`ws-status ws-status-${chosen.check_status.toLowerCase()}`}>{labels[toolResultStatus({ ...data.report, check_status: chosen.check_status })]}</Badge></>}
                    </span>
                  </div>
                  <div className="ws-selected-group-actions">
                    {production && groupId && !historyEvent && (
                      <EvidenceSharing
                        key={`evidence:${groupId}:${data.revision}`}
                        base={`${base}/groups/${groupId}`}
                        stage="CLUSTER"
                        initialChoice={selectedBrief?.evidence_choice}
                        onUpdated={updateCachedGroupEvidence}
                        disabled={busy || dirtyName || dirtyRationale || aiRunning}
                        onError={fail}
                      />
                    )}
                    <Button variant={schematicActive ? 'default' : 'outline'} size="sm" onClick={() => openSchematic()}>
                      <CircuitBoard size={14} />{t('회로도 보기')}
                    </Button>
                    {step === 1 && data.can_edit && chosen && !historyEvent && (
                      <Button variant="ghost" size="sm" disabled={!writable || dirtyRationale} onClick={() => { setEditReason(reason); setEditor('rename') }}>
                        <Pencil size={14} />{t('이름 변경')}
                      </Button>
                    )}
                  </div>
                </header>
                {(() => {
                  const brief = groups?.items.find(group => group.id === groupId)
                  const line = brief?.rationale.summary || brief?.rationale.reason
                  return step === 2 && line ? <p className="ws-group-headline" title={line}><b>{t('분류 근거')}</b>{line}</p> : null
                })()}
                {step === 1 && selectedRecords.size > 0 && !dirtyRationale && (
                  <div className="ws-workbench-edit">
                    <span>{t('로그 {{count}}건 선택 · 페이지 간 선택 유지', { count: n(selectedRecords.size) })}</span>
                    <div>
                      <Button variant="outline" size="sm" disabled={!writable || dirtyRationale} onClick={() => moveLogs(selectionMove(), groupId)}>{t('선택 로그를 이 그룹으로 이동')}</Button>
                      <Button variant="outline" size="sm" disabled={!writable || dirtyRationale} onClick={() => moveLogs(selectionMove(), NEW_LOG_GROUP)}>{t('새 그룹')}</Button>
                      <Button variant="ghost" size="icon" aria-label={t('로그 선택 해제')} disabled={busy} onClick={() => { setSelectedRecords(new Set()); selectionGroups.current.clear() }}><X size={14} /></Button>
                    </div>
                  </div>
                )}
                <div className="ws-decide-slot">
                  {step === 1 ? rationale : confirmed && (groupNavigating || !chosen ? (
                    <p role="status" className="ws-loading-status"><LoaderCircle size={16} className="spin" aria-hidden="true" />{t('선택 그룹을 조회 중입니다.')}</p>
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
                      onSaved={applySavedGroupReview}
                      onAdvance={() => advance(2)}
                    />
                  ))}
                </div>
                {records}
              </>
            ) : <p className="ws-muted">{t('왼쪽에서 검토할 그룹을 선택하세요.')}</p>}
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
        onWithdraw={() => void mutate('/clustering?compact=true', { action: 'WITHDRAW', reason }, t('분류 확정을 해제했습니다. 이전 판정은 이력으로 보존됩니다.'))}
        onProposeAI={() => void proposeAI()}
        onProposeEngine={() => void propose()}
        onSelectHistoryEvent={eventId => { setHistoryEvent(eventId); setGroupId(''); setGroupOffset(0); setStep(1) }}
        onReload={() => load().catch(fail)}
        onExpired={onExpired}
        onError={fail}
      />
      <p id={drag.helpId} className="sr-only">{t('손잡이에서 Space 또는 Enter로 로그를 집고, 방향키로 그룹을 선택한 다음 Enter로 이동합니다. Escape로 취소합니다.')}</p>
      <p role="status" aria-live="polite" className="sr-only">{drag.announcement}</p>
      {drag.drag && (
        <div
          className={`ws-log-drag-preview${drag.drag.keyboard ? ' ws-log-keyboard-preview' : ''}`}
          style={drag.drag.keyboard ? undefined : { left: Math.max(8, Math.min(drag.drag.x + 14, window.innerWidth - 238)), top: Math.max(8, Math.min(drag.drag.y + 14, window.innerHeight - 80)) }}
          aria-hidden="true"
        >
          <GripVertical size={17} />
          <div>
            <strong>{t('{{count}}건 이동', { count: n(drag.drag.ids.length) })}</strong>
            <span>{drag.drag.keyboard ? t('↑ ↓ 그룹 선택 · Enter 이동 · Esc 취소') : drag.drag.target === NEW_LOG_GROUP ? t('놓아서 새 그룹 만들기') : drag.drag.target && drag.drag.target !== drag.drag.sourceGroup ? t('놓아서 이 그룹으로 이동') : t('왼쪽 그룹에 놓으세요')}</span>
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
        onConfirm={confirmGroupDialog}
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
