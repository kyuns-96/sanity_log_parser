import { shortcutKey } from '@/lib/shortcuts'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { AlertTriangle, BookOpen, Check, CircleHelp, History, LoaderCircle, RefreshCw, Sparkles, UserRound, Zap } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Textarea } from '@/components/ui/textarea'
import { Input } from '@/components/ui/input'
import CaseSource from './CaseSource'
import AiModelSelect from '@/features/ai/AiModelSelect'
import UnknownBatchRecovery from '@/features/ai/UnknownBatchRecovery'
import { Toast } from '@/components/ui/toast'
import EvidenceSharing from './EvidenceSharing'
import RationaleDisclosure from './RationaleDisclosure'
import { PreservedCitations } from './PreservedSources'
import { WorkspaceAiNotices } from './WorkspaceAiNotices'
import { useWorkspaceAiController } from './useWorkspaceAiController'
import { aiJobMessage, aiExecutionLabel, handleWorkspaceFailure, WorkspaceError, toolResultStatus, workspaceLabels as labels, workspaceRequest as request, workspaceTime as time } from './workspaceApi'
import type { CodexJob, EvidenceChoiceState, Judgment, QuickGroupAnalysis, ReportReview, ReviewCase, WorkspaceReport, WorkspaceSession, WorkspaceVersion } from './workspaceApi'
import { getCachedGroupReview, invalidateGroupReviewCache, loadGroupReview, setCachedGroupReview } from './workbenchCache'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

const factNames: Record<string, string> = { get rule() { return i18n.t('검사 규칙') }, get mode() { return i18n.t('모드') }, get object() { return i18n.t('대상') }, get check_point() { return i18n.t('검사 지점') }, get severity() { return i18n.t('심각도') }, get code() { return i18n.t('메시지 코드') }, get design() { return i18n.t('설계') } }

