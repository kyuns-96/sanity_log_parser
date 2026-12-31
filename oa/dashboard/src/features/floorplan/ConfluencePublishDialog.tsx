import { useEffect, useMemo, useRef, useState } from 'react'
import { Camera, Check, CheckCircle2, Copy, Download, ExternalLink, Eye, FileText, KeyRound, LayoutGrid, Plus, RefreshCw, Rows3, Send, SlidersHorizontal, X } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { extractErrorMessage } from '@/lib/apiErrors'
import { copyTextToClipboard } from '@/lib/clipboard'
import { downloadText } from '@/lib/download'
import { Toast } from '@/components/ui/toast'
import {
  AHB_CHECKLIST_ITEM_ID,
  CMU_CHECKLIST_ITEM_ID,
  type AhbSramEntry,
  type CapturedCanvasSnapshot,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type ConfluenceInstanceSummary,
  type ConfluencePreviewData,
  type ConfluencePublishOptions,
  type ConfluenceTargetConfig,
  type ConfluenceUserBoundSummary,
  type DatapathFlow,
  type EditableBlockage,
  type FloorplanVersionDetail,
  type PlacementProposal,
  type ReviewPin,
  type SiblingStepSummary,
} from './floorplanApi'
import type { UserFloorplanBound } from './boundCommands'
import type { CtsClockSummary } from './ctsPack'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

interface ConfluencePublishDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectName: string
  blockName: string
  blockId: string
  fpVer: string
  isTop: boolean
  projectConfluence: ConfluenceTargetConfig
  blockConfluence?: ConfluenceTargetConfig
  patStatus: { registered: boolean; revision: number }
  proposals: PlacementProposal[]
  extraAttachments: FloorplanVersionDetail['attachments']
  publishes: FloorplanVersionDetail['publishes']
  hasBist: boolean
  hasDatapaths: boolean
  hasMetrics: boolean
  overallVerdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  onOverallVerdictChange: (v: 'PENDING' | 'PASS' | 'WARN' | 'ACTION') => void
  summaryNote: string
  onSummaryNoteChange: (note: string) => void
  checklistTemplate: ChecklistTemplateItem[]
  checklistVerdicts: ChecklistVerdict[]
  onChecklistVerdictsChange: (items: ChecklistVerdict[]) => void
  reviewPins: ReviewPin[]
  datapaths: DatapathFlow[]
  ahbSramList?: AhbSramEntry[]
  userBounds?: UserFloorplanBound[]
  userBlockages: EditableBlockage[]
  userBoundsSummary?: ConfluenceUserBoundSummary[]
  checklistViews: Record<string, ChecklistViewConfig[]>
  customViews: ChecklistViewConfig[]
  onAddCustomView: (caption?: string) => ChecklistViewConfig | null
  onRemoveCustomView: (viewId: string) => void
  onUpdateCustomViewCaption: (viewId: string, caption: string) => void
  onCaptureAllChecklistViews: (
    includedItemIds: Set<string>,
    onProgress?: (done: number, total: number, label: string) => void,
    customViewsOverride?: ChecklistViewConfig[],
    isCancelled?: () => boolean,
  ) => Promise<CapturedCanvasSnapshot[]>
  activeInstancesSummary: ConfluenceInstanceSummary[]
  ctsClocksSummary?: CtsClockSummary[]
  siblingSteps?: SiblingStepSummary[]
  canWrite: boolean
  onSaveTargetConfig: (scope: 'project' | 'block', spaceKey: string, urlOrId: string) => Promise<void>
  onSavePat: (token: string | null) => Promise<void>
  onPreview: (opts: ConfluencePublishOptions) => Promise<ConfluencePreviewData>
  onPublish: (opts: ConfluencePublishOptions) => Promise<void>
}

