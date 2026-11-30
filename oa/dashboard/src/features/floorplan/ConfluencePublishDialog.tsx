import { useEffect, useMemo, useState } from 'react'
import { Camera, Check, CheckCircle2, Copy, Download, ExternalLink, Eye, FileText, KeyRound, RefreshCw, Send, SlidersHorizontal, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AHB_CHECKLIST_ITEM_ID,
  MACRO_SCREENSHOT_CHECKLIST_ITEM_ID,
  type AhbSramEntry,
  type CapturedCanvasSnapshot,
  ChecklistTemplateItem,
  ChecklistVerdict,
  ConfluenceInstanceSummary,
  ConfluenceMemoryGroupSummary,
  ConfluencePreviewData,
  ConfluencePublishOptions,
  ConfluenceTargetConfig,
  DatapathFlow,
  FloorplanVersionDetail,
  PlacementProposal,
  ReviewPin,
} from './floorplanApi'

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
  checklistCaptures: CapturedCanvasSnapshot[]
  onRemoveChecklistCapture: (captureId: string) => void
  onCaptureCurrentCanvas: () => Promise<CapturedCanvasSnapshot | null>
  activeInstancesSummary: ConfluenceInstanceSummary[]
  memoryGroupsSummary: ConfluenceMemoryGroupSummary[]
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
  checklistCaptures,
  onRemoveChecklistCapture,
  onCaptureCurrentCanvas,
  activeInstancesSummary,
  memoryGroupsSummary,
  canWrite,
  onSaveTargetConfig,
  onSavePat,
  onPreview,
  onPublish,
}: ConfluencePublishDialogProps) {
  const [dialogTab, setDialogTab] = useState<'compose' | 'preview'>('compose')
  const [cfgScope, setCfgScope] = useState<'project' | 'block'>(blockConfluence?.parent_page_id ? 'block' : 'project')
  const activeCfg = cfgScope === 'block' ? (blockConfluence || { space_key: '', parent_page_id: '', raw_url: '' }) : projectConfluence
  const [spaceKey, setSpaceKey] = useState(activeCfg.space_key || '')
  const [parentUrl, setParentUrl] = useState(activeCfg.raw_url || activeCfg.parent_page_id || '')
  const [patInput, setPatInput] = useState('')

  const [liveCapture, setLiveCapture] = useState<CapturedCanvasSnapshot | null>(null)
  const [includeLiveCapture, setIncludeLiveCapture] = useState(true)
  const [capturing, setCapturing] = useState(false)
  const [includeOverview, setIncludeOverview] = useState(true)
  const [includeBist, setIncludeBist] = useState(!isTop && hasBist)
  const [includeDatapath, setIncludeDatapath] = useState(hasDatapaths)
  const [includeMetrics, setIncludeMetrics] = useState(true)
  const [includeInstances, setIncludeInstances] = useState(true)
  const [includeMemoryGroups, setIncludeMemoryGroups] = useState(true)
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
    const withShot = included.filter(r => checklistCaptures.some(c => c.checklist_item_id === r.item_id)).length
    return { total: included.length, filled, pending, withShot, totalShots: checklistCaptures.length }
  }, [mergedChecklist, checklistCaptures])

  useEffect(() => {
    setSpaceKey(activeCfg.space_key || '')
    setParentUrl(activeCfg.raw_url || activeCfg.parent_page_id || '')
  }, [cfgScope, activeCfg.space_key, activeCfg.raw_url, activeCfg.parent_page_id])

  // Auto-capture current live Floorplan canvas (including WebGL2 cell view + Hard Macro colors + labels) on open
  useEffect(() => {
    if (!open) return
    setDialogTab('compose')
    setError('')
    setNotice('')
    setIncludeBist(!isTop && hasBist)
    setIncludeDatapath(hasDatapaths)
    let cancelled = false
    setCapturing(true)
    void onCaptureCurrentCanvas()
      .then(snap => {
        if (!cancelled) {
          setLiveCapture(snap)
          setIncludeLiveCapture(Boolean(snap) && checklistCaptures.length === 0)
        }
      })
      .catch(() => {
        if (!cancelled) setLiveCapture(null)
      })
      .finally(() => {
        if (!cancelled) setCapturing(false)
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- capture snapshot once each time dialog opens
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
    const snaps: ConfluencePublishOptions['captured_snapshots'] = []
    if (includeLiveCapture && liveCapture) {
      snaps.push({
        filename: 'fp_00_live_view.png',
        caption: liveCapture.caption,
        mime_type: liveCapture.mime_type,
        content_base64: liveCapture.content_base64,
        checklist_item_id: null,
      })
    }
    const includedIds = new Set(mergedChecklist.filter(r => r.include_in_export !== false).map(r => r.item_id))
    for (const cs of checklistCaptures) {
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
      include_memory_groups: includeMemoryGroups,
      include_instances: includeInstances,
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
      },
      memory_groups_summary: memoryGroupsSummary,
      active_instances_summary: activeInstancesSummary,
    }
  }, [
    includeLiveCapture,
    liveCapture,
    checklistCaptures,
    mergedChecklist,
    includeOverview,
    includeBist,
    includeDatapath,
    includeMetrics,
    includeMemoryGroups,
    includeInstances,
    proposalId,
    selectedExtraIds,
    titleSuffix,
    overallVerdict,
    summaryNote,
    reviewPins,
    datapaths,
    ahbSramList,
    memoryGroupsSummary,
    activeInstancesSummary,
  ])

  useEffect(() => {
    if (!open || capturing) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      setPreviewLoading(true)
      setError('')
      void onPreview(buildPayload)
        .then(data => { if (!cancelled) setPreview(data) })
        .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : '미리보기 생성 실패') })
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
    const blob = new Blob([preview.standalone_html], { type: 'text/html;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${projectName}_${blockName}_${fpVer}_review.html`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  async function copyStorageXhtml() {
    if (!preview) return
    try {
      await navigator.clipboard.writeText(preview.storage_xhtml)
      setCopiedXhtml(true)
      window.setTimeout(() => setCopiedXhtml(false), 1800)
    } catch {
      setError('클립보드 복사에 실패했습니다. 단독 HTML 다운로드를 이용하세요.')
    }
  }

  const targetReady = Boolean(preview?.space_key && preview?.parent_page_id && patStatus.registered)

  return (
    <Dialog open={open} onOpenChange={v => { if (!busy) onOpenChange(v) }}>
      <DialogContent className="fp-confluence-dialog">
        <DialogHeader>
          <DialogTitle>Confluence 리뷰 페이지 작성 · 내보내기</DialogTitle>
          <DialogDescription>
            체크리스트 확인 내용, 실시간 도면 캡처(셀 뷰·Instance·Hard Macro 색칠), 물리 지표를 한 번에 구성해 Create-Only(<code>POST</code>) 하위 페이지 또는 단독 HTML로 내보냅니다.
          </DialogDescription>
        </DialogHeader>

        <div className="fp-conf-tabs" role="tablist" aria-label="내보내기 보기 전환">
          <button
            type="button"
            role="tab"
            aria-selected={dialogTab === 'compose'}
            className={dialogTab === 'compose' ? 'is-active' : undefined}
            onClick={() => setDialogTab('compose')}
          >
            <SlidersHorizontal size={13} />작성 확인 · 설정
            <span className="fp-mod-count">{checklistStats.filled}/{checklistStats.total}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={dialogTab === 'preview'}
            className={dialogTab === 'preview' ? 'is-active' : undefined}
            onClick={() => setDialogTab('preview')}
          >
            <Eye size={13} />Confluence 페이지 미리보기
            {preview && <span className="fp-mod-count">첨부 {preview.attachment_count}장 · {fmtKb(preview.total_attachment_bytes)}</span>}
          </button>
        </div>

        {error && <p className="fp-error-banner" role="alert">{error}</p>}
        {notice && <p className="fp-notice-banner" role="status">{notice}</p>}

        {dialogTab === 'compose' ? (
          <div className="fp-conf-grid">
            {/* 1. Checklist Review Content Composer */}
            <section className="fp-card">
              <div className="fp-card-head">
                <h4><FileText size={14} /> 1. 체크리스트 작성 내용 · 항목별 스크린샷</h4>
                <div className="fp-row-btns">
                  <span className={`fp-pill ${checklistStats.withShot === checklistStats.total && checklistStats.total > 0 ? 'is-ok' : 'is-warn'}`}>
                    스크린샷 {checklistStats.withShot}/{checklistStats.total}항목 ({checklistStats.totalShots}장)
                  </span>
                  <span className={`fp-pill ${checklistStats.pending === 0 ? 'is-ok' : 'is-warn'}`}>
                    {checklistStats.pending === 0 ? (
                      <><CheckCircle2 size={12} />전체 판정 완료</>
                    ) : (
                      <>작성 {checklistStats.filled}/{checklistStats.total}</>
                    )}
                  </span>
                </div>
              </div>

              <div className="fp-conf-verdict-row">
                <span className="fp-sb-label">종합 판정</span>
                <div className="fp-verdict-pills is-inline">
                  {(['PENDING', 'PASS', 'WARN', 'ACTION'] as const).map(v => (
                    <button
                      key={v}
                      type="button"
                      disabled={!canWrite}
                      className={`fp-verdict-btn is-${v.toLowerCase()}${overallVerdict === v ? ' is-active' : ''}`}
                      onClick={() => onOverallVerdictChange(v)}
                    >
                      {v === 'PENDING' ? '미검토' : v}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                rows={2}
                disabled={!canWrite}
                placeholder="Confluence 상단 요약 박스에 들어갈 종합 검토 의견을 작성하세요"
                value={summaryNote}
                onChange={e => onSummaryNoteChange(e.target.value)}
              />

              <div className="fp-conf-checklist">
                {activeChecklistItems.map((item, idx) => {
                  const cur = verdictMap.get(item.id)
                  const v = cur?.verdict || 'PENDING'
                  const included = cur?.include_in_export !== false
                  const itemSnaps = checklistCaptures.filter(s => s.checklist_item_id === item.id)
                  return (
                    <div key={item.id} className={`fp-conf-chk-row${!included ? ' is-excluded' : ''}`}>
                      <div className="fp-conf-chk-head">
                        <label className="fp-tpl-check">
                          <input
                            type="checkbox"
                            disabled={!canWrite}
                            checked={included}
                            onChange={e => updateChecklistRow(item, { include_in_export: e.target.checked })}
                          />
                          <strong>{idx + 1}. {item.title}</strong>
                        </label>
                        <select
                          value={v}
                          disabled={!canWrite || !included}
                          onChange={e => updateChecklistRow(item, { verdict: e.target.value as ChecklistVerdict['verdict'] })}
                        >
                          <option value="PENDING">미검토</option>
                          <option value="PASS">PASS</option>
                          <option value="WARN">WARN</option>
                          <option value="ACTION">ACTION</option>
                          <option value="N/A">N/A</option>
                        </select>
                      </div>
                      {included && (
                        <>
                          {item.id === AHB_CHECKLIST_ITEM_ID && (
                            <small className="fp-muted-note">
                              AHB Access 필요 SRAM Memory List: <strong>{ahbSramList.length}개</strong>
                              {ahbSramList.length > 0 ? ` (${ahbSramList.slice(0, 4).map(x => x.inst_name).join(', ')}${ahbSramList.length > 4 ? ` 외 ${ahbSramList.length - 4}개` : ''})` : ' — 체크리스트 탭에서 Memory List를 등록하세요'}
                            </small>
                          )}
                          {item.id === MACRO_SCREENSHOT_CHECKLIST_ITEM_ID && itemSnaps.length === 0 && (
                            <small className="fp-muted-note">※ Hard Macro 위치 스크린샷 미첨부 (아래 현재 도면 캡처 또는 체크리스트 탭에서 첨부 가능)</small>
                          )}
                          <input
                            type="text"
                            disabled={!canWrite}
                            placeholder={item.description || '확인 결과 및 근거 입력'}
                            value={cur?.comment || ''}
                            onChange={e => updateChecklistRow(item, { comment: e.target.value })}
                          />
                          {itemSnaps.length > 0 && (
                            <div className="fp-chk-thumbs">
                              {itemSnaps.map(sn => (
                                <div key={sn.id} className="fp-chk-thumb">
                                  <img src={sn.data_url} alt={sn.caption} title={sn.caption} />
                                  <button type="button" className="fp-chk-thumb-x" aria-label="첨부 삭제" onClick={() => onRemoveChecklistCapture(sn.id)}><X size={11} /></button>
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>

            {/* 2. Snapshots & Included Modern Sections */}
            <section className="fp-card">
              <div className="fp-card-head">
                <h4><Camera size={14} /> 2. 도면 스냅샷 · 포함 섹션</h4>
                {preview && <strong>총 {preview.attachment_count}장 · {fmtKb(preview.total_attachment_bytes)}</strong>}
              </div>

              <div className="fp-conf-live-box">
                <label className="fp-tpl-check">
                  <input
                    type="checkbox"
                    disabled={!liveCapture}
                    checked={includeLiveCapture && Boolean(liveCapture)}
                    onChange={e => setIncludeLiveCapture(e.target.checked)}
                  />
                  <span><strong>추가 현재 도면 스냅샷 (선택)</strong> (체크리스트 첨부 외 전체 도면 1장 추가 포함)</span>
                </label>
                <div className="fp-row-btns">
                  {liveCapture && <small className="fp-muted-note">{fmtKb(liveCapture.byte_length)}</small>}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={capturing}
                    onClick={async () => {
                      setCapturing(true)
                      try {
                        const snap = await onCaptureCurrentCanvas()
                        setLiveCapture(snap)
                        setIncludeLiveCapture(Boolean(snap))
                      } finally {
                        setCapturing(false)
                      }
                    }}
                  >
                    <RefreshCw size={12} />{capturing ? '캡처 중…' : '다시 캡처'}
                  </Button>
                </div>
              </div>

              {liveCapture && includeLiveCapture && (
                <div className="fp-conf-live-preview">
                  <img src={liveCapture.data_url} alt={liveCapture.caption} />
                  <small className="fp-muted-note">{liveCapture.caption}</small>
                </div>
              )}

              <div className="fp-tpl-toggle-list">
                <label className="fp-tpl-check"><input type="checkbox" checked={includeOverview} onChange={e => setIncludeOverview(e.target.checked)} /><span>기본 배치 + 리뷰 핀 스냅샷</span></label>
                {!isTop && hasBist && (
                  <label className="fp-tpl-check"><input type="checkbox" checked={includeBist} onChange={e => setIncludeBist(e.target.checked)} /><span>Memory BIST Group 스냅샷 · 요약표</span></label>
                )}
                {hasDatapaths && (
                  <label className="fp-tpl-check"><input type="checkbox" checked={includeDatapath} onChange={e => setIncludeDatapath(e.target.checked)} /><span>Data-path 경로선 스냅샷</span></label>
                )}
                {activeInstancesSummary.length > 0 && (
                  <label className="fp-tpl-check"><input type="checkbox" checked={includeInstances} onChange={e => setIncludeInstances(e.target.checked)} /><span>표시 Instance 배치 표 ({activeInstancesSummary.length}개)</span></label>
                )}
                {memoryGroupsSummary.length > 0 && (
                  <label className="fp-tpl-check"><input type="checkbox" checked={includeMemoryGroups} onChange={e => setIncludeMemoryGroups(e.target.checked)} /><span>Data Memory 그룹 요약 ({memoryGroupsSummary.length}그룹)</span></label>
                )}
                {hasMetrics && (
                  <label className="fp-tpl-check"><input type="checkbox" checked={includeMetrics} onChange={e => setIncludeMetrics(e.target.checked)} /><span>Area · LVT · Drive 지표 표</span></label>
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
                      <span>보조 뷰: {att.title || att.view_name} ({fmtKb(att.byte_length)})</span>
                    </label>
                  ))}
                </div>
              )}

              <div className="fp-dp-row">
                {proposals.length > 0 && (
                  <select value={proposalId} onChange={e => setProposalId(e.target.value)}>
                    <option value="">Designer 제안안 미포함</option>
                    {proposals.map(p => <option key={p.id} value={p.id}>제안안 포함: {p.title}</option>)}
                  </select>
                )}
                <input type="text" placeholder="페이지 제목 부가 메모 (선택)" value={titleSuffix} onChange={e => setTitleSuffix(e.target.value)} />
              </div>
              {preview && <small className="fp-preview-title">생성될 페이지 제목: <strong>{preview.title}</strong></small>}
            </section>

            {/* 3. Confluence Target & PAT (collapsible once configured) */}
            <details className="fp-card fp-conf-details" open={!targetReady}>
              <summary className="fp-conf-summary">
                <span><KeyRound size={13} /> 3. Confluence 대상 · 개인 PAT 설정</span>
                <span className={`fp-pill ${targetReady ? 'is-ok' : 'is-warn'}`}>
                  {targetReady ? `Space ${preview?.space_key} · Parent ${preview?.parent_page_id} · PAT 등록됨` : '대상 또는 PAT 설정 필요'}
                </span>
              </summary>
              <div className="fp-conf-details-body">
                <div className="fp-card-head">
                  <small className="fp-muted-note">부모 페이지 설정 (Create-Only · 조회 API 무호출)</small>
                  <div className="fp-scope-switch">
                    <button type="button" className={cfgScope === 'project' ? 'is-on' : ''} onClick={() => setCfgScope('project')}>Project 기본</button>
                    <button type="button" className={cfgScope === 'block' ? 'is-on' : ''} onClick={() => setCfgScope('block')}>{blockName} 전용</button>
                  </div>
                </div>
                <div className="fp-dp-row">
                  <input type="text" placeholder="Space Key (예: SOCFP)" value={spaceKey} onChange={e => setSpaceKey(e.target.value)} style={{ maxWidth: 140 }} />
                  <input type="text" placeholder="부모 페이지 URL (?pageId=12345) 또는 숫자 Page ID" value={parentUrl} onChange={e => setParentUrl(e.target.value)} />
                  {canWrite && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true); setError(''); setNotice('')
                        try {
                          await onSaveTargetConfig(cfgScope, spaceKey, parentUrl)
                          setNotice('Confluence 부모 페이지 설정을 저장했습니다.')
                        } catch (err) {
                          setError(err instanceof Error ? err.message : '설정 저장 실패')
                        } finally {
                          setBusy(false)
                        }
                      }}
                    >
                      저장
                    </Button>
                  )}
                </div>
                <div className="fp-dp-row">
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder="본인 Confluence Personal Access Token 입력"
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
                        setNotice('개인 Confluence PAT를 암호화해 저장했습니다.')
                      } catch (err) {
                        setError(err instanceof Error ? err.message : 'PAT 저장 실패')
                      } finally {
                        setBusy(false)
                      }
                    }}
                  >
                    {patStatus.registered ? 'PAT 교체' : 'PAT 등록'}
                  </Button>
                  {patStatus.registered && (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void onSavePat(null)}>해제</Button>
                  )}
                </div>
              </div>
            </details>

            {publishes.length > 0 && (
              <section className="fp-card">
                <h4>최근 게시 이력 ({publishes.length})</h4>
                <div className="fp-compact-list">
                  {publishes.slice(0, 4).map(pub => (
                    <div key={pub.id} className="fp-list-row">
                      <span><code>Rev.{pub.publish_rev}</code> {pub.title}</span>
                      {pub.page_url ? (
                        <a href={pub.page_url} target="_blank" rel="noopener noreferrer" className="fp-dl-link">열기 <ExternalLink size={12} /></a>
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
              <p className="fp-muted-note">Confluence 페이지 미리보기를 생성하는 중…</p>
            ) : preview ? (
              <iframe
                title="Confluence 페이지 미리보기"
                className="fp-conf-iframe"
                sandbox=""
                srcDoc={preview.standalone_html}
              />
            ) : (
              <p className="fp-muted-note">미리보기를 불러오지 못했습니다.</p>
            )}
          </div>
        )}

        <div className="fp-dialog-footer">
          <Button variant="ghost" size="sm" disabled={!preview} onClick={() => void copyStorageXhtml()}>
            {copiedXhtml ? <><Check size={14} />XHTML 복사됨</> : <><Copy size={14} />Storage XHTML 복사</>}
          </Button>
          <Button variant="outline" disabled={!preview} onClick={downloadStandaloneHtml}>
            <Download size={14} />단독 HTML 다운로드
          </Button>
          <Button
            disabled={busy || !canWrite || !targetReady}
            onClick={async () => {
              setBusy(true); setError(''); setNotice('')
              try {
                await onPublish(buildPayload)
                setNotice('리뷰 저장 및 Confluence 신규 하위 페이지 생성을 완료했습니다.')
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Confluence 게시에 실패했습니다.')
              } finally {
                setBusy(false)
              }
            }}
          >
            <Send size={14} />Confluence 신규 하위 페이지 생성 (Rev.{preview?.publish_rev ?? 1})
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