function isTypingTarget(e: KeyboardEvent) {
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return true
  const target = e.target as HTMLElement | null
  return !!target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable || !!target.closest('[role="dialog"]'))
}
export default function WorkspaceReview({ report, session, onSaved, onExpired, group, version, baselineReportId, compact = false, onAdvance, strip = false, prefetched, detailPending = false }: {
  report: WorkspaceReport; session: WorkspaceSession; onSaved: (event: ReviewCase) => void; onExpired: () => void;
  group?: { id: string; cluster_revision: number }
  baselineReportId?: string
  compact?: boolean; version?: WorkspaceVersion; strip?: boolean
  prefetched?: ReportReview | null; detailPending?: boolean
  /** Called after a one-click proposal confirmation so the workbench can open the next group. */
  onAdvance?: () => void
}) {
  const { t } = useTranslation()
  const base = `/blocks/${report.block_id}/versions/${report.version_id}/reports/${report.id}${group ? `/groups/${group.id}` : ''}`
  const production = session.environment === 'PRODUCTION_SSO'
  const clusterRev = group?.cluster_revision ?? 0
  const deferCases = production && !!group
  const query = compact ? '?compact=true' : ''
  const inputId = useId()
  const initialCached = group ? (prefetched ?? getCachedGroupReview(base, clusterRev, compact)) : null
  const initialCurrent = initialCached && !initialCached.current_stale ? initialCached.current : null
  const initialDefaultConclusion: Judgment = initialCached
    ? (initialCurrent?.conclusion || (initialCached.ready ? (report.check_status === 'PASS' ? 'PASS' : 'FAIL') : 'DEFER'))
    : 'DEFER'
  const [data, setData] = useState<ReportReview | null>(() => initialCached)
  const [casesLoading, setCasesLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [conclusion, setConclusion] = useState<Judgment>(() => initialDefaultConclusion)
  const [reason, setReason] = useState(() => initialCurrent?.reason || '')
  const [reasonEditing, setReasonEditing] = useState(false)
  const [exceptionEnabled, setExceptionEnabled] = useState(() => !!initialCurrent?.exception && initialCurrent.conclusion !== 'DEFER')
  const [exceptionRule, setExceptionRule] = useState(() => initialCurrent?.exception?.rule || initialCached?.facts.rule || '')
  const [exceptionReason, setExceptionReason] = useState(() => initialCurrent?.exception?.reason || '')
  const [exceptionConditions, setExceptionConditions] = useState(() => initialCurrent?.exception?.conditions || '')
  const [registerEvidence, setRegisterEvidence] = useState(true)
  const [proposalId, setProposalId] = useState<string | null>(null)
  const [busy, setBusy] = useState<'save' | 'proposal' | 'job' | 'quick' | null>(null)
  const [quickAnalysis, setQuickAnalysis] = useState<QuickGroupAnalysis | null>(null)
  // Strip mode: one decision line; the full analysis/form opens below only on demand.
  const [more, setMore] = useState(false)
  const saveId = useRef<string | null>(null)
  const adviceId = useRef<string | null>(null)
  const adviceKey = useRef('')
  const alive = useRef(true)

  const fail = (err: unknown) => handleWorkspaceFailure(err, {
    alive: alive.current,
    onExpired,
    setError,
    conflictMessage: t('다른 검토자가 판정을 변경했습니다. 최신 판정과 이력을 확인한 뒤 저장해 주세요.'),
    fallbackMessage: t('검토 정보를 불러오지 못했습니다.'),
  })
  function initialize(value: ReportReview) {
    setData(value)
    const current = value.current_stale ? null : value.current
    let initialConclusion: Judgment = 'DEFER'
    if (value.ready) {
      initialConclusion = 'FAIL'
      if (report.check_status === 'PASS') initialConclusion = report.check_status
    }
    setConclusion(current?.conclusion || initialConclusion)
    setReason(current?.reason || '')
    setReasonEditing(false)
    setExceptionEnabled(!!current?.exception && current.conclusion !== 'DEFER')
    setExceptionRule(current?.exception?.rule || value.facts.rule || '')
    setExceptionReason(current?.exception?.reason || '')
    setExceptionConditions(current?.exception?.conditions || '')
    setProposalId(null); saveId.current = null; adviceId.current = null
    setQuickAnalysis(null)
  }
  const {
    setSelectedModel,
    chooseConnection,
    pollPaused,
    aiFetchEpoch,
    bumpEpoch,
    resetPoll,
    aiRunning,
    recoverableUnknown,
    connectionId,
    choice,
    modelId,
  } = useWorkspaceAiController({
    ai: data?.ai,
    production,
    baseKey: `${base}:${group?.cluster_revision ?? ''}`,
    pollEnabled: production,
    pollIntervalMs: 2000,
    pollTrigger: data,
    onPoll: signal => reload(false, signal),
    onTokenChanged: signal => reload(false, signal),
    onError: fail,
  })
  useEffect(() => {
    alive.current = true
    const controller = new AbortController()
    const epoch = aiFetchEpoch.current
    if (group) {
      const hit = prefetched ?? getCachedGroupReview(base, clusterRev, compact)
      if (hit) {
        if (data !== hit) initialize(hit)
        return () => { alive.current = false; controller.abort() }
      }
      // Parent's single composite GET .../groups/{id}/detail is in flight; avoid duplicate /review fetch.
      if (detailPending) {
        return () => { alive.current = false; controller.abort() }
      }
      loadGroupReview(base, clusterRev, compact, !deferCases, controller.signal)
        .then(value => { if (!controller.signal.aborted && epoch === aiFetchEpoch.current) initialize(value) })
        .catch(fail)
    } else {
      request<ReportReview>(`${base}/review${query}`, { signal: controller.signal })
        .then(value => { if (!controller.signal.aborted && epoch === aiFetchEpoch.current) initialize(value) })
        .catch(fail)
    }
    return () => { alive.current = false; controller.abort() }
  }, [base, group?.cluster_revision, prefetched, detailPending])
  const edit = () => { saveId.current = null; setNotice('') }
  const acceptKey = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (!onAdvance) return
    function onKeyDown(e: KeyboardEvent) { if (shortcutKey(e) === 'a' && !isTypingTarget(e) && acceptKey.current) { e.preventDefault(); acceptKey.current() } }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [!!onAdvance])
  async function reload(reset = false, signal?: AbortSignal) {
    const epoch = aiFetchEpoch.current
    const includeCases = data?.cases_loaded === true || !deferCases
    const value = group
      ? await loadGroupReview(base, clusterRev, compact, includeCases, signal, true)
      : await request<ReportReview>(`${base}/review${query}`, { signal })
    if (alive.current && !signal?.aborted && epoch === aiFetchEpoch.current) { if (reset) initialize(value); else setData(value) }
    return value
  }
  function loadCasesOnDemand() {
    if (!group || !data || data.cases_loaded !== false || casesLoading) return
    setCasesLoading(true)
    const epoch = aiFetchEpoch.current
    loadGroupReview(base, clusterRev, compact, true, undefined, true)
      .then(value => { if (alive.current && epoch === aiFetchEpoch.current) setData(value) })
      .catch(fail)
      .finally(() => { if (alive.current) setCasesLoading(false) })
  }
  function updateEvidenceChoice(nextChoice: EvidenceChoiceState) {
    setData(prev => {
      if (!prev) return prev
      const updated = { ...prev, evidence_choice: nextChoice }
      if (group) setCachedGroupReview(base, clusterRev, compact, updated)
      return updated
    })
  }
  async function save(event: React.FormEvent) {
    event.preventDefault()
    await submit(conclusion, reason, proposalId, exceptionEnabled)
  }
  async function submit(conclusion: Judgment, reason: string, proposalId: string | null, exceptionEnabled: boolean) {
    if (!data || !reason.trim() || exceptionEnabled && (conclusion === 'DEFER' || !exceptionRule.trim() || !exceptionReason.trim() || !exceptionConditions.trim())) return false
    const legacy = !data.current_stale && data.current?.reusable && !exceptionEnabled && conclusion !== 'DEFER' ? data.current : null
    setBusy('save'); setError(''); setNotice(''); saveId.current ||= crypto.randomUUID()
    try {
      const result = await request<{ event: ReviewCase }>(`${base}/review${query}`, { csrf: session.csrf, body: {
        conclusion, reason, criteria: legacy?.criteria || '', conditions: legacy?.conditions || {}, reusable: !!legacy,
        exception: exceptionEnabled ? { rule: exceptionRule.trim(), reason: exceptionReason.trim(), conditions: exceptionConditions.trim() } : null,
        compatible_versions: legacy?.compatible_versions || false, expected_revision: data.revision, request_id: saveId.current, proposal_id: proposalId,
        ...(group ? { expected_cluster_revision: group.cluster_revision, register_evidence: production && conclusion !== 'DEFER' && registerEvidence } : {}),
      } })
      if (group) invalidateGroupReviewCache(base)
      try {
        await reload(true)
      } finally {
        onSaved(result.event)
      }
      if (alive.current) setNotice(production ? (registerEvidence && conclusion !== 'DEFER' ? t('사용자 판정·근거를 저장하고 AI 참고 근거로 함께 등록했습니다.') : t('사용자 판정과 근거를 저장했습니다. AI 참고에 사용하려면 판정 근거 AI 등록을 켜 주세요.')) : t('사용자 판정과 근거를 저장했습니다. 원본 규칙 판정은 보존됩니다.'))
      return true
    } catch (error) {
      fail(error)
      if (error instanceof WorkspaceError && ['REVISION_CONFLICT', 'PROPOSAL_STALE'].includes(error.code)) {
        saveId.current = null; setProposalId(null)
        try { await reload() } catch (refreshError) { fail(refreshError) }
      }
      return false
    } finally { if (alive.current) setBusy(null) }
  }
  async function propose() {
    if (!data || production && recoverableUnknown) return
    const command = { expected_revision: data.revision,
      ...(group ? { expected_cluster_revision: group.cluster_revision } : {}),
      ...(production && choice?.models?.length ? { model_id: modelId } : {}),
      ...(production && connectionId ? { connection_id: connectionId } : {}) }
    const key = JSON.stringify(command)
    if (adviceKey.current !== key) { adviceId.current = null; adviceKey.current = key }
    setBusy('proposal'); setError(''); adviceId.current ||= crypto.randomUUID()
    try {
      if (production) {
        if (!group || !choice?.available || aiRunning) return
        const job = await request<CodexJob>(`${base}/review/ai`, { csrf: session.csrf, body: { ...command, request_id: adviceId.current } })
        resetPoll(job.id)
        if (alive.current) setNotice(t('AI 판정 요청을 등록했습니다.'))
      } else {
        await request(`${base}/review-proposals${query}`, { csrf: session.csrf, body: { expected_revision: data.revision, request_id: adviceId.current, mode: 'CRITERIA', ...(group ? { expected_cluster_revision: group.cluster_revision } : {}) } })
      }
      adviceId.current = null
      await reload()
    } catch (error) {
      fail(error)
      if (error instanceof WorkspaceError && ['REVISION_CONFLICT', 'PROPOSAL_STALE'].includes(error.code)) {
        adviceId.current = null
        try { await reload() } catch (refreshError) { fail(refreshError) }
      }
    }
    finally { if (alive.current) setBusy(null) }
  }
  const oaDirectConn = useMemo(() => {
    if (choice && choice.execution_site !== 'vwp' && choice.available) {
      const id = 'id' in choice ? choice.id : (choice.connection_id || connectionId || '')
      return { id, model: modelId || choice.model }
    }
    const alt = (data?.ai?.connections || []).find(c => c.execution_site !== 'vwp' && c.available && c.enabled && c.credential_ready !== false)
    if (alt) return { id: alt.id, model: alt.model }
    if (data?.ai?.enabled && data?.ai?.available && data?.ai?.execution_site !== 'vwp' && (!data?.ai?.connections || !data.ai.connections.length)) {
      return { id: '', model: modelId || data.ai.model }
    }
    return null
  }, [choice, connectionId, modelId, data?.ai])

  async function runQuickAnalyze() {
    if (!data || !group || !production) return
    setBusy('quick'); setError(''); setNotice('')
    try {
      const result = await request<QuickGroupAnalysis>(`${base}/quick-analyze`, {
        csrf: session.csrf,
        body: {
          expected_cluster_revision: group.cluster_revision,
          baseline_report_id: baselineReportId || null,
          ...(oaDirectConn?.id ? { connection_id: oaDirectConn.id } : {}),
          ...(oaDirectConn?.model ? { model_id: oaDirectConn.model } : {}),
        },
      })
      if (alive.current) setQuickAnalysis(result)
    } catch (err) {
      fail(err)
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  async function controlJob(action: 'cancel' | 'resume') {
    const job = data?.ai?.job
    if (!job || !production) return
    setBusy('job'); setError('')
    try {
      const body = action === 'resume' ? { request_id: crypto.randomUUID() } : {}
      await request(`/ai/jobs/${job.id}/${action}`, { csrf: session.csrf, body })
      resetPoll(job.id)
      await reload()
      if (alive.current) setNotice(action === 'cancel' ? t('AI 판정 작업 취소를 요청했습니다.') : t('중단 지점부터 AI 판정을 재개했습니다.'))
    } catch (error) { fail(error) }
    finally { if (alive.current) setBusy(null) }
  }

  if (!data) return <div className="ws-review-loading ws-studio-review" role="status" aria-busy={!error}>
    <CircleHelp size={20} /><p>{error || t('판정과 근거를 불러오는 중입니다.')}</p>
    {error && <Button variant="outline" onClick={() => { setError(''); reload(true).catch(fail) }}>{t('다시 조회')}</Button>}
  </div>
  const proposal = data.proposal
  // One click: save the AI proposal as this reviewer's judgment (same body as 제안 적용 → 판정 저장) and open the next group.
  const canAcceptProposal = !!onAdvance && !!proposal && data.can_review && !busy && !aiRunning && !proposal.stale && !!proposal.reason.trim()
    && data.current?.proposal_id !== proposal.id && (data.ready || proposal.conclusion === 'DEFER')
  async function acceptProposal() {
    if (!proposal || !canAcceptProposal) return
    edit()
    if (await submit(proposal.conclusion, proposal.reason, proposal.id, false)) onAdvance?.()
  }
  acceptKey.current = canAcceptProposal ? () => void acceptProposal() : null
  const legacyApproval = !data.current_stale && !!data.current?.reusable
  const exceptionIncomplete = exceptionEnabled && (!exceptionRule.trim() || !exceptionReason.trim() || !exceptionConditions.trim())
  return <div className="ws-judgment-workspace ws-studio-review">
    {strip ? <div className="ws-decide-strip" aria-label={t('그룹 판정')}>
      {data.current && !data.current_stale
        ? <Badge variant="outline" className={`ws-status ws-status-${data.current.conclusion.toLowerCase()}`}>{t('내 판정 {{labels}}', { labels: labels[data.current.conclusion] })}</Badge>
        : proposal ? <Badge variant="outline" className={`ws-status ws-status-${proposal.conclusion.toLowerCase()}`}>AI {labels[proposal.conclusion]}</Badge>
        : <Badge variant="secondary">{data.current_stale ? t('재검토') : t('AI 제안 없음')}</Badge>}
      <p className="ws-decide-reason" title={(data.current && !data.current_stale ? dataText(data.current.reason) : dataText(proposal?.reason)) || ''}>{(data.current && !data.current_stale ? dataText(data.current.reason) : dataText(proposal?.reason)) || (data.can_review ? t('AI 판정을 받거나 직접 PASS/FAIL을 고르세요.') : t('아직 판정이 없습니다.'))}</p>
      <div className="ws-decide-actions">
        {canAcceptProposal && proposal && <Button size="sm" onClick={() => void acceptProposal()} title={t('AI 제안을 내 판정으로 저장하고 다음 미검토 그룹으로 이동 (A)')}><Check size={14} />{t('{{labels}} 확정 · 다음', { labels: labels[proposal.conclusion] })}<kbd aria-hidden="true">A</kbd></Button>}
        {production && group && data.can_review && !proposal && <Button size="sm" variant="outline" onClick={propose} disabled={!!busy || !choice?.available || aiRunning || recoverableUnknown}><Sparkles size={14} />{aiRunning || busy === 'proposal' ? t('AI 판정 중…') : t('AI 판정')}</Button>}
        {data.can_review && (['PASS', 'FAIL', 'DEFER'] as Judgment[]).filter(value => !canAcceptProposal || value !== proposal?.conclusion).map(value => <Button key={value} size="sm" variant="ghost" className={`ws-decide-choice ws-decide-${value.toLowerCase()}`} disabled={!!busy || (!data.ready && value !== 'DEFER')}
          title={t('{{labels}}로 판정 — 근거를 적고 저장합니다', { labels: labels[value] })} onClick={() => { edit(); setConclusion(value); if (value === 'DEFER') setExceptionEnabled(false); if (!reason.trim() && proposal?.reason && value === proposal.conclusion) setReason(proposal.reason); setReasonEditing(true); setMore(true); window.setTimeout(() => document.getElementById(`${inputId}-reason`)?.focus(), 0) }}>{labels[value]}</Button>)}
        {data.can_review && <Button size="sm" variant="ghost" aria-expanded={more} onClick={() => setMore(value => !value)}><StableLabel reserve={[t('상세'), t('접기')]}>{more ? t('접기') : t('상세')}</StableLabel></Button>}
      </div>
    </div> : <>
    <header className="ws-studio-panel-heading"><div><h3>{t('판정과 근거')}</h3></div>{group && <Badge variant="outline">{t('분류 r{{clusterRevision}}', { clusterRevision: group.cluster_revision })}</Badge>}</header>
    {onAdvance && proposal && data.can_review && <div className="ws-decision-bar ws-oneclick-actions" aria-label={t('빠른 판정')}>
      <Badge variant="outline" className={`ws-status ws-status-${proposal.conclusion.toLowerCase()}`}>AI {labels[proposal.conclusion]}</Badge>
      {data.current?.proposal_id === proposal.id ? <span className="ws-muted">{t('이 제안으로 저장됨')}</span>
        : <Button size="sm" disabled={!canAcceptProposal} onClick={() => void acceptProposal()} title={t('AI 제안을 내 판정으로 저장하고 다음 미검토 그룹으로 이동 (A)')}><Check size={14} />{t('{{labels}}로 확정 · 다음', { labels: labels[proposal.conclusion] })}<kbd aria-hidden="true">A</kbd></Button>}
    </div>}
    </>}
    <Toast tone="error" message={error} onDismiss={() => setError('')} />
    <Toast message={notice} onDismiss={() => setNotice('')} />
    <div className={`ws-decide-more${strip && data.can_review ? ' ws-decide-panel' : ''}`} hidden={strip && !more && data.can_review}>
    {!group && <p className="ws-muted">{t('보고서 전체에 대한 별도 판정입니다. 그룹별 판정은 Sanity 검토 화면에서 진행하세요.')}</p>}
    {data.current_stale && <p className="ws-notice">{t('그룹 구성이 변경되었습니다. 이전 판정은 이력으로 보존되며 현재 그룹을 다시 검토해야 합니다.')}</p>}
    <div className="ws-judgment-summary ws-studio-meta-row"><div><span>{t('도구 판정')}</span><Badge variant="outline" className={`ws-status ws-status-${report.check_status.toLowerCase()}`}>{labels[toolResultStatus(report)]}</Badge></div><div><span>{t('사용자 판정')}</span><Badge variant="secondary">{data.current_stale ? t('재검토 · 이전 {{labels}}', { labels: labels[data.current!.conclusion] }) : data.current ? labels[data.current.conclusion] : t('미판정')}</Badge></div></div>
    {data.current && <RationaleDisclosure key={`current-reason:${data.current.id}:${!!data.current_stale}`} label={data.current_stale ? t('이전 판정 근거') : t('판정 근거')} reason={data.current.reason} />}
    {!data.current_stale && data.current?.exception && <div className="ws-review-current-exception" aria-label={t('현재 확정된 규칙 예외')}><ExceptionEvidence value={data.current.exception} /></div>}
    {production && group && data.current && <EvidenceSharing key={`evidence:${data.current.id}:${group.cluster_revision}`} base={base} stage="REVIEW" initialChoice={data.evidence_choice} onUpdated={updateEvidenceChoice} disabled={!!busy || aiRunning} onError={fail} />}
    {production && group && (
      <section className="ws-quick-analysis-card" aria-label={t('빠른 AI 원인 분석 및 판정 초안')}>
        <header className="ws-quick-analysis-head">
          <div>
            <h4><Zap size={15} />{t('빠른 원인 분석 · 초안 작성')}</h4>
            <p>{oaDirectConn ? t('OA AI 1회 호출 ({{model}}) · Anatomy + SDC + Diff 요약', { model: oaDirectConn.model }) : t('로컬 Anatomy + SDC + Diff 즉시 요약')}</p>
          </div>
          <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void runQuickAnalyze()}>
            {busy === 'quick' ? <LoaderCircle size={14} className="spin" /> : <Zap size={14} />}
            <StableLabel reserve={[t('다시 분석'), t('빠른 분석')]}>{busy === 'quick' ? t('분석 중…') : quickAnalysis ? t('다시 분석') : t('빠른 분석')}</StableLabel>
          </Button>
        </header>
        {quickAnalysis && (
          <div className="ws-quick-analysis-body">
            <div className="ws-quick-analysis-badges">
              <Badge variant={quickAnalysis.risk === 'HIGH' ? 'destructive' : quickAnalysis.risk === 'MEDIUM' ? 'secondary' : 'outline'}>
                {t('위험도 {{risk}}', { risk: quickAnalysis.risk })}
              </Badge>
              <Badge variant="outline" className={`ws-status ws-status-${quickAnalysis.suggested_conclusion.toLowerCase()}`}>
                {t('권장 {{labels}}', { labels: labels[quickAnalysis.suggested_conclusion] })}
              </Badge>
              <span className="ws-quick-analysis-meta">
                {quickAnalysis.mode === 'ai' ? `AI · ${quickAnalysis.model || 'OA'}` : quickAnalysis.ai_fallback ? t('로컬 요약 (AI 일시 폴백)') : t('로컬 즉시 요약')}
                {quickAnalysis.sdc_snippet_count > 0 ? ` ${t('· SDC {{count}}건 참조', { count: quickAnalysis.sdc_snippet_count })}` : ''}
              </span>
            </div>
            <strong className="ws-quick-analysis-headline">{dataText(quickAnalysis.headline)}</strong>
            <p className="ws-quick-analysis-cause">{dataText(quickAnalysis.root_cause)}</p>
            {quickAnalysis.historical_comparison && (
              <p className="ws-quick-analysis-history">{dataText(quickAnalysis.historical_comparison)}</p>
            )}
            {quickAnalysis.check_points.length > 0 && (
              <ul className="ws-quick-analysis-checks">
                {quickAnalysis.check_points.map((pt, idx) => (
                  <li key={idx}><AlertTriangle size={12} /><span>{dataText(pt)}</span></li>
                ))}
              </ul>
            )}
            {data.can_review && (
              <div className="ws-quick-analysis-actions">
                <small>{t('초안을 폼에 채운 뒤 사람이 최종 확인·저장합니다.')}</small>
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={!!busy || (!data.ready && quickAnalysis.suggested_conclusion !== 'DEFER')}
                  onClick={() => {
                    edit()
                    setConclusion(data.ready ? quickAnalysis.suggested_conclusion : 'DEFER')
                    setReason(quickAnalysis.draft_reason)
                    setReasonEditing(true)
                    setProposalId(null)
                    if (quickAnalysis.suggested_conclusion === 'DEFER') setExceptionEnabled(false)
                    setNotice(t('빠른 분석 초안을 판정 폼에 채웠습니다. 내용을 확인한 뒤 판정 저장을 누르세요.'))
                  }}
                >
                  <Check size={14} />{t('초안을 판정 폼에 채우기')}
                </Button>
              </div>
            )}
          </div>
        )}
      </section>
    )}
    <section className="ws-review-advice ws-studio-ai-card" aria-label={t('AI review와 누적 기준 제안')}>
      <header className="ws-studio-ai-title"><div><h4><Sparkles size={16} />{t('AI 판정 제안')}</h4>{(!production || !group || !data.can_review || !data.ai?.enabled) && <p>{production ? group ? data.ai?.enabled ? `OA AI · ${modelId}` : t('OA AI 연결 설정이 필요합니다.') : t('분류 확정 후 각 그룹에서 AI 판정을 요청하세요.') : t('사내 AI 미연결 · 확정 사례 참고 엔진')}</p>}</div>
        {production && group && data.can_review && (compact ? <details className="ws-ai-settings"><summary>{t('AI 설정')} <code>{modelId || t('기본')}</code></summary><AiModelSelect ai={data.ai} connectionValue={connectionId} onConnectionChange={chooseConnection} value={modelId} onChange={setSelectedModel} disabled={!!busy || aiRunning} label={t('판정 AI 모델')} /></details> : <AiModelSelect ai={data.ai} connectionValue={connectionId} onConnectionChange={chooseConnection} value={modelId} onChange={setSelectedModel} disabled={!!busy || aiRunning} label={t('판정 AI 모델')} />)}
        <Button variant="outline" size="sm" onClick={propose} disabled={!!busy || !data.can_review || production && (!group || !choice?.available || aiRunning || recoverableUnknown)}><RefreshCw size={14} className={aiRunning ? 'ws-spin' : undefined} />{production ? aiRunning || busy === 'proposal' ? t('AI 판정 중…') : t('AI 판정 받기') : busy === 'proposal' ? t('기준 확인 중…') : t('판정 제안 받기')}</Button>
      </header>
      {production && data.can_review && data.ai?.enabled && !data.ai.supported && <p className="ws-notice">{t('분류 확정과 전체 로그·필수 근거의 준비 상태를 확인해 주세요.')}</p>}
      <WorkspaceAiNotices production={production} ai={data.ai} choice={choice} stage="review" />
      {production && data.ai?.job && <div className="ws-studio-ai-job">
        <p role="status" className={['FAILED', 'STALE', 'UNKNOWN'].includes(data.ai.job.status) ? 'ws-error' : 'ws-muted'}>{aiExecutionLabel(data.ai.job)} · {aiJobMessage(data.ai.job)}{aiRunning && pollPaused && ` ${t('상태 자동 조회를 멈췄습니다. 아래 버튼으로 확인을 이어갈 수 있습니다.')}`}</p>
        {aiRunning && data.ai.job.progress?.round_total ? <progress className="ws-inline-ai-progress" max={data.ai.job.progress.round_total} value={data.ai.job.progress.round_completed ?? 0} /> : null}
        <div className="ws-inline-job-actions">
          <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => { resetPoll(); reload().catch(fail) }}>{t('상태 다시 조회')}</Button>
          {aiRunning && data.can_review && <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => void controlJob('cancel')}>{t('작업 취소')}</Button>}
          {data.ai.job.resumable && ['FAILED', 'CANCELLED'].includes(data.ai.job.status) && data.can_review && <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void controlJob('resume')}>{t('중단 지점부터 재개')}</Button>}
        </div>
      </div>}
      {production && data.ai?.job && <UnknownBatchRecovery job={data.ai.job} disabled={!data.can_review || !!busy} onAccessDenied={() => { bumpEpoch(); setData(null) }} onRefresh={() => { bumpEpoch(); void reload().catch(fail) }} />}
      {proposal ? <div className="ws-review-proposal ws-studio-ai-result">
        <PreservedCitations files={report.preserved_sources} citations={proposal.model_metadata?.preserved_citations} sources={proposal.model_metadata?.preserved_citation_sources} target="review" />
        <div className="ws-studio-ai-verdict"><Badge variant="outline" className={`ws-status ws-status-${proposal.conclusion.toLowerCase()}`}>{t('제안 {{labels}}', { labels: labels[proposal.conclusion] })}</Badge><span>{proposal.model_called ? t('AI 모델 · {{modelMetadata}}', { modelMetadata: proposal.model_metadata ? aiExecutionLabel(proposal.model_metadata) : proposal.advisor }) : t('확정 기준 참고 엔진')} · {time(proposal.at)}</span></div>
        <RationaleDisclosure key={`proposal-reason:${proposal.id}`} label={t('AI 판정 근거')} reason={proposal.reason} />
        {data.current?.proposal_id === proposal.id ? <p className="ws-muted">{t('이 제안에 대한 사용자 판정을 {{labels}}로 저장했습니다. 수정 내역은 아래 이력에서 확인할 수 있습니다.', { labels: labels[data.current.conclusion] })}</p> : proposal.stale && <p className="ws-error">{t('판정 또는 참고 기준이 변경되었습니다. 제안을 다시 받아 주세요.')}</p>}
        <div className="ws-studio-ai-references">
          {!!proposal.evidence_ids?.length && <details><summary>{t('이번 로그의 직접 근거 {{count}}건', { count: proposal.evidence_ids.length })}</summary><ul>{proposal.evidence_ids.map(id => <li key={id}><code>{id}</code></li>)}</ul></details>}
          {!!proposal.criterion_ids?.length && <details><summary>{t('적용한 점검 기준 {{count}}건', { count: proposal.criterion_ids.length })}</summary><ul>{proposal.criterion_ids.map(id => <li key={id}><code>{id}</code></li>)}</ul></details>}
          {proposal.references.length > 0 && <details><summary>{t('{{production}} {{count}}건', { production: production ? t('AI가 인용한 공유 확정 사례') : t('참고한 확정 기준'), count: proposal.references.length })}</summary>{production && <p className="ws-muted">{t('과거 확정 근거를 참고하며 원문은 기존 조회 권한을 따릅니다.')}</p>}{proposal.references.map(reference => <CaseEvidence key={reference.id} value={reference} report={report} version={version} />)}</details>}
        </div>
        <div className="ws-studio-ai-apply">{!onAdvance && <small>{t('사용자 판정 저장 시 확정됩니다.')}</small>}{data.can_review && <Button variant={onAdvance ? 'ghost' : 'outline'} size="sm" disabled={!!busy || !!proposal.stale || aiRunning} onClick={() => { edit(); setConclusion(proposal.conclusion); setReason(proposal.reason); setReasonEditing(true); setProposalId(proposal.id); if (proposal.conclusion === 'DEFER') setExceptionEnabled(false) }}><Check size={14} />{t('제안 적용')}</Button>}</div>
      </div> : <p className="ws-studio-empty-note">{t('AI 판정을 받거나 직접 사용자 판정을 기록하세요.')}</p>}
    </section>
    {data.can_review ? <form className="ws-human-review ws-studio-human-form" onSubmit={save} aria-label={t('사용자 판정 기록')}>
      <div className="ws-studio-form-heading"><h4><UserRound size={16} />{t('사용자 판정')}</h4><span>{t('최종 확정')}</span></div>
      {!data.ready && <p className="ws-review-incomplete">{t('검사 근거가 미수신 또는 미완료입니다. 현재는 보류만 기록할 수 있습니다.')}</p>}
      <fieldset disabled={!!busy}><legend>{t('검토 결과')}</legend>
        <RadioGroup className="ws-judgment-options" name="human-judgment" value={conclusion} disabled={!!busy} onValueChange={value => { edit(); setConclusion(value as Judgment); if (value === 'DEFER') setExceptionEnabled(false) }} aria-label={t('검토 결과')}>
          {(['PASS', 'FAIL', 'DEFER'] as Judgment[]).map(value => <label key={value} htmlFor={`${inputId}-${value}`} className="ws-studio-decision-choice" data-state={conclusion === value ? 'checked' : 'unchecked'} data-verdict={value.toLowerCase()}><RadioGroupItem id={`${inputId}-${value}`} value={value} disabled={!data.ready && value !== 'DEFER'} /><span>{labels[value]}</span></label>)}
        </RadioGroup>
      </fieldset>
      {data.current && !data.current_stale && <Button type="button" variant="ghost" size="sm" aria-expanded={reasonEditing} aria-controls={`${inputId}-reason-editor`} disabled={!!busy} onClick={() => setReasonEditing(value => !value)}>{reasonEditing ? t('판정 근거 편집 접기') : t('판정 근거 수정')}</Button>}
      <div id={`${inputId}-reason-editor`} className="ws-judgment-reason-editor" hidden={!!data.current && !data.current_stale && !reasonEditing}><div className="ws-review-field"><div className="ws-studio-field-label"><span className="ws-studio-field-title"><label htmlFor={`${inputId}-reason`}>{t('판정 근거')}</label><span className="ws-studio-field-required" aria-hidden="true">*</span></span><span>{reason.length.toLocaleString()} / 2,000</span></div><Textarea id={`${inputId}-reason`} value={reason} maxLength={2000} required disabled={!!busy} onChange={event => { edit(); setReason(event.target.value) }} placeholder={t('판정에 적용한 조건, 확인 내용 및 예외를 입력하세요.')} /></div></div>
      <p className="ws-studio-memory-note">{production ? t('판정 저장 후 AI 등록을 켠 근거만 다음 AI의 참고 사례로 사용합니다.') : t('원본 도구 결과와 별도로 검토 결과와 근거를 기록합니다.')}</p>
      <section className="ws-review-exception-settings" aria-label={t('규칙 예외 기록')}>
        <label className="ws-review-checkbox"><input type="checkbox" checked={exceptionEnabled} disabled={!!busy || conclusion === 'DEFER' || !data.ready} onChange={event => { edit(); setExceptionEnabled(event.target.checked) }} />{t('이번 판정을 규칙 예외로 기록')}</label>
        {exceptionEnabled && <div className="ws-review-exception-fields">
          <p className="ws-muted">{t('다음 AI가 예외 조건을 다시 확인합니다. 이 기록만으로 새 로그를 자동 통과시키지 않습니다.')}</p>
          <div className="ws-review-field"><label htmlFor={`${inputId}-exception-rule`}>{t('예외 대상 규칙')}</label><Input id={`${inputId}-exception-rule`} value={exceptionRule} maxLength={500} required disabled={!!busy} onChange={event => { edit(); setExceptionRule(event.target.value) }} placeholder={t('예외로 판단한 점검 규칙')} /></div>
          <div className="ws-review-field"><label htmlFor={`${inputId}-exception-reason`}>{t('예외 사유')}</label><Textarea id={`${inputId}-exception-reason`} value={exceptionReason} maxLength={2000} required disabled={!!busy} onChange={event => { edit(); setExceptionReason(event.target.value) }} placeholder={t('이번 판정을 규칙 예외로 보는 이유')} /></div>
          <div className="ws-review-field"><label htmlFor={`${inputId}-exception-conditions`}>{t('예외가 성립하는 조건')}</label><Textarea id={`${inputId}-exception-conditions`} value={exceptionConditions} maxLength={2000} required disabled={!!busy} onChange={event => { edit(); setExceptionConditions(event.target.value) }} placeholder={t('다음 보고서에서 다시 확인해야 할 적용 범위와 조건')} /></div>
          <small>{t('조건은 사람과 AI가 검토할 설명입니다. 실행 가능한 자동 판정 규칙이 아닙니다.')}</small>
        </div>}
        {conclusion === 'DEFER' && <p className="ws-muted">{t('보류는 규칙 예외로 기록하지 않습니다.')}</p>}
      </section>
      {legacyApproval && <p className="ws-notice ws-review-legacy-note">{t('이 판정에는 이전 참고 엔진의 동일 조건 규칙 적용 승인이 남아 있습니다. 예외·보류로 저장하면 기존 조건 일치 규칙 적용 승인은 해제됩니다. 이전 승인은 이력에 남습니다.')}</p>}
      {production && group && conclusion !== 'DEFER' && <label className="ws-review-checkbox"><input type="checkbox" checked={registerEvidence} disabled={!!busy} onChange={event => { edit(); setRegisterEvidence(event.target.checked) }} />{t('저장 시 이 판정 근거를 AI 참고 사례로 함께 등록')}</label>}
      <div className="ws-human-review-actions ws-studio-form-footer"><span><UserRound size={14} />{session.user.name}</span><Button type="submit" disabled={!!busy || !reason.trim() || exceptionIncomplete}><Check size={15} />{busy === 'save' ? t('저장 중…') : t('판정 저장')}</Button></div>
    </form> : <p className="ws-review-readonly">{data.blocked_reason ? t('분류 확정 후 현재 그룹의 판정을 기록할 수 있습니다. 이전 판정은 아래 이력에서 확인하세요.') : production ? t('조회 전용입니다. 프로젝트 멤버의 현재 수정 권한을 확인해 주세요.') : t('조회 전용입니다. 이 블록 담당자가 사용자 판정과 기준을 확정합니다.')}</p>}
    <details className="ws-review-records" onToggle={e => { if (e.currentTarget.open) loadCasesOnDemand() }}><summary><History size={15} />{t('참고 사례와 이전 판정')}</summary>
      <p className="ws-muted">{production ? (data.cases_loaded === false ? (casesLoading ? t('관련 확정 사례 후보를 조회 중입니다…') : t('현재 AI 제안의 인용 사례 {{count}}건', { count: proposal?.references.length || 0 })) : t('이번 조회에서 선정한 관련 후보 {{caseCount}}건 · 현재 AI 제안의 인용 사례 {{referenceCount}}건', { caseCount: data.case_count, referenceCount: proposal?.references.length || 0 })) : t('참고 사례 {{caseCount}}건 · 재사용 기준 {{reusableCount}}건', { caseCount: data.case_count, reusableCount: data.reusable_count })}{group && ` ${t('· 분류 개정 {{clusterRevision}}', { clusterRevision: group.cluster_revision })}`}</p>
      <details className="ws-review-cases" onToggle={e => { if (e.currentTarget.open) loadCasesOnDemand() }}><summary><BookOpen size={15} />{production ? (data.cases_loaded === false ? (casesLoading ? t('관련 공유 확정 사례 후보 조회 중…') : t('이번 조회의 관련 공유 확정 사례 후보 보기')) : t('이번 조회의 관련 공유 확정 사례 후보 {{count}}건', { count: data.case_count })) : t('누적된 확정 사례 {{count}}건', { count: data.case_count })}</summary><p>{production ? t('모든 블록·revision·ECO의 확정 기록에서 관련성에 따라 한도 내로 선정한 후보이며 DB 전체 누적 건수가 아닙니다. 출처와 이번 조건의 차이를 확인해 다시 판단합니다. 과거 확정 근거를 참고하며 원문은 기존 조회 권한을 따릅니다. 보류·정정 전 판정은 현재 정답 후보에서 제외합니다.') : t('현재 조건과 호환되는 다른 보고서의 최신 확정 사례입니다. 보류·정정 전 판정은 재사용하지 않습니다.')}</p>{casesLoading ? <p className="ws-muted" role="status">{t('관련 확정 사례를 조회 중입니다…')}</p> : data.cases.length ? data.cases.map(value => <CaseEvidence key={value.id} value={value} report={report} version={version} />) : <p className="ws-muted">{production ? t('이번 조회에서 선정된 관련 확정 사례가 없습니다.') : t('아직 참고할 다른 확정 사례가 없습니다.')}</p>}{data.case_count > data.cases_displayed && <p>{production ? t('선정 후보 {{caseCount}}건 중 {{casesDisplayed}}건을 표시합니다. 실제 AI가 인용한 사례는 제안의 출처에서 확인하세요.', { caseCount: data.case_count, casesDisplayed: data.cases_displayed }) : t('총 {{caseCount}}건 중 최근 {{casesDisplayed}}건을 표시합니다. 기준 적용은 전체 조회 범위를 사용합니다.', { caseCount: data.case_count, casesDisplayed: data.cases_displayed })}</p>}</details>
      <section className="ws-human-history" aria-label={t('사용자 판정 이력')}><h4>{t('사용자 판정 이력')}</h4>{data.history.length ? data.history.map(value => <article key={value.id}><header><Badge variant="outline" className={`ws-status ws-status-${value.conclusion.toLowerCase()}`}>{t('{{event}} · 개정 {{revision}}', { event: labels[value.conclusion], revision: value.revision })}</Badge><span>{value.actor.name} · {time(value.at)}</span></header><p>{dataText(value.reason)}</p>{value.exception && <ExceptionEvidence value={value.exception} />}{value.reusable && <small>{t('이전 참고 엔진의 동일 조건 규칙 적용 승인: {{criteria}}', { criteria: value.criteria })}</small>}{value.proposal_conclusion && <small>{t('제안 {{labels}} → 사용자 {{labels2}} · {{proposalAgreed}}', { labels: labels[value.proposal_conclusion], labels2: labels[value.conclusion], proposalAgreed: value.proposal_agreed ? t('일치') : t('사용자 수정') })}</small>}</article>) : <p className="ws-muted">{t('아직 기록된 판정이 없습니다.')}</p>}</section>
    </details>
    </div>
  </div>
}