function fmtKb(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`
}

export function ConfluencePublishDialog({
  open,
  onOpenChange,
  projectName,
  blockName,
  fpVer,
  isTop,
  projectConfluence,
  blockConfluence,
  patStatus,
  proposals,
  extraAttachments,
  publishes,
  hasBist,
  hasDatapaths,
  hasMetrics,
  overallVerdict,
  onOverallVerdictChange,
  summaryNote,
  onSummaryNoteChange,
  checklistTemplate,
  checklistVerdicts,
  onChecklistVerdictsChange,
  reviewPins,
  datapaths,
  ahbSramList = [],
  userBounds = [],
  userBlockages,
  userBoundsSummary = [],
  checklistViews,
  customViews,
  onAddCustomView,
  onRemoveCustomView,
  onUpdateCustomViewCaption,
  onCaptureAllChecklistViews,
  activeInstancesSummary,
  ctsClocksSummary = [],
  siblingSteps = [],
  canWrite,
  onSaveTargetConfig,
  onSavePat,
  onPreview,
  onPublish,
}: ConfluencePublishDialogProps) {
  const { t } = useTranslation()
  const [dialogTab, setDialogTab] = useState<'compose' | 'preview'>('compose')
  const [cfgScope, setCfgScope] = useState<'project' | 'block'>(blockConfluence?.parent_page_id ? 'block' : 'project')
  const activeCfg = cfgScope === 'block' ? (blockConfluence || { space_key: '', parent_page_id: '', raw_url: '' }) : projectConfluence
  const [spaceKey, setSpaceKey] = useState(activeCfg.space_key || '')
  const [parentUrl, setParentUrl] = useState(activeCfg.raw_url || activeCfg.parent_page_id || '')
  const [patInput, setPatInput] = useState('')

  const [autoCaptures, setAutoCaptures] = useState<CapturedCanvasSnapshot[]>([])
  const [capturing, setCapturing] = useState(false)
  const [captureProgress, setCaptureProgress] = useState('')
  const captureRunIdRef = useRef(0)
  const [screenshotLayout, setScreenshotLayout] = useState<'grid' | 'stack'>('grid')
  const [includeOverview, setIncludeOverview] = useState(false)
  const [includeBist, setIncludeBist] = useState(false)
  const [includeDatapath, setIncludeDatapath] = useState(false)
  const [includeMetrics, setIncludeMetrics] = useState(false)
  const [includeInstances, setIncludeInstances] = useState(false)
  const [includeCtsSummary, setIncludeCtsSummary] = useState(false)
  const [includeStepProgression, setIncludeStepProgression] = useState(false)
  const [includePins, setIncludePins] = useState(false)
  const [selectedExtraIds, setSelectedExtraIds] = useState<string[]>([])
  const [proposalId, setProposalId] = useState<string>('')
  const [titleSuffix, setTitleSuffix] = useState('')
  const [preview, setPreview] = useState<ConfluencePreviewData | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [copiedXhtml, setCopiedXhtml] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const activeChecklistItems = useMemo(() => checklistTemplate.filter(i => i.active), [checklistTemplate])
  const verdictMap = useMemo(() => new Map(checklistVerdicts.map(v => [v.item_id, v])), [checklistVerdicts])

  const mergedChecklist = useMemo<ChecklistVerdict[]>(() => (
    activeChecklistItems.map(item => {
      const cur = verdictMap.get(item.id)
      return {
        item_id: item.id,
        title: item.title,
        description: item.description,
        verdict: cur?.verdict || 'PENDING',
        comment: cur?.comment || '',
        include_in_export: cur?.include_in_export !== false,
      }
    })
  ), [activeChecklistItems, verdictMap])

  const checklistStats = useMemo(() => {
    const included = mergedChecklist.filter(r => r.include_in_export !== false)
    const filled = included.filter(r => r.verdict !== 'PENDING' || r.comment.trim().length > 0).length
    const pending = included.filter(r => r.verdict === 'PENDING').length
    const totalViews = included.reduce((sum, r) => sum + Math.max(1, checklistViews[r.item_id]?.length || 1), 0)
    return { total: included.length, filled, pending, totalViews }
  }, [mergedChecklist, checklistViews])

  useEffect(() => {
    setSpaceKey(activeCfg.space_key || '')
    setParentUrl(activeCfg.raw_url || activeCfg.parent_page_id || '')
  }, [cfgScope, activeCfg.space_key, activeCfg.raw_url, activeCfg.parent_page_id])

  async function runBatchCapture(
    cancelledCheck?: () => boolean,
    customViewsOverride?: ChecklistViewConfig[],
    includedIdsOverride?: Set<string>,
  ) {
    const runId = ++captureRunIdRef.current
    const isStale = () => Boolean(cancelledCheck?.()) || captureRunIdRef.current !== runId
    const includedIds = includedIdsOverride ?? new Set(mergedChecklist.filter(r => r.include_in_export !== false).map(r => r.item_id))
    setCapturing(true)
    setError('')
    setCaptureProgress(t('백그라운드에서 Floorplan 스크린샷 생성 준비 중…'))
    try {
      const snaps = await onCaptureAllChecklistViews(includedIds, (done, total, label) => {
        if (!isStale()) {
          setCaptureProgress(t('백그라운드에서 Floorplan 스크린샷 생성 중 ({{done}}/{{total}}) — {{label}}', { done: Math.min(done + 1, total), total, label }))
        }
      }, customViewsOverride, isStale)
      if (!isStale()) {
        setAutoCaptures(snaps)
        if (includedIds.size > 0 && snaps.length === 0) {
          setError(t('도면 스크린샷 자동 캡처에 실패했습니다. ‘다시 캡처’를 눌러 재시도해 주세요.'))
        }
      }
    } catch (err) {
      if (!isStale()) {
        setAutoCaptures([])
        setError(err instanceof Error ? t('스크린샷 캡처 실패: {{message}}', { message: err.message }) : t('도면 스크린샷 캡처에 실패했습니다.'))
      }
    } finally {
      if (!isStale()) {
        setCapturing(false)
        setCaptureProgress('')
      }
    }
  }

  // Auto-capture every user-added Floorplan view + included checklist view when dialog opens
  useEffect(() => {
    if (!open) {
      captureRunIdRef.current += 1
      return
    }
    setDialogTab('compose')
    setError('')
    setNotice('')
    setScreenshotLayout('grid')
    setIncludeOverview(false)
    setIncludeBist(false)
    setIncludeDatapath(false)
    setIncludeMetrics(false)
    setIncludeInstances(false)
    setIncludeCtsSummary(false)
    setIncludeStepProgression(false)
    setIncludePins(false)
    let cancelled = false
    void runBatchCapture(() => cancelled)
    return () => {
      cancelled = true
      captureRunIdRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- auto-capture Floorplan views each time dialog opens
  }, [open])

  function updateChecklistRow(item: ChecklistTemplateItem, patch: Partial<ChecklistVerdict>) {
    const cur = verdictMap.get(item.id) || {
      item_id: item.id,
      title: item.title,
      description: item.description,
      verdict: 'PENDING' as const,
      comment: '',
      include_in_export: true,
    }
    const updated = { ...cur, title: item.title, description: item.description, ...patch }
    const rest = checklistVerdicts.filter(v => v.item_id !== item.id)
    onChecklistVerdictsChange([...rest, updated])
  }

  const buildPayload = useMemo((): ConfluencePublishOptions => {
    const includedIds = new Set(mergedChecklist.filter(r => r.include_in_export !== false).map(r => r.item_id))
    const snaps: ConfluencePublishOptions['captured_snapshots'] = []
    for (const cs of autoCaptures) {
      if (cs.checklist_item_id && !includedIds.has(cs.checklist_item_id)) continue
      snaps.push({
        filename: cs.filename,
        caption: cs.caption,
        mime_type: cs.mime_type,
        content_base64: cs.content_base64,
        checklist_item_id: cs.checklist_item_id ?? null,
      })
    }
    return {
      include_overview: includeOverview,
      include_bist: includeBist,
      include_datapath: includeDatapath,
      include_metrics: includeMetrics,
      include_memory_groups: false,
      include_instances: includeInstances,
      include_cts_summary: includeCtsSummary,
      include_step_progression: includeStepProgression,
      include_pins: includePins,
      screenshot_layout: screenshotLayout,
      proposal_id: proposalId || null,
      extra_artifact_ids: selectedExtraIds,
      title_suffix: titleSuffix,
      captured_snapshots: snaps,
      live_review: {
        overall_verdict: overallVerdict,
        summary_note: summaryNote,
        checklist: mergedChecklist,
        review_pins: reviewPins,
        datapaths,
        ahb_sram_list: ahbSramList,
        user_bounds: userBounds,
        user_blockages: userBlockages,
        checklist_views: checklistViews,
        custom_views: customViews,
      },
      active_instances_summary: activeInstancesSummary,
      cts_clocks_summary: includeCtsSummary ? ctsClocksSummary : [],
      user_bounds_summary: userBoundsSummary,
    }
  }, [
    autoCaptures,
    mergedChecklist,
    includeOverview,
    includeBist,
    includeDatapath,
    includeMetrics,
    includeInstances,
    includeCtsSummary,
    includeStepProgression,
    includePins,
    screenshotLayout,
    proposalId,
    selectedExtraIds,
    titleSuffix,
    overallVerdict,
    summaryNote,
    reviewPins,
    datapaths,
    ahbSramList,
    userBounds,
    userBlockages,
    userBoundsSummary,
    checklistViews,
    customViews,
    activeInstancesSummary,
    ctsClocksSummary,
  ])

  useEffect(() => {
    if (!open || capturing) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      setPreviewLoading(true)
      setError('')
      void onPreview(buildPayload)
        .then(data => { if (!cancelled) setPreview(data) })
        .catch(err => { if (!cancelled) setError(extractErrorMessage(err, i18n.t('미리보기 생성 실패'))) })
        .finally(() => { if (!cancelled) setPreviewLoading(false) })
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- regenerate preview whenever export options or review content change
  }, [open, capturing, buildPayload])

  function downloadStandaloneHtml() {
    if (!preview) return
    downloadText(
      preview.standalone_html,
      `${projectName}_${blockName}_${fpVer}_review.html`,
      'text/html;charset=utf-8',
    )
  }

  async function copyStorageXhtml() {
    if (!preview) return
    if (await copyTextToClipboard(preview.storage_xhtml)) {
      setCopiedXhtml(true)
      window.setTimeout(() => setCopiedXhtml(false), 1800)
    } else {
      setError(t('클립보드 복사에 실패했습니다. 단독 HTML 다운로드를 이용하세요.'))
    }
  }

  const targetReady = Boolean(preview?.space_key && preview?.parent_page_id && patStatus.registered)

  return (
    <Dialog open={open} onOpenChange={v => { if (!busy) onOpenChange(v) }}>
      <DialogContent className="fp-confluence-dialog">
        <DialogHeader>
          <DialogTitle>{t('Confluence 리뷰 페이지 작성 · 내보내기')}</DialogTitle>
          <DialogDescription>
            <Trans t={t} i18nKey="추가한 Floorplan 뷰와 체크리스트 Cell 뷰어 스크린샷이 한눈에 보이도록 구성해 Create-Only(<code>POST</code>) 하위 페이지 또는 단독 HTML로 내보냅니다." components={{ code: <code /> }} />
          </DialogDescription>
        </DialogHeader>

        <div className="fp-conf-tabs" role="tablist" aria-label={t('내보내기 보기 전환')}>
          <button
            type="button"
            role="tab"
            aria-selected={dialogTab === 'compose'}
            className={dialogTab === 'compose' ? 'is-active' : undefined}
            onClick={() => setDialogTab('compose')}
          >
            <SlidersHorizontal size={13} />{t('작성 확인 · 설정')}
            <span className="fp-mod-count">{checklistStats.filled}/{checklistStats.total}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={dialogTab === 'preview'}
            className={dialogTab === 'preview' ? 'is-active' : undefined}
            onClick={() => setDialogTab('preview')}
          >
            <Eye size={13} />{t('Confluence 페이지 미리보기')}
            {preview && <span className="fp-mod-count">{t('첨부 {{count}}장 · {{totalAttachmentBytes}}', { count: preview.attachment_count, totalAttachmentBytes: fmtKb(preview.total_attachment_bytes) })}</span>}
          </button>
        </div>

        {error && <p className="fp-error-banner" role="alert">{error}</p>}
        {capturing && captureProgress && <p className="fp-notice-banner" role="status">{captureProgress}</p>}
        <Toast message={capturing ? '' : notice} onDismiss={() => setNotice('')} />

        {dialogTab === 'compose' ? (
          <div className="fp-conf-grid">
            {/* 1. User-Added Floorplan View Screenshots (Front & Center) */}
            <section className="fp-card">
              <div className="fp-card-head">
                <h4><Camera size={14} /> {t('1. 내가 추가한 Floorplan 뷰 스크린샷 ({{count}}장)', { count: customViews.length })}</h4>
                <div className="fp-row-btns">
                  <div className="fp-scope-switch" role="group" aria-label={t('스크린샷 배치 레이아웃')}>
                    <button
                      type="button"
                      className={screenshotLayout === 'grid' ? 'is-on' : ''}
                      title={t('2열 그리드로 여러 Floorplan 스크린샷을 한눈에 비교합니다')}
                      onClick={() => setScreenshotLayout('grid')}
                    >
                      <LayoutGrid size={11} />{t('한눈에 보기 (2열)')}
                    </button>
                    <button
                      type="button"
                      className={screenshotLayout === 'stack' ? 'is-on' : ''}
                      title={t('1열 전체 폭으로 크게 표시합니다')}
                      onClick={() => setScreenshotLayout('stack')}
                    >
                      <Rows3 size={11} />{t('크게 보기 (1열)')}
                    </button>
                  </div>
                  {canWrite && customViews.length < 16 && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={capturing}
                      onClick={() => {
                        const added = onAddCustomView()
                        if (added) void runBatchCapture(undefined, [...customViews, added])
                      }}
                    >
                      <Plus size={12} />{t('현재 도면 화면 추가')}
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={capturing}
                    onClick={() => void runBatchCapture()}
                  >
                    <RefreshCw size={12} /><StableLabel reserve={t('다시 캡처')}>{capturing ? t('캡처 중…') : t('다시 캡처')}</StableLabel>
                  </Button>
                </div>
              </div>

              {customViews.length === 0 ? (
                <small className="fp-muted-note">
                  {t('별도로 추가한 Floorplan 뷰가 없습니다. ‘현재 도면 화면 추가’를 누르면 현재 열린 도면(Instance 색칠·확대·AHB 외곽선 포함)이 Confluence 최상단에 스크린샷으로 첨부됩니다.')}
                </small>
              ) : (() => {
                const customSnaps = autoCaptures.filter(s => !s.checklist_item_id)
                return (
                  <div className="fp-custom-shot-grid">
                    {customViews.map((cv, cIdx) => {
                      const snap = customSnaps[cIdx]
                      return (
                        <div key={cv.id} className="fp-custom-shot-card">
                          <div className="fp-custom-shot-img">
                            {snap ? (
                              <img src={snap.data_url} alt={cv.caption} title={`${dataText(cv.caption)} (${fmtKb(snap.byte_length)})`} />
                            ) : (
                              <span className="fp-muted-note"><StableLabel reserve={t('캡처 중…')}>{capturing ? t('캡처 중…') : t('대기 중')}</StableLabel></span>
                            )}
                          </div>
                          <div className="fp-custom-shot-foot">
                            <input
                              type="text"
                              disabled={!canWrite}
                              aria-label={t('추가 뷰 {{cIdx}} 제목', { cIdx: cIdx + 1 })}
                              value={cv.caption}
                              onChange={e => {
                                const nextCap = e.target.value
                                onUpdateCustomViewCaption(cv.id, nextCap)
                                setAutoCaptures(prev => {
                                  let seen = -1
                                  return prev.map(s => {
                                    if (!s.checklist_item_id) {
                                      seen += 1
                                      if (seen === cIdx) return { ...s, caption: nextCap }
                                    }
                                    return s
                                  })
                                })
                              }}
                            />
                            {canWrite && (
                              <button
                                type="button"
                                className="fp-icon-btn"
                                aria-label={t('추가 뷰 {{cIdx}} 삭제', { cIdx: cIdx + 1 })}
                                onClick={() => {
                                  const nextList = customViews.filter(x => x.id !== cv.id)
                                  onRemoveCustomView(cv.id)
                                  void runBatchCapture(undefined, nextList)
                                }}
                              >
                                <X size={13} />
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )
              })()}
            </section>

            {/* 2. Checklist Floorplan Screenshots & Comments */}
            <section className="fp-card">
              <div className="fp-card-head">
                <h4><FileText size={14} /> {t('2. 체크리스트별 Floorplan 스크린샷 · 판정')}</h4>
                <div className="fp-row-btns">
                  <span className="fp-pill is-ok">
                    {t('총 {{count}}장 자동 생성', { count: autoCaptures.length || (customViews.length + checklistStats.totalViews) })}
                  </span>
                  <span className={`fp-pill ${checklistStats.pending === 0 ? 'is-ok' : 'is-warn'}`}>
                    {checklistStats.pending === 0 ? (
                      <><CheckCircle2 size={12} />{t('전체 판정 완료')}</>
                    ) : (
                      <>{t('작성 {{filled}}/{{total}}', { filled: checklistStats.filled, total: checklistStats.total })}</>
                    )}
                  </span>
                </div>
              </div>

              <div className="fp-conf-verdict-row">
                <span className="fp-sb-label">{t('종합 판정')}</span>
                <div className="fp-verdict-pills is-inline">
                  {(['PENDING', 'PASS', 'WARN', 'ACTION'] as const).map(v => (
                    <button
                      key={v}
                      type="button"
                      disabled={!canWrite}
                      className={`fp-verdict-btn is-${v.toLowerCase()}${overallVerdict === v ? ' is-active' : ''}`}
                      onClick={() => onOverallVerdictChange(v)}
                    >
                      {v === 'PENDING' ? t('미검토') : v}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                rows={2}
                disabled={!canWrite}
                placeholder={t('Confluence 상단 요약 박스에 들어갈 종합 검토 의견을 작성하세요 (선택)')}
                value={summaryNote}
                onChange={e => onSummaryNoteChange(e.target.value)}
              />

              <div className="fp-conf-checklist">
                {activeChecklistItems.map((item, idx) => {
                  const cur = verdictMap.get(item.id)
                  const v = cur?.verdict || 'PENDING'
                  const included = cur?.include_in_export !== false
                  const itemSnaps = autoCaptures.filter(s => s.checklist_item_id === item.id)
                  const viewCnt = Math.max(1, checklistViews[item.id]?.length || 1)
                  return (
                    <div key={item.id} className={`fp-conf-chk-row${!included ? ' is-excluded' : ''}`}>
                      <div className="fp-conf-chk-head">
                        <label className="fp-tpl-check">
                          <input
                            type="checkbox"
                            disabled={!canWrite || capturing}
                            checked={included}
                            onChange={e => {
                              const nextChecked = e.target.checked
                              updateChecklistRow(item, { include_in_export: nextChecked })
                              if (nextChecked && !autoCaptures.some(s => s.checklist_item_id === item.id)) {
                                const nextIncluded = new Set(mergedChecklist.filter(r => r.include_in_export !== false).map(r => r.item_id))
                                nextIncluded.add(item.id)
                                void runBatchCapture(undefined, undefined, nextIncluded)
                              }
                            }}
                          />
                          <strong>{idx + 1}. {dataText(item.title)}</strong>
                        </label>
                        <div className="fp-row-btns">
                          <small className="fp-muted-note">{t('뷰 {{count}}장', { count: viewCnt })}</small>
                          <select
                            value={v}
                            disabled={!canWrite || !included}
                            onChange={e => updateChecklistRow(item, { verdict: e.target.value as ChecklistVerdict['verdict'] })}
                          >
                            <option value="PENDING">{t('미검토')}</option>
                            <option value="PASS">PASS</option>
                            <option value="WARN">WARN</option>
                            <option value="ACTION">ACTION</option>
                            <option value="N/A">N/A</option>
                          </select>
                        </div>
                      </div>
                      {included && (
                        <>
                          {item.id === CMU_CHECKLIST_ITEM_ID && userBounds.length > 0 && (
                            <small className="fp-muted-note">
                              CMU Command Bound: <strong>{t('{{count}}개', { count: userBounds.length })}</strong> {t('({{userBounds}}{{userBoundCount}}) — 요약 표 및 Tcl Command 자동 포함', { userBounds: userBounds.slice(0, 4).map(b => b.name).join(', '), userBoundCount: userBounds.length > 4 ? ` ${t('외 {{count}}개', { count: userBounds.length - 4 })}` : '' })}
                            </small>
                          )}
                          {item.id === AHB_CHECKLIST_ITEM_ID && (
                            <small className="fp-muted-note">
                              {t('AHB Access 필요 SRAM Memory List:')} <strong>{t('{{count}}개', { count: ahbSramList.length })}</strong>
                              {ahbSramList.length > 0 ? ` (${ahbSramList.slice(0, 4).map(x => x.inst_name).join(', ')}${ahbSramList.length > 4 ? ` ${t('외 {{count}}개', { count: ahbSramList.length - 4 })}` : ''})` : ` ${t('— 체크리스트 탭에서 Memory List를 등록하세요')}`}
                            </small>
                          )}
                          <input
                            type="text"
                            disabled={!canWrite}
                            placeholder={dataText(item.description) || t('확인 결과 및 근거 입력')}
                            value={cur?.comment || ''}
                            onChange={e => updateChecklistRow(item, { comment: e.target.value })}
                          />
                          {itemSnaps.length > 0 ? (
                            <div className="fp-chk-thumbs">
                              {itemSnaps.map(sn => (
                                <div key={sn.id} className="fp-chk-thumb is-wide">
                                  <img src={sn.data_url} alt={sn.caption} title={`${dataText(sn.caption)} (${fmtKb(sn.byte_length)})`} />
                                </div>
                              ))}
                            </div>
                          ) : (
                            <small className="fp-muted-note">
                              {capturing ? t('스크린샷 생성 중…') : t('스크린샷이 아직 생성되지 않았습니다. 상단 ‘다시 캡처’를 눌러 주세요.')}
                            </small>
                          )}
                        </>
                      )}
                    </div>
                  )
                })}
              </div>

              <div className="fp-dp-row">
                <input type="text" placeholder={t('페이지 제목 부가 메모 (선택)')} value={titleSuffix} onChange={e => setTitleSuffix(e.target.value)} />
              </div>
              {preview && <small className="fp-preview-title">{t('생성될 페이지 제목:')} <strong>{preview.title}</strong></small>}
            </section>

            {/* Optional Summary Tables (Collapsed & OFF by default — Floorplan screenshots first!) */}
            <details className="fp-card fp-conf-details">
              <summary className="fp-conf-summary">
                <span><SlidersHorizontal size={13} /> {t('부가 요약표 · 서버 스냅샷 추가 (선택 · 기본 미포함)')}</span>
                <span className="fp-pill">
                  {t('{{count}}개 선택', { count: [includeOverview, includeBist, includeDatapath, includeInstances, includeCtsSummary, includeStepProgression, includeMetrics, includePins].filter(Boolean).length })}
                </span>
              </summary>
              <div className="fp-conf-details-body">
                <div className="fp-tpl-toggle-list">
                  <label className="fp-tpl-check"><input type="checkbox" checked={includeOverview} onChange={e => setIncludeOverview(e.target.checked)} /><span>{t('서버 렌더링 기본 개요 스냅샷 추가')}</span></label>
                  {!isTop && hasBist && (
                    <label className="fp-tpl-check"><input type="checkbox" checked={includeBist} onChange={e => setIncludeBist(e.target.checked)} /><span>{t('Memory BIST Group 요약표')}</span></label>
                  )}
                  {hasDatapaths && (
                    <label className="fp-tpl-check"><input type="checkbox" checked={includeDatapath} onChange={e => setIncludeDatapath(e.target.checked)} /><span>{t('Data-path 경로선 스냅샷')}</span></label>
                  )}
                  {activeInstancesSummary.length > 0 && (
                    <label className="fp-tpl-check"><input type="checkbox" checked={includeInstances} onChange={e => setIncludeInstances(e.target.checked)} /><span>{t('표시 Instance 배치 요약표 ({{count}}개)', { count: activeInstancesSummary.length })}</span></label>
                  )}
                  {ctsClocksSummary.length > 0 && (
                    <label className="fp-tpl-check"><input type="checkbox" checked={includeCtsSummary} onChange={e => setIncludeCtsSummary(e.target.checked)} /><span>{t('CTS · Clock Tree QoR 요약표 ({{count}}개 클럭)', { count: ctsClocksSummary.length })}</span></label>
                  )}
                  {siblingSteps.length > 1 && (
                    <label className="fp-tpl-check">
                      <input type="checkbox" checked={includeStepProgression} onChange={e => setIncludeStepProgression(e.target.checked)} />
                      <span>
                        {t('물리 단계 · ECO 추이 요약표 ({{count}}개 단계 · {{ecoNum}}→{{ecoNum2}})', { count: siblingSteps.length, ecoNum: (siblingSteps[0].eco_num || siblingSteps[0].step).toUpperCase(), ecoNum2: (siblingSteps[siblingSteps.length - 1].eco_num || siblingSteps[siblingSteps.length - 1].step).toUpperCase() })}
                      </span>
                    </label>
                  )}
                  {hasMetrics && (
                    <label className="fp-tpl-check"><input type="checkbox" checked={includeMetrics} onChange={e => setIncludeMetrics(e.target.checked)} /><span>{t('Area · LVT · Drive 물리 지표 요약표')}</span></label>
                  )}
                  {reviewPins.length > 0 && (
                    <label className="fp-tpl-check"><input type="checkbox" checked={includePins} onChange={e => setIncludePins(e.target.checked)} /><span>{t('도면 핀 코멘트 표 ({{count}}건)', { count: reviewPins.length })}</span></label>
                  )}
                </div>

                {extraAttachments.length > 0 && (
                  <div className="fp-tpl-toggle-list">
                    {extraAttachments.map(att => (
                      <label key={att.id} className="fp-tpl-check">
                        <input
                          type="checkbox"
                          checked={selectedExtraIds.includes(att.id)}
                          onChange={e => setSelectedExtraIds(prev => e.target.checked ? [...prev, att.id] : prev.filter(x => x !== att.id))}
                        />
                        <span>{t('보조 뷰: {{title}} ({{byteLength}})', { title: dataText(att.title) || dataText(att.view_name), byteLength: fmtKb(att.byte_length) })}</span>
                      </label>
                    ))}
                  </div>
                )}

                {proposals.length > 0 && (
                  <div className="fp-dp-row">
                    <select value={proposalId} onChange={e => setProposalId(e.target.value)}>
                      <option value="">{t('Designer 제안안 미포함')}</option>
                      {proposals.map(p => <option key={p.id} value={p.id}>{t('제안안 포함: {{title}}', { title: p.title })}</option>)}
                    </select>
                  </div>
                )}
              </div>
            </details>

            {/* 3. Confluence Target & PAT (collapsible once configured) */}
            <details className="fp-card fp-conf-details" open={!targetReady}>
              <summary className="fp-conf-summary">
                <span><KeyRound size={13} /> {t('3. Confluence 대상 · 개인 PAT 설정')}</span>
                <span className={`fp-pill ${targetReady ? 'is-ok' : 'is-warn'}`}>
                  {targetReady ? t('Space {{spaceKey}} · Parent {{parentPageId}} · PAT 등록됨', { spaceKey: preview?.space_key, parentPageId: preview?.parent_page_id }) : t('대상 또는 PAT 설정 필요')}
                </span>
              </summary>
              <div className="fp-conf-details-body">
                <div className="fp-card-head">
                  <small className="fp-muted-note">{t('부모 페이지 설정 (Create-Only · 조회 API 무호출)')}</small>
                  <div className="fp-scope-switch">
                    <button type="button" className={cfgScope === 'project' ? 'is-on' : ''} onClick={() => setCfgScope('project')}>{t('Project 기본')}</button>
                    <button type="button" className={cfgScope === 'block' ? 'is-on' : ''} onClick={() => setCfgScope('block')}>{t('{{blockName}} 전용', { blockName })}</button>
                  </div>
                </div>
                <div className="fp-dp-row">
                  <input type="text" placeholder={t('Space Key (예: SOCFP)')} value={spaceKey} onChange={e => setSpaceKey(e.target.value)} style={{ maxWidth: 140 }} />
                  <input type="text" placeholder={t('부모 페이지 URL (?pageId=12345) 또는 숫자 Page ID')} value={parentUrl} onChange={e => setParentUrl(e.target.value)} />
                  {canWrite && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true); setError(''); setNotice('')
                        try {
                          await onSaveTargetConfig(cfgScope, spaceKey, parentUrl)
                          setNotice(t('Confluence 부모 페이지 설정을 저장했습니다.'))
                        } catch (err) {
                          setError(err instanceof Error ? err.message : t('설정 저장 실패'))
                        } finally {
                          setBusy(false)
                        }
                      }}
                    >
                      {t('저장')}
                    </Button>
                  )}
                </div>
                <div className="fp-dp-row">
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder={t('본인 Confluence Personal Access Token 입력')}
                    value={patInput}
                    onChange={e => setPatInput(e.target.value)}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || !patInput.trim()}
                    onClick={async () => {
                      setBusy(true); setError(''); setNotice('')
                      try {
                        await onSavePat(patInput.trim())
                        setPatInput('')
                        setNotice(t('개인 Confluence PAT를 암호화해 저장했습니다.'))
                      } catch (err) {
                        setError(err instanceof Error ? err.message : t('PAT 저장 실패'))
                      } finally {
                        setBusy(false)
                      }
                    }}
                  >
                    {patStatus.registered ? t('PAT 교체') : t('PAT 등록')}
                  </Button>
                  {patStatus.registered && (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void onSavePat(null)}>{t('해제')}</Button>
                  )}
                </div>
              </div>
            </details>

            {publishes.length > 0 && (
              <section className="fp-card">
                <h4>{t('최근 게시 이력 ({{publisheCount}})', { publisheCount: publishes.length })}</h4>
                <div className="fp-compact-list">
                  {publishes.slice(0, 4).map(pub => (
                    <div key={pub.id} className="fp-list-row">
                      <span><code>Rev.{pub.publish_rev}</code> {pub.title}</span>
                      {pub.page_url ? (
                        <a href={pub.page_url} target="_blank" rel="noopener noreferrer" className="fp-dl-link">{t('열기')} <ExternalLink size={12} /></a>
                      ) : <code>ID {pub.page_id}</code>}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        ) : (
          <div className="fp-conf-preview-pane">
            {previewLoading && !preview ? (
              <p className="fp-muted-note">{t('Confluence 페이지 미리보기를 생성하는 중…')}</p>
            ) : preview ? (
              <iframe
                title={t('Confluence 페이지 미리보기')}
                className="fp-conf-iframe"
                sandbox=""
                srcDoc={preview.standalone_html}
              />
            ) : (
              <p className="fp-muted-note">{t('미리보기를 불러오지 못했습니다.')}</p>
            )}
          </div>
        )}

        <div className="fp-dialog-footer">
          <Button variant="ghost" size="sm" disabled={capturing || !preview} onClick={() => void copyStorageXhtml()}>
            {copiedXhtml ? <><Check size={14} />{t('XHTML 복사됨')}</> : <><Copy size={14} />{t('Storage XHTML 복사')}</>}
          </Button>
          <Button variant="outline" disabled={capturing || !preview} onClick={downloadStandaloneHtml}>
            <Download size={14} />{t('단독 HTML 다운로드')}
          </Button>
          <Button
            disabled={busy || capturing || !canWrite || !targetReady}
            onClick={async () => {
              setBusy(true); setError(''); setNotice('')
              try {
                await onPublish(buildPayload)
                setNotice(t('리뷰 저장 및 Confluence 신규 하위 페이지 생성을 완료했습니다.'))
              } catch (err) {
                setError(err instanceof Error ? err.message : t('Confluence 게시에 실패했습니다.'))
              } finally {
                setBusy(false)
              }
            }}
          >
            <Send size={14} />{capturing ? t('스크린샷 생성 중…') : t('Confluence 신규 하위 페이지 생성 (Rev.{{publishRev}})', { publishRev: preview?.publish_rev ?? 1 })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
