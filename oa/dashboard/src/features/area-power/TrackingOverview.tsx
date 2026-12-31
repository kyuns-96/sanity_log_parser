import { Fragment, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CalendarClock, CheckCircle2, MapPin, TrendingUp } from 'lucide-react'
import { cornerKey, format, formatCornerLabel, object, request, text, type Auth, type Upload } from './api'
import { Badge, Button } from './components/workspace'
import { TableExportActions } from './components/TableExportActions'
import { isProjectTopBlock, type AtlasProject } from '@/features/atlas/atlasContext'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { appUrl } from '@/lib/appUrl'
import { integerCell, numericCell, textCell, type ExportColumn, type ExportTable } from './tableExport'
import {
  SLOT_STATE_LABEL,
  trackingMailSnapshotSchema,
  type TrackingBlockRow,
  type TrackingMailSnapshot,
  type TrackingOverviewData,
  type TrackingRound,
} from './trackingApi'
import {
  compareTrackingBlocks,
  describeBlockBaseline,
  formatSignedPct,
  resolveRoundVersionMeta,
  versionEcoNumbers,
  type ResolvedVersionMeta,
} from './tracking/trackingUtils'
import { TrackingMailSnapshotBanner } from './tracking/TrackingMailSnapshotBanner'
import { LATEST_VIEW_ID, TrackingSummaryStrip } from './tracking/TrackingSummaryStrip'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

// Long block names wrap after "_" rather than mid-word.
function breakableName(name: string) {
  const parts = name.split(/(?<=_)/)
  return parts.map((part, index) => (
    <Fragment key={index}>{part}{index < parts.length - 1 && <wbr />}</Fragment>
  ))
}

// Long revisions stay on one line: the middle is elided when space runs out,
// keeping the start and the distinguishing tail visible. Full text on hover.
function RevisionText({ value }: { value: string }) {
  const tailLength = value.length > 16 ? Math.min(12, Math.floor(value.length / 3)) : 0
  if (!tailLength) return <span className="tracking-rev" title={value}><span className="tracking-rev-head">{value}</span></span>
  return (
    <span className="tracking-rev" title={value}>
      <span className="tracking-rev-head">{value.slice(0, value.length - tailLength)}</span>
      <span className="tracking-rev-tail">{value.slice(-tailLength)}</span>
    </span>
  )
}

function TrackingVersionCell({
  scopeLabel,
  scopeTag,
  muted,
  version,
  emptyHint,
}: {
  scopeLabel: string
  scopeTag?: string
  muted?: boolean
  version: ResolvedVersionMeta | null
  emptyHint: string
}) {
  const { t } = useTranslation()
  return (
    <td className="tracking-ver-cell">
      <div className="tracking-ver-box">
        <div className="tracking-ver-scope" title={scopeLabel}>
          <span className={muted ? 'text-muted' : ''}>{scopeLabel}</span>
          {scopeTag && <span className="tracking-scope-tag">{scopeTag}</span>}
          {version?.isPor && <span className="tracking-por-pill">PoR</span>}
        </div>
        {!version || (!version.netVer && !version.revision) ? (
          emptyHint ? <div className="tracking-ver-empty">{emptyHint}</div> : null
        ) : (
          <dl className="tracking-ver-meta">
            <dt className="k-net">NET_VER</dt>
            <dd className="v-net">
              <strong>{version.netVer || '—'}</strong>
              {version.layout && <span className="tracking-layout-pill">{version.layout}</span>}
            </dd>
            <dt className="k-eco">ECO_NUM</dt>
            <dd className="v-eco">
              {version.ecos.length > 0
                ? version.ecos.map(eco => <span key={eco} className="tracking-eco-pill">{eco}</span>)
                : <span className="text-muted">—</span>}
            </dd>
            <dt className="k-rev">REVISION</dt>
            <dd className="v-rev">{version.revision ? <RevisionText value={version.revision} /> : <span className="text-muted">{t('대기')}</span>}</dd>
          </dl>
        )}
      </div>
    </td>
  )
}

function CornerMetricsLines({ corners }: { corners: TrackingBlockRow['corners'] }) {
  return (
    <div className="tracking-metric-lines">
      {corners.map(c => (
        <small key={c.corner_id}>
          <strong>{c.corner_label}</strong>
          {c.logic_area_delta_pct ? ` Logic ${formatSignedPct(c.logic_area_delta_pct)}` : ''}
          {c.power_current_mw ? ` · Power ${format(c.power_current_mw)} mW` : ''}
          {c.power_delta_pct ? ` (${formatSignedPct(c.power_delta_pct)})` : ''}
        </small>
      ))}
    </div>
  )
}

interface TrackingOverviewProps {
  auth: Auth
  project: AtlasProject
  baselineProject?: AtlasProject
  baselineName: string
  baselineStatus: 'unset' | 'available' | 'unavailable'
  currentProcess: string
  baselineProcess: string
  areaProjectId: string
  uploads: Upload[]
  data: TrackingOverviewData | null
  loading: boolean
  error: string
  initialMailId: string
  onClearMailId: () => void
  onOpenResult: (target: { comparisonId?: string; uploadId?: string; baselineUploadId?: string; openMapping?: boolean; blockId?: string }) => void
}