function CaseEvidence({ value, report, version }: { value: ReviewCase; report: WorkspaceReport; version?: WorkspaceVersion }) {
  const { t } = useTranslation()
  return <article className="ws-case-evidence"><header><strong>{value.report_id} · {labels[value.conclusion]}</strong><span>{t('{{event}} · 개정 {{revision}}', { event: value.actor.name, revision: value.revision })}</span></header><p>{dataText(value.reason)}</p>{value.exception && <ExceptionEvidence value={value.exception} />}{value.criteria && value.criteria !== value.reason && <p>{t('적용 기준: {{criteria}}', { criteria: value.criteria })}</p>}<dl>{Object.entries(value.conditions).map(([key, condition]) => <div key={key}><dt>{factNames[key] || key}</dt><dd>{condition}</dd></div>)}</dl><CaseSource value={value} report={report} version={version} />{value.group_id && <small>{t('그룹 {{label}} · clustering 개정 {{clusterRevision}}', { label: dataText(value.group_snapshot?.label) || value.group_id, clusterRevision: value.cluster_revision })}</small>}<small>{t('원본 SHA-256 {{sourceSha256}}', { sourceSha256: value.source_sha256 })}</small><small>{t('공유 확정 사례 · 이번 로그와 조건을 확인해 다시 판단')}</small>{value.reusable && <small>{t('이전 참고 엔진의 동일 조건 규칙 적용 승인 이력')}</small>}</article>
}

function ExceptionEvidence({ value }: { value: NonNullable<ReviewCase['exception']> }) {
  const { t } = useTranslation()
  return <section className="ws-review-exception-evidence" aria-label={t('규칙 예외 근거')}><Badge variant="outline">{t('규칙 예외')}</Badge><dl><div><dt>{t('대상 규칙')}</dt><dd>{value.rule}</dd></div><div><dt>{t('예외 사유')}</dt><dd>{dataText(value.reason)}</dd></div><div><dt>{t('성립 조건')}</dt><dd>{value.conditions}</dd></div></dl></section>
}
