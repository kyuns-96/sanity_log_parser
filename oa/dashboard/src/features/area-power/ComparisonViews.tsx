import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, GitCompareArrows, LoaderCircle, RefreshCw } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import type { z } from 'zod'
import { comparisonCreatedSchema, cornerKey, format, isAreaOnlyUpload, object, request, text, uploadName, type AreaAccess, type Auth, type TrackingRecord, type TriageItem, type Upload } from './api'
import { Badge, Button, Empty, useAction } from './components/workspace'
import { Uploads } from './UploadViews'
import { formatProjectOptionLabel, useAtlas, type AtlasProject } from '@/features/atlas/atlasContext'
import { useShareLink } from '@/features/atlas/shareLinkContext'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { appUrl } from '@/lib/appUrl'
import { formatVersionLabel } from '@/lib/versionUtils'
import { gateBasis } from './gateCount'
import type { MappingDraft } from './mappingCsv'
import { HierarchyBrowser, type BrowserRow, type ChildState } from './HierarchyBrowser'
import { AREA_THRESHOLD, atLeast, loadColumns, loadMinArea, requestedMetrics, saveColumns, saveMinArea } from './metricCatalog'
import { NotesPanel } from './NotesPanel'
import { ComparisonHistoryView } from './ComparisonHistoryView'
import { ReportsView } from './TrackingReportsView'
import { TrackingOverview } from './TrackingOverview'
import { trackingOverviewSchema, type TrackingOverviewData } from './trackingApi'
import { TriagePanel } from './TriagePanel'
import { ActionNote } from './comparison/ActionNote'
import { CorrespondencePanel } from './comparison/CorrespondencePanel'
import { baselineSchema, emptySelection, groupedResults, mergeHierarchy, referenceRows, useHierarchy, type Selection, type TreeRow } from './comparison/hierarchyUtils'
import { ResultSearchBar } from './comparison/ResultSearchBar'
import { RunSelector } from './comparison/RunSelector'
import { useComparisonDetail } from './comparison/useComparisonDetail'
import { MultiVersionCompareView, type MultiShareHandle } from './multi/MultiVersionCompareView'
import type { MultiComparePresetState } from './multi/multiCompareApi'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

interface ComparisonProps { auth: Auth; access: AreaAccess; records: TrackingRecord[]; uploads: Upload[]; comparisons: TrackingRecord[]; refresh: () => Promise<void>; refreshVersion: number; loading: boolean }

export function Comparisons(props: ComparisonProps) {
  const { t } = useTranslation()
  const atlas = useAtlas()!
  const [projectId, setProjectId] = useState(() => atlas.scope.projectId || atlas.defaultProjectId || '')
  const userClearedRef = useRef(false)
  useEffect(() => {
    if (atlas.scope.projectId) {
      userClearedRef.current = false
      setProjectId(atlas.scope.projectId)
    }
  }, [atlas.scope.projectId])
  useEffect(() => {
    if (!atlas.scope.projectId && !userClearedRef.current && atlas.defaultProjectId) {
      setProjectId(prev => prev || atlas.defaultProjectId || '')
    }
  }, [atlas.scope.projectId, atlas.defaultProjectId])
  const handleProjectChange = (nextPid: string) => {
    userClearedRef.current = !nextPid
    setProjectId(nextPid)
    if (nextPid !== atlas.scope.projectId) {
      void atlas.selectScope({ projectId: nextPid, blockId: '', versionId: '' }).catch(() => undefined)
    }
  }
  const [gateCount, setGateCount] = useState(() => new URLSearchParams(atlas.routeSearch).get('unit') === 'gate')
  const unitSwitch = <button type="button" className="gate-count-switch" role="switch" aria-label={t('Gate Count 표시')} aria-checked={gateCount} onClick={() => setGateCount(value => !value)}><span>Area</span><i aria-hidden="true" /><span>Gate Count</span></button>
  const projects = atlas.catalog?.projects || []
  const project = projects.find(row => row.id === projectId)
  const picker = <label className="setup-project" title={t('홈에서 선택한 프로젝트를 이어받으며, 이 화면에서도 바꿀 수 있습니다.')}><span>{t('프로젝트')}</span><select value={projectId} onChange={event => handleProjectChange(event.target.value)}><option value="">{t('프로젝트 선택')}</option>{projects.map(row => <option key={row.id} value={row.id}>{formatProjectOptionLabel(row, atlas.projectPreferences)}</option>)}</select></label>
  return project ? <ProjectComparison key={project.id} {...props} project={project} picker={picker} gateCount={gateCount} onGateCount={setGateCount} unitSwitch={unitSwitch} /> : <>
    <section className="panel comparison-setup-bar"><div className="baseline-summary">{picker}<small>{t('홈에서 선택한 프로젝트를 이어받거나 여기서 직접 선택하세요.')}</small></div></section>
    <Empty title={t('프로젝트를 선택하세요')}>{t('프로젝트를 선택하면 비교 기준, 현재 버전 현황, 블록별 결과와 직접 비교를 바로 확인할 수 있습니다.')}</Empty>
  </>
}

type AreaSection = 'status' | 'compare' | 'multi' | 'reports' | 'history'
const VALID_AREA_SECTIONS = new Set<AreaSection>(['status', 'compare', 'multi', 'reports', 'history'])
function parseAreaSection(raw: string | null, hasComparison: boolean): AreaSection {
  if (raw && VALID_AREA_SECTIONS.has(raw as AreaSection)) return raw as AreaSection
  return hasComparison ? 'compare' : 'status'
}