export function TrackingOverview({
  auth,
  project,
  baselineProject,
  baselineName,
  baselineStatus,
  currentProcess,
  baselineProcess,
  areaProjectId,
  uploads,
  data,
  loading,
  error,
  initialMailId,
  onClearMailId,
  onOpenResult,
}: TrackingOverviewProps) {
  const { t } = useTranslation()
  const [selectedRoundId, setSelectedRoundId] = useState('')
  const [mailSnapshotId, setMailSnapshotId] = useState(initialMailId)
  const [mailSnapshot, setMailSnapshot] = useState<TrackingMailSnapshot | null>(null)
  const [mailSnapshotError, setMailSnapshotError] = useState('')

  useEffect(() => {
    if (initialMailId) setMailSnapshotId(initialMailId)
  }, [initialMailId])

  const rounds = data?.rounds || []
  const activeRound: TrackingRound | undefined = useMemo(() => {
    if (!rounds.length || selectedRoundId === LATEST_VIEW_ID) return undefined
    return rounds.find(r => r.id === selectedRoundId) || rounds[0]
  }, [rounds, selectedRoundId])

  useEffect(() => {
    if (selectedRoundId === LATEST_VIEW_ID) return
    if (activeRound && activeRound.id !== selectedRoundId) setSelectedRoundId(activeRound.id)
  }, [activeRound?.id, selectedRoundId])

  const knownNetVers = useMemo(() => {
    const set = new Set<string>()
    for (const block of project.blocks) {
      for (const version of block.versions) {
        if (version.net_ver) set.add(version.net_ver)
      }
    }
    return [...set]
  }, [project.blocks])

  const projectUploads = useMemo(
    () => uploads.filter(u => u.state === 'ready' && u.project_id === areaProjectId),
    [uploads, areaProjectId],
  )

  const blockConfigMap = useMemo(() => {
    const map = new Map<string, Record<string, unknown>>()
    for (const cfg of data?.block_configs || []) {
      const bid = text(cfg.block_id)
      if (bid) map.set(bid, cfg)
    }
    return map
  }, [data?.block_configs])

  const baselineForBlock = (blockAreaId: string, currentBlockName: string) => describeBlockBaseline({
    blockAreaId,
    currentBlockName,
    cfg: blockConfigMap.get(blockAreaId),
    project,
    baselineProject,
    baselineName,
    baselineStatus,
  })

  const sortedProjectBlocks = useMemo(
    () => [...project.blocks].sort((a, b) => compareTrackingBlocks(
      { name: a.name, isFullChip: isProjectTopBlock(project, a) },
      { name: b.name, isFullChip: isProjectTopBlock(project, b) },
    )),
    [project],
  )

  const sortedRoundBlocks = useMemo(
    () => [...(activeRound?.blocks || [])].sort((a, b) => compareTrackingBlocks(
      { name: a.block_name, isFullChip: a.is_full_chip },
      { name: b.block_name, isFullChip: b.is_full_chip },
    )),
    [activeRound?.blocks],
  )

  const sortedCarriedBlocks = useMemo(
    () => [...(activeRound?.carried_over_blocks || [])].sort((a, b) => compareTrackingBlocks(
      { name: a.block_name, isFullChip: a.is_full_chip },
      { name: b.block_name, isFullChip: b.is_full_chip },
    )),
    [activeRound?.carried_over_blocks],
  )

  const latestUploadByBlock = useMemo(() => {
    const map = new Map<string, { version: ResolvedVersionMeta | null; corners: { key: string; label: string }[]; latestUploadId: string }>()
    for (const block of project.blocks) {
      const areaId = block.area_id
      const blkUploads = areaId
        ? projectUploads.filter(u => u.block_id === areaId).sort((a, b) => text(b.created_at).localeCompare(text(a.created_at)))
        : []
      const latestUpload = blkUploads[0]
      const latestVer = (latestUpload && block.versions.find(v => v.area_id === latestUpload.version_id))
        || (block.por?.version_id ? block.versions.find(v => v.id === block.por?.version_id) : undefined)
        || block.versions[0]
      const cornerMap = new Map<string, string>()
      for (const u of blkUploads) {
        if (latestVer?.area_id && u.version_id !== latestVer.area_id) continue
        const key = cornerKey(u)
        if (key && !cornerMap.has(key)) cornerMap.set(key, formatCornerLabel(u))
      }
      const corners = [...cornerMap.entries()].map(([key, label]) => ({ key, label }))
      map.set(areaId || block.id, {
        version: latestVer
          ? {
              netVer: latestVer.net_ver || '',
              revision: latestVer.revision || '',
              layout: latestVer.layout || '',
              ecos: versionEcoNumbers(latestVer, latestUpload),
              isPor: Boolean(block.por?.version_id && latestVer.id === block.por.version_id),
            }
          : null,
        corners,
        latestUploadId: latestUpload?.id || '',
      })
    }
    return map
  }, [project.blocks, projectUploads, t])

  const uploadById = useMemo(() => new Map(uploads.map(u => [u.id, u])), [uploads])

  useEffect(() => {
    if (!mailSnapshotId) {
      setMailSnapshot(null); setMailSnapshotError('')
      return
    }
    const controller = new AbortController()
    request(auth, `/tracking/mails/${encodeURIComponent(mailSnapshotId)}`, trackingMailSnapshotSchema, undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setMailSnapshot(value); setMailSnapshotError('') } })
      .catch(cause => {
        if (!controller.signal.aborted) {
          setMailSnapshot(null)
          setMailSnapshotError(cause instanceof Error ? cause.message : i18n.t('발송 당시 결과를 조회하지 못했습니다.'))
        }
      })
    return () => controller.abort()
  }, [auth, mailSnapshotId])

  function resolveRowAction(row: TrackingBlockRow): { label: string; run: () => void } | null {
    const next = object(row.next_action)
    const kind = text(next.kind)
    if (kind === 'mapping') {
      return {
        label: t('매핑 확인'),
        run: () => onOpenResult({ blockId: row.block_id, uploadId: text(next.upload_id) || undefined, baselineUploadId: text(next.baseline_upload_id) || undefined, openMapping: true }),
      }
    }
    if (kind === 'result' && text(next.comparison_id)) {
      return {
        label: text(next.label) || t('결과 보기'),
        run: () => onOpenResult({ blockId: row.block_id, comparisonId: text(next.comparison_id), uploadId: text(next.upload_id) || undefined, baselineUploadId: text(next.baseline_upload_id) || undefined }),
      }
    }
    const fallbackCorner = row.corners.find(c => c.comparison_id)
    if (fallbackCorner?.comparison_id) {
      return { label: t('결과 보기'), run: () => onOpenResult({ blockId: row.block_id, comparisonId: fallbackCorner.comparison_id! }) }
    }
    const latestUpload = latestUploadByBlock.get(row.block_id)?.latestUploadId
    if (latestUpload) {
      return { label: t('직접 비교'), run: () => onOpenResult({ blockId: row.block_id, uploadId: latestUpload }) }
    }
    return null
  }

  const navigateDashboard = useDashboardNavigation()
  const totalBlocks = activeRound ? activeRound.full_chip_counts.total + activeRound.sub_block_counts.total : 0
  const completedBlocks = activeRound ? activeRound.full_chip_counts.completed + activeRound.sub_block_counts.completed : 0
  const progressPct = totalBlocks > 0 ? Math.round((completedBlocks / totalBlocks) * 100) : 0
  const latestDetectedNet = knownNetVers.length ? knownNetVers[knownNetVers.length - 1] : ''

  // Multi-NET_VER trend points (oldest -> newest) for Full-chip or top block
  const trendPoints = useMemo(() => {
    if (rounds.length < 2) return []
    const chrono = [...rounds].reverse()
    return chrono.map(r => {
      const fc = r.blocks.find(b => b.is_full_chip) || r.blocks[0]
      const typMwRaw = fc ? object(object(fc.power_evaluation).typical).current_mw : null
      const pwrCorner = fc?.corners.find(c => c.power_current_mw != null)
      const areaCorner = fc?.corners.find(c => c.logic_area_delta_pct != null)
      const powerMw = typMwRaw != null ? Number(typMwRaw) : (pwrCorner?.power_current_mw != null ? Number(pwrCorner.power_current_mw) : null)
      const areaDeltaPct = areaCorner?.logic_area_delta_pct != null ? Number(areaCorner.logic_area_delta_pct) : null
      const unexpected = r.blocks.reduce((sum, b) => sum + Number(b.totals?.unexpected ?? 0), 0)
      return {
        netVer: r.net_ver,
        blockName: fc?.block_name || '',
        powerMw: Number.isFinite(powerMw) ? powerMw : null,
        areaDeltaPct: Number.isFinite(areaDeltaPct) ? areaDeltaPct : null,
        unexpected,
      }
    }).filter(p => p.powerMw !== null || p.areaDeltaPct !== null)
  }, [rounds])

  function buildRoundExportTable(): ExportTable {
    const columns: ExportColumn[] = [
      { header: t('구분'), kind: 'text' },
      { header: t('블록'), kind: 'text' },
      { header: 'Full-chip', kind: 'text' },
      { header: t('비교 기준 범위'), kind: 'text' },
      { header: t('기준 NET_VER'), kind: 'text' },
      { header: t('기준 ECO'), kind: 'text' },
      { header: t('기준 REVISION'), kind: 'text' },
      { header: t('현재 NET_VER'), kind: 'text' },
      { header: t('현재 ECO'), kind: 'text' },
      { header: t('현재 REVISION'), kind: 'text' },
      { header: t('코너 진행'), kind: 'text' },
      { header: t('대표 전력 (mW)'), kind: 'number' },
      { header: t('대표 전력 Δ%'), kind: 'percent' },
      { header: t('코너별 Area · Power 요약'), kind: 'text' },
      { header: t('이상'), kind: 'integer' },
      { header: t('확인'), kind: 'integer' },
      { header: t('설명됨'), kind: 'integer' },
      { header: t('상태'), kind: 'text' },
    ]
    const formatCornersSummary = (row: TrackingBlockRow) =>
      row.corners
        .filter(c => c.logic_area_delta_pct || c.power_current_mw)
        .map(c => [
          c.corner_label,
          c.logic_area_delta_pct ? `Logic ${formatSignedPct(c.logic_area_delta_pct)}` : '',
          c.power_current_mw ? `Power ${format(c.power_current_mw)} mW${c.power_delta_pct ? ` (${formatSignedPct(c.power_delta_pct)})` : ''}` : '',
        ].filter(Boolean).join(' · '))
        .join(' | ')
    const formatCornerStates = (row: TrackingBlockRow) =>
      row.corners.map(c => `${c.corner_label}: ${SLOT_STATE_LABEL[c.status] || c.status}`).join(' | ')
    const mapRow = (row: TrackingBlockRow, carried: boolean) => {
      const baseInfo = baselineForBlock(row.block_id, row.block_name)
      const netVerRef = carried ? (row.carried_from_net_ver || '') : (activeRound?.net_ver || '')
      const currentMeta = netVerRef ? resolveRoundVersionMeta(row, netVerRef, project, uploadById) : null
      const typ = object(object(row.power_evaluation).typical)
      const typMwRaw = row.is_full_chip && typ.current_mw != null ? text(typ.current_mw) : ''
      const typDeltaRaw = row.is_full_chip && typ.delta_pct != null ? text(typ.delta_pct) : ''
      return [
        textCell(carried ? (row.carried_from_net_ver ? t('제외 ({{carriedFromNetVer}} 유지)', { carriedFromNetVer: row.carried_from_net_ver }) : t('이번 회차 제외')) : t('대상')),
        textCell(row.block_name),
        textCell(row.is_full_chip ? 'Y' : ''),
        textCell(baseInfo.label),
        textCell(baseInfo.version?.netVer || ''),
        textCell(baseInfo.version?.ecos.join(', ') || ''),
        textCell(baseInfo.version?.revision || ''),
        textCell(currentMeta?.netVer || ''),
        textCell(currentMeta?.ecos.join(', ') || ''),
        textCell(currentMeta?.revision || ''),
        textCell(formatCornerStates(row)),
        typMwRaw ? numericCell(format(typ.current_mw), typMwRaw) : textCell(''),
        typDeltaRaw ? numericCell(formatSignedPct(typ.delta_pct).replace(/%$/, ''), typDeltaRaw) : textCell(''),
        textCell(formatCornersSummary(row)),
        carried ? textCell('') : integerCell(Number(row.totals?.unexpected ?? 0)),
        carried ? textCell('') : integerCell(Number(row.totals?.needs_review ?? 0)),
        carried ? textCell('') : integerCell(Number(row.totals?.expected ?? 0)),
        textCell(row.status_summary),
      ]
    }
    const rows = [
      ...sortedRoundBlocks.map(row => mapRow(row, false)),
      ...sortedCarriedBlocks.map(row => mapRow(row, true)),
    ]
    return {
      sheetName: activeRound ? t('{{netVer}} 현황', { netVer: activeRound.net_ver }) : t('블록별 현황'),
      filenameBase: `area_power_${project.name}_${activeRound?.net_ver || 'status'}`,
      columns,
      rows,
      metaRows: [
        [t('프로젝트'), `${project.name} (${currentProcess})`],
        [t('비교 기준'), `${baselineName}${baselineProcess ? ` (${baselineProcess})` : ''}`],
        [t('NET_VER 회차'), activeRound?.net_ver || '—'],
        [t('마감'), [activeRound?.deadline_date, activeRound?.deadline_time].filter(Boolean).join(' ') || '—'],
        [t('진행률'), `${completedBlocks} / ${totalBlocks} (${progressPct}%)`],
        [t('내보낸 시각'), new Date().toLocaleString(i18n.language)],
      ],
    }
  }

  function buildLatestExportTable(): ExportTable {
    const columns: ExportColumn[] = [
      { header: t('블록'), kind: 'text' },
      { header: 'Full-chip', kind: 'text' },
      { header: t('비교 기준 범위'), kind: 'text' },
      { header: t('기준 NET_VER'), kind: 'text' },
      { header: t('기준 ECO'), kind: 'text' },
      { header: t('기준 REVISION'), kind: 'text' },
      { header: t('최신 NET_VER'), kind: 'text' },
      { header: t('최신 ECO'), kind: 'text' },
      { header: t('최신 REVISION'), kind: 'text' },
      { header: t('업로드된 코너 (PVT · PEX)'), kind: 'text' },
    ]
    const rows = sortedProjectBlocks.map(block => {
      const isFc = isProjectTopBlock(project, block)
      const latest = latestUploadByBlock.get(block.area_id || block.id)
      const baseInfo = block.area_id
        ? baselineForBlock(block.area_id, block.name)
        : { label: t('미연결'), emptyHint: '', version: null, configured: false }
      return [
        textCell(block.name),
        textCell(isFc ? 'Y' : ''),
        textCell(baseInfo.label),
        textCell(baseInfo.version?.netVer || ''),
        textCell(baseInfo.version?.ecos.join(', ') || ''),
        textCell(baseInfo.version?.revision || ''),
        textCell(latest?.version?.netVer || ''),
        textCell(latest?.version?.ecos.join(', ') || ''),
        textCell(latest?.version?.revision || ''),
        textCell(latest?.corners.map(c => c.label).join(' | ') || ''),
      ]
    })
    return {
      sheetName: t('최신 버전 현황'),
      filenameBase: `area_power_${project.name}_latest`,
      columns,
      rows,
      metaRows: [
        [t('프로젝트'), `${project.name} (${currentProcess})`],
        [t('비교 기준'), `${baselineName}${baselineProcess ? ` (${baselineProcess})` : ''}`],
        [t('블록 수'), `${sortedProjectBlocks.length}`],
        [t('내보낸 시각'), new Date().toLocaleString(i18n.language)],
      ],
    }
  }

  function openBlockFloorplan(row: TrackingBlockRow, comparisonId?: string | null) {
    const blk = project.blocks.find(b => b.area_id === row.block_id || b.name === row.block_name)
    const params = new URLSearchParams({ page: 'floorplan', project: project.id })
    if (blk) {
      params.set('block', blk.id)
      const matchedVer = activeRound
        ? blk.versions.find(v => v.net_ver === activeRound.net_ver) || blk.versions[0]
        : blk.versions[0]
      if (matchedVer) params.set('version', matchedVer.id)
    }
    if (comparisonId) params.set('comparison', comparisonId)
    void navigateDashboard(appUrl(`/?${params.toString()}`))
  }

  return (
    <div className="tracking-overview">
      {error && <div className="notice error" role="alert">{error}</div>}

      {mailSnapshotError && (
        <div className="notice error" role="alert">
          <span>{mailSnapshotError}</span>
          <Button variant="outline" size="sm" onClick={() => { setMailSnapshotId(''); onClearMailId() }}>{t('닫기')}</Button>
        </div>
      )}

      {mailSnapshot && (
        <TrackingMailSnapshotBanner
          mailSnapshot={mailSnapshot}
          onClose={() => { setMailSnapshotId(''); onClearMailId() }}
          onOpenComparison={comparisonId => onOpenResult({ comparisonId })}
        />
      )}

      <TrackingSummaryStrip
        baselineName={baselineName}
        baselineStatus={baselineStatus}
        currentProcess={currentProcess}
        baselineProcess={baselineProcess}
        rounds={rounds}
        selectedRoundId={selectedRoundId}
        activeRound={activeRound}
        onSelectRound={setSelectedRoundId}
        latestDetectedNet={latestDetectedNet}
        progressPct={progressPct}
        blockCount={project.blocks.length}
        uploadCount={projectUploads.length}
      />

      {trendPoints.length >= 2 && (
        <section className="panel" aria-label={t('NET_VER PPA 추세')} style={{ padding: '12px 16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '13px' }}>
              <TrendingUp size={15} aria-hidden="true" />
              {t('NET_VER 추세 ({{blockName}} · {{count}}회차)', { blockName: trendPoints[0].blockName || project.name, count: trendPoints.length })}
            </strong>
            <small className="muted">{t('Power (mW) · Logic Area Δ% · 전체 이상 건수')}</small>
          </div>
          <div style={{ display: 'flex', gap: '12px', overflowX: 'auto', alignItems: 'flex-end', paddingBottom: '4px' }}>
            {(() => {
              const pVals = trendPoints.map(p => p.powerMw).filter((v): v is number => v !== null)
              const pMax = pVals.length ? Math.max(...pVals) : 1
              const pMin = pVals.length ? Math.min(...pVals) : 0
              const pSpan = Math.max(pMax - pMin, pMax * 0.1, 1)
              return trendPoints.map(pt => {
                const pctH = pt.powerMw != null ? Math.max(16, Math.round(((pt.powerMw - (pMin - pSpan * 0.2)) / (pSpan * 1.4)) * 56)) : 12
                return (
                  <div key={pt.netVer} style={{ minWidth: '88px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '3px', fontSize: '11px' }}>
                    <span className="muted">{pt.powerMw != null ? `${pt.powerMw.toFixed(1)} mW` : '—'}</span>
                    <div style={{ width: '32px', height: '58px', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
                      <div style={{ width: '100%', height: `${pctH}px`, borderRadius: '4px 4px 0 0', background: pt.unexpected > 0 ? 'var(--danger, #e11d48)' : 'var(--accent, #2563eb)', opacity: 0.85 }} />
                    </div>
                    <strong>{pt.netVer}</strong>
                    <span className="muted">{pt.areaDeltaPct != null ? `Area ${pt.areaDeltaPct >= 0 ? '+' : ''}${pt.areaDeltaPct.toFixed(1)}%` : ''}</span>
                    {pt.unexpected > 0 && <span className="verdict-pill is-danger" style={{ fontSize: '10px', padding: '0 5px' }}>{t('이상 {{unexpected}}', { unexpected: pt.unexpected })}</span>}
                  </div>
                )
              })
            })()}
          </div>
        </section>
      )}

      {loading && !data ? (
        <p className="muted">{t('프로젝트 현황을 불러오는 중…')}</p>
      ) : activeRound ? (
        <section className="panel tracking-table-panel" aria-label={t('블록별 진행 현황')}>
          <div className="tracking-table-head">
            <div>
              <h2>
                <span>{t('{{netVer}} 블록별 현황', { netVer: activeRound.net_ver })}</span>
                {activeRound.has_post_top_revisions && <Badge value={t('발송 후 수정')} />}
              </h2>
              <small>
                <CalendarClock size={13} aria-hidden="true" /> {t('마감 {{deadlineDate}} {{deadlineTime}} · 각 블록의 기준 버전, 현재 리비전, 코너별 분석 결과를 확인합니다.', { deadlineDate: activeRound.deadline_date || '—', deadlineTime: activeRound.deadline_time || '' })}
              </small>
            </div>
            <TableExportActions
              rowCount={sortedRoundBlocks.length + sortedCarriedBlocks.length}
              buildCopyTable={buildRoundExportTable}
              ariaLabel={t('블록별 현황 표 복사 및 내보내기')}
            />
          </div>
          <div className="table-scroll">
            <table className="tracking-round-table">
              <colgroup>
                <col className="col-block" />
                <col className="col-version" />
                <col className="col-version" />
                <col className="col-corners" />
                <col className="col-summary" />
                <col className="col-status" />
              </colgroup>
              <thead>
                <tr>
                  <th>{t('블록')}</th>
                  <th>{t('비교 기준')}</th>
                  <th>{t('현재 버전')}</th>
                  <th>{t('코너 진행')}</th>
                  <th>{t('Area · Power 요약')}</th>
                  <th>{t('상태 · 결과')}</th>
                </tr>
              </thead>
              <tbody>
                {sortedRoundBlocks.map(row => {
                  const typ = object(object(row.power_evaluation).typical)
                  const target = object(typ.target)
                  const baseInfo = baselineForBlock(row.block_id, row.block_name)
                  const currentScope = `${project.name} · ${row.block_name}`
                  const currentMeta = resolveRoundVersionMeta(row, activeRound.net_ver, project, uploadById)
                  const completedCornerMetrics = row.corners.filter(c => c.logic_area_delta_pct || c.power_current_mw)
                  const unexpected = Number(row.totals?.unexpected ?? 0)
                  const needsReview = Number(row.totals?.needs_review ?? 0)
                  const expected = Number(row.totals?.expected ?? 0)
                  const rowAction = resolveRowAction(row)
                  return (
                    <tr key={row.block_id} className={row.needs_attention ? 'tracking-row-attention' : ''}>
                      <td>
                        <div className="tracking-block-name">
                          <strong>{breakableName(row.block_name)}</strong>
                          {row.is_full_chip && <span className="side-tag">Full-chip</span>}
                        </div>
                        {row.post_top_mail_revised && <div className="tracking-tags"><Badge value={t('발송 후 수정')} /></div>}
                      </td>
                      <TrackingVersionCell
                        scopeLabel={baseInfo.label}
                        scopeTag={baseInfo.scopeTag}
                        muted={!baseInfo.configured}
                        version={baseInfo.version}
                        emptyHint={baseInfo.emptyHint}
                      />
                      <TrackingVersionCell
                        scopeLabel={currentScope}
                        version={currentMeta}
                        emptyHint={t('리비전 대기')}
                      />
                      <td>
                        <div className="tracking-corner-chips">
                          {row.corners.map(c => c.comparison_id ? (
                            <button
                              key={c.corner_id}
                              type="button"
                              className={`tracking-chip status-${c.status}`}
                              style={{ cursor: 'pointer', border: 'none', font: 'inherit' }}
                              title={t('{{cornerLabel}} 비교 결과 열기{{statusReason}}', { cornerLabel: c.corner_label, statusReason: c.status_reason ? ` · ${dataText(c.status_reason)}` : '' })}
                              onClick={() => onOpenResult({ blockId: row.block_id, comparisonId: c.comparison_id!, uploadId: c.upload_id || undefined, baselineUploadId: c.baseline_upload_id || undefined })}
                            >
                              {c.corner_label} · {SLOT_STATE_LABEL[c.status] || c.status}
                              {c.last_failed_upload ? ` ${t('(수정 실패)')}` : ''}
                            </button>
                          ) : (
                            <span key={c.corner_id} className={`tracking-chip status-${c.status}`} title={dataText(c.status_reason) || ''}>
                              {c.corner_label} · {SLOT_STATE_LABEL[c.status] || c.status}
                              {c.last_failed_upload ? ` ${t('(수정 실패)')}` : ''}
                            </span>
                          ))}
                          {!row.corners.length && <small className="text-muted">{t('필수 코너 미지정')}</small>}
                        </div>
                      </td>
                      <td>
                        <div className="tracking-cell-stack">
                          {row.is_full_chip && typ.current_mw != null && (
                            <div className="tracking-power-line">
                              {t('대표 전력')} <strong>{format(typ.current_mw)} mW</strong>
                              {typ.delta_pct != null && ` (${formatSignedPct(typ.delta_pct)})`}
                              {target.status === 'exceeded' && <span className="tracking-alert-text"><AlertTriangle size={13} aria-hidden="true" /> {t('목표 +{{exceededMw}} mW 초과', { exceededMw: format(target.exceeded_mw) })}</span>}
                              {target.status === 'met' && <span className="tracking-ok-text"><CheckCircle2 size={13} aria-hidden="true" /> {t('목표 달성 ({{targetMw}} mW)', { targetMw: format(target.target_mw) })}</span>}
                            </div>
                          )}
                          {completedCornerMetrics.length > 0 ? (
                            <CornerMetricsLines corners={completedCornerMetrics} />
                          ) : !row.is_full_chip || typ.current_mw == null ? (
                            <small className="text-muted">{t('분석 결과 대기')}</small>
                          ) : null}
                          {(unexpected > 0 || needsReview > 0 || expected > 0) && (
                            <div className="tracking-verdict-summary">
                              {unexpected > 0 && <span className="verdict-pill is-danger">{t('이상 {{unexpected}}', { unexpected })}</span>}
                              {needsReview > 0 && <span className="verdict-pill is-warn">{t('확인 {{needsReview}}', { needsReview })}</span>}
                              {expected > 0 && <span className="verdict-pill is-ok">{t('설명됨 {{expected}}', { expected })}</span>}
                            </div>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="tracking-status-action">
                          <span>{dataText(row.status_summary)}</span>
                          <div style={{ display: 'inline-flex', gap: '4px', flexWrap: 'wrap' }}>
                            {rowAction && <Button variant="outline" size="sm" onClick={rowAction.run}>{dataText(rowAction.label)} →</Button>}
                            <Button
                              variant="ghost"
                              size="sm"
                              title={t('Floorplan 도면에서 이 블록 보기')}
                              onClick={() => openBlockFloorplan(row, row.corners.find(c => c.comparison_id)?.comparison_id)}
                            >
                              <MapPin size={13} />{t('도면')}
                            </Button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )
                })}
                {sortedCarriedBlocks.length > 0 && (
                  <>
                    <tr className="tracking-carryover-divider">
                      <td colSpan={6}>
                        {t('이번 회차 제외 · 이전 NET_VER 유지 ({{count}}개) — 완료율·마감 판정에는 포함되지 않습니다', { count: sortedCarriedBlocks.length })}
                      </td>
                    </tr>
                    {sortedCarriedBlocks.map(row => {
                      const baseInfo = baselineForBlock(row.block_id, row.block_name)
                      const currentScope = `${project.name} · ${row.block_name}`
                      const keptNet = row.carried_from_net_ver || ''
                      const currentMeta = keptNet ? resolveRoundVersionMeta(row, keptNet, project, uploadById) : null
                      const completedCornerMetrics = row.corners.filter(c => c.logic_area_delta_pct || c.power_current_mw)
                      const firstComp = row.corners.find(c => c.comparison_id)
                      const keptAction = firstComp?.comparison_id
                        ? { label: t('{{keptNet}} 결과 보기', { keptNet: keptNet || t('이전') }), run: () => onOpenResult({ blockId: row.block_id, comparisonId: firstComp.comparison_id! }) }
                        : null
                      return (
                        <tr key={`carried:${row.block_id}`} className="tracking-row-carried">
                          <td>
                            <div className="tracking-block-name">
                              <strong>{breakableName(row.is_full_chip ? `${project.name} (Full-chip)` : row.block_name)}</strong>
                              {row.is_full_chip && <span className="side-tag">Full-chip</span>}
                            </div>
                            <div className="tracking-tags">
                              <span className="tracking-skip-pill">{keptNet ? t('제외 · {{keptNet}} 유지', { keptNet }) : t('이번 회차 제외')}</span>
                            </div>
                          </td>
                          <TrackingVersionCell
                            scopeLabel={baseInfo.label}
                            scopeTag={baseInfo.scopeTag}
                            muted={!baseInfo.configured}
                            version={baseInfo.version}
                            emptyHint={baseInfo.emptyHint}
                          />
                          <TrackingVersionCell
                            scopeLabel={currentScope}
                            muted={!currentMeta}
                            version={currentMeta}
                            emptyHint={t('이전 추적 이력 없음')}
                          />
                          <td>
                            <div className="tracking-corner-chips">
                              {row.corners.length > 0 ? row.corners.map(c => (
                                <span key={c.corner_id} className="tracking-chip">
                                  {c.corner_label} · {SLOT_STATE_LABEL[c.status] || c.status}
                                </span>
                              )) : <small className="text-muted">{t('이번 회차 미대상')}</small>}
                            </div>
                          </td>
                          <td>
                            <div className="tracking-cell-stack">
                              {completedCornerMetrics.length > 0 ? (
                                <CornerMetricsLines corners={completedCornerMetrics} />
                              ) : (
                                <small className="text-muted">{keptNet ? t('{{count}} 분석 결과 없음', { count: keptNet }) : t('이전 이력 없음')}</small>
                              )}
                            </div>
                          </td>
                          <td>
                            <div className="tracking-status-action">
                              <span className="text-muted">{dataText(row.status_summary)}</span>
                              {keptAction && <Button variant="ghost" size="sm" onClick={keptAction.run}>{dataText(keptAction.label)} →</Button>}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </>
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        <section className="panel tracking-table-panel" aria-label={t('블록별 최신 버전 현황')}>
          <div className="tracking-table-head">
            <div>
              <h2>{t('블록별 최신 버전 현황')}</h2>
              <small>{t('각 블록의 비교 기준과 최신 업로드 버전을 확인하고 바로 비교할 수 있습니다.')}</small>
            </div>
            <TableExportActions
              rowCount={sortedProjectBlocks.length}
              buildCopyTable={buildLatestExportTable}
              ariaLabel={t('최신 버전 현황 표 복사 및 내보내기')}
            />
          </div>
          {sortedProjectBlocks.length > 0 ? (
            <div className="table-scroll">
              <table className="tracking-latest-table">
                <colgroup>
                  <col className="col-block" />
                  <col className="col-version" />
                  <col className="col-version" />
                  <col className="col-corners" />
                  <col className="col-action" />
                </colgroup>
                <thead>
                  <tr>
                    <th>{t('블록')}</th>
                    <th>{t('비교 기준')}</th>
                    <th>{t('최신 버전')}</th>
                    <th>{t('업로드된 코너 (PVT · PEX)')}</th>
                    <th>{t('바로가기')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedProjectBlocks.map(block => {
                    const isFc = isProjectTopBlock(project, block)
                    const latest = latestUploadByBlock.get(block.area_id || block.id)
                    const currentScope = `${project.name} · ${block.name}`
                    const baseInfo = block.area_id
                      ? baselineForBlock(block.area_id, block.name)
                      : { label: t('미연결'), emptyHint: '', version: null, configured: false }
                    return (
                      <tr key={block.id}>
                        <td>
                          <div className="tracking-block-name">
                            <strong>{breakableName(block.name)}</strong>
                            {isFc && <span className="side-tag">Full-chip</span>}
                          </div>
                        </td>
                        <TrackingVersionCell
                          scopeLabel={baseInfo.label}
                          scopeTag={baseInfo.scopeTag}
                          muted={!baseInfo.configured}
                          version={baseInfo.version}
                          emptyHint={baseInfo.emptyHint}
                        />
                        <TrackingVersionCell
                          scopeLabel={currentScope}
                          muted={!latest?.version}
                          version={latest?.version || null}
                          emptyHint={t('업로드 없음')}
                        />
                        <td>
                          <div className="tracking-corner-chips is-grid">
                            {latest?.corners.length ? (
                              <>
                                {latest.corners.slice(0, 8).map(corner => (
                                  <span key={corner.key} className="tracking-chip">{corner.label}</span>
                                ))}
                                {latest.corners.length > 8 && (
                                  <span className="tracking-chip is-more" title={latest.corners.slice(8).map(corner => corner.label).join('\n')}>
                                    {t('+{{count}}개 더', { count: latest.corners.length - 8 })}
                                  </span>
                                )}
                              </>
                            ) : (
                              <small className="text-muted">{t('CSV 없음')}</small>
                            )}
                          </div>
                        </td>
                        <td className="tracking-action-cell">
                          {latest?.latestUploadId ? (
                            <Button variant="outline" size="sm" onClick={() => onOpenResult({ blockId: block.area_id || undefined, uploadId: latest.latestUploadId })}>
                              {t('직접 비교 →')}
                            </Button>
                          ) : (
                            <small className="text-muted">—</small>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">{t('이 프로젝트에 등록된 블록이 없습니다.')}</p>
          )}
        </section>
      )}
    </div>
  )
}
