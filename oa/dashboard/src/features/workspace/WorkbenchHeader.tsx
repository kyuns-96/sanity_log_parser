import { ArrowLeft, ArrowRight, Check, ChevronLeft, ChevronRight, CircuitBoard, Download, FileDown, GitMerge, Layers3, LayoutList, LoaderCircle, RefreshCw, Sparkles, TableProperties, Zap } from 'lucide-react'
import { appUrl } from '@/lib/appUrl'
import { formatKoNumber as n } from '@/lib/utils'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import AiModelSelect from '@/features/ai/AiModelSelect'
import { rationaleLabels } from './GroupRationale'
import { formatFamilyLabel, type SanityItemMeta } from './sanityItemRegistry'
import { reportDisplayName, toolResultStatus, workspaceApiBase } from './workspaceApi'
import type { AIConnectionChoice, CodexCapability, WorkbenchView, WorkspaceReport } from './workspaceApi'

export type WorkbenchHeaderProps = {
  base: string
  inputId: string
  reportId: string
  data: WorkbenchView
  itemMeta: SanityItemMeta
  context?: { projectName?: string; blockName?: string; porLabel?: string }
  siblingReports?: WorkspaceReport[]
  siblingGroups: { label: string; items: WorkspaceReport[] }[]
  siblingIndex: number
  hasSiblingSwitcher: boolean
  onSelectReport?: (reportId: string) => void
  onBack: () => void
  step: 1 | 2
  setStep: (step: 1 | 2) => void
  viewMode: 'detail' | 'matrix'
  onChangeViewMode: (mode: 'detail' | 'matrix') => void
  production: boolean
  confirmed: boolean
  confirmedReasons: number
  historyEvent: string | null
  writable: boolean
  busy: boolean
  bulkBusy: string
  triageBusy: '' | 'quick' | 'profile-ai' | 'carry-over'
  aiRunning: boolean
  aiSubmitting: boolean
  recoverableUnknown: boolean
  dirtyName: boolean
  dirtyRationale: boolean
  transitionBlocked: boolean
  confirmBlocked: boolean
  connectionId: string
  choice: AIConnectionChoice | CodexCapability | undefined
  modelId: string
  schematicOpen: boolean
  onConnectionChange: (id: string) => void
  onModelChange: (model: string) => void
  onBeginMerge: () => void
  onBeginJudgment: () => void
  onConfirmCluster: () => void
  onRunQuickTriage: () => void
  onProposeAI: () => void
  onProposeEngine: () => void
  onRunBatchReviewAI: () => void
  onRunBulkAdopt: (registerEvidence: boolean) => void
  onRunBulkEvidence: (stage: 'CLUSTER' | 'REVIEW', enabled: boolean) => void
  onOpenExport: () => void
  onToggleSchematic: () => void
  onReload: () => void
}