function ProjectComparison(props: ComparisonProps & { project: AtlasProject; picker: ReactNode; gateCount: boolean; onGateCount: (value: boolean) => void; unitSwitch: ReactNode }) {
  const { t } = useTranslation()
  const atlas = useAtlas()!
  const shareLink = useShareLink()
  const project = props.project
  const action = useAction()
  const alive = useRef(true)
  const mutation = useRef<AbortController | null>(null)
  useEffect(() => { alive.current = true; return () => { alive.current = false; mutation.current?.abort() } }, [])
  const [baseline, setBaseline] = useState<z.infer<typeof baselineSchema> | null>(null)
  const [baselineError, setBaselineError] = useState('')
  const lastDesignation = useRef<string | null>(null)
  const initialParams = useMemo(() => new URLSearchParams(atlas.routeSearch), [])
  const [section, setSection] = useState<AreaSection>(() => parseAreaSection(initialParams.get('tab'), Boolean(initialParams.get('comparison'))))
  const [multiInitialBlockId, setMultiInitialBlockId] = useState(() => initialParams.get('block') || '')
  const [appliedRouteSearch, setAppliedRouteSearch] = useState(atlas.routeSearch)
  const multiShareRef = useRef<MultiShareHandle | null>(null)
  const [pendingMultiShare, setPendingMultiShare] = useState<MultiComparePresetState | null>(null)
  const [trackingData, setTrackingData] = useState<TrackingOverviewData | null>(null)
  const [trackingLoading, setTrackingLoading] = useState(false)
  const [trackingError, setTrackingError] = useState('')
  const initialMailId = useMemo(() => new URLSearchParams(atlas.routeSearch).get('tracking_mail') || '', [atlas.routeSearch])
  const [current, setCurrent] = useState<Selection>(emptySelection)
  const [before, setBefore] = useState<Selection>(emptySelection)
  const [mode, setMode] = useState<'project' | 'version'>('project')
  const [triageItems, setTriageItems] = useState<TriageItem[]>([])
  const [locate, setLocate] = useState<{ ancestors: string[]; id: string; nonce: number } | null>(null)
  const [mappingId, setMappingId] = useState('')
  const [mappingDraft, setMappingDraft] = useState<MappingDraft[]>([])
  const [correspondenceOpen, setCorrespondenceOpen] = useState(false)
  const [setupOpen, setSetupOpen] = useState(true)
  const [columns, setColumns] = useState<string[]>(loadColumns)
  const [minArea, setMinArea] = useState<string>(loadMinArea)
  const chooseColumns = (next: string[]) => { setColumns(next); saveColumns(next) }
  const chooseMinArea = (next: string) => { setMinArea(next); saveMinArea(next) }
  const observed = useMemo(() => {
    const params = new URLSearchParams({ metrics: requestedMetrics(columns).join(',') })
    if (minArea && AREA_THRESHOLD.test(minArea)) params.set('min_area', minArea)
    return params.toString()
  }, [columns, minArea])
  const resultTop = useRef<HTMLDivElement>(null)
  const {
    comparisonId, detail, designRoots, detailError, detailLoading, detailRefresh, setDetailRefresh,
    resultSearch, setResultSearch, resultQuery, setResultQuery,
    children, loadChildren, openComparison, closeComparison,
  } = useComparisonDetail(props.auth, props.refreshVersion, observed, alive)
  const navigateDashboard = useDashboardNavigation()

  // Apply URL params (`tab`, `comparison`, `block`, `unit`) on initial load and route updates.
  const urlHydratedRef = useRef(false)
  const pendingUrlComparisonRef = useRef(initialParams.get('comparison') || '')
  useEffect(() => {
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'area-power') return
    const urlComp = sp.get('comparison') || ''
    const urlTab = sp.get('tab')
    const urlBlock = sp.get('block') || ''
    const urlGate = sp.get('unit') === 'gate'
    if (!urlHydratedRef.current || appliedRouteSearch !== atlas.routeSearch) {
      urlHydratedRef.current = true
      if (urlTab || urlComp) {
        setSection(parseAreaSection(urlTab, Boolean(urlComp)))
      }
      if (urlBlock) setMultiInitialBlockId(urlBlock)
      if (sp.has('unit')) props.onGateCount(urlGate)
      if (urlComp && urlComp !== comparisonId) {
        pendingUrlComparisonRef.current = urlComp
        openComparison(urlComp)
        setSetupOpen(false)
        setCorrespondenceOpen(false)
      }
      setAppliedRouteSearch(atlas.routeSearch)
    }
  }, [atlas.routeSearch])

  useEffect(() => {
    if (pendingUrlComparisonRef.current && comparisonId === pendingUrlComparisonRef.current) {
      pendingUrlComparisonRef.current = ''
    }
  }, [comparisonId])

  // Keep Area/Power URL synced with active tab, comparisonId, block, and unit toggle.
  useEffect(() => {
    if (appliedRouteSearch !== atlas.routeSearch) return
    if (pendingUrlComparisonRef.current && !comparisonId) return
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'area-power') return
    if (section === 'status') sp.delete('tab')
    else sp.set('tab', section)
    if (section === 'compare' && comparisonId) sp.set('comparison', comparisonId)
    else sp.delete('comparison')
    if (props.gateCount) sp.set('unit', 'gate')
    else sp.delete('unit')
    const activeBlk = section === 'multi' ? (multiShareRef.current?.getBlockId() || multiInitialBlockId) : (section === 'compare' ? current.block : '')
    if (activeBlk) sp.set('block', activeBlk)
    else sp.delete('block')
    const href = `/?${sp.toString()}`
    if (href !== `/${atlas.routeSearch}`) {
      try { atlas.replaceRoute(href) } catch { /* ignore mid-transition */ }
    }
  }, [section, comparisonId, props.gateCount, current.block, multiInitialBlockId, atlas.routeSearch, appliedRouteSearch, atlas.replaceRoute])

  // Consume shared snapshot for Area/Power.
  useEffect(() => {
    if (!shareLink) return
    const shared = shareLink.consumePendingShare('area-power')
    if (!shared) return
    const st = shared.state || {}
    if (typeof st.gateCount === 'boolean') props.onGateCount(st.gateCount)
    if (Array.isArray(st.columns)) {
      const cols = st.columns.filter((c): c is string => typeof c === 'string')
      if (cols.length) setColumns(cols)
    }
    if (typeof st.minArea === 'string' && (st.minArea === '' || AREA_THRESHOLD.test(st.minArea))) {
      setMinArea(st.minArea)
    }
    const targetSec = parseAreaSection(typeof st.section === 'string' ? st.section : null, typeof st.comparisonId === 'string' && Boolean(st.comparisonId))
    setSection(targetSec)
    if (targetSec === 'compare' && typeof st.comparisonId === 'string' && st.comparisonId) {
      openComparison(st.comparisonId)
      setSetupOpen(false)
      setCorrespondenceOpen(false)
      if (typeof st.resultSearch === 'string') {
        setResultSearch(st.resultSearch)
        setResultQuery({ offset: 0, search: st.resultSearch })
      }
    }
    if (targetSec === 'multi' && st.multiState && typeof st.multiState === 'object') {
      const ms = st.multiState as MultiComparePresetState
      if (typeof ms.block_id === 'string' && ms.block_id) setMultiInitialBlockId(ms.block_id)
      setPendingMultiShare(ms)
    }
  }, [shareLink, shareLink?.pendingShare])

  // Register share snapshot collector for Area/Power.
  useEffect(() => {
    if (!shareLink) return
    return shareLink.registerCollector('area-power', () => {
      const multiSnap = section === 'multi' ? multiShareRef.current?.captureState() ?? null : null
      const activeBlk = section === 'multi'
        ? (multiSnap?.block_id || multiInitialBlockId || '')
        : (section === 'compare' ? current.block : '')
      const sp = new URLSearchParams({ page: 'area-power', project: project.id })
      if (section !== 'status') sp.set('tab', section)
      if (section === 'compare' && comparisonId) sp.set('comparison', comparisonId)
      if (activeBlk) sp.set('block', activeBlk)
      if (props.gateCount) sp.set('unit', 'gate')
      return {
        projectId: project.id,
        blockId: activeBlk || null,
        href: `/?${sp.toString()}`,
        state: {
          section,
          comparisonId: section === 'compare' ? comparisonId : '',
          gateCount: props.gateCount,
          resultSearch: section === 'compare' ? resultQuery.search : '',
          columns,
          minArea,
          ...(multiSnap ? { multiState: multiSnap } : {}),
        },
      }
    })
  }, [shareLink, project.id, section, comparisonId, props.gateCount, current.block, multiInitialBlockId, resultQuery.search, columns, minArea])

  const projectRecords = useMemo(() => new Map(props.records.filter(row => row.record_type === 'project').map(row => [text(row.payload.sanity_project_id), row])), [props.records])
  const currentAreaId = project.area_id || projectRecords.get(project.id)?.id || ''
  const candidates = atlas.catalog?.projects || []
  const savedProject = candidates.find(row => (row.area_id || projectRecords.get(row.id)?.id) === baseline?.baseline_project_id)
  const currentBlock = project.blocks.find(row => row.id === current.block)
  const baselineSide = mode === 'version' ? project : savedProject
  const baselineAreaId = mode === 'version' ? currentAreaId : baseline?.baseline_project_id
  const beforeBlock = baselineSide?.blocks.find(row => row.id === before.block)
  const currentVersion = currentBlock?.versions.find(row => row.id === current.version && row.net_ver === current.net)
  const beforeVersion = beforeBlock?.versions.find(row => row.id === before.version && row.net_ver === before.net)
  const currentUploads = props.uploads.filter(row => row.state === 'ready' && row.project_id === currentAreaId && !!currentBlock?.area_id && row.block_id === currentBlock.area_id && !!currentVersion?.area_id && row.version_id === currentVersion.area_id)
  const beforeUploads = props.uploads.filter(row => row.state === 'ready' && !!baselineAreaId && row.project_id === baselineAreaId && !!beforeBlock?.area_id && row.block_id === beforeBlock.area_id && !!beforeVersion?.area_id && row.version_id === beforeVersion.area_id)
  const selectedCurrent = currentUploads.find(row => row.id === current.upload && cornerKey(row) === current.corner)
  const selectedBefore = beforeUploads.find(row => row.id === before.upload && cornerKey(row) === before.corner)
  const mappings = props.records.filter(row => row.record_type === 'mapping' && selectedCurrent && selectedBefore && ['current', 'baseline'].every(side => {
    const upload = side === 'current' ? selectedCurrent : selectedBefore
    return ['project_id', 'block_id', 'version_id'].every(key => text(row.payload[`${side}_${key}`]) === upload[key])
  }))
  const savedInput = object(detail?.comparison.payload.request)
  const referenceComparison = detail?.comparison.payload.result_format === 'hierarchy-reference-v1'
  const displayedCurrentId = comparisonId ? text(savedInput.current_upload_id || detail?.comparison.upload_id) : selectedCurrent?.id || ''
  const displayedBaselineId = comparisonId ? text(savedInput.baseline_upload_id || detail?.comparison.baseline_upload_id) : selectedBefore?.id || ''
  // Avoid eagerly fetching 100k+ hierarchies until CorrespondencePanel is opened (or legacy non-reference comparison).
  const readHierarchy = (!comparisonId && correspondenceOpen) || (!!detail && !referenceComparison)
  const currentHierarchy = useHierarchy(props.auth, readHierarchy ? displayedCurrentId : '', detailRefresh)
  const beforeHierarchy = useHierarchy(props.auth, readHierarchy ? displayedBaselineId : '', detailRefresh)
  const maxHierarchyDepth = useMemo(() => {
    let max = 0
    for (const item of beforeHierarchy.data?.items || []) if (item.depth > max) max = item.depth
    for (const item of currentHierarchy.data?.items || []) if (item.depth > max) max = item.depth
    return max
  }, [beforeHierarchy.data, currentHierarchy.data])
  const results = useMemo(() => groupedResults(detail), [detail])
  const treeRows = useMemo<TreeRow[]>(() => referenceComparison ? [] : mergeHierarchy(currentHierarchy.data?.items || [], beforeHierarchy.data?.items || [], results), [referenceComparison, currentHierarchy.data, beforeHierarchy.data, results])
  const browser = useMemo(() => {
    if (referenceComparison) return { roots: detail ? referenceRows(detail) : [], local: null, hidden: null }
    const visible = (row: TreeRow) => {
      if (!row.parent || !minArea || !AREA_THRESHOLD.test(minArea)) return true
      const sides = [row.current?.area, row.baseline?.area].filter(value => value !== undefined && value !== null && value !== '')
      return !sides.length || sides.some(value => atLeast(value, minArea) !== false)
    }
    const counts = new Map<string, number>(), hidden = new Map<string, number>()
    for (const row of treeRows) { const target = visible(row) ? counts : hidden; target.set(row.parent, (target.get(row.parent) || 0) + 1) }
    const local = new Map<string, BrowserRow[]>()
    for (const row of treeRows) {
      if (!visible(row)) continue
      const item = { ...row, childCount: counts.get(row.key) || 0, hiddenChildren: hidden.get(row.key) || 0 }, list = local.get(row.parent)
      if (list) list.push(item); else local.set(row.parent, [item])
    }
    return { roots: local.get('') || [], local, hidden }
  }, [referenceComparison, detail, treeRows, minArea])
  const childrenOf = (row: BrowserRow): ChildState | undefined => {
    if (browser.local) { const rows = browser.local.get(row.key) || []; return { rows, total: rows.length, loading: false, error: '', hidden: browser.hidden?.get(row.key) || 0 } }
    return children.get(row.key)
  }
  const flatResults = referenceComparison && !!resultQuery.search
  const frozenUploads = object(detail?.comparison.payload.frozen)
  const frozenUpload = (key: 'current_upload' | 'baseline_upload'): Upload | undefined => {
    const raw = object(frozenUploads[key])
    return text(raw.id) && text(raw.project_id) ? (raw as unknown as Upload) : undefined
  }
  const displayedCurrent = props.uploads.find(row => row.id === displayedCurrentId) || frozenUpload('current_upload')
  const displayedBefore = props.uploads.find(row => row.id === displayedBaselineId) || frozenUpload('baseline_upload')
  const projectRecordByAreaId = useMemo(
    () => new Map(props.records.filter(row => row.record_type === 'project').map(row => [row.id, row])),
    [props.records],
  )
  // Resolve each side from the displayed upload, including a history entry with a different baseline.
  const ownerOf = (upload?: Upload) => upload && candidates.find(row => (row.area_id || projectRecords.get(row.id)?.id) === upload.project_id)
  const currentOwner = ownerOf(displayedCurrent), beforeOwner = ownerOf(displayedBefore)
  const resolveProcess = (upload: Upload | undefined, owner: AtlasProject | undefined, side: 'current' | 'baseline') => {
    const areaProjProc = upload ? text(projectRecordByAreaId.get(upload.project_id)?.payload.process).trim() : ''
    const baselineHint = upload
      ? (upload.project_id === currentAreaId ? (baseline?.process || '') : upload.project_id === baseline?.baseline_project_id ? (baseline?.baseline_process || '') : '')
      : (side === 'current' ? (baseline?.process || '') : (baseline?.baseline_process || ''))
    return (owner?.process || '').trim() || baselineHint.trim() || areaProjProc || null
  }
  const currentSideProcess = resolveProcess(displayedCurrent, currentOwner, 'current')
  const beforeSideProcess = resolveProcess(displayedBefore, beforeOwner, 'baseline')
  const gateBases = useMemo(() => {
    if (!props.gateCount) return null
    const definitions = atlas.catalog?.processes || []
    return { baseline: gateBasis(displayedBefore, beforeSideProcess, definitions),
      current: gateBasis(displayedCurrent, currentSideProcess, definitions) }
  }, [props.gateCount, displayedBefore, displayedCurrent, beforeSideProcess, currentSideProcess, atlas.catalog?.processes, t])
  const sideLabel = (owner: AtlasProject | undefined, upload: Upload | undefined, fallback: string) =>
    [owner?.name, owner?.blocks.find(row => row.area_id === upload?.block_id)?.name].filter(Boolean).join(' · ') || fallback
  const sideLabels = { current: sideLabel(currentOwner, displayedCurrent, project.name), baseline: sideLabel(beforeOwner, displayedBefore, savedProject?.name || '') }
  const runLabel = (owner: AtlasProject | undefined, upload: Upload | undefined, label: string) => {
    const version = owner?.blocks.find(row => row.area_id === upload?.block_id)?.versions.find(row => row.area_id === upload?.version_id)
    return [label, version && formatVersionLabel(version, ' ')].filter(Boolean).join(' · ').slice(0, 280)
  }
  const triageLabels = { current: runLabel(currentOwner, displayedCurrent, sideLabels.current), baseline: runLabel(beforeOwner, displayedBefore, sideLabels.baseline) }
  const marks = useMemo(() => new Map(triageItems.map(item => [item.group_id, item.verdict])), [triageItems])
  const ready = mode === 'version' ? !!selectedBefore && selectedBefore.version_id !== selectedCurrent?.version_id : !!baseline?.baseline_project_id && (!before.upload || !!selectedBefore)
  const setupShown = setupOpen || (!comparisonId && !selectedCurrent)
  const canCompare = project.can_write && !!selectedCurrent && ready && !mappingDraft.length && (!mappingId || mappings.some(row => row.id === mappingId))

  function resetCorrespondence() {
    setMappingId(''); setMappingDraft([])
  }

  useEffect(() => {
    if (!currentAreaId) { setBaseline(null); return }
    const controller = new AbortController()
    setBaselineError('')
    request(props.auth, `/projects/${encodeURIComponent(currentAreaId)}/baseline`, baselineSchema, undefined, controller.signal).then(value => {
      if (controller.signal.aborted) return
      setBaseline(value)
      const designation = `${value.status}:${value.baseline_project_id || ''}`
      if (lastDesignation.current !== designation) {
        lastDesignation.current = designation
        setBefore(emptySelection); resetCorrespondence()
      }
    }).catch(cause => { if (!controller.signal.aborted) { setBaseline(null); setBaselineError(cause instanceof Error ? cause.message : i18n.t('기준을 조회하지 못했습니다.')) } })
    return () => controller.abort()
  }, [props.auth, currentAreaId, props.refreshVersion])

  useEffect(() => {
    if (!currentAreaId) { setTrackingData(null); setTrackingError(''); return }
    const controller = new AbortController()
    setTrackingLoading(true)
    request(props.auth, `/tracking/projects/${encodeURIComponent(currentAreaId)}/overview`, trackingOverviewSchema, undefined, controller.signal)
      .then(value => {
        if (!controller.signal.aborted) { setTrackingData(value); setTrackingError('') }
      })
      .catch(cause => {
        if (!controller.signal.aborted) { setTrackingError(cause instanceof Error ? cause.message : i18n.t('NET_VER 추적 현황을 조회하지 못했습니다.')) }
      })
      .finally(() => { if (!controller.signal.aborted) setTrackingLoading(false) })
    return () => controller.abort()
  }, [props.auth, currentAreaId, props.refreshVersion])

  function configuredBaselineSelection(blockNativeId: string, activeMode: 'project' | 'version', preferCorner = ''): Selection | null {
    const blk = project.blocks.find(b => b.id === blockNativeId)
    if (!blk?.area_id) return null
    const cfg = (trackingData?.block_configs || []).find(row => text(row.block_id) === blk.area_id)
    if (!cfg) return null
    const cfgKind = text(cfg.comparison_kind) === 'previous_version' ? 'version' : 'project'
    if (cfgKind !== activeMode) return null
    const sideProj = activeMode === 'version' ? project : savedProject
    const sideAreaProjId = activeMode === 'version' ? currentAreaId : baseline?.baseline_project_id
    if (!sideProj || !sideAreaProjId) return null
    const targetBlkAreaId = activeMode === 'version' ? blk.area_id : text(cfg.baseline_block_id)
    const baseBlk = sideProj.blocks.find(b => b.area_id === targetBlkAreaId)
    if (!baseBlk) return null
    const targetVerAreaId = text(cfg.baseline_version_id)
    const baseVer = targetVerAreaId ? baseBlk.versions.find(v => v.area_id === targetVerAreaId) : undefined
    if (!baseVer) return { ...emptySelection, block: baseBlk.id }
    const readyUploads = props.uploads.filter(
      u => u.state === 'ready' && u.project_id === sideAreaProjId && u.block_id === baseBlk.area_id && u.version_id === baseVer.area_id,
    )
    const matched = (preferCorner && readyUploads.find(u => cornerKey(u) === preferCorner))
      || (readyUploads.length === 1 ? readyUploads[0] : undefined)
    return {
      block: baseBlk.id,
      net: baseVer.net_ver,
      version: baseVer.id,
      corner: matched ? cornerKey(matched) : '',
      upload: matched?.id || '',
    }
  }

  function openTrackingResult(target: { comparisonId?: string; uploadId?: string; baselineUploadId?: string; openMapping?: boolean; blockId?: string }) {
    setSection('compare')
    if (target.comparisonId) {
      openComparison(target.comparisonId)
      setSetupOpen(false)
      setCorrespondenceOpen(false)
      return
    }
    closeComparison()
    setSetupOpen(true)
    resetCorrespondence()
    setCorrespondenceOpen(Boolean(target.openMapping))

    let resolvedBlockId = ''
    let resolvedCorner = ''
    if (target.uploadId) {
      const cu = props.uploads.find(u => u.id === target.uploadId)
      const blk = cu ? project.blocks.find(b => b.area_id === cu.block_id) : undefined
      const ver = cu && blk ? blk.versions.find(v => v.area_id === cu.version_id) : undefined
      if (cu && blk && ver) {
        resolvedBlockId = blk.id
        resolvedCorner = cornerKey(cu)
        setCurrent({ block: blk.id, net: ver.net_ver, version: ver.id, corner: resolvedCorner, upload: cu.id })
      }
    } else if (target.blockId) {
      const blk = project.blocks.find(b => b.area_id === target.blockId || b.id === target.blockId)
      if (blk) {
        resolvedBlockId = blk.id
        setCurrent({ ...emptySelection, block: blk.id })
      }
    }

    if (target.baselineUploadId) {
      const bu = props.uploads.find(u => u.id === target.baselineUploadId)
      const owner = bu ? candidates.find(c => (c.area_id || projectRecords.get(c.id)?.id) === bu.project_id) : undefined
      const blk = bu && owner ? owner.blocks.find(b => b.area_id === bu.block_id) : undefined
      const ver = bu && blk ? blk.versions.find(v => v.area_id === bu.version_id) : undefined
      if (bu && blk && ver) {
        const nextMode = owner?.id === project.id ? 'version' : 'project'
        setMode(nextMode)
        setBefore({ block: blk.id, net: ver.net_ver, version: ver.id, corner: cornerKey(bu), upload: bu.id })
        return
      }
    }

    if (resolvedBlockId) {
      const cfg = (trackingData?.block_configs || []).find(row => text(row.block_id) === project.blocks.find(b => b.id === resolvedBlockId)?.area_id)
      const cfgMode: 'project' | 'version' = cfg && text(cfg.comparison_kind) === 'previous_version' ? 'version' : mode
      if (cfgMode !== mode) setMode(cfgMode)
      const preset = configuredBaselineSelection(resolvedBlockId, cfgMode, resolvedCorner)
      if (preset) setBefore(preset)
      else if (cfgMode === 'version') setBefore({ ...emptySelection, block: resolvedBlockId })
    }
  }

  function showResult() {
    setSetupOpen(false)
    window.requestAnimationFrame(() => resultTop.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }))
  }
  function beginMutation() { mutation.current?.abort(); const controller = new AbortController(); mutation.current = controller; return controller.signal }

  function chooseCurrent(selection: Selection) {
    if (selection.block !== current.block || selection.net !== current.net || selection.version !== current.version || selection.corner !== current.corner || selection.upload !== current.upload) resetCorrespondence()
    if (selection.block !== current.block) {
      const preset = configuredBaselineSelection(selection.block, mode, selection.corner)
      if (preset) setBefore(preset)
      else if (mode === 'version') setBefore({ ...emptySelection, block: selection.block })
    }
    setCurrent(selection)
  }
  function chooseMode(next: 'project' | 'version') {
    if (next === mode) return
    setMode(next); resetCorrespondence()
    const preset = current.block ? configuredBaselineSelection(current.block, next, current.corner) : null
    setBefore(preset || (next === 'version' ? { ...emptySelection, block: current.block } : emptySelection))
  }
  function locateItem(item: TriageItem) {
    const nonce = Date.now()
    if (referenceComparison) {
      const ancestors = Array.isArray(item.card.ancestor_ids) ? item.card.ancestor_ids.map(text) : []
      if (resultQuery.search) { setResultSearch(''); setResultQuery({ offset: 0, search: '' }) }
      setLocate({ ancestors, id: item.group_id, nonce })
      return
    }
    const byKey = new Map(treeRows.map(row => [row.key, row]))
    const target = treeRows.find(row => row.result?.id === item.group_id)
    if (!target) return
    const ancestors: string[] = []
    for (let node = byKey.get(target.parent); node; node = byKey.get(node.parent)) ancestors.unshift(node.key)
    setLocate({ ancestors, id: target.key, nonce })
  }
  function chooseBefore(selection: Selection) {
    if (selection.block !== before.block || selection.net !== before.net || selection.version !== before.version || selection.corner !== before.corner || selection.upload !== before.upload) resetCorrespondence()
    setBefore(selection)
  }
  async function prepare(nativeProject: AtlasProject, selection?: Selection, previous?: string | null) {
    const signal = beginMutation()
    await props.auth.request('/api/atlas/area-scope', { project_id: nativeProject.id, ...(selection?.block ? { block_id: selection.block } : {}), ...(selection?.version ? { version_id: selection.version } : {}), ...(previous !== undefined ? { previous_version_id: previous } : {}) }, false, signal)
    if (!alive.current) return
    await atlas.reload(); if (alive.current) await props.refresh()
  }
  async function compare() {
    if (!canCompare || !selectedCurrent) throw new Error(t('현재·기준의 정확한 실행을 다시 선택하세요.'))
    const value = await request(props.auth, '/comparisons', comparisonCreatedSchema, { current_upload_id: selectedCurrent.id, baseline_upload_id: selectedBefore?.id || null, comparison_kind: mode === 'version' ? 'previous_version' : 'previous_project', scope: { kind: 'all' }, mapping_id: mappingId || null }, beginMutation())
    if (!alive.current) return
    openComparison(value.comparison.id)
    showResult()
    await props.refresh()
  }
  const filters = { project_id: currentAreaId, block_id: currentBlock?.area_id || '', version_id: currentVersion?.area_id || '', snapshot_id: '' }
  const history = props.comparisons.filter(row => row.project_id === currentAreaId)
  const pending = detail && ['queued', 'pending', 'running'].includes(detail.comparison.state)
  const resultPage = detail?.result_page

  const registeredProcess = (baseline ? baseline.process : project.process) || ''
  const currentProcess = registeredProcess || t('미등록')
  const baselineName = baseline?.status === 'available'
    ? text(baseline.baseline_project?.payload.name) || savedProject?.name || t('기준 프로젝트')
    : baseline?.status === 'unavailable' ? t('기준 조회 불가') : t('미설정')
  const latestNetVer = useMemo(() => {
    if (trackingData?.rounds[0]?.net_ver) return trackingData.rounds[0].net_ver
    const versions = project.blocks.flatMap(b => b.versions.map(v => v.net_ver).filter(Boolean))
    return versions.length ? versions[versions.length - 1] : ''
  }, [trackingData?.rounds, project.blocks])

  return <>
    {action.feedback}
    {!project.can_write && <p className="notice">{t('조회 전용 · 기준 설정, 비교 실행과 구조 대응 변경에는 프로젝트 멤버 권한이 필요합니다.')}</p>}
    <section className="panel comparison-setup-bar project-baseline project-context-bar" aria-label={t('프로젝트 요약 및 비교 기준')}>
      <div className="baseline-summary">
        {props.picker}
        <span className="context-pill">{currentProcess}</span>
        <span className="setup-arrow" aria-hidden="true">↔</span>
        <span className="setup-baseline">
          <small>{t('비교 기준')}</small>
          <strong className={baseline?.status !== 'available' ? 'is-unset' : ''}>{baselineName}</strong>
          {baseline?.status === 'available' && baseline.baseline_process && <span className="context-pill subtle">{baseline.baseline_process}</span>}
        </span>
        {latestNetVer && (
          <span className="setup-version">
            <small>{t('최신 버전')}</small>
            <strong>{latestNetVer}</strong>
          </span>
        )}
      </div>
      {baselineError && <div className="notice error" role="alert">{baselineError}</div>}
      {!currentAreaId && <div className="notice"><p>{t('프로젝트가 아직 수치 분석 서비스에 연결되지 않았습니다.')}</p><Button disabled={action.busy || !project.can_write} onClick={() => action.run(() => prepare(project))}>{t('현재 프로젝트 연결')}</Button></div>}
    </section>
    {currentAreaId && <nav className="tracking-view-tabs" role="tablist" aria-label={t('Area · Power 비교 보기')}>
      <div className="tracking-tabs-primary">
        {([
          ['status', t('프로젝트 현황'), null],
          ['compare', t('직접 비교'), null],
          ['multi', t('여러 버전 비교'), null],
          ['reports', t('발송 리포트'), null],
          ['history', t('비교 이력'), history.length],
        ] as const).map(([key, label, badgeCount]) => (
          <button key={key} type="button" role="tab" aria-selected={section === key} onClick={() => setSection(key)}>
            <span>{label}</span>
            {badgeCount !== null && <span className="tab-count">{badgeCount}</span>}
          </button>
        ))}
      </div>
    </nav>}
    {currentAreaId && section === 'status' && (
      <TrackingOverview
        auth={props.auth}
        project={project}
        baselineProject={savedProject}
        baselineName={baselineName}
        baselineStatus={baseline?.status || 'unset'}
        currentProcess={currentProcess}
        baselineProcess={baseline?.baseline_process || ''}
        areaProjectId={currentAreaId}
        uploads={props.uploads}
        data={trackingData}
        loading={trackingLoading}
        error={trackingError}
        initialMailId={initialMailId}
        onClearMailId={() => {
          const next = new URLSearchParams(atlas.routeSearch)
          next.delete('tracking_mail')
          atlas.replaceRoute(`${location.pathname}${next.toString() ? `?${next}` : ''}`)
        }}
        onOpenResult={openTrackingResult}
      />
    )}
    {currentAreaId && section === 'multi' && (
      <MultiVersionCompareView
        auth={props.auth}
        project={project}
        areaProjectId={currentAreaId}
        projectProcess={registeredProcess}
        records={props.records}
        uploads={props.uploads}
        refreshVersion={props.refreshVersion}
        gateCount={props.gateCount}
        onGateCount={props.onGateCount}
        unitSwitch={props.unitSwitch}
        columns={columns}
        onColumns={chooseColumns}
        minArea={minArea}
        onMinArea={chooseMinArea}
        initialBlockId={multiInitialBlockId || current.block || undefined}
        onBlockChange={setMultiInitialBlockId}
        shareHandleRef={multiShareRef}
        sharedState={pendingMultiShare}
        onConsumeSharedState={() => setPendingMultiShare(null)}
        onOpenFloorplan={(blkId, verId, hier) => {
          const params = new URLSearchParams({ page: 'floorplan', project: project.id, block: blkId, version: verId })
          if (hier) params.set('hier', hier)
          void navigateDashboard(appUrl(`/?${params.toString()}`))
        }}
        onOpenPairwise={(baselineUploadId, currentUploadId) => openTrackingResult({ uploadId: currentUploadId, baselineUploadId })}
      />
    )}
    {currentAreaId && section === 'reports' && (
      <ReportsView
        auth={props.auth}
        areaProjectId={currentAreaId}
        refreshVersion={props.refreshVersion}
        onOpenComparison={id => openTrackingResult({ comparisonId: id })}
      />
    )}
    {currentAreaId && section === 'history' && (
      <ComparisonHistoryView
        project={project}
        candidates={candidates}
        projectRecords={projectRecords}
        uploads={props.uploads}
        comparisons={history}
        trackingData={trackingData}
        onOpenComparison={id => openTrackingResult({ comparisonId: id })}
      />
    )}
    {(!currentAreaId || section === 'compare') && <>
    <section className="panel comparison-workspace">
      <div className="compare-mode-bar">
        <div className="view-switch" role="group" aria-label={t('비교 대상')}>{([['project', t('기준 프로젝트와 비교')], ['version', t('같은 프로젝트의 다른 버전과 비교')]] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={mode === value} disabled={!!comparisonId} onClick={() => chooseMode(value)}>{label}</button>)}</div>
        <small>{mode === 'version' ? t('같은 블록의 다른 버전과 비교합니다. 계보상 이전 버전이 아니면 AI 분석에는 현재 NET_VER 메모만 적용합니다.') : t('기준 프로젝트({{baselineName}})의 실행과 비교합니다.', { baselineName })}</small>
        {currentAreaId && (
          <Button
            variant="ghost"
            size="xs"
            className="compare-multi-shortcut"
            onClick={() => {
              if (current.block) setMultiInitialBlockId(current.block)
              setSection('multi')
            }}
          >
            {t('같은 블록 여러 버전 한 번에 비교 →')}
          </Button>
        )}
        <Button variant="ghost" size="xs" aria-expanded={setupShown} disabled={!comparisonId && !selectedCurrent} onClick={() => setSetupOpen(value => !value)}>
          {setupShown ? <ChevronUp size={14} /> : <ChevronDown size={14} />}<StableLabel reserve={[t('실행 선택 펼치기'), t('실행 선택 접기')]}>{setupShown ? t('실행 선택 접기') : t('실행 선택 펼치기')}</StableLabel>
        </Button>
      </div>
      {setupShown ? <div className="compare-sides">
        <RunSelector label={t('현재')} project={project} selection={current} onChange={chooseCurrent} uploads={currentUploads} busy={action.busy} onPrepare={(selection, previous) => action.run(() => prepare(project, selection, previous))} />
        {mode === 'version' ? <RunSelector label={t('기준')} project={project} selection={before} onChange={chooseBefore} uploads={beforeUploads} busy={action.busy} lockedBlock onPrepare={(selection, previous) => action.run(() => prepare(project, selection, previous))} />
          : savedProject && baseline?.status === 'available' ? <RunSelector label={t('기준')} project={savedProject} selection={before} onChange={chooseBefore} uploads={beforeUploads} busy={action.busy} onPrepare={(selection, previous) => action.run(() => prepare(savedProject, selection, previous))} /> : <Empty title={baseline?.status === 'unavailable' ? t('기준 프로젝트 조회 불가') : t('비교 기준을 저장하세요')}>{t('현재 실행의 관측값은 기준이 없어도 볼 수 있습니다. 기준·대응이 없는 Δ/%는 unavailable입니다.')}</Empty>}
      </div> : !comparisonId && <p className="setup-summary">{t('현재 {{selectedCurrent}}', { selectedCurrent: selectedCurrent ? uploadName(selectedCurrent) : t('실행 미선택') })} <span aria-hidden="true">↔</span> {t('기준 {{selectedBefore}}', { selectedBefore: selectedBefore ? uploadName(selectedBefore) : t('실행 없음') })}</p>}
      <div className="comparison-actions" ref={resultTop}><h2 title={t('부모 값에는 자식이 포함됩니다. 행을 다시 합산하지 않습니다.')}><StableLabel align="start" reserve="Instance Gate Count · Power">Instance {props.gateCount ? 'Gate Count' : 'Area'} · Power</StableLabel></h2>{props.unitSwitch}<div className="action-notes">
        {(currentHierarchy.loading || beforeHierarchy.loading) && <ActionNote><LoaderCircle size={14} className="spin" />{t('경로 조회 중…')}</ActionNote>}
        {detailLoading && !referenceComparison && <ActionNote><LoaderCircle size={14} className="spin" />{t('비교 수치 조회 중…')}</ActionNote>}
        {selectedCurrent && selectedBefore && (isAreaOnlyUpload(selectedCurrent) || isAreaOnlyUpload(selectedBefore))
          ? <ActionNote title={t('Area 전용 실행이 포함되어 있어 Area·Vth·Drive 지표만 비교하며 Power는 제외됩니다.')}>{t('Area 전용 실행 포함 · Power 제외')}</ActionNote>
          : selectedCurrent && selectedBefore && cornerKey(selectedCurrent) !== cornerKey(selectedBefore) && <ActionNote tone="warn" title={t('Power의 비교 가능성과 조건 차이 사유를 확인하세요. 같은 이름으로 조건을 추정하지 않습니다.')}>{t('양쪽 corner가 다릅니다')}</ActionNote>}
        {!comparisonId && mappingDraft.length > 0 && <ActionNote tone="warn" title={t('작성 중인 대응을 저장한 뒤 비교를 실행하세요.')}>{t('저장하지 않은 대응 {{count}}개', { count: mappingDraft.length.toLocaleString() })}</ActionNote>}
        {!comparisonId && selectedCurrent && !selectedBefore && baseline?.status === 'available' && <ActionNote title={t('기준 실행을 선택하지 않으면 현재 관측만 보존하고 비교 값은 unavailable로 남깁니다.')}>{t('기준 실행 미선택 · 현재 값만 저장')}</ActionNote>}
      </div>{comparisonId ? <><Badge value={referenceComparison && detail?.comparison.state === 'completed' ? t('조회 준비 완료') : detail?.comparison.state || 'loading'} /><Button variant="outline" onClick={() => { closeComparison(); setSetupOpen(true); setTriageItems([]) }}>{t('현재 선택으로 돌아가기')}</Button><Button variant="outline" disabled={detailLoading} onClick={() => setDetailRefresh(value => value + 1)}><RefreshCw size={15} />{t('결과 갱신')}</Button></> : <Button disabled={action.busy || !canCompare} onClick={() => action.run(compare)}><GitCompareArrows size={16} />{t('비교 실행')}</Button>}</div>
      {comparisonId && <p className="frozen-inputs">{t('고정 입력 · 현재 {{displayedCurrent}} ↔ 기준 {{displayedBefore}} · 경로 대응 {{mappingId}}', { displayedCurrent: displayedCurrent ? uploadName(displayedCurrent) : displayedCurrentId ? t('선택 당시 실행') : t('조회 중'), displayedBefore: displayedBefore ? uploadName(displayedBefore) : displayedBaselineId ? t('선택 당시 실행') : t('실행 없음'), mappingId: savedInput.mapping_id ? t('고정 revision') : t('미선택') })}</p>}
      {referenceComparison && detail?.comparison.state === 'completed' && <p className="notice">{t('비교 조회 준비 완료 · 수치는 조회할 때 계산합니다. 전체 지표의 분석이나 AI 판정이 완료된 상태가 아닙니다.')}</p>}
      {pending && <p className="notice"><LoaderCircle size={15} className="spin" />{t('수치 작업 {{state}} · 완료까지 자동 갱신합니다.', { state: detail.comparison.state })}</p>}
      {pending && object(detail.comparison.payload.coverage).expected_metrics != null && <p role="status">{t('지표 처리 {{processedMetrics}} / {{expectedMetrics}}', { processedMetrics: format(object(detail.comparison.payload.coverage).processed_metrics), expectedMetrics: format(object(detail.comparison.payload.coverage).expected_metrics) })}</p>}
      {detail?.comparison.state === 'failed' && <p className="notice error">{t('수치 작업이 실패했습니다. 작업 상태와 입력을 확인하세요. 없는 결과를 0으로 대체하지 않습니다.')}</p>}
      {detailError && <div className="notice error" role="alert">{detailError}</div>}
      {[[t('현재'), currentHierarchy.error], [t('기준'), beforeHierarchy.error]].filter(([, error]) => error).map(([side, error]) => <div className="notice error" role="alert" key={side}>{t('{{side}} 경로 조회 실패 · {{error}}', { side, error })}<Button variant="outline" onClick={() => setDetailRefresh(value => value + 1)}>{t('경로 다시 조회')}</Button></div>)}
      {comparisonId && detail?.comparison.state === 'completed' && !!displayedBaselineId && referenceComparison && <TriagePanel auth={props.auth} comparisonId={comparisonId} canWrite={project.can_write} labels={triageLabels} onItems={setTriageItems} onLocate={locateItem} onOpenFloorplan={hier => {
        const params = new URLSearchParams({ page: 'floorplan', project: project.id })
        const blkId = currentBlock?.id || project.blocks.find(b => b.area_id === displayedCurrent?.block_id)?.id
        const verId = currentVersion?.id || project.blocks.flatMap(b => b.versions).find(v => v.area_id === displayedCurrent?.version_id)?.id
        if (blkId) params.set('block', blkId)
        if (verId) params.set('version', verId)
        if (comparisonId) params.set('comparison', comparisonId)
        if (hier) params.set('hier', hier)
        void navigateDashboard(appUrl(`/?${params.toString()}`))
      }} />}
      {referenceComparison && <ResultSearchBar label={t('비교 경로 검색')} placeholder={t('기준 또는 현재 instance 경로 검색')} value={resultSearch} onChange={setResultSearch} applied={resultQuery.search}
        onSearch={search => setResultQuery({ offset: 0, search })} loading={detailLoading}
        page={resultPage ? { offset: resultPage.offset, limit: resultPage.limit, total: resultPage.total_groups, unit: t('그룹') } : null}
        onPage={offset => setResultQuery({ offset, search: resultQuery.search })} />}
      {!comparisonId && selectedCurrent && selectedBefore && (
        <CorrespondencePanel
          open={correspondenceOpen}
          onOpenChange={setCorrespondenceOpen}
          auth={props.auth}
          canWrite={project.can_write}
          busy={action.busy}
          runAction={action.run}
          beginMutation={beginMutation}
          alive={alive}
          selectedCurrent={selectedCurrent}
          selectedBefore={selectedBefore}
          beforeHierarchy={beforeHierarchy}
          currentHierarchy={currentHierarchy}
          maxHierarchyDepth={maxHierarchyDepth}
          mappings={mappings}
          mappingId={mappingId}
          onMappingIdChange={setMappingId}
          mappingDraft={mappingDraft}
          onMappingDraftChange={setMappingDraft}
          onReloadHierarchy={() => setDetailRefresh(value => value + 1)}
          onRefresh={props.refresh}
        />
      )}
      {browser.roots.length ? <HierarchyBrowser roots={browser.roots} designRoots={referenceComparison ? designRoots : undefined} childrenOf={childrenOf} onRequestChildren={referenceComparison ? (key, offset) => void loadChildren(key, offset) : undefined} flat={flatResults} hasResult={!!detail} separator={currentHierarchy.data?.hierarchy_separator} columns={columns} onColumns={chooseColumns} minArea={minArea} onMinArea={chooseMinArea} labels={sideLabels} runLabels={triageLabels} gateBases={gateBases} unitSwitch={props.unitSwitch} marks={marks} locate={locate} onOpenFloorplan={hier => {
        const params = new URLSearchParams({ page: 'floorplan', project: project.id })
        const blkId = currentBlock?.id || project.blocks.find(b => b.area_id === displayedCurrent?.block_id)?.id
        const verId = currentVersion?.id || project.blocks.flatMap(b => b.versions).find(v => v.area_id === displayedCurrent?.version_id)?.id
        if (blkId) params.set('block', blkId)
        if (verId) params.set('version', verId)
        if (comparisonId) params.set('comparison', comparisonId)
        if (hier) params.set('hier', hier)
        void navigateDashboard(appUrl(`/?${params.toString()}`))
      }} /> : !currentHierarchy.loading && !beforeHierarchy.loading && !currentHierarchy.error && !beforeHierarchy.error && !pending && !detailLoading && !referenceComparison && <Empty title={comparisonId || selectedCurrent ? t('선택한 실행에 표시할 hierarchy가 없습니다') : t('현재 실행을 선택하세요')}>{t('Block → NET_VER → REVISION → corner → 실행 파일을 선택하세요.')}</Empty>}
    </section>
    {currentAreaId && <NotesPanel auth={props.auth} canWrite={project.can_write} projectId={currentAreaId}
      block={currentBlock?.area_id ? { areaId: currentBlock.area_id, name: currentBlock.name } : undefined}
      netVers={[...new Set(currentBlock?.versions.map(row => row.net_ver) || [])]} currentNet={current.net}
      baselineProject={mode === 'project' && baseline?.status === 'available' && baseline.baseline_project_id ? { areaId: baseline.baseline_project_id, name: savedProject?.name || text(baseline.baseline_project?.payload.name) } : null}
      records={props.records} onSaved={props.refresh} />}
    <details className="panel upload-history"><summary>{t('업로드 이력 · PC CLI 메타데이터')}</summary><Uploads auth={props.auth} access={props.access} uploads={props.uploads} records={props.records} filters={filters} canWrite={project.can_write} onRefresh={props.refresh} /></details>
    {currentAreaId && (
      <section className="panel history-shortcut-bar">
        <span><Trans t={t} i18nKey="이 프로젝트에 저장된 비교 이력 <strong>{{historyCount}}건</strong>을 블록·버전·코너별로 검색해 다시 열 수 있습니다." values={{ historyCount: history.length }} components={{ strong: <strong /> }} /></span>
        <Button variant="outline" size="sm" onClick={() => setSection('history')}>{t('비교 이력 열기 →')}</Button>
      </section>
    )}
    </>}
  </>
}
