import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { StableLabel } from '@/components/ui/stable-label'
import { ActionNote } from '../comparison/ActionNote'
import { ResultSearchBar } from '../comparison/ResultSearchBar'
import { LoaderCircle, RefreshCw } from 'lucide-react'
import { cornerKey, formatCornerLabel, isAreaOnlyUpload, text, type Auth, type TrackingRecord, type Upload } from '../api'
import { Button, Empty } from '../components/workspace'
import { useAtlas, type AtlasProject } from '@/features/atlas/atlasContext'
import { formatVersionLabel } from '@/lib/versionUtils'
import { gateBasis } from '../gateCount'
import { AREA_THRESHOLD, metricDef, requestedMetrics, type MetricDef } from '../metricCatalog'
import { versionEcoNumbers } from '../tracking/trackingUtils'
import {
  loadCustomVersionNames,
  MAX_CUSTOM_VERSION_NAME_LEN,
  MAX_MULTI_VERSIONS,
  saveCustomVersionNames,
  useExtraRowMetrics,
  useMultiCompare,
  VERSION_SLOT_COLORS,
  versionNameKey,
  type MultiCompareRow,
  type VersionColumnMeta,
} from './multiCompareApi'
import { MultiVersionBrowser } from './MultiVersionBrowser'
import { MultiVersionSelector } from './MultiVersionSelector'
import { MultiVersionTrendChart, type GateBasisEntry } from './MultiVersionTrendChart'
import {
  loadActiveStackPresets,
  loadChartViewMode,
  MAX_ACTIVE_STACK_PRESETS,
  saveActiveStackPresets,
  saveChartViewMode,
  stackMetricIds,
  type ChartViewMode,
} from './stackPresets'
import { useTranslation } from 'react-i18next'

interface MultiVersionCompareViewProps {
  auth: Auth
  project: AtlasProject
  areaProjectId: string
  projectProcess: string
  records: TrackingRecord[]
  uploads: Upload[]
  refreshVersion: number
  gateCount: boolean
  unitSwitch: ReactNode
  columns: string[]
  onColumns: (columns: string[]) => void
  minArea: string
  onMinArea: (value: string) => void
  initialBlockId?: string
  onOpenFloorplan: (blockId: string, versionId: string, hier: string) => void
  onOpenPairwise: (baselineUploadId: string, currentUploadId: string) => void
}

function computeUniqueHeaderLabels(
  entries: { version?: { net_ver: string; revision: string; layout: string; eco_num?: string | null; ecos?: (string | null)[] }; upload: Upload }[],
): string[] {
  // Start with NET_VER; append ECO or revision only when multiple selected slots share the same NET_VER.
  const netCounts = new Map<string, number>()
  for (const item of entries) {
    const net = item.version?.net_ver || ''
    if (net) netCounts.set(net, (netCounts.get(net) || 0) + 1)
  }
  const baseLabels = entries.map(({ version, upload }) => {
    if (!version) return upload.execution_name || upload.id.slice(0, 8)
    if ((netCounts.get(version.net_ver) || 0) <= 1) return version.net_ver
    const ecos = versionEcoNumbers(version as Parameters<typeof versionEcoNumbers>[0], upload)
    if (ecos.length) return `${version.net_ver}·${ecos[ecos.length - 1]}`
    if (version.revision) return `${version.net_ver}·${version.revision}`
    return `${version.net_ver}·${version.layout}`
  })
  const dupCounts = new Map<string, number>()
  for (const lbl of baseLabels) dupCounts.set(lbl, (dupCounts.get(lbl) || 0) + 1)
  return baseLabels.map((lbl, idx) => {
    if ((dupCounts.get(lbl) || 0) <= 1) return lbl
    const { version, upload } = entries[idx]
    if (version?.revision && !lbl.includes(version.revision)) return `${lbl}·${version.revision}`
    return `${lbl} (${upload.id.slice(0, 4)})`
  })
}