export function WorkbenchHeader({
  base,
  inputId,
  reportId,
  data,
  itemMeta,
  context,
  siblingReports,
  siblingGroups,
  siblingIndex,
  hasSiblingSwitcher,
  onSelectReport,
  onBack,
  step,
  setStep,
  viewMode,
  onChangeViewMode,
  production,
  confirmed,
  confirmedReasons,
  historyEvent,
  writable,
  busy,
  bulkBusy,
  triageBusy,
  aiRunning,
  aiSubmitting,
  recoverableUnknown,
  dirtyName,
  dirtyRationale,
  transitionBlocked,
  confirmBlocked,
  connectionId,
  choice,
  modelId,
  schematicOpen,
  onConnectionChange,
  onModelChange,
  onBeginMerge,
  onBeginJudgment,
  onConfirmCluster,
  onRunQuickTriage,
  onProposeAI,
  onProposeEngine,
  onRunBatchReviewAI,
  onRunBulkAdopt,
  onRunBulkEvidence,
  onOpenExport,
  onToggleSchematic,
  onReload,
}: WorkbenchHeaderProps) {
  return (
    <div className="ws-workbench-topline">
      <header className="ws-workbench-header">
        <div className="ws-workbench-title">
          <Button variant="ghost" size="sm" className="ws-workbench-back" onClick={onBack}>
            <ArrowLeft size={14} />보고서 목록
          </Button>
          <div>
            <div className="ws-workbench-heading-line">
              <h1>Sanity 검토</h1>
              <Badge variant="secondary" className="ws-workbench-item-badge" title={itemMeta.title}>
                {itemMeta.title}
              </Badge>
              {!itemMeta.title.toLowerCase().includes(formatFamilyLabel(data.report.family).toLowerCase()) && (
                <Badge variant="outline" className="ws-workbench-family-badge">
                  {formatFamilyLabel(data.report.family)}
                </Badge>
              )}
              {!hasSiblingSwitcher && (
                <span className="ws-workbench-report-name" title={data.report.id}>
                  {reportDisplayName(data.report)}
                </span>
              )}
            </div>
            <div className="ws-workbench-context-line">
              <span
                className="ws-caption"
                title={[
                  context?.projectName,
                  context?.blockName,
                  itemMeta.domainLabel,
                  data.version.net_ver,
                  data.version.layout,
                  data.version.revision,
                  data.report.eco && `ECO ${data.report.eco}`,
                  `PoR ${context?.porLabel || '미지정'}`,
                  data.can_edit ? '검토 가능' : '조회 전용',
                ].filter(Boolean).join(' · ')}
              >
                {[context?.projectName, context?.blockName].filter(Boolean).join(' / ')}
                {(context?.projectName || context?.blockName) && ' · '}
                {data.version.net_ver} · {data.version.layout}
                {data.report.eco && ` · ECO ${data.report.eco}`}
              </span>
              <span className="ws-caption ws-workbench-por">PoR {context?.porLabel || '미지정'}</span>
              <span className="ws-caption">{data.can_edit ? '검토 가능' : '조회 전용'}</span>
            </div>
          </div>
        </div>
        <div className="ws-workbench-header-right">
          {hasSiblingSwitcher && onSelectReport && siblingReports && (
            <div className="ws-workbench-switcher" aria-label="Sanity 보고서 빠른 전환">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="이전 보고서"
                disabled={busy || siblingIndex <= 0}
                onClick={() => siblingIndex > 0 && onSelectReport(siblingReports[siblingIndex - 1].id)}
              >
                <ChevronLeft size={15} />
              </Button>
              <select
                aria-label="검토할 Sanity 보고서 전환"
                value={reportId}
                disabled={busy}
                onChange={e => e.target.value && onSelectReport(e.target.value)}
              >
                {siblingGroups.map(grp => (
                  <optgroup key={grp.label} label={grp.label}>
                    {grp.items.map(r => {
                      const prog = r.group_review_summary?.confirmed
                        ? ` (${r.group_review_summary.reviewed}/${r.group_review_summary.total})`
                        : ''
                      return (
                        <option key={r.id} value={r.id}>
                          [{toolResultStatus(r)}] {reportDisplayName(r)}{prog}
                        </option>
                      )
                    })}
                  </optgroup>
                ))}
              </select>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="다음 보고서"
                disabled={busy || siblingIndex < 0 || siblingIndex >= siblingReports.length - 1}
                onClick={() => siblingIndex >= 0 && siblingIndex < siblingReports.length - 1 && onSelectReport(siblingReports[siblingIndex + 1].id)}
              >
                <ChevronRight size={15} />
              </Button>
            </div>
          )}
          {data.report.source_storage === 'PARTS_V2' ? (
            <span className="ws-muted">원본 파일은 VWP에 보관 · 추출 로그는 아래에서 조회</span>
          ) : (
            <a className="ws-source-download" title="원본 내려받기" href={appUrl(`${workspaceApiBase()}${base}/source`)}>
              <Download size={16} />원본 내려받기
            </a>
          )}
        </div>
      </header>
      <div className="ws-review-progress" aria-label="현재 검토 진행 상황">
        <span>
          로그 <strong>{n(data.record_count)}건</strong>
          <ArrowRight size={13} />
          <strong>{n(data.summary.total)}개 그룹</strong>
        </span>
        {data.current && (
          <span className="ws-current-progress">
            {step === 1 ? '근거 검토' : '판정 완료'}
            <progress max={Math.max(data.summary.total, 1)} value={step === 1 ? confirmedReasons : data.summary.reviewed} />
            <strong>{n(step === 1 ? confirmedReasons : data.summary.reviewed)} / {n(data.summary.total)}</strong>
          </span>
        )}
        {data.current && (
          <div className="ws-view-mode-wrap">
            <div className="ws-view-mode-toggle" role="group" aria-label="검토 보기 전환">
              <button type="button" aria-pressed={viewMode === 'detail'} onClick={() => onChangeViewMode('detail')}>
                <LayoutList size={13} />상세 검토
              </button>
              <button type="button" aria-pressed={viewMode === 'matrix'} onClick={() => onChangeViewMode('matrix')}>
                <TableProperties size={13} />일괄 매트릭스
              </button>
            </div>
            <span className="ws-shortcut-hint" title="키보드 단축키: J/K 그룹 이동 · E 하단 구성 증명서 열기/접기 · M 상세/매트릭스 전환">
              J/K 이동 · E 증명서 · M 매트릭스
            </span>
          </div>
        )}
        {step === 1 && data.current && !confirmed && (
          <span className="ws-bulk-confirm-note" id={`${inputId}-confirm-hint`}>
            분류 확정 시 전체 {n(data.summary.total)}개 그룹의 유효한 근거 초안을 일괄 채택합니다.
          </span>
        )}
        <details>
          <summary>상세 현황</summary>
          <div className="ws-workbench-counts">
            <span>원문 <strong>{n(data.raw_line_count)}행</strong></span>
            <span>분류 개정 <strong>{data.revision}</strong></span>
            <span>판정 PASS <strong>{n(data.summary.counts.PASS)}</strong></span>
            <span>판정 FAIL <strong>{n(data.summary.counts.FAIL)}</strong></span>
            <span>보류 <strong>{n(data.summary.counts.DEFER)}</strong></span>
            <span>판정 재검토 <strong>{n(data.summary.counts.STALE)}</strong></span>
          </div>
          {data.current && (
            <div className="ws-rationale-progress" aria-label="분류 근거 검토 현황">
              {Object.entries(data.summary.rationale_counts).map(([st, count]) => (
                <span key={st}>{rationaleLabels[st as keyof typeof rationaleLabels]} <strong>{n(count)}</strong></span>
              ))}
            </div>
          )}
        </details>
      </div>
      <div className="ws-workbench-toolbar">
        <nav className="ws-pipeline-steps" aria-label="순차 검토 단계">
          <button type="button" aria-current={step === 1 ? 'step' : undefined} onClick={() => setStep(1)}>
            <b>{confirmed ? <Check size={16} /> : '1'}</b>
            <span>로그 분류</span>
            <small><StableLabel reserve="검토 중">{confirmed ? '확정' : '검토 중'}</StableLabel></small>
          </button>
          <ArrowRight size={15} />
          <button
            type="button"
            aria-current={step === 2 ? 'step' : undefined}
            disabled={transitionBlocked}
            aria-describedby={transitionBlocked && step === 1 && !confirmed ? `${inputId}-step-hint` : undefined}
            onClick={onBeginJudgment}
          >
            <b>2</b>
            <span>그룹별 판정</span>
            <small>{n(data.summary.reviewed)}/{n(data.summary.total)}</small>
          </button>
        </nav>
        <div className="ws-workbench-stage-actions">
          {production && step === 1 && !data.current && data.can_edit && !historyEvent && (
            <AiModelSelect
              ai={data.ai}
              connectionValue={connectionId}
              onConnectionChange={onConnectionChange}
              value={modelId}
              onChange={onModelChange}
              disabled={!writable || !data.ready || aiSubmitting}
              label="분류 AI 모델"
            />
          )}
          {data.current && (
            <div className="ws-stage-primary">
              {step === 1 && confirmed && (
                <Button disabled={transitionBlocked} onClick={onBeginJudgment}>
                  {data.can_edit ? '그룹 판정 계속' : '판정 보기'}<ArrowRight size={16} />
                </Button>
              )}
              {step === 1 && data.current && data.can_edit && !historyEvent && !confirmed && (
                <Button aria-describedby={`${inputId}-confirm-hint`} disabled={confirmBlocked} onClick={onConfirmCluster}>
                  분류 확정 · 판정 시작<ArrowRight size={16} />
                </Button>
              )}
            </div>
          )}
          {data.current && data.can_edit && !historyEvent && (
            <Button
              variant="outline"
              className="ws-icon-action"
              title="그룹 병합"
              disabled={!writable || dirtyName || dirtyRationale || data.summary.total < 2}
              onClick={onBeginMerge}
            >
              <GitMerge size={15} />그룹 병합
            </Button>
          )}
          {step === 1 && !data.current && data.can_edit && !historyEvent && (
            production ? (
              <Button disabled={!writable || !data.ready || dirtyName || dirtyRationale} onClick={onRunQuickTriage}>
                {triageBusy === 'quick' ? <LoaderCircle size={15} className="animate-spin" /> : <Zap size={15} />}
                <StableLabel reserve="즉시 자동 정리 · 시작">{triageBusy === 'quick' ? '자동 정리 중…' : '즉시 자동 정리 · 시작'}</StableLabel>
              </Button>
            ) : data.ai?.enabled && data.ai.supported ? (
              <div className="ws-workbench-ai">
                <Button
                  disabled={!writable || !data.ready || !choice?.available || dirtyName || dirtyRationale || recoverableUnknown}
                  onClick={onProposeAI}
                >
                  {aiRunning || aiSubmitting ? <LoaderCircle size={15} className="animate-spin" /> : <Layers3 size={15} />}
                  <StableLabel reserve="AI로 그룹 만들기">{aiRunning || aiSubmitting ? 'AI 분류 중…' : 'AI로 그룹 만들기'}</StableLabel>
                </Button>
                <span>합성 보고서 전용</span>
              </div>
            ) : (
              <Button disabled={!writable || !data.ready || dirtyRationale} onClick={onProposeEngine}>
                <Layers3 size={15} />그룹 초안 만들기
              </Button>
            )
          )}
          {production && data.current && data.can_edit && !historyEvent && (
            <details className="ws-bulk-menu" inert={!confirmed}>
              <summary>일괄 작업</summary>
              <div className="ws-bulk-review-bar" role="region" aria-label="일괄 검토 작업">
                {step === 2 ? (
                  <>
                    <Button variant="outline" size="sm" disabled={!!bulkBusy || busy || !choice?.available} onClick={onRunBatchReviewAI}>
                      <Sparkles size={14} /><StableLabel reserve="미판정 그룹 전체 AI 판정">{bulkBusy === 'ai-batch' ? '일괄 요청 중…' : '미판정 그룹 전체 AI 판정'}</StableLabel>
                    </Button>
                    <Button variant="outline" size="sm" disabled={!!bulkBusy || busy} onClick={() => onRunBulkAdopt(false)}>
                      <Check size={14} /><StableLabel reserve="AI 제안 일괄 채택">{bulkBusy === 'bulk-adopt' ? '채택 중…' : 'AI 제안 일괄 채택'}</StableLabel>
                    </Button>
                    <Button variant="ghost" size="sm" disabled={!!bulkBusy || busy} onClick={() => onRunBulkAdopt(true)}>
                      일괄 채택 + AI 근거 등록
                    </Button>
                    <Button variant="ghost" size="sm" disabled={!!bulkBusy || busy} onClick={() => onRunBulkEvidence('REVIEW', true)}>
                      <StableLabel reserve="확정 판정 전체 AI 등록">{bulkBusy === 'evidence-REVIEW' ? '등록 중…' : '확정 판정 전체 AI 등록'}</StableLabel>
                    </Button>
                  </>
                ) : (
                  <Button variant="ghost" size="sm" disabled={!!bulkBusy || busy} onClick={() => onRunBulkEvidence('CLUSTER', true)}>
                    <StableLabel reserve="확정 분류 근거 전체 AI 등록">{bulkBusy === 'evidence-CLUSTER' ? '등록 중…' : '확정 분류 근거 전체 AI 등록'}</StableLabel>
                  </Button>
                )}
              </div>
            </details>
          )}
          {production && data.current && (
            <Button variant="outline" size="sm" className="ws-icon-action" title="산출물 내보내기" onClick={onOpenExport}>
              <FileDown size={15} />산출물 내보내기
            </Button>
          )}
          <Button
            variant={schematicOpen ? 'default' : 'outline'}
            size="sm"
            className="ws-icon-action"
            title="회로도(Schematic)"
            onClick={onToggleSchematic}
          >
            <CircuitBoard size={15} />회로도(Schematic)
          </Button>
          <Button variant="ghost" size="icon" aria-label="최신 구성 다시 조회" disabled={busy} onClick={onReload}>
            <RefreshCw size={15} />
          </Button>
        </div>
      </div>
    </div>
  )
}
