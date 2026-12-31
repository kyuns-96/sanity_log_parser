import { useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { extractRecordTarget } from './sanityItemRegistry'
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
import {
  groupCode,
  groupMode,
  groupSeverity,
  severityRank,
  type ModeNode,
  type SeverityNode,
} from './WorkbenchGroupTree'
import {
  workspaceRequest as request,
  type EvidenceChoiceState,
  type GroupBrief,
  type GroupDetailBundle,
  type GroupRecords,
  type PageResult,
  type PipelineTask,
  type ReportDiff,
  type ReviewCase,
  type WorkbenchBootstrap,
  type WorkbenchView,
  type WorkspaceReport,
  type WorkspaceReports,
} from './workspaceApi'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export const isWorkbenchTaskActive = (task: PipelineTask | null) =>
  !!task && ['PENDING', 'RUNNING', 'FAILED', 'STALE'].includes(task.status)

export interface AllGroupsSnapshot {
  revision: number
  items: GroupBrief[]
  total: number
}

export interface UseWorkbenchLocalPackDataParams {
  base: string
  blockId: string
  versionId: string
  reportId: string
  production: boolean
  data: WorkbenchView | null
  setData: Dispatch<SetStateAction<WorkbenchView | null>>
  step: 1 | 2
  setStep: Dispatch<SetStateAction<1 | 2>>
  viewMode: 'detail' | 'matrix'
  historyEvent: string | null
  refresh: number
  setRefresh: Dispatch<SetStateAction<number>>
  aiRunning: boolean
  aiFetchEpoch: MutableRefObject<number>
  alive: MutableRefObject<boolean>
  run: MutableRefObject<number>
  onChanged: (value: WorkbenchView) => void
  onResetRevisionDraft: (value: WorkbenchView) => void
  fail: (err: unknown) => void
}

export function useWorkbenchLocalPackData({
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
  onResetRevisionDraft,
  fail,
}: UseWorkbenchLocalPackDataParams) {
  const { t } = useTranslation()
  const [groups, setGroups] = useState<PageResult<GroupBrief> | null>(null)
  const [groupOffset, setGroupOffset] = useState(0)
  const [groupSearch, setGroupSearch] = useState('')
  const [filter, setFilter] = useState('')
  const [rationaleFilter, setRationaleFilter] = useState('')
  const [groupSort, setGroupSort] = useState<'' | 'COUNT'>('')
  const [groupId, setGroupId] = useState('')
  const [member, setMember] = useState<GroupRecords | null>(null)
  const [groupName, setGroupName] = useState('')
  const [nameEditing, setNameEditing] = useState(false)
  const [diff, setDiff] = useState<ReportDiff | null>(null)
  const [baselineReportId, setBaselineReportId] = useState('')
  const [newOnlyGroups, setNewOnlyGroups] = useState(false)
  const [openRules, setOpenRules] = useState<Set<string>>(new Set())
  const [activeMode, setActiveMode] = useState('')
  const [openSeverities, setOpenSeverities] = useState<Set<string>>(new Set())
  const [modeReports, setModeReports] = useState<WorkspaceReport[]>([])
  const [localPackState, setLocalPackState] = useState<{
    key: string
    status: 'idle' | 'loading' | 'done' | 'failed'
    result: LocalPackLoadResult | null
  }>({ key: '', status: 'idle', result: null })
  const [localPackEpoch, setLocalPackEpoch] = useState(0)
  const [groupDetailState, setGroupDetailState] = useState<{
    key: string
    data: GroupDetailBundle | null
    error: string
  }>({ key: '', data: null, error: '' })

  const refreshRef = useRef(0)
  refreshRef.current = refresh
  const initialGroupParam = useRef(new URLSearchParams(location.search).get('group') || '')
  const lastRevision = useRef(-1)
  const workbenchLoadedRef = useRef<{ base: string; at: number } | null>(null)
  const diffLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const modeReportsLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const groupsLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const allGroupsRef = useRef<AllGroupsSnapshot | null>(null)
  const prevGroupSearchRef = useRef('')

  const confirmed = !!data?.summary.confirmed && !isWorkbenchTaskActive(data.task) && !aiRunning

  function applyBootstrap(boot: WorkbenchBootstrap) {
    const value = boot.workbench
    const revChanged = lastRevision.current !== value.revision
    const nextRefresh = revChanged ? refreshRef.current + 1 : refreshRef.current
    let chosenGid = groupId
    if (revChanged) {
      setMember(null)
      setNameEditing(false)
      onResetRevisionDraft(value)
      if (initialGroupParam.current && lastRevision.current === -1) {
        chosenGid = initialGroupParam.current
        setGroupId(chosenGid)
        if (value.summary.confirmed && !isWorkbenchTaskActive(value.task)) setStep(2)
        initialGroupParam.current = ''
      } else {
        chosenGid = boot.initial_group_id || ''
        setGroupId(chosenGid)
        setGroupOffset(0)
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

    setData(value)
    onChanged(value)
    if (revChanged) setRefresh(nextRefresh)
    if (!value.summary.confirmed || isWorkbenchTaskActive(value.task)) setStep(1)
  }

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base])

  // Local-first snapshot (records <= 50k + all-groups anatomy/rationale/review + diff in 1 single call).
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
  }, [base, localPackEnabled, data?.revision, historyEvent, baselineReportId, production, localPackKey, data])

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
    if (cachedDetail || localPackLoading) return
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
          error: err instanceof Error ? err.message : i18n.t('그룹 상세 정보를 불러오지 못했습니다.'),
        })
      }
    })
    return () => controller.abort()
  }, [base, detailKey, activeDetailGroup, activeDetailRev, step, historyEvent, needDetailRecords, confirmed, production, cachedDetail, localPackLoading])

  const anatomyData = activeDetail?.anatomy ?? (activeDetailGroup && activeDetailRev >= 1 ? getCachedGroupAnatomy(base, activeDetailGroup, activeDetailRev, historyEvent, false) : null)
  const anatomy = { data: anatomyData, loading: detailLoading && !anatomyData, error: detailError }

  // Standalone /diff fallback for unclustered reports (launchpad) or if local-pack failed.
  useEffect(() => {
    if (!production || !data) return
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  // 0-DB client group filter/sort/search when all groups of this revision are loaded, with API fallback.
  useEffect(() => {
    if (!data?.current) { setGroups(null); return }
    const searchChanged = prevGroupSearchRef.current !== groupSearch
    prevGroupSearchRef.current = groupSearch
    const activeStatus = step === 2 ? filter : ''
    const activeRationaleStatus = step === 1 ? rationaleFilter : ''
    const activeSort = viewMode === 'detail' ? groupSort : ''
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, data?.revision, groupOffset, groupSearch, filter, rationaleFilter, step, historyEvent, refresh, viewMode, groupSort, localPack])

  const visibleGroups = useMemo(() => (groups?.items || []).filter(group => {
    if (!newOnlyGroups || !diff?.available) return true
    const gstat = diff.by_group[group.id]
    return !gstat || gstat.new_count > 0
  }), [groups?.items, newOnlyGroups, diff])

  const reportMode = (data?.report.source?.mode || '').trim()
  // An empty mode or rule stays empty here; the tree names it in the current language.
  const modeTree = useMemo(() => {
    const todo = (g: GroupBrief) => step === 1 ? g.rationale.status !== 'CONFIRMED' : !['PASS', 'FAIL'].includes(g.status)
    const modes = new Map<string, ModeNode>()
    const node = (mode: string) => modes.get(mode) || modes.set(mode, { mode, codes: [], severities: [], groups: 0, records: 0, todo: 0 }).get(mode)!
    if (data?.current) node(reportMode)
    for (const g of visibleGroups) {
      const entry = node(groupMode(g) || reportMode)
      const rule = groupCode(g)
      let bucket = entry.codes.find(c => c.rule === rule)
      if (!bucket) { bucket = { rule, key: `${entry.mode}\u0000${rule}`, severity: groupSeverity(g), items: [], totalRecords: 0, todo: 0 }; entry.codes.push(bucket) }
      if (severityRank(groupSeverity(g)) < severityRank(bucket.severity)) bucket.severity = groupSeverity(g)
      bucket.items.push(g); bucket.totalRecords += g.record_count; entry.groups++; entry.records += g.record_count
      if (todo(g)) { bucket.todo++; entry.todo++ }
    }
    for (const r of modeReports) {
      const mode = (r.source?.mode || '').trim()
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
    return [...modes.values()].sort((x, y) => Number(!x.mode) - Number(!y.mode) || x.mode.localeCompare(y.mode))
  }, [visibleGroups, step, modeReports, reportId, reportMode, data?.current])

  const queueGroups = useMemo(
    () => modeTree.flatMap(m => m.severities.flatMap(sev => sev.codes.flatMap(bucket => bucket.items))),
    [modeTree],
  )

  // Warm the next group ONLY when all-groups local-pack is unavailable.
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

  useEffect(() => {
    if (selectedPath) {
      setOpenRules(new Set([selectedPath.key]))
      setActiveMode(selectedPath.mode)
      setOpenSeverities(prev => prev.has(selectedPath.severity) ? prev : new Set([...prev, selectedPath.severity]))
    }
  }, [selectedPath?.key, selectedPath?.mode, selectedPath?.severity, selectedPath])

  const activeNode = modeTree.find(m => !m.report && m.mode === activeMode) || modeTree.find(m => !m.report)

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

  const selectedBrief = groups?.items.find(group => group.id === groupId) ?? null
  const chosen = (member?.group && member.group.id === groupId ? member.group : null) ?? (selectedBrief ? {
    id: selectedBrief.id,
    label: selectedBrief.label,
    record_count: selectedBrief.record_count,
    check_status: selectedBrief.check_status || data?.report.check_status || 'UNKNOWN',
  } : null)

  function updateCachedGroupEvidence(nextChoice: EvidenceChoiceState) {
    if (allGroupsRef.current) {
      allGroupsRef.current = {
        ...allGroupsRef.current,
        items: allGroupsRef.current.items.map(g => g.id === groupId ? { ...g, evidence_choice: nextChoice } : g),
      }
    }
    setGroups(prev => prev ? { ...prev, items: prev.items.map(g => g.id === groupId ? { ...g, evidence_choice: nextChoice } : g) } : prev)
  }

  function applySavedGroupReview(savedEvent: ReviewCase) {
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
  }

  return {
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
  }
}
