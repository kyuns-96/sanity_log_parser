import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, ArrowLeftRight, ArrowRight, ChevronDown, ChevronUp, Layers, Search, Star, X } from 'lucide-react'
import { cornerKey, formatCornerLabel, isAreaOnlyUpload, text, uploadName, type Upload } from '../api'
import { StableLabel } from '@/components/ui/stable-label'
import { Button, Empty } from '../components/workspace'
import type { AtlasBlock, AtlasProject, AtlasVersion } from '@/features/atlas/atlasContext'
import { formatVersionLabel } from '@/lib/versionUtils'
import { compareTrackingBlocks, versionEcoNumbers } from '../tracking/trackingUtils'
import { MAX_MULTI_VERSIONS, VERSION_SLOT_COLORS } from './multiCompareApi'

interface MultiVersionSelectorProps {
  project: AtlasProject
  areaProjectId: string
  uploads: Upload[]
  blockId: string
  onBlockChange: (blockId: string) => void
  selectedUploadIds: string[]
  baselineIndex: number
  onSelectionChange: (uploadIds: string[], nextBaselineIndex?: number) => void
  onBaselineIndexChange: (index: number) => void
  collapsed: boolean
  onToggleCollapsed: () => void
}

interface VersionCandidate {
  version: AtlasVersion
  isPor: boolean
  ecos: string[]
  uploads: Upload[]
  matchingUploads: Upload[]
  preferredUpload: Upload | null
  hasSelectedCorner: boolean
  latestCreatedAt: string
}

function compareVersionsNatural(a: AtlasVersion, b: AtlasVersion): number {
  const netCmp = (a.net_ver || '').localeCompare(b.net_ver || '', undefined, { numeric: true, sensitivity: 'base' })
  if (netCmp !== 0) return netCmp
  const revCmp = (a.revision || '').localeCompare(b.revision || '', undefined, { numeric: true, sensitivity: 'base' })
  if (revCmp !== 0) return revCmp
  if (a.layout !== b.layout) return a.layout === 'PRE' ? -1 : 1
  const ecoA = versionEcoNumbers(a).join(',')
  const ecoB = versionEcoNumbers(b).join(',')
  const ecoCmp = ecoA.localeCompare(ecoB, undefined, { numeric: true, sensitivity: 'base' })
  if (ecoCmp !== 0) return ecoCmp
  return a.id.localeCompare(b.id)
}

function shortVersionLabel(version: AtlasVersion | undefined, upload: Upload): string {
  if (!version) return upload.execution_name || upload.id.slice(0, 8)
  const ecos = versionEcoNumbers(version, upload)
  const parts = [version.net_ver]
  if (ecos.length) parts.push(ecos[ecos.length - 1])
  else if (version.revision) parts.push(version.revision)
  return parts.filter(Boolean).join(' · ')
}