export function MultiVersionCompareView({
  auth,
  project,
  areaProjectId,
  projectProcess,
  uploads,
  refreshVersion,
  gateCount,
  unitSwitch,
  columns,
  onColumns,
  minArea,
  onMinArea,
  initialBlockId,
  onOpenFloorplan,
  onOpenPairwise,
}: MultiVersionCompareViewProps) {
  const { t } = useTranslation()
  const atlas = useAtlas()!
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  const projectReadyUploads = useMemo(
    () => uploads.filter(u => u.state === 'ready' && u.project_id === areaProjectId),
    [uploads, areaProjectId],
  )

  const defaultBlockId = useMemo(() => {
    if (initialBlockId && project.blocks.some(b => b.id === initialBlockId)) return initialBlockId
    // Prefer a block that actually has >= 2 versions with ready uploads.
    let bestId = ''
    let bestCount = 0
    for (const blk of project.blocks) {
      if (!blk.area_id) continue
      const vers = new Set(projectReadyUploads.filter(u => u.block_id === blk.area_id).map(u => u.version_id))
      if (vers.size > bestCount) {
        bestCount = vers.size
        bestId = blk.id
      }
    }
    return bestId || project.blocks[0]?.id || ''
  }, [initialBlockId, project.blocks, projectReadyUploads])

  const [blockId, setBlockId] = useState(defaultBlockId)
  const [selectedUploadIds, setSelectedUploadIds] = useState<string[]>([])
  const [baselineIndex, setBaselineIndex] = useState(0)
  const [selectorCollapsed, setSelectorCollapsed] = useState(false)
  const [chartCollapsed, setChartCollapsed] = useState(false)
  const [activeStackPresets, setActiveStackPresets] = useState<string[]>(loadActiveStackPresets)
  const [chartViewMode, setChartViewMode] = useState<ChartViewMode>(loadChartViewMode)
  const [focusedRow, setFocusedRow] = useState<MultiCompareRow | null>(null)
  const [customNames, setCustomNames] = useState<Record<string, string>>(loadCustomVersionNames)
  const autoSeededBlockRef = useRef('')

  const handleToggleStackPreset = (presetId: string) => {
    setActiveStackPresets(prev => {
      const exists = prev.includes(presetId)
      const next = exists
        ? prev.filter(id => id !== presetId)
        : prev.length >= MAX_ACTIVE_STACK_PRESETS
          ? prev
          : [...prev, presetId]
      if (next !== prev) saveActiveStackPresets(next)
      return next
    })
  }

  const handleChartViewMode = (mode: ChartViewMode) => {
    setChartViewMode(mode)
    saveChartViewMode(mode)
  }

  const handleRenameVersion = (key: string, nextName: string) => {
    if (!key) return
    const trimmed = nextName.trim().slice(0, MAX_CUSTOM_VERSION_NAME_LEN)
    setCustomNames(prev => {
      const existing = prev[key] || ''
      if (trimmed === existing) return prev
      const next = { ...prev }
      if (trimmed) next[key] = trimmed
      else delete next[key]
      saveCustomVersionNames(next)
      return next
    })
  }

  useEffect(() => {
    if (initialBlockId && initialBlockId !== blockId && project.blocks.some(b => b.id === initialBlockId)) {
      setBlockId(initialBlockId)
      setSelectedUploadIds([])
      setBaselineIndex(0)
      setFocusedRow(null)
      autoSeededBlockRef.current = ''
    }
  }, [initialBlockId])

  useEffect(() => {
    if (!blockId && defaultBlockId) setBlockId(defaultBlockId)
  }, [blockId, defaultBlockId])

  const block = project.blocks.find(b => b.id === blockId)

  // Drop deleted/unavailable uploads if refresh removes them.
  useEffect(() => {
    if (!block?.area_id) {
      setSelectedUploadIds([])
      return
    }
    const validIds = new Set(projectReadyUploads.filter(u => u.block_id === block.area_id).map(u => u.id))
    setSelectedUploadIds(prev => {
      const kept = prev.filter(id => validIds.has(id))
      return kept.length === prev.length ? prev : kept
    })
  }, [block?.area_id, projectReadyUploads])

  // Auto-select up to 5 recent versions on first visit to a block that has >= 2 versions,
  // so users immediately see a live multi-version comparison without extra clicks.
  useEffect(() => {
    if (!block?.area_id || autoSeededBlockRef.current === block.id) return
    const blkUploads = projectReadyUploads
      .filter(u => u.block_id === block.area_id)
      .sort((a, b) => text(b.created_at).localeCompare(text(a.created_at)))
    if (!blkUploads.length) return
    autoSeededBlockRef.current = block.id

    // Choose the corner covering the most versions (preferring power-enabled on tie).
    const cornerVersions = new Map<string, { areaOnly: boolean; vers: Set<string>; latest: string }>()
    for (const u of blkUploads) {
      const ck = cornerKey(u)
      const entry = cornerVersions.get(ck)
      const ts = text(u.created_at)
      if (entry) {
        entry.vers.add(u.version_id)
        if (ts > entry.latest) entry.latest = ts
      } else {
        cornerVersions.set(ck, { areaOnly: isAreaOnlyUpload(u), vers: new Set([u.version_id]), latest: ts })
      }
    }
    const bestCorner = [...cornerVersions.entries()].sort(([, a], [, b]) => {
      if (a.vers.size !== b.vers.size) return b.vers.size - a.vers.size
      if (a.areaOnly !== b.areaOnly) return a.areaOnly ? 1 : -1
      return b.latest.localeCompare(a.latest)
    })[0]?.[0] || ''

    const byVer = new Map<string, Upload[]>()
    for (const u of blkUploads) {
      const list = byVer.get(u.version_id)
      if (list) list.push(u)
      else byVer.set(u.version_id, [u])
    }
    const orderedVersions = [...block.versions]
      .filter(v => v.area_id && byVer.has(v.area_id))
      .sort((a, b) => {
        const nc = (a.net_ver || '').localeCompare(b.net_ver || '', undefined, { numeric: true, sensitivity: 'base' })
        if (nc !== 0) return nc
        const rc = (a.revision || '').localeCompare(b.revision || '', undefined, { numeric: true, sensitivity: 'base' })
        if (rc !== 0) return rc
        if (a.layout !== b.layout) return a.layout === 'PRE' ? -1 : 1
        return a.id.localeCompare(b.id)
      })
    const matched = orderedVersions
      .map(v => {
        const list = byVer.get(v.area_id!) || []
        return list.find(u => cornerKey(u) === bestCorner) || null
      })
      .filter((u): u is Upload => !!u)
    const pool = matched.length >= 2
      ? matched
      : orderedVersions.map(v => byVer.get(v.area_id!)?.[0]).filter((u): u is Upload => !!u)
    if (pool.length >= 2) {
      const seeded = pool.slice(-Math.min(5, MAX_MULTI_VERSIONS)).map(u => u.id)
      setSelectedUploadIds(seeded)
      setBaselineIndex(0)
    }
  }, [block, projectReadyUploads])

  const handleBlockChange = (nextBlockId: string) => {
    setBlockId(nextBlockId)
    setSelectedUploadIds([])
    setBaselineIndex(0)
    setFocusedRow(null)
    setSelectorCollapsed(false)
    autoSeededBlockRef.current = ''
  }

  const handleSelectionChange = (nextIds: string[], nextBase?: number) => {
    setSelectedUploadIds(nextIds)
    if (nextBase !== undefined) setBaselineIndex(nextBase)
    else setBaselineIndex(prev => Math.min(prev, Math.max(0, nextIds.length - 1)))
    setFocusedRow(null)
  }

  const observed = useMemo(() => {
    const params = new URLSearchParams({ metrics: requestedMetrics(columns).join(',') })
    if (minArea && AREA_THRESHOLD.test(minArea)) params.set('min_area', minArea)
    return params.toString()
  }, [columns, minArea])

  const {
    response,
    designRoots,
    error,
    loading,
    reloadNonce,
    reload,
    resultSearch,
    setResultSearch,
    resultQuery,
    setResultQuery,
    children,
    loadChildren,
  } = useMultiCompare(auth, selectedUploadIds, refreshVersion, observed, alive)

  const safeBaselineIndex = Math.min(baselineIndex, Math.max(0, selectedUploadIds.length - 1))

  const uploadById = useMemo(() => new Map(projectReadyUploads.map(u => [u.id, u])), [projectReadyUploads])
  const versionByAreaId = useMemo(
    () => new Map((block?.versions || []).filter(v => v.area_id).map(v => [v.area_id!, v])),
    [block?.versions],
  )

  const versionColumns = useMemo<VersionColumnMeta[]>(() => {
    const metaById = new Map((response?.uploads || []).map(m => [m.id, m]))
    const rawEntries = selectedUploadIds
      .map(id => uploadById.get(id))
      .filter((u): u is Upload => !!u)
      .map(upload => ({ upload, version: versionByAreaId.get(upload.version_id) }))
    const headerLabels = computeUniqueHeaderLabels(rawEntries)
    return rawEntries.map(({ upload, version }, slotIndex) => {
      const key = versionNameKey(version, upload)
      const customName = customNames[key] || ''
      const originalLabel = version ? formatVersionLabel(version) : (upload.execution_name || upload.id.slice(0, 8))
      return {
        slotIndex,
        tag: `V${slotIndex + 1}`,
        shortLabel: customName || headerLabels[slotIndex],
        fullLabel: customName ? `${customName} (${originalLabel})` : originalLabel,
        originalLabel,
        customName: customName || undefined,
        cornerLabel: formatCornerLabel(upload),
        isPor: Boolean(block?.por?.version_id && version && block.por.version_id === version.id),
        upload,
        version,
        meta: metaById.get(upload.id),
        color: VERSION_SLOT_COLORS[slotIndex % VERSION_SLOT_COLORS.length],
      }
    })
  }, [selectedUploadIds, uploadById, versionByAreaId, block?.por?.version_id, response?.uploads, customNames, t])

  const gateBases = useMemo<GateBasisEntry[] | null>(() => {
    if (!gateCount) return null
    const defs = atlas.catalog?.processes || []
    return versionColumns.map(v => gateBasis(v.upload, projectProcess, defs))
  }, [gateCount, versionColumns, projectProcess, atlas.catalog?.processes, t])

  const displayMetrics = useMemo<MetricDef[]>(() => (
    columns
      .map(id => metricDef.get(id))
      .filter((m): m is MetricDef => !!m)
      .map(m => gateBases && m.id.endsWith('_area')
        ? { ...m, label: m.label.replace(/area$/i, 'Gate Count'), unit: 'GE' }
        : m)
  ), [columns, gateBases, t])

  // Keep focusedRow refreshed with the latest metric values when columns/uploads change.
  const activeTrendRow = useMemo<MultiCompareRow | null>(() => {
    if (focusedRow) {
      const fromRoots = (response?.items || []).find(r => r.node_id === focusedRow.node_id)
      if (fromRoots) return fromRoots
      for (const st of children.values()) {
        const hit = st.rows.find(r => r.node_id === focusedRow.node_id)
        if (hit) return hit
      }
    }
    return designRoots[0] || response?.items[0] || null
  }, [focusedRow, response?.items, children, designRoots])

  const isRootFocus = !focusedRow || (designRoots[0]?.node_id === activeTrendRow?.node_id)
  const neededStackMetrics = useMemo(
    () => (chartCollapsed || chartViewMode === 'line' ? [] : stackMetricIds(activeStackPresets)),
    [chartCollapsed, chartViewMode, activeStackPresets],
  )
  const { extraValues: extraTrendValues, loadingExtra: loadingExtraMetrics } = useExtraRowMetrics(
    auth,
    selectedUploadIds,
    activeTrendRow,
    neededStackMetrics,
    refreshVersion * 10000 + reloadNonce,
    alive,
  )
  const chartTrendRow = useMemo<MultiCompareRow | null>(() => {
    if (!activeTrendRow) return null
    if (!Object.keys(extraTrendValues).length) return activeTrendRow
    return {
      ...activeTrendRow,
      values: { ...extraTrendValues, ...activeTrendRow.values },
    }
  }, [activeTrendRow, extraTrendValues])

  const flatResults = Boolean(resultQuery.search)
  const separator = response?.hierarchy_separator || '/'

  const clientCornerMismatch = useMemo(() => {
    const powerCorners = new Set(
      versionColumns.filter(v => !isAreaOnlyUpload(v.upload)).map(v => cornerKey(v.upload)),
    )
    return powerCorners.size > 1
  }, [versionColumns])

  const clientSomeAreaOnly = useMemo(
    () => versionColumns.some(v => isAreaOnlyUpload(v.upload)),
    [versionColumns],
  )

  return (
    <div className="multi-compare-workspace">
      <MultiVersionSelector
        project={project}
        areaProjectId={areaProjectId}
        uploads={uploads}
        blockId={blockId}
        onBlockChange={handleBlockChange}
        selectedUploadIds={selectedUploadIds}
        baselineIndex={safeBaselineIndex}
        onSelectionChange={handleSelectionChange}
        onBaselineIndexChange={setBaselineIndex}
        customNames={customNames}
        onRenameVersion={handleRenameVersion}
        collapsed={selectorCollapsed}
        onToggleCollapsed={() => setSelectorCollapsed(v => !v)}
      />

      {versionColumns.length < 2 ? (
        <section className="panel">
          <Empty title={t('비교할 버전을 2개 이상 선택하세요')}>
            {t('위 목록에서 같은 Block의 버전을 2개~{{count}}개 체크하면 버전별 추이 차트와 계층 비교표가 즉시 표시됩니다.', { count: MAX_MULTI_VERSIONS })}
          </Empty>
        </section>
      ) : (
        <section className="panel comparison-workspace">
          <div className="comparison-actions">
            <h2 title={t('부모 값에는 자식이 포함됩니다. 행을 다시 합산하지 않습니다.')}>
              <StableLabel align="start" reserve={t('{{name}} · {{count}}개 버전 Gate Count · Power 비교', { name: block?.name || 'Block', count: MAX_MULTI_VERSIONS })}>{t('{{name}} · {{count}}개 버전 {{gateCount}} · Power 비교', { name: block?.name || 'Block', count: versionColumns.length, gateCount: gateCount ? 'Gate Count' : 'Area' })}</StableLabel>
            </h2>
            {unitSwitch}
            <div className="action-notes">
              {(response?.warnings.power_conditions_differ || clientCornerMismatch) && (
                <ActionNote tone="warn" title={t('선택한 버전 간 corner 또는 Power 분석 조건이 다릅니다. 각 버전 헤더의 corner를 확인하세요. 같은 이름으로 조건을 추정하지 않습니다.')}>{t('corner·Power 조건이 다릅니다')}</ActionNote>
              )}
              {(response?.warnings.some_area_only || clientSomeAreaOnly) && (
                <ActionNote title={t('Area 전용 실행이 포함되어 있습니다. 해당 버전의 Power 열은 비어 있으며 Area · Vth · Drive · Cells 지표만 비교합니다.')}>{t('Area 전용 실행 포함')}</ActionNote>
              )}
              {response?.warnings.structural_metadata_differs && (
                <ActionNote title={t('버전 간 설계 단계(design_stage)·라이브러리·제약 메타데이터가 일부 다르거나 미확인 상태입니다. 비교 시 참고하세요.')}>{t('설계 단계·라이브러리 일부 다름')}</ActionNote>
              )}
            </div>
            <Button variant="outline" size="sm" disabled={loading} onClick={reload}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} />{t('결과 갱신')}
            </Button>
          </div>

          {error && <div className="notice error" role="alert">{error}</div>}
          {loading && !response && (
            <p role="status" className="multi-loading-inline">
              <LoaderCircle size={16} className="spin" />
              {t('{{count}}개 버전 hierarchy 집계 중…', { count: versionColumns.length })}
            </p>
          )}

          {chartTrendRow && (
            <MultiVersionTrendChart
              row={chartTrendRow}
              isRootFocus={isRootFocus}
              onResetFocus={() => setFocusedRow(null)}
              versions={versionColumns}
              baselineIndex={safeBaselineIndex}
              metrics={displayMetrics}
              gateBases={gateBases}
              collapsed={chartCollapsed}
              onToggleCollapsed={() => setChartCollapsed(v => !v)}
              activeStackPresets={activeStackPresets}
              onToggleStackPreset={handleToggleStackPreset}
              chartViewMode={chartViewMode}
              onChartViewMode={handleChartViewMode}
              loadingExtraMetrics={loadingExtraMetrics}
            />
          )}

          {response && (
            <>
              <ResultSearchBar
                label={t('경로 검색')}
                placeholder={t('instance 경로 부분 검색 (예: u_core, sram)')}
                value={resultSearch}
                onChange={setResultSearch}
                applied={resultQuery.search}
                onSearch={search => setResultQuery({ offset: 0, search })}
                loading={loading}
                page={{ offset: response.offset, limit: response.limit, total: response.total_paths, unit: t('경로') }}
                onPage={offset => setResultQuery({ offset, search: response.search })}
              />

              {response.items.length > 0 ? (
                <MultiVersionBrowser
                  blockName={block?.name || 'block'}
                  roots={response.items}
                  designRoots={designRoots}
                  versions={versionColumns}
                  baselineIndex={safeBaselineIndex}
                  warnings={response.warnings}
                  childrenOf={row => children.get(row.node_id)}
                  onRequestChildren={(nodeId, offset) => void loadChildren(nodeId, offset)}
                  flat={flatResults}
                  separator={separator}
                  columns={columns}
                  onColumns={onColumns}
                  minArea={minArea}
                  onMinArea={onMinArea}
                  gateBases={gateBases}
                  unitSwitch={unitSwitch}
                  selectedRowId={focusedRow?.node_id || ''}
                  onSelectRow={setFocusedRow}
                  onOpenFloorplan={(path, ver) => {
                    if (block && ver.version) onOpenFloorplan(block.id, ver.version.id, path)
                  }}
                  onOpenPairwise={onOpenPairwise}
                />
              ) : !loading && (
                <Empty title={t('표시할 instance가 없습니다')}>{t('검색어나 Area 임계값을 완화해 다시 조회하세요.')}</Empty>
              )}
            </>
          )}
        </section>
      )}
    </div>
  )
}
