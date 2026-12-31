import type { Dispatch, SetStateAction } from 'react'
import { DropdownMenu } from 'radix-ui'
import { Check, ChevronDown, ChevronRight, Crown, Ellipsis, FolderInput, LayoutDashboard, LayoutGrid, Link2, LoaderCircle, Share2, TrendingUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { findProjectTopBlock, formatProjectOptionLabel, isProjectTopBlock, type AtlasCatalog, type AtlasProjectPreferences } from '@/features/atlas/atlasContext'
import {
  DESIGN_STEPS,
  formatCatalogVersionLabel,
  getStageSpec,
  groupVersionsByCatalog,
  normalizeDesignStep,
  pickLatestStageVersion,
  resolveVersionStage,
  type DesignStep,
} from '../designSteps'
import type {
  FloorplanVersionDetail,
  FloorplanVersionSummary,
  FloorplanWorkspaceData,
} from '../floorplanApi'
import { runAfterUnsavedCheck } from '@/lib/unsavedWork'
import { TOP_PLAN_WORK } from './useUnsavedReview'
import type { ReuseDialogTab } from '../ChecklistReuseDialog'
import { useTranslation } from 'react-i18next'

type AtlasProject = AtlasCatalog['projects'][number]
type AtlasBlock = AtlasProject['blocks'][number]
type VersionGroup = ReturnType<typeof groupVersionsByCatalog<FloorplanVersionSummary>>[number]

export interface CompareKpiDelta {
  cmpLabel: string
  cellDiff: number | null
  cellPct: number | null
  peakDiff: number | null
  skewDiff: number | null
}

export interface FloorplanTopbarProps {
  atlas: { projectPreferences?: AtlasProjectPreferences }
  projects: AtlasProject[]
  project: AtlasProject | undefined
  projectId: string
  areaProjectId: string
  blocks: AtlasBlock[]
  selectedBlock?: AtlasBlock
  selectedBlockId: string
  /** Switch project/block together with the URL; without a block, the project's last viewed one or its TOP. */
  openScope: (projectId: string, blockId?: string) => void
  /** Leave the viewer for the block picker. */
  openHome: () => void
  isExplicitTop: boolean
  canSetTopBlock: boolean
  onSetTopBlock: (topBlockId: string | null) => Promise<void> | void
  selectedFpId: string
  compareFpId: string
  setCompareFpId: Dispatch<SetStateAction<string>>
  versionGroups: VersionGroup[]
  activeVersionGroup: VersionGroup | null | undefined
  selectSnapshot: (nextId: string, nextStep: DesignStep | null, nativeVerId?: string | null) => void
  workspace: FloorplanWorkspaceData | null
  compareOptions: { sameVersion: FloorplanVersionSummary[]; otherVersions: FloorplanVersionSummary[] }
  isDbLoading: boolean
  dbLoadingLabel: string
  showTopPlannerWorkspace: boolean
  openReuseDialog: (initial?: ReuseDialogTab) => void
  activeIsTop: boolean
  blankTopSpec: { dieW: number; dieH: number; populate: boolean } | null
  setBlankTopSpec: Dispatch<SetStateAction<{ dieW: number; dieH: number; populate: boolean } | null>>
  blankTopDieWInput: string
  blankTopDieHInput: string
  blankTopPopulateInput: boolean
  isSplit: boolean
  handleUnsplitAll: () => void
  setTopReviewMode: Dispatch<SetStateAction<'planner' | 'viewer'>>
  detail: FloorplanVersionDetail | null
  openPublishDialog: () => void
  onCopyShareLink?: () => void
  copyingShare?: boolean
  justCopiedShare?: boolean
  compareKpiDelta: CompareKpiDelta | null
  showStepProgression: boolean
  setShowStepProgression: Dispatch<SetStateAction<boolean>>
}

export function FloorplanTopbar({
  atlas,
  projects,
  project,
  projectId,
  areaProjectId,
  blocks,
  selectedBlock,
  selectedBlockId,
  openScope,
  openHome,
  isExplicitTop,
  canSetTopBlock,
  onSetTopBlock,
  selectedFpId,
  compareFpId,
  setCompareFpId,
  versionGroups,
  activeVersionGroup,
  selectSnapshot,
  workspace,
  compareOptions,
  isDbLoading,
  dbLoadingLabel,
  showTopPlannerWorkspace,
  openReuseDialog,
  activeIsTop,
  blankTopSpec,
  setBlankTopSpec,
  blankTopDieWInput,
  blankTopDieHInput,
  blankTopPopulateInput,
  isSplit,
  handleUnsplitAll,
  setTopReviewMode,
  detail,
  openPublishDialog,
  onCopyShareLink,
  copyingShare,
  justCopiedShare,
  compareKpiDelta,
  showStepProgression,
  setShowStepProgression,
}: FloorplanTopbarProps) {
  const { t } = useTranslation()
  // 단계(SYN → … → ECO)는 항상 펼친 pill 대신 경로 마지막 칸의 드롭다운으로 고른다.
  const stageItems = activeVersionGroup && !activeVersionGroup.isLegacy
    ? activeVersionGroup.barStages.map(spec => {
        const row = activeVersionGroup.stepsByKey[spec.key]
        const verdict = row?.overall_verdict || 'PENDING'
        const verdictClass = verdict === 'PASS'
          ? 'is-pass'
          : verdict === 'WARN'
            ? 'is-warn'
            : verdict === 'ACTION'
              ? 'is-action'
              : 'is-pending'
        const tip = row
          ? t('{{label}} ({{titleKo}}) · 판정 {{verdict}}{{hasCtsPack}}{{toolName}}', { label: spec.label, titleKo: spec.titleKo, verdict, hasCtsPack: row.has_cts_pack ? ` ${t('· CTS 포함')}` : '', toolName: row.tool_name ? ` · ${row.tool_name.toUpperCase()}` : '' })
          : t('{{label}} ({{titleKo}}) · 미수집', { label: spec.label, titleKo: spec.titleKo })
        return { spec, row, verdictClass, tip, isActive: Boolean(row && row.id === selectedFpId) }
      })
    : []
  const activeStageItem = stageItems.find(item => item.isActive)
  const showReuseItem = Boolean(workspace && !showTopPlannerWorkspace)
  const showTopReviewItem = Boolean(!activeIsTop && blankTopSpec === null && project && areaProjectId)
  const showTopDesignateItem = Boolean(canSetTopBlock && project && selectedBlock)
  const openTopPlanner = () => {
    if (isSplit) handleUnsplitAll()
    setTopReviewMode('planner')
    if (!detail?.scene && !blankTopSpec) {
      setBlankTopSpec({
        dieW: Math.max(200, Number(blankTopDieWInput) || 3000),
        dieH: Math.max(200, Number(blankTopDieHInput) || 2400),
        populate: blankTopPopulateInput,
      })
    }
  }
  const openTopReview = () => {
    if (!project) return
    const topBlkObj = findProjectTopBlock(project, blocks)
    if (topBlkObj) {
      openScope(project.id, topBlkObj.id)
      setTopReviewMode('planner')
    } else {
      if (isSplit) handleUnsplitAll()
      setTopReviewMode('planner')
      setBlankTopSpec({ dieW: 3000, dieH: 2400, populate: true })
    }
  }
  return (
      <header className="fp-topbar">
          <div className="fp-topbar-selectors" role="group" aria-label={t('검토 대상 선택')}>
            <button type="button" className="fp-home-button" aria-label={t('Floorplan 홈')} title={t('Floorplan 홈 · 블록 선택 화면으로')} onClick={openHome}>
              <LayoutGrid size={14} aria-hidden="true" />
              <span>{t('홈')}</span>
            </button>
            <label className="fp-select-field" title={t('프로젝트')}>
              <span className="sr-only">{t('프로젝트')}</span>
              <select
                aria-label={t('프로젝트')}
                value={projectId}
                onChange={e => {
                  const nextPid = e.target.value
                  if (!nextPid || nextPid === projectId) return
                  openScope(nextPid)
                }}
              >
                <option value="">{t('프로젝트 선택')}</option>
                {projects.map(p => <option key={p.id} value={p.id} disabled={!p.blocks.length}>{formatProjectOptionLabel(p, atlas.projectPreferences)}</option>)}
              </select>
            </label>

            <ChevronRight className="fp-crumb-sep" size={14} aria-hidden="true" />
            <label className="fp-select-field" title={t('대상 (TOP / Sub-block)')}>
              <span className="sr-only">{t('대상 (TOP / Sub-block)')}</span>
              <select
                aria-label={t('대상 (TOP / Sub-block)')}
                value={selectedBlockId}
                onChange={e => {
                  const nextBid = e.target.value
                  if (project && nextBid !== selectedBlockId) openScope(project.id, nextBid)
                }}
              >
                {blocks.map(b => {
                  const val = b.area_id || b.id
                  const fc = isProjectTopBlock(project, b)
                  return <option key={b.id} value={val}>{b.name}{fc ? ' (TOP)' : ''}</option>
                })}
              </select>
            </label>

            <ChevronRight className="fp-crumb-sep" size={14} aria-hidden="true" />
            <label className="fp-select-field" title={t('버전 (NET_VER · REV · LAYOUT)')}>
              <span className="sr-only">{t('버전 (NET_VER · REV · LAYOUT)')}</span>
              <select
                aria-label={t('버전 (NET_VER · REV · LAYOUT)')}
                value={activeVersionGroup?.key || ''}
                onChange={e => {
                  const grp = versionGroups.find(g => g.key === e.target.value)
                  if (!grp) return
                  const nextRow = pickLatestStageVersion(grp.items)
                  if (nextRow) {
                    selectSnapshot(
                      nextRow.id,
                      resolveVersionStage(nextRow),
                      nextRow.native_version_id || grp.nativeVersionId,
                    )
                  }
                }}
                disabled={!versionGroups.length}
              >
                {!versionGroups.length && <option value="">{t('수집된 버전 없음')}</option>}
                {versionGroups.map(g => {
                  const pnrCount = DESIGN_STEPS.filter(s => Boolean(g.stepsByKey[s.key])).length
                  const ecoCount = g.extraStages.length
                  const countText = g.isLegacy
                    ? ''
                    : ecoCount > 0
                      ? (pnrCount > 0 ? ` (${pnrCount}/7 PnR · +${ecoCount} ECO)` : ` (${ecoCount} ECO)`)
                      : ` (${pnrCount}/7)`
                  return (
                    <option key={g.key} value={g.key} title={countText ? `${g.label}${countText}` : undefined}>
                      {g.label}
                    </option>
                  )
                })}
              </select>
            </label>

            {stageItems.length > 0 && (
              <>
                <ChevronRight className="fp-crumb-sep" size={14} aria-hidden="true" />
                <DropdownMenu.Root modal={false}>
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className="fp-stage-trigger"
                      aria-label={t('ECO 및 PnR 단계 선택 (현재 {{label}})', { label: activeStageItem?.spec.label ?? t('없음') })}
                      title={activeStageItem ? t('{{tip}} — 클릭해 다른 단계 선택', { tip: activeStageItem.tip }) : t('단계 선택')}
                    >
                      {activeStageItem && <span className={`fp-step-dot ${activeStageItem.verdictClass}`} aria-hidden="true" />}
                      <span>{activeStageItem?.spec.label ?? t('단계 선택')}</span>
                      <ChevronDown size={14} aria-hidden="true" />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content className="fp-layer-menu fp-stage-menu" align="start" sideOffset={6} collisionPadding={12}>
                      <DropdownMenu.RadioGroup value={activeStageItem?.spec.key ?? ''}>
                        {([false, true] as const).map(isEcoSection => {
                          const items = stageItems.filter(item => Boolean(item.spec.isEco) === isEcoSection)
                          if (!items.length) return null
                          return (
                            <DropdownMenu.Group key={isEcoSection ? 'eco' : 'pnr'}>
                              {isEcoSection && <DropdownMenu.Separator className="fp-layer-sep" />}
                              <DropdownMenu.Label className="fp-layer-menu-label">{isEcoSection ? 'ECO' : t('PnR 단계')}</DropdownMenu.Label>
                              {items.map(item => (
                                <DropdownMenu.RadioItem
                                  key={item.spec.key}
                                  value={item.spec.key}
                                  disabled={!item.row}
                                  className="fp-layer-option fp-stage-option"
                                  title={item.tip}
                                  onSelect={() => {
                                    if (item.row && activeVersionGroup) {
                                      selectSnapshot(item.row.id, item.spec.key, item.row.native_version_id || activeVersionGroup.nativeVersionId)
                                    }
                                  }}
                                >
                                  <span className={`fp-step-dot ${item.row ? item.verdictClass : 'is-missing'}`} aria-hidden="true" />
                                  <span className="fp-stage-option-name">{item.spec.label}</span>
                                  <span className="fp-stage-option-sub">{item.row ? item.spec.titleKo : t('미수집')}</span>
                                  {item.row?.has_cts_pack && <span className="fp-step-tag">CTS</span>}
                                  {item.row?.has_scan_pack && <span className="fp-step-tag">SCAN</span>}
                                  <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                                </DropdownMenu.RadioItem>
                              ))}
                            </DropdownMenu.Group>
                          )
                        })}
                      </DropdownMenu.RadioGroup>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </>
            )}

            {(workspace?.versions.length || 0) > 1 && (
              <label className="fp-select-field fp-compare-field" title={t('비교 대상')}>
                <span>{t('비교')}</span>
                <select aria-label={t('비교 대상')} value={compareFpId} onChange={e => setCompareFpId(e.target.value)}>
                  <option value="">{t('비교 안 함')}</option>
                  {compareOptions.sameVersion.length > 0 && (
                    <optgroup label={t('같은 버전 · 다른 ECO / 단계')}>
                      {compareOptions.sameVersion.map(v => {
                        const vStage = resolveVersionStage(v)
                        const vLabel = vStage ? `${getStageSpec(v.eco_num || vStage).label} (${v.fp_ver})` : v.fp_ver
                        return <option key={v.id} value={v.id}>{vLabel}</option>
                      })}
                    </optgroup>
                  )}
                  {compareOptions.otherVersions.length > 0 && (
                    <optgroup label={t('다른 버전 · ECO')}>
                      {compareOptions.otherVersions.map(v => {
                        const vStage = resolveVersionStage(v)
                        const vEcoStage = normalizeDesignStep(v.eco_num)
                        const baseLabel = formatCatalogVersionLabel(v)
                        const vLabel = vStage && vStage !== vEcoStage
                          ? `${baseLabel} · ${getStageSpec(vStage).label}`
                          : baseLabel
                        return <option key={v.id} value={v.id}>{vLabel}</option>
                      })}
                    </optgroup>
                  )}
                </select>
              </label>
            )}
          </div>

        {compareKpiDelta && (
          <div className="fp-cmp-delta-strip" aria-label={t('비교 대상 대비 KPI 변화')}>
            <span className="fp-cmp-delta-ref">vs {compareKpiDelta.cmpLabel}</span>
            {compareKpiDelta.cellDiff !== null && (
              <span className={`fp-cmp-delta-chip ${compareKpiDelta.cellDiff > 0 ? 'is-up' : compareKpiDelta.cellDiff < 0 ? 'is-down' : ''}`}>
                Cell {compareKpiDelta.cellDiff >= 0 ? '+' : ''}{compareKpiDelta.cellDiff.toLocaleString()}
                {compareKpiDelta.cellPct !== null ? ` (${compareKpiDelta.cellPct >= 0 ? '+' : ''}${compareKpiDelta.cellPct}%)` : ''}
              </span>
            )}
            {compareKpiDelta.peakDiff !== null && (
              <span className={`fp-cmp-delta-chip ${compareKpiDelta.peakDiff > 0 ? 'is-up' : compareKpiDelta.peakDiff < 0 ? 'is-down' : ''}`}>
                Peak {compareKpiDelta.peakDiff >= 0 ? '+' : ''}{compareKpiDelta.peakDiff}%p
              </span>
            )}
            {compareKpiDelta.skewDiff !== null && (
              <span className={`fp-cmp-delta-chip ${compareKpiDelta.skewDiff > 0 ? 'is-up' : compareKpiDelta.skewDiff < 0 ? 'is-down' : ''}`}>
                Skew {compareKpiDelta.skewDiff >= 0 ? '+' : ''}{compareKpiDelta.skewDiff}ps
              </span>
            )}
          </div>
        )}
          <div className="fp-topbar-actions">
            {isDbLoading && (
              <span className="fp-loading-pill" role="status" aria-live="polite">
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                <span>{dbLoadingLabel}</span>
              </span>
            )}
            {/* [TEMP_ARTIFACT_FALLBACK] */}
            {workspace?.storage_mode === 'temp_tracking_fallback' && (
              <Badge variant="outline" title={t('di_design_artifact 테이블 생성 전까지 di_area_power_tracking_record 임시 저장 경로로 동작 중')}>
                {t('임시 DB 우회 모드')}
              </Badge>
            )}
            {(activeIsTop || blankTopSpec !== null) && project && areaProjectId && (
              <div className="fp-top-mode-toggle" role="group" aria-label={t('TOP 뷰 모드 전환')}>
                <button
                  type="button"
                  className={`fp-top-mode-toggle-btn${showTopPlannerWorkspace ? ' is-active' : ''}`}
                  onClick={openTopPlanner}
                >
                  {t('TOP 플래닝 · Bus/Util')}
                </button>
                <button
                  type="button"
                  className={`fp-top-mode-toggle-btn${!showTopPlannerWorkspace ? ' is-active' : ''}`}
                  onClick={() => runAfterUnsavedCheck(() => {
                    setBlankTopSpec(null)
                    setTopReviewMode('viewer')
                  }, [TOP_PLAN_WORK])}
                >
                  {t('도면 · CTS · 체크리스트')}
                </button>
              </div>
            )}
            {(detail?.sibling_steps?.length || 0) > 1 && (
              <button
                type="button"
                className={`fp-step-prog-btn${showStepProgression ? ' is-active' : ''}`}
                aria-expanded={showStepProgression}
                onClick={() => setShowStepProgression(v => !v)}
              >
                <TrendingUp size={13} aria-hidden="true" />
                <span>{t('단계 추이 ({{siblingStepCount}})', { siblingStepCount: detail?.sibling_steps?.length })}</span>
              </button>
            )}
            {(showReuseItem || showTopReviewItem || showTopDesignateItem) && (
              <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                  <Button size="sm" variant="outline" className="fp-topbar-more" title={t('더보기 — 프리셋 · 재활용, TOP 지정 · 전용 검토')} aria-label={t('더보기')}>
                    <Ellipsis size={16} aria-hidden="true" />
                  </Button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="fp-layer-menu" align="end" sideOffset={6} collisionPadding={12}>
                    {showReuseItem && (
                      <DropdownMenu.Item
                        className="fp-layer-option"
                        title={t('다른 프로젝트에서 체크리스트·뷰 설정 불러오기 또는 체크리스트·뷰어 프리셋 관리')}
                        onSelect={() => openReuseDialog('project')}
                      >
                        <FolderInput size={14} aria-hidden="true" />
                        <span>{t('프리셋 · 재활용')}</span>
                      </DropdownMenu.Item>
                    )}
                    {showTopReviewItem && (
                      <DropdownMenu.Item
                        className="fp-layer-option"
                        title={t('TOP 전용 Floorplan 플래닝 · 버스 연결 · Sub-block 리사이즈 검토 화면 열기')}
                        onSelect={openTopReview}
                      >
                        <LayoutDashboard size={14} aria-hidden="true" />
                        <span>{t('TOP 전용 검토')}</span>
                      </DropdownMenu.Item>
                    )}
                    {showTopDesignateItem && selectedBlock && (
                      <DropdownMenu.Item
                        className="fp-layer-option"
                        title={isExplicitTop
                          ? t('별도 지정된 TOP 블록을 해제하고 기본 규칙(프로젝트명 일치)으로 되돌립니다')
                          : t('현재 선택한 블록을 이 프로젝트의 TOP(Full-chip) 블록으로 지정합니다')}
                        onSelect={() => void Promise.resolve(onSetTopBlock(isExplicitTop ? null : selectedBlock.id)).catch(() => undefined)}
                      >
                        <Crown size={14} aria-hidden="true" />
                        <span>{isExplicitTop ? t('TOP 지정 해제 ({{name}})', { name: selectedBlock.name }) : t('현재 블록을 TOP으로 지정 ({{name}})', { name: selectedBlock.name })}</span>
                      </DropdownMenu.Item>
                    )}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            )}
            {onCopyShareLink && (detail || showTopPlannerWorkspace) && (
              <Button
                size="sm"
                variant="outline"
                disabled={Boolean(copyingShare)}
                onClick={onCopyShareLink}
                title={t('현재 화면의 범위·레이어·카메라 상태를 공유 링크로 복사')}
              >
                {copyingShare ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : justCopiedShare ? <Check size={14} aria-hidden="true" /> : <Link2 size={14} aria-hidden="true" />}
                {justCopiedShare ? t('복사됨') : t('링크 공유')}
              </Button>
            )}
            {/* Stays in place (disabled) in TOP planning, so the mode toggle beside it does not slide when pressed. */}
            {(detail || showTopPlannerWorkspace) && (
              <Button size="sm" disabled={!detail || showTopPlannerWorkspace} onClick={openPublishDialog} title={showTopPlannerWorkspace ? t('도면 · CTS · 체크리스트 화면에서 게시할 수 있습니다') : t('Confluence 게시 · HTML 내보내기')}>
                <Share2 size={14} />{t('Confluence 게시')}
              </Button>
            )}
          </div>
      </header>
  )
}
