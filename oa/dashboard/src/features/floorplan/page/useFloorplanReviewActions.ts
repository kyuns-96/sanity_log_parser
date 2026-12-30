import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { extractErrorMessage } from '@/lib/apiErrors'
import type { AtlasBlock, AtlasContextValue, AtlasProject } from '@/features/atlas/atlasContext'
import type { CanvasTool } from '../FloorplanCanvas'
import type { DesignStep } from '../designSteps'
import {
  floorplanRequest,
  type AhbSramEntry,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type DatapathFlow,
  type EditableBlockage,
  type FloorplanVersionDetail,
  type FloorplanWorkspaceData,
  type MacroOverride,
  type ReviewPin,
} from '../floorplanApi'
import type { UserFloorplanBound } from '../boundCommands'
import type { AuthRequestFn } from './useFloorplanPackLoaders'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export interface UseFloorplanReviewActionsParams {
  authRequest: AuthRequestFn
  atlas: AtlasContextValue
  project: AtlasProject | undefined
  areaProjectId: string
  blocks: AtlasBlock[]
  selectedBlock: AtlasBlock | undefined
  selectedBlockId: string
  canWrite: boolean
  activeIsTop: boolean
  workspace: FloorplanWorkspaceData | null
  setWorkspace: Dispatch<SetStateAction<FloorplanWorkspaceData | null>>
  detail: FloorplanVersionDetail | null
  selectedFpId: string
  setSelectedFpId: Dispatch<SetStateAction<string>>
  setSelectedUploadId: Dispatch<SetStateAction<string>>
  initialUrlStepRef: MutableRefObject<DesignStep | null>
  activeStep: DesignStep | null
  catalogLoading: boolean
  workspacePending: boolean
  detailPending: boolean
  workspaceLoading: boolean
  cellPackLoading: boolean
  cellPackStreaming: boolean
  ctsPackLoading: boolean
  viewTransitionLabel: string
  viewTransitionBusy: boolean
  setError: Dispatch<SetStateAction<string>>
  setNotice: Dispatch<SetStateAction<string>>
  setPublishOpen: Dispatch<SetStateAction<boolean>>
  setTool: Dispatch<SetStateAction<CanvasTool>>
  overrides: Map<string, MacroOverride>
  setOverrides: Dispatch<SetStateAction<Map<string, MacroOverride>>>
  overallVerdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  summaryNote: string
  checklistVerdicts: ChecklistVerdict[]
  reviewPins: ReviewPin[]
  setReviewPins: Dispatch<SetStateAction<ReviewPin[]>>
  datapaths: DatapathFlow[]
  ahbSramList: AhbSramEntry[]
  userBounds: UserFloorplanBound[]
  userBlockages: EditableBlockage[]
  checklistViews: Record<string, ChecklistViewConfig[]>
  setChecklistViews: Dispatch<SetStateAction<Record<string, ChecklistViewConfig[]>>>
  customViews: ChecklistViewConfig[]
  setCustomViews: Dispatch<SetStateAction<ChecklistViewConfig[]>>
  buildFlushedViews: () => {
    checklistViews: Record<string, ChecklistViewConfig[]>
    customViews: ChecklistViewConfig[]
  }
  flushActiveViewToState: () => void
  isCurrentTabWindow: () => boolean
  loadWorkspace: (signal?: AbortSignal) => Promise<void>
  loadDetail: (fpId: string, signal?: AbortSignal, opts?: { forceReviewReset?: boolean }) => Promise<void>
}