export function MultiVersionSelector({
  project,
  areaProjectId,
  uploads,
  blockId,
  onBlockChange,
  selectedUploadIds,
  baselineIndex,
  onSelectionChange,
  onBaselineIndexChange,
  collapsed,
  onToggleCollapsed,
}: MultiVersionSelectorProps) {
  const [cornerFilter, setCornerFilter] = useState('')
  const [versionQuery, setVersionQuery] = useState('')

  const projectReadyUploads = useMemo(
    () => uploads.filter(u => u.state === 'ready' && u.project_id === areaProjectId),
    [uploads, areaProjectId],
  )

  const blockStats = useMemo(() => {
    const map = new Map<string, { versionCount: number; uploadCount: number }>()
    for (const blk of project.blocks) {
      if (!blk.area_id) {
        map.set(blk.id, { versionCount: 0, uploadCount: 0 })
        continue
      }
      const blkUploads = projectReadyUploads.filter(u => u.block_id === blk.area_id)
      const versionIds = new Set(blkUploads.map(u => u.version_id))
      map.set(blk.id, { versionCount: versionIds.size, uploadCount: blkUploads.length })
    }
    return map
  }, [project.blocks, projectReadyUploads])

  const sortedBlocks = useMemo(
    () => [...project.blocks].sort((a, b) => {
      const sa = blockStats.get(a.id)?.versionCount || 0
      const sb = blockStats.get(b.id)?.versionCount || 0
      if ((sa >= 2) !== (sb >= 2)) return sa >= 2 ? -1 : 1
      return compareTrackingBlocks(
        { name: a.name, isFullChip: project.top_block_id === a.id },
        { name: b.name, isFullChip: project.top_block_id === b.id },
      )
    }),
    [project.blocks, project.top_block_id, blockStats],
  )

  const block: AtlasBlock | undefined = project.blocks.find(b => b.id === blockId)

  const blockUploads = useMemo(() => {
    if (!block?.area_id) return []
    return projectReadyUploads
      .filter(u => u.block_id === block.area_id)
      .sort((a, b) => text(b.created_at).localeCompare(text(a.created_at)))
  }, [block?.area_id, projectReadyUploads])

  const uploadById = useMemo(
    () => new Map(blockUploads.map(u => [u.id, u])),
    [blockUploads],
  )

  const corners = useMemo(() => {
    const entries = new Map<string, { key: string; label: string; areaOnly: boolean; versionIds: Set<string>; latestAt: string }>()
    for (const u of blockUploads) {
      const key = cornerKey(u)
      const existing = entries.get(key)
      const createdAt = text(u.created_at)
      if (existing) {
        existing.versionIds.add(u.version_id)
        if (createdAt > existing.latestAt) existing.latestAt = createdAt
      } else {
        entries.set(key, {
          key,
          label: formatCornerLabel(u),
          areaOnly: isAreaOnlyUpload(u),
          versionIds: new Set([u.version_id]),
          latestAt: createdAt,
        })
      }
    }
    return [...entries.values()].sort((a, b) => {
      if (a.versionIds.size !== b.versionIds.size) return b.versionIds.size - a.versionIds.size
      if (a.areaOnly !== b.areaOnly) return a.areaOnly ? 1 : -1
      return b.latestAt.localeCompare(a.latestAt)
    })
  }, [blockUploads])

  // Pick the most widely covered corner automatically when switching blocks.
  useEffect(() => {
    setVersionQuery('')
    if (!corners.length) {
      setCornerFilter('')
      return
    }
    setCornerFilter(prev => (prev && corners.some(c => c.key === prev) ? prev : corners[0].key))
  }, [blockId, corners])

  const candidates = useMemo<VersionCandidate[]>(() => {
    if (!block) return []
    const byVersionAreaId = new Map<string, Upload[]>()
    for (const u of blockUploads) {
      const list = byVersionAreaId.get(u.version_id)
      if (list) list.push(u)
      else byVersionAreaId.set(u.version_id, [u])
    }
    const list: VersionCandidate[] = []
    const orderedVersions = [...block.versions].sort(compareVersionsNatural)
    for (const ver of orderedVersions) {
      if (!ver.area_id) continue
      const verUploads = byVersionAreaId.get(ver.area_id) || []
      if (!verUploads.length) continue
      const matching = cornerFilter ? verUploads.filter(u => cornerKey(u) === cornerFilter) : verUploads
      const preferred = matching[0] || verUploads[0] || null
      list.push({
        version: ver,
        isPor: Boolean(block.por?.version_id && block.por.version_id === ver.id),
        ecos: versionEcoNumbers(ver, preferred || undefined),
        uploads: verUploads,
        matchingUploads: matching,
        preferredUpload: preferred,
        hasSelectedCorner: !cornerFilter || matching.length > 0,
        latestCreatedAt: text(verUploads[0]?.created_at),
      })
    }
    return list
  }, [block, blockUploads, cornerFilter])

  const versionByAreaId = useMemo(
    () => new Map((block?.versions || []).filter(v => v.area_id).map(v => [v.area_id!, v])),
    [block?.versions],
  )

  const candidateByVersionAreaId = useMemo(
    () => new Map(candidates.map(c => [c.version.area_id!, c])),
    [candidates],
  )

  const selectedEntries = useMemo(
    () => selectedUploadIds
      .map(id => uploadById.get(id))
      .filter((u): u is Upload => !!u)
      .map((upload, slotIndex) => ({
        slotIndex,
        upload,
        version: versionByAreaId.get(upload.version_id),
        candidate: candidateByVersionAreaId.get(upload.version_id),
      })),
    [selectedUploadIds, uploadById, versionByAreaId, candidateByVersionAreaId],
  )

  const selectedVersionAreaIds = useMemo(
    () => new Map(selectedEntries.map(entry => [entry.upload.version_id, entry])),
    [selectedEntries],
  )

  const filteredCandidates = useMemo(() => {
    const q = versionQuery.trim().toLowerCase()
    if (!q) return candidates
    return candidates.filter(c => {
      const hay = [
        c.version.net_ver,
        c.version.revision,
        c.version.layout,
        ...c.ecos,
        c.isPor ? 'por' : '',
      ].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [candidates, versionQuery])

  function handleCornerChange(nextCorner: string) {
    setCornerFilter(nextCorner)
    if (!nextCorner || !selectedEntries.length) return
    const remapped = selectedEntries.map(entry => {
      const verUploads = entry.candidate?.uploads || []
      const match = verUploads.find(u => cornerKey(u) === nextCorner)
      return match ? match.id : entry.upload.id
    })
    const deduped = [...new Set(remapped)]
    onSelectionChange(deduped, Math.min(baselineIndex, Math.max(0, deduped.length - 1)))
  }

  function toggleVersion(candidate: VersionCandidate) {
    const verAreaId = candidate.version.area_id
    if (!verAreaId) return
    const existing = selectedVersionAreaIds.get(verAreaId)
    if (existing) {
      const removeIdx = existing.slotIndex
      const next = selectedUploadIds.filter((_, idx) => idx !== removeIdx)
      let nextBase = baselineIndex
      if (removeIdx < baselineIndex) nextBase = baselineIndex - 1
      else if (removeIdx === baselineIndex) nextBase = 0
      onSelectionChange(next, Math.min(nextBase, Math.max(0, next.length - 1)))
      return
    }
    if (selectedUploadIds.length >= MAX_MULTI_VERSIONS || !candidate.preferredUpload) return
    // Insert in natural candidate order relative to currently selected versions if already ordered.
    const next = [...selectedUploadIds, candidate.preferredUpload.id]
    onSelectionChange(next, next.length === 1 ? 0 : baselineIndex)
  }

  function selectRecent(count: number) {
    const eligible = candidates.filter(c => c.hasSelectedCorner && c.preferredUpload)
    const pool = eligible.length >= 2 ? eligible : candidates.filter(c => c.preferredUpload)
    const chosen = pool.slice(-Math.min(count, MAX_MULTI_VERSIONS))
    onSelectionChange(chosen.map(c => c.preferredUpload!.id), 0)
  }

  function reverseOrder() {
    if (selectedUploadIds.length < 2) return
    const next = [...selectedUploadIds].reverse()
    const nextBase = next.length - 1 - baselineIndex
    onSelectionChange(next, Math.max(0, Math.min(next.length - 1, nextBase)))
  }

  function moveSlot(index: number, delta: -1 | 1) {
    const target = index + delta
    if (target < 0 || target >= selectedUploadIds.length) return
    const next = [...selectedUploadIds]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    let nextBase = baselineIndex
    if (baselineIndex === index) nextBase = target
    else if (baselineIndex === target) nextBase = index
    onSelectionChange(next, nextBase)
  }

  function removeSlot(index: number) {
    const next = selectedUploadIds.filter((_, idx) => idx !== index)
    let nextBase = baselineIndex
    if (index < baselineIndex) nextBase = baselineIndex - 1
    else if (index === baselineIndex) nextBase = 0
    onSelectionChange(next, Math.min(nextBase, Math.max(0, next.length - 1)))
  }

  function replaceSlotUpload(index: number, nextUploadId: string) {
    if (!nextUploadId || selectedUploadIds.includes(nextUploadId)) return
    const next = [...selectedUploadIds]
    next[index] = nextUploadId
    onSelectionChange(next, baselineIndex)
  }

  const eligibleForCorner = candidates.filter(c => c.hasSelectedCorner).length

  return (
    <section className="panel multi-selector-panel" aria-label="여러 버전 비교 대상 선택">
      <div className="multi-selector-top">
        <label className="multi-inline-field">
          <span>Block</span>
          <select value={blockId} onChange={e => onBlockChange(e.target.value)}>
            <option value="">Block 선택</option>
            {sortedBlocks.map(row => {
              const stat = blockStats.get(row.id)
              const suffix = stat && stat.versionCount > 0 ? ` (${stat.versionCount}개 버전)` : ' (업로드 없음)'
              return <option key={row.id} value={row.id}>{row.name}{suffix}</option>
            })}
          </select>
        </label>

        {block && corners.length > 0 && (
          <label className="multi-inline-field multi-corner-field">
            <span>기준 Corner</span>
            <select value={cornerFilter} onChange={e => handleCornerChange(e.target.value)}>
              <option value="">전체 corner (버전별 최신 실행)</option>
              {corners.map(c => (
                <option key={c.key} value={c.key}>
                  {c.label} ({c.versionIds.size}개 버전)
                </option>
              ))}
            </select>
          </label>
        )}

        {block && candidates.length >= 2 && (
          <div className="multi-quick-actions">
            <Button variant="outline" size="xs" onClick={() => selectRecent(4)}>최근 4개</Button>
            {candidates.length > 4 && <Button variant="outline" size="xs" onClick={() => selectRecent(8)}>최근 8개</Button>}
            <Button variant="outline" size="xs" onClick={() => selectRecent(MAX_MULTI_VERSIONS)}>
              전체 ({Math.min(eligibleForCorner || candidates.length, MAX_MULTI_VERSIONS)})
            </Button>
            <Button variant="ghost" size="xs" disabled={selectedUploadIds.length < 2} onClick={reverseOrder} title="버전 좌우 순서 뒤집기">
              <ArrowLeftRight size={13} />순서 반전
            </Button>
            <Button variant="ghost" size="xs" disabled={!selectedUploadIds.length} onClick={() => onSelectionChange([], 0)}>초기화</Button>
          </div>
        )}

        <Button variant="ghost" size="xs" className="multi-collapse-btn" disabled={selectedUploadIds.length < 2 && !collapsed} onClick={onToggleCollapsed}>
          {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}<StableLabel reserve="버전 선택 펼치기">{collapsed ? '버전 선택 펼치기' : '버전 선택 접기'}</StableLabel>
        </Button>
      </div>

      {!collapsed && (
        !block ? (
          <Empty title="비교할 Block을 선택하세요">같은 Block에 업로드된 여러 버전을 한 번에 체크해 Area · Power 추이와 계층별 수치를 비교합니다.</Empty>
        ) : !candidates.length ? (
          <Empty title={`${block.name}에 준비된 Area/Power 업로드가 없습니다`}>PC CLI로 해당 Block의 CSV가 업로드되면 여러 버전을 바로 비교할 수 있습니다.</Empty>
        ) : (
          <div className="multi-version-picker">
            <div className="multi-picker-bar">
              <span>
                <strong>{block.name}</strong> · 준비된 버전 {candidates.length}개
                {cornerFilter && ` (선택 corner 보유 ${eligibleForCorner}개)`}
              </span>
              {candidates.length > 8 && (
                <label className="multi-picker-search">
                  <Search size={13} aria-hidden="true" />
                  <input
                    type="search"
                    value={versionQuery}
                    onChange={e => setVersionQuery(e.target.value)}
                    placeholder="NET_VER · REVISION · ECO 필터"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              )}
            </div>
            <div className="multi-version-grid" role="group" aria-label={`${block.name} 버전 목록`}>
              {filteredCandidates.map(candidate => {
                const verAreaId = candidate.version.area_id!
                const selectedEntry = selectedVersionAreaIds.get(verAreaId)
                const isSelected = Boolean(selectedEntry)
                const disabled = !isSelected && selectedUploadIds.length >= MAX_MULTI_VERSIONS
                const slotIdx = selectedEntry?.slotIndex ?? -1
                const slotColor = slotIdx >= 0 ? VERSION_SLOT_COLORS[slotIdx % VERSION_SLOT_COLORS.length] : undefined
                return (
                  <label
                    key={candidate.version.id}
                    className={`multi-version-item${isSelected ? ' is-selected' : ''}${!candidate.hasSelectedCorner ? ' is-other-corner' : ''}${disabled ? ' is-disabled' : ''}`}
                    style={slotColor ? { '--slot-color': slotColor } as React.CSSProperties : undefined}
                    title={formatVersionLabel(candidate.version)}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      disabled={disabled}
                      onChange={() => toggleVersion(candidate)}
                    />
                    <div className="multi-version-item-body">
                      <div className="multi-version-item-top">
                        <strong>{candidate.version.net_ver}</strong>
                        {candidate.version.layout && <span className="tracking-layout-pill">{candidate.version.layout}</span>}
                        {candidate.isPor && <span className="tracking-por-pill">PoR</span>}
                        {isSelected && (
                          <span className="multi-item-slot-badge">
                            V{slotIdx + 1}{slotIdx === baselineIndex ? ' ★' : ''}
                          </span>
                        )}
                      </div>
                      <div className="multi-version-item-sub">
                        <span className="multi-item-rev">{candidate.version.revision || '—'}</span>
                        {candidate.ecos.length > 0 && (
                          <span className="multi-item-eco">{candidate.ecos.join(', ')}</span>
                        )}
                      </div>
                      <div className="multi-version-item-meta">
                        {candidate.hasSelectedCorner ? (
                          <span>{candidate.preferredUpload ? formatCornerLabel(candidate.preferredUpload) : ''}{candidate.uploads.length > 1 ? ` · 실행 ${candidate.uploads.length}건` : ''}</span>
                        ) : (
                          <span className="multi-item-warn">선택 corner 없음 ({candidate.preferredUpload ? formatCornerLabel(candidate.preferredUpload) : ''})</span>
                        )}
                      </div>
                    </div>
                  </label>
                )
              })}
              {!filteredCandidates.length && (
                <p className="muted">검색 조건에 맞는 버전이 없습니다.</p>
              )}
            </div>
          </div>
        )
      )}

      {/* Selected versions order strip (always visible when >= 1 version selected).
          Below the picker, so ticking a version does not push the list away. */}
      {selectedEntries.length > 0 && (
        <div className="multi-selected-strip" aria-label="선택된 비교 버전 순서">
          <div className="multi-selected-head">
            <strong>
              <Layers size={14} />
              선택된 버전 {selectedEntries.length} / {MAX_MULTI_VERSIONS}
            </strong>
            <small>★ 버튼으로 기준 버전을 바꾸거나 ←/→로 열 순서를 조정할 수 있습니다.</small>
          </div>
          <div className="multi-selected-chips">
            {selectedEntries.map((entry, idx) => {
              const isBaseline = idx === baselineIndex
              const color = VERSION_SLOT_COLORS[idx % VERSION_SLOT_COLORS.length]
              const verUploads = entry.candidate?.uploads || [entry.upload]
              const cornerLabel = formatCornerLabel(entry.upload)
              const mismatchCorner = Boolean(cornerFilter && cornerKey(entry.upload) !== cornerFilter)
              return (
                <div
                  key={entry.upload.id}
                  className={`multi-slot-card${isBaseline ? ' is-baseline' : ''}${mismatchCorner ? ' is-corner-mismatch' : ''}`}
                  style={{ '--slot-color': color } as React.CSSProperties}
                >
                  <div className="multi-slot-top">
                    <span className="multi-slot-tag">
                      <i className="multi-slot-dot" aria-hidden="true" />
                      V{idx + 1}
                    </span>
                    <button
                      type="button"
                      className={`multi-pin-btn${isBaseline ? ' is-active' : ''}`}
                      onClick={() => onBaselineIndexChange(idx)}
                      title={isBaseline ? '현재 비교 기준 버전' : '이 버전을 비교 기준으로 설정'}
                      aria-pressed={isBaseline}
                    >
                      <Star size={12} fill={isBaseline ? 'currentColor' : 'none'} />
                      <StableLabel reserve="기준 지정">{isBaseline ? '기준' : '기준 지정'}</StableLabel>
                    </button>
                    <div className="multi-slot-moves">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveSlot(idx, -1)}
                        aria-label={`V${idx + 1} 왼쪽으로 이동`}
                        title="왼쪽으로 이동"
                      >
                        <ArrowLeft size={12} />
                      </button>
                      <button
                        type="button"
                        disabled={idx === selectedEntries.length - 1}
                        onClick={() => moveSlot(idx, 1)}
                        aria-label={`V${idx + 1} 오른쪽으로 이동`}
                        title="오른쪽으로 이동"
                      >
                        <ArrowRight size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeSlot(idx)}
                        aria-label={`V${idx + 1} 제거`}
                        title="제거"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="multi-slot-name" title={entry.version ? formatVersionLabel(entry.version) : uploadName(entry.upload)}>
                    <strong>{shortVersionLabel(entry.version, entry.upload)}</strong>
                    {entry.version?.layout && <span className="tracking-layout-pill">{entry.version.layout}</span>}
                    {entry.candidate?.isPor && <span className="tracking-por-pill">PoR</span>}
                  </div>
                  {verUploads.length > 1 ? (
                    <select
                      className="multi-slot-upload-select"
                      value={entry.upload.id}
                      onChange={e => replaceSlotUpload(idx, e.target.value)}
                      aria-label={`V${idx + 1} 실행 파일 선택`}
                      title={uploadName(entry.upload)}
                    >
                      {verUploads.map(u => (
                        <option key={u.id} value={u.id} disabled={u.id !== entry.upload.id && selectedUploadIds.includes(u.id)}>
                          {uploadName(u)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <small className="multi-slot-corner" title={uploadName(entry.upload)}>{cornerLabel}</small>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}