export function useFloorplanReviewActions({
  authRequest,
  atlas,
  project,
  areaProjectId,
  blocks,
  selectedBlock,
  selectedBlockId,
  canWrite,
  activeIsTop,
  workspace,
  setWorkspace,
  detail,
  selectedFpId,
  setSelectedFpId,
  setSelectedUploadId,
  initialUrlStepRef,
  activeStep,
  catalogLoading,
  workspacePending,
  detailPending,
  workspaceLoading,
  cellPackLoading,
  cellPackStreaming,
  ctsPackLoading,
  viewTransitionLabel,
  viewTransitionBusy,
  setError,
  setNotice,
  setPublishOpen,
  setTool,
  overrides,
  setOverrides,
  overallVerdict,
  summaryNote,
  checklistVerdicts,
  reviewPins,
  setReviewPins,
  datapaths,
  ahbSramList,
  userBounds,
  userBlockages,
  checklistViews,
  setChecklistViews,
  customViews,
  setCustomViews,
  buildFlushedViews,
  flushActiveViewToState,
  isCurrentTabWindow,
  loadWorkspace,
  loadDetail,
}: UseFloorplanReviewActionsParams) {
  const { t } = useTranslation()
  const [savingReview, setSavingReview] = useState(false)
  const [primaryVtTargetDraft, setPrimaryVtTargetDraft] = useState<number | null>(null)
  const [blockTargetOverrides, setBlockTargetOverrides] = useState<Record<string, number | null>>({})

  const primaryProjectKey = workspace?.project_id || areaProjectId || project?.id || 'none'
  const primaryTargetOverrideKey = selectedBlockId ? `${primaryProjectKey}::${selectedBlockId}` : ''
  useEffect(() => {
    setPrimaryVtTargetDraft(null)
  }, [primaryProjectKey, selectedBlockId])

  const primaryTargetLvtPct: number | null =
    primaryTargetOverrideKey && Object.prototype.hasOwnProperty.call(blockTargetOverrides, primaryTargetOverrideKey)
      ? (blockTargetOverrides[primaryTargetOverrideKey] ?? null)
      : (workspace?.block_settings?.[selectedBlockId]?.target_lvt_pct ?? null)

  const handleSaveBlockTargetLvt = useCallback(async (targetProjId: string, targetBlkId: string, nextVal: number | null) => {
    if (!targetProjId || !targetBlkId) return
    const saved = await floorplanRequest<{ block_id: string; target_lvt_pct: number | null }>(
      authRequest,
      `/projects/${encodeURIComponent(targetProjId)}/block-settings`,
      { block_id: targetBlkId, target_lvt_pct: nextVal },
    )
    const normalized = saved?.target_lvt_pct ?? null
    const key = `${targetProjId}::${targetBlkId}`
    setBlockTargetOverrides(prev => ({ ...prev, [key]: normalized }))
    setWorkspace(prev => (
      prev && prev.project_id === targetProjId
        ? { ...prev, block_settings: { ...(prev.block_settings || {}), [targetBlkId]: { target_lvt_pct: normalized } } }
        : prev
    ))
  }, [authRequest, setWorkspace])

  const handleSavePrimaryTargetLvt = useCallback(async (nextVal: number | null) => {
    if (!selectedBlockId || !canWrite) return
    await handleSaveBlockTargetLvt(primaryProjectKey, selectedBlockId, nextVal)
    setPrimaryVtTargetDraft(null)
  }, [canWrite, handleSaveBlockTargetLvt, primaryProjectKey, selectedBlockId])

  const syncUrlStep = useCallback((nextStep: DesignStep | null) => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    url.searchParams.delete('step')
    if (nextStep) url.searchParams.set('eco', nextStep)
    else url.searchParams.delete('eco')
    window.history.replaceState(null, '', url.pathname + url.search)
  }, [])

  const selectSnapshot = useCallback((nextId: string, nextStep: DesignStep | null, nativeVerId?: string | null) => {
    setSelectedFpId(nextId)
    setSelectedUploadId('')
    initialUrlStepRef.current = nextStep
    syncUrlStep(nextStep)
    if (nativeVerId && project && selectedBlock && atlas.scope.versionId !== nativeVerId) {
      void atlas.selectScope({ projectId: project.id, blockId: selectedBlock.id, versionId: nativeVerId })
    }
  }, [atlas, initialUrlStepRef, project, selectedBlock, setSelectedFpId, setSelectedUploadId, syncUrlStep])

  useEffect(() => {
    if (activeStep) syncUrlStep(activeStep)
  }, [activeStep, syncUrlStep])

  const handleSaveReview = useCallback(async () => {
    if (!selectedFpId) return
    setSavingReview(true)
    setError('')
    setNotice('')
    try {
      const flushed = buildFlushedViews()
      if (flushed.checklistViews !== checklistViews) setChecklistViews(flushed.checklistViews)
      if (flushed.customViews !== customViews) setCustomViews(flushed.customViews)
      await floorplanRequest(authRequest, `/versions/${encodeURIComponent(selectedFpId)}/review`, {
        overall_verdict: overallVerdict,
        summary_note: summaryNote,
        checklist: checklistVerdicts,
        review_pins: reviewPins,
        datapaths,
        ahb_sram_list: ahbSramList,
        user_bounds: userBounds,
        user_blockages: userBlockages,
        checklist_views: flushed.checklistViews,
        custom_views: flushed.customViews,
      })
      setNotice(i18n.t('Floorplan 리뷰 내용을 저장했습니다.'))
      await loadWorkspace()
    } finally {
      setSavingReview(false)
    }
  }, [
    ahbSramList,
    authRequest,
    buildFlushedViews,
    checklistVerdicts,
    checklistViews,
    customViews,
    datapaths,
    loadWorkspace,
    overallVerdict,
    reviewPins,
    selectedFpId,
    setChecklistViews,
    setCustomViews,
    setError,
    setNotice,
    summaryNote,
    userBlockages,
    userBounds,
  ])

  const handleSaveChecklistTemplate = useCallback(async (items: ChecklistTemplateItem[]) => {
    if (!workspace) return
    const body = activeIsTop
      ? { top_items: items, subblock_items: workspace.checklist_template.subblock_items }
      : { top_items: workspace.checklist_template.top_items, subblock_items: items }
    const saved = await floorplanRequest<FloorplanWorkspaceData['checklist_template']>(
      authRequest,
      `/projects/${encodeURIComponent(workspace.project_id)}/checklist-template`,
      body,
    )
    setWorkspace(prev => (prev ? { ...prev, checklist_template: saved } : prev))
  }, [activeIsTop, authRequest, setWorkspace, workspace])

  const handleSaveProposal = useCallback(async (title: string, note: string) => {
    if (!selectedFpId || !overrides.size) return
    await floorplanRequest(authRequest, `/versions/${encodeURIComponent(selectedFpId)}/proposals`, {
      title,
      note,
      overrides: [...overrides.values()],
    })
    setOverrides(new Map())
    setNotice(i18n.t('Designer 배치 제안안 \'{{title}}\'을 저장했습니다.', { title }))
    await loadDetail(selectedFpId)
  }, [authRequest, loadDetail, overrides, selectedFpId, setNotice, setOverrides])

  const handleAddPinAt = useCallback((xUm: number, yUm: number) => {
    if (isCurrentTabWindow()) return
    const nextNum = reviewPins.length + 1
    setReviewPins(prev => [
      ...prev,
      {
        id: `pin-${Date.now()}`,
        number: nextNum,
        x: xUm,
        y: yUm,
        severity: 'ACTION',
        title: i18n.t('리뷰 코멘트 #{{nextNum}}', { nextNum }),
        comment: '',
        resolved: false,
      },
    ])
    setTool('inspect')
  }, [isCurrentTabWindow, reviewPins.length, setReviewPins, setTool])

  const openPublishDialog = useCallback(() => {
    flushActiveViewToState()
    setPublishOpen(true)
  }, [flushActiveViewToState, setPublishOpen])

  const handleSetProjectTopBlock = useCallback(async (nextTopBlockId: string | null) => {
    if (!project) return
    setError('')
    setNotice('')
    try {
      await authRequest(`/api/atlas/projects/${encodeURIComponent(project.id)}/top-block`, {
        top_block_id: nextTopBlockId,
      })
      await atlas.reload()
      if (nextTopBlockId) {
        const blkName = blocks.find(b => b.id === nextTopBlockId)?.name || nextTopBlockId
        setNotice(i18n.t('‘{{blkName}}’ 블록을 이 프로젝트의 TOP으로 지정했습니다.', { blkName }))
      } else {
        setNotice(i18n.t('별도 TOP 블록 지정을 해제했습니다. (기본: 프로젝트 이름과 같은 블록)'))
      }
    } catch (cause) {
      setError(extractErrorMessage(cause, String(cause)))
      throw cause
    }
  }, [atlas, authRequest, blocks, project, setError, setNotice])

  const cellBusy = cellPackLoading || cellPackStreaming
  const ctsBusy = ctsPackLoading
  const isDbLoading = catalogLoading || workspacePending || detailPending || savingReview || cellPackLoading || ctsBusy || viewTransitionBusy
  const isStageBlockingLoading = Boolean(detail && detail.scene) && (detailPending || (workspaceLoading && !selectedFpId))
  const isStageBackgroundLoading = Boolean(detail && detail.scene) && !isStageBlockingLoading && (savingReview || cellBusy || ctsBusy || viewTransitionBusy)
  const dbLoadingLabel = catalogLoading
    ? t('카탈로그 불러오는 중…')
    : detailPending
      ? t('Floorplan DB 불러오는 중…')
      : workspacePending
        ? t('Floorplan 목록 불러오는 중…')
        : savingReview
          ? t('리뷰 저장 중…')
          : cellBusy && ctsBusy
            ? t('DB 로딩 중 (Std-Cell · CTS)…')
            : cellBusy
              ? t('Std-Cell DB 불러오는 중…')
              : ctsBusy
                ? t('CTS DB 불러오는 중…')
                : viewTransitionLabel

  useLayoutEffect(() => {
    if (!isDbLoading) return
    document.documentElement.classList.add('fp-db-loading')
    return () => {
      document.documentElement.classList.remove('fp-db-loading')
    }
  }, [isDbLoading])

  return {
    primaryVtTargetDraft,
    setPrimaryVtTargetDraft,
    blockTargetOverrides,
    primaryTargetLvtPct,
    handleSaveBlockTargetLvt,
    handleSavePrimaryTargetLvt,
    selectSnapshot,
    handleSaveReview,
    handleSaveChecklistTemplate,
    handleSaveProposal,
    handleAddPinAt,
    openPublishDialog,
    handleSetProjectTopBlock,
    ctsBusy,
    isDbLoading,
    isStageBlockingLoading,
    isStageBackgroundLoading,
    dbLoadingLabel,
  }
}
