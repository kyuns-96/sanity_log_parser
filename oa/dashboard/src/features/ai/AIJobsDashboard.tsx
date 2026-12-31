import { useEffect, useRef, useState } from 'react'
import { Activity, ArrowUpRight, CheckCircle2, Clock3, RefreshCw, Server, ShieldAlert, Trash2 } from 'lucide-react'
import { appUrl } from '@/lib/appUrl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { aiExecutionLabel, aiJobActive, aiJobParallel, aiJobMessage, aiValidationMessage, WorkspaceError, workspaceRequest, workspaceTime } from '@/features/workspace/workspaceApi'
import type { CodexJob } from '@/features/workspace/workspaceApi'
import UnknownBatchRecovery from './UnknownBatchRecovery'
import './ai.css'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

type Job = CodexJob & { observed_at: string; phase?: string; can_cancel: boolean; can_resume?: boolean; report: { project_id: string; block_id: string; version_id: string; report_id: string; group_id: string | null; item_id: string; family: string } }
type WorkerStatus = { site: string; online: boolean; last_seen: string | null }
type Snapshot = { items: Job[]; worker: WorkerStatus; workers?: { oa: WorkerStatus; vwp: WorkerStatus }; server_time: string }
const phases: Record<string, string> = { get QUEUED() { return i18n.t('작업자 대기') }, get PREPARING() { return i18n.t('전체 입력 준비') }, get SENDING() { return i18n.t('서버로 요청 전송 중') }, get SERVER_RESPONDED() { return i18n.t('서버 응답 수신 중') }, get RESPONSE_RECEIVED() { return i18n.t('응답 수신 완료') }, get VALIDATING() { return i18n.t('응답·근거 검증') }, get TEXT() { return i18n.t('보존 본문 분석') }, get TEXT_MERGE() { return i18n.t('본문 분석 통합') }, get CLASSIFY() { return i18n.t('로그 분류') }, get MERGE() { return i18n.t('그룹 통합') }, get REVIEW() { return i18n.t('그룹 판정') }, get REVIEW_MERGE() { return i18n.t('판정 통합') } }
const statuses: Record<string, string> = { get PENDING() { return i18n.t('대기') }, get RUNNING() { return i18n.t('처리 중') }, get RESULT_READY() { return i18n.t('저장 검증') }, get COMPLETED() { return i18n.t('완료') }, get FAILED() { return i18n.t('실패') }, get STALE() { return i18n.t('입력 변경') }, get UNKNOWN() { return i18n.t('결과 확인 필요') }, get CANCELLED() { return i18n.t('취소됨') } }
const seconds = (value: number) => value < 60 ? i18n.t('{{count}}초', { count: Math.max(0, value).toFixed(1) }) : i18n.t('{{value}}분 {{value2}}초', { value: Math.floor(value / 60), value2: Math.round(value % 60) })

export default function AIJobsDashboard() {
  const { t } = useTranslation()
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [clock, setClock] = useState(Date.now())
  const [offset, setOffset] = useState(0)
  const [cancelling, setCancelling] = useState('')
  const [resuming, setResuming] = useState('')
  const [deleting, setDeleting] = useState('')
  const [removeTarget, setRemoveTarget] = useState<Job | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const deletedJobs = useRef(new Set<string>())
  // Reuse the same id if the response is lost: the server can safely resolve
  // a request that may already have committed without starting another cycle.
  const resumeRequests = useRef(new Map<string, string>())
  const accessEpoch = useRef(0)
  function clearAccessSnapshot() {
    accessEpoch.current++
    resumeRequests.current.clear()
    deletedJobs.current.clear()
    setRemoveTarget(null); setDeleteError('')
    setSnapshot(null)
  }
  const accessDenied = (e: unknown) => e instanceof WorkspaceError && (e.status === 401 || e.status === 403 || ['UNAUTHORIZED', 'FORBIDDEN', 'ACCOUNT_NOT_LINKED', 'ACCOUNT_DISABLED', 'NOT_FOUND', 'RESOURCE_NOT_FOUND'].includes(e.code))
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let polling = false
    async function poll() {
      if (controller.signal.aborted || polling) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      polling = true
      let delay = 15000
      const epoch = accessEpoch.current
      try {
        const value = await workspaceRequest<Snapshot>('/ai/jobs', { signal: controller.signal })
        if (controller.signal.aborted) return
        if (epoch === accessEpoch.current) {
          setSnapshot({ ...value, items: value.items.filter(job => !deletedJobs.current.has(job.id)) }); setOffset(Date.parse(value.server_time) - Date.now()); setError('')
          if (value.items.some(aiJobActive)) delay = 5000
        }
      } catch (e) {
        if (controller.signal.aborted) return
        if (epoch === accessEpoch.current) {
          if (accessDenied(e)) clearAccessSnapshot()
          setError(e instanceof Error ? e.message : i18n.t('작업 현황을 조회하지 못했습니다.'))
        }
      } finally {
        polling = false
      }
      if (!controller.signal.aborted && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
        clearTimeout(timer)
        timer = setTimeout(() => { void poll() }, delay)
      }
    }
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        clearTimeout(timer)
      } else {
        clearTimeout(timer)
        void poll()
      }
    }
    void poll()
    document.addEventListener('visibilitychange', onVisibility, { passive: true })
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [reload])
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null
    const startClock = () => {
      if (timer !== null) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setClock(Date.now())
      timer = setInterval(() => setClock(Date.now()), 1000)
    }
    const stopClock = () => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') stopClock()
      else startClock()
    }
    startClock()
    document.addEventListener('visibilitychange', onVisibility, { passive: true })
    return () => {
      stopClock()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  async function cancel(job: Job) {
    setCancelling(job.id)
    try { await workspaceRequest(`/ai/jobs/${encodeURIComponent(job.id)}/cancel`, { body: {} }); setReload(v => v + 1) }
    catch (e) { if (accessDenied(e)) clearAccessSnapshot(); setError(e instanceof Error ? e.message : t('취소하지 못했습니다.')) }
    finally { setCancelling('') }
  }
  async function resume(job: Job) {
    if (!job.can_resume || !job.resumable || !['FAILED', 'CANCELLED'].includes(job.status) || resuming || cancelling) return
    const requestId = resumeRequests.current.get(job.id) || crypto.randomUUID()
    resumeRequests.current.set(job.id, requestId)
    setResuming(job.id); setError('')
    try {
      await workspaceRequest(`/ai/jobs/${encodeURIComponent(job.id)}/resume`, { body: { request_id: requestId } })
      resumeRequests.current.delete(job.id)
      setReload(v => v + 1)
    } catch (e) {
      if (accessDenied(e)) clearAccessSnapshot()
      setError(e instanceof WorkspaceError && e.code === 'NETWORK_ERROR'
        ? t('재개 요청 결과를 확인하지 못했습니다. 다시 누르면 같은 요청으로 확인합니다.')
        : e instanceof Error ? e.message : t('작업을 재개하지 못했습니다.'))
    } finally { setResuming('') }
  }
  async function removeJob() {
    const job = removeTarget
    if (!job?.can_delete || deleting || cancelling || resuming) return
    const epoch = accessEpoch.current
    setDeleting(job.id); setDeleteError('')
    try {
      await workspaceRequest(`/ai/jobs/${encodeURIComponent(job.id)}/delete`, { body: {} })
      if (epoch !== accessEpoch.current) return
      deletedJobs.current.add(job.id)
      resumeRequests.current.delete(job.id)
      setSnapshot(value => value ? { ...value, items: value.items.filter(item => item.id !== job.id) } : value)
      setRemoveTarget(null); setReload(value => value + 1)
    } catch (e) {
      if (epoch !== accessEpoch.current) return
      if (accessDenied(e)) { clearAccessSnapshot(); setError(e instanceof Error ? e.message : t('삭제 권한을 확인하지 못했습니다.')) }
      else setDeleteError(e instanceof WorkspaceError && e.code === 'NETWORK_ERROR'
        ? t('삭제 요청 결과를 확인하지 못했습니다. 다시 누르면 같은 작업의 삭제 상태를 확인합니다.')
        : e instanceof Error ? e.message : t('작업을 삭제하지 못했습니다.'))
    } finally { setDeleting('') }
  }
  const jobs = snapshot?.items || []
  const oaWorker = snapshot?.workers?.oa
  const vwpWorker = snapshot?.workers?.vwp ?? snapshot?.worker
  const workerForJob = (job: Job): WorkerStatus | undefined => {
    const site = job.worker_site === 'oa' ? 'oa' : 'vwp'
    return snapshot?.workers?.[site] ?? snapshot?.worker
  }
  const activeSites = new Set(jobs.filter(aiJobActive).map(job => (job.worker_site === 'oa' ? 'oa' : 'vwp')))
  const offlineWarnings: { label: string; lastSeen: string | null }[] = []
  if (snapshot) {
    if (snapshot.workers) {
      if (!snapshot.workers.oa.online && (activeSites.has('oa') || !snapshot.workers.vwp.online)) {
        offlineWarnings.push({ label: 'OA', lastSeen: snapshot.workers.oa.last_seen })
      }
      if (!snapshot.workers.vwp.online && (activeSites.has('vwp') || !snapshot.workers.oa.online)) {
        offlineWarnings.push({ label: 'VWP', lastSeen: snapshot.workers.vwp.last_seen })
      }
    } else if (!snapshot.worker.online) {
      offlineWarnings.push({ label: 'VWP', lastSeen: snapshot.worker.last_seen })
    }
  }
  return <section className="ai-jobs" aria-label={t('AI 작업 현황')}>
    <header className="ai-jobs-header"><div><span className="ai-jobs-eyebrow"><Activity size={14} />LIVE ACTIVITY</span><h2>{t('최근 요청')} <span>{t('{{count}}개 진행 중', { count: jobs.filter(aiJobActive).length })}</span></h2><p>{t('내가 요청한 최근 작업 · 실제 처리 내역을 자동으로 갱신합니다.')}</p></div><div className="ai-jobs-tools">{oaWorker && <span className={`ai-worker-health ${oaWorker.online && !error ? 'online' : ''}`}><i /><Server size={13} />{t('OA 작업자 {{online}}', { online: error ? t('확인 불가') : oaWorker.online ? t('연결됨') : t('응답 없음') })}</span>}<span className={`ai-worker-health ${vwpWorker?.online && !error ? 'online' : ''}`}><i /><Server size={13} />{t('VWP 작업자 {{online}}', { online: error ? t('확인 불가') : vwpWorker ? vwpWorker.online ? t('연결됨') : t('응답 없음') : t('확인 중') })}</span><Button variant="outline" size="sm" aria-label={t('AI 작업 현황 새로고침')} onClick={() => setReload(v => v + 1)}><RefreshCw size={14} />{t('새로고침')}</Button></div></header>
    {error && <p className="ai-jobs-warning" role="alert">{error}{snapshot ? ` ${t('마지막으로 수신한 상태를 표시합니다.')}` : ''}</p>}
    {offlineWarnings.map(w => <p key={w.label} className="ai-jobs-warning"><ShieldAlert size={15} />{t('{{label}} 작업자 응답이 없습니다. 마지막 수신 {{lastSeen}} · 요청을 중복 실행하지 말고 작업자를 확인해 주세요.', { label: w.label, lastSeen: workspaceTime(w.lastSeen) })}</p>)}
    {!snapshot && !error ? <p className="ai-jobs-empty" role="status">{t('AI 작업 현황을 불러오는 중…')}</p> : !snapshot ? null : !jobs.length ? <div className="ai-jobs-empty"><Activity size={22} /><div><strong>{t('아직 요청한 AI 작업이 없습니다.')}</strong><p>{t('로그 분류나 그룹 판정을 실행하면 진행 상황이 여기에 표시됩니다.')}</p></div></div> : <div className="ai-jobs-grid">{jobs.map(job => {
      const active = aiJobActive(job)
      const p = job.progress
      const parallel = aiJobParallel(job)
      const stopping = active && parallel && p?.cancel_requested === true
      const roundTotal = p?.round_total || 0
      const roundCompleted = p?.round_completed || 0
      const percent = job.status === 'COMPLETED' ? 100 : roundTotal ? Math.min(100, Math.floor(roundCompleted * 100 / roundTotal)) : undefined
      const validMetric = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
      const rawMeasured = p ? p.average_call_seconds : job.call_seconds
      const measured = validMetric(rawMeasured) ? rawMeasured : null
      const nextRetry = job.retry_after || p?.retry_after
      const retries = p?.child_retries ?? job.retry_count ?? 0
      const retryLimit = p?.retry_limit ?? job.retry_limit
      const jobWorkerOnline = Boolean(workerForJob(job)?.online)
      const moving = active && (job.status !== 'PENDING' || job.preparation_phase === 'PREPARING') && !stopping && !nextRetry && jobWorkerOnline && !error && deleting !== job.id
      const validCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      const rawEta = active && (!parallel || job.status === 'RUNNING') && !stopping && !nextRetry && jobWorkerOnline && !error ? parallel ? p?.wall_stage_eta_seconds : p?.stage_eta_seconds : null
      const etaBase = Date.parse(parallel ? p?.wall_measured_at || '' : job.observed_at)
      const etaAt = validMetric(rawEta) && Number.isFinite(etaBase) ? etaBase + rawEta * 1000 : null
      const elapsed = Math.max(0, ((job.finished_at ? Date.parse(job.finished_at) : clock + offset) - Date.parse(job.created_at)) / 1000)
      const phase = !active ? statuses[job.status] : stopping ? t('취소 요청됨') : nextRetry ? parallel ? t('일부 배치 재시도 대기') : t('AI 요청 재시도 대기') : parallel ? phases[p?.phase || ''] || t('배치 처리') : phases[job.preparation_phase || ''] || phases[job.phase || ''] || phases[p?.phase || ''] || (job.status === 'PENDING' ? t('작업자 대기') : job.status === 'RESULT_READY' ? t('현재 입력과 저장 결과 검증') : active ? t('전체 로그 검토') : statuses[job.status])
      const params = new URLSearchParams({ page: 'workbench', project: job.report.project_id, block: job.report.block_id, version: job.report.version_id, tab: 'reports', review: job.report.report_id, item: job.report.item_id })
      if (job.report.group_id) params.set('group', job.report.group_id)
      return <article key={job.id} className={`ai-job-card ai-job-${job.status.toLowerCase()}`} data-moving={moving || undefined} aria-label={`${job.report.item_id} ${statuses[job.status]}`}>
        <div className="ai-job-top"><span className="ai-job-kind">{job.report.group_id ? t('그룹 AI 판정') : t('AI 로그 분류')} · {job.report.family}</span><div className="ai-job-top-actions"><span className="ai-job-status">{job.status === 'COMPLETED' ? <CheckCircle2 size={13} /> : job.status === 'UNKNOWN' ? <ShieldAlert size={13} /> : <i />}{statuses[job.status]}</span><Button className="ai-job-delete" size="icon" variant="ghost" aria-label={t('{{itemId}} 작업 삭제', { itemId: job.report.item_id })} title={job.can_delete ? t('작업과 실행 기록 삭제') : job.delete_error ? t('작업 기록 삭제를 사용하려면 운영 설정을 확인해 주세요.') : t('이 작업을 삭제할 권한이 없습니다.')} disabled={!job.can_delete || !!deleting || !!resuming || !!cancelling} onClick={() => { setRemoveTarget(job); setDeleteError('') }}><Trash2 size={14} /></Button></div></div>
        <h3>{job.report.item_id}</h3><p className="ai-job-model">{aiExecutionLabel(job)}</p>
        <div className="ai-job-stage"><span>{phase}</span><strong>{percent != null ? `${percent}%` : t('진행률 대기')}</strong></div>
        <div className="ai-job-progress"><progress aria-label={t('{{itemId}} 현재 단계 진행률', { itemId: job.report.item_id })} max={100} value={percent} />{moving && <span className="ai-job-progress-motion" aria-hidden="true" style={{ width: `${percent || 100}%` }} />}</div>
        <p className="ai-job-coverage">{p ? <>{t('{{completedRecords}} / {{totalRecords}}건 검토 · {{completedCalls}}회 호출 완료', { completedRecords: p.completed_records.toLocaleString(), totalRecords: p.total_records.toLocaleString(), completedCalls: p.completed_calls.toLocaleString() })}{roundTotal > 0 && <> {t('· 이번 단계 {{roundCompleted}} / {{roundTotal}}', { roundCompleted, roundTotal })}</>}</> : job.total_records ? t('전체 {{count}}건 · 전체 응답 후 검증', { count: job.total_records.toLocaleString() }) : t('전체 입력 준비 후 처리량을 표시합니다.')}</p>
        {parallel && p?.inflight_calls != null && p.concurrency != null && <p className="ai-job-coverage">{t('이 작업에서 동시 처리 {{inflightCalls}} / {{count}}개{{concurrency}}{{activeDescriptors}}', { inflightCalls: p.inflight_calls, count: p.allocated_concurrency ?? p.concurrency, concurrency: p.allocated_concurrency != null ? ` ${t('· 작업 상한 {{count}}개', { count: p.concurrency })}` : '', activeDescriptors: p.active_descriptors?.length ? ` ${t('· 진행 중 배치 {{activeDescriptors}}', { activeDescriptors: p.active_descriptors.map(value => `${value.index + 1}`).join(', ') })}` : '' })}</p>}
        {!parallel && retryLimit != null && retries > 0 && <p className="ai-job-coverage">{t('현재 요청 재시도 {{retries}} / {{retryLimit}}', { retries, retryLimit })}{nextRetry && <> {t('· 다음 시도 {{value}}', { value: new Date(nextRetry).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) })}</>}</p>}
        <dl className="ai-job-metrics"><div><dt><Clock3 size={12} />{active ? t('경과 시간') : t('총 소요 시간')}</dt><dd>{seconds(elapsed)}</dd></div><div><dt title={t('완료된 AI 배치의 응답 시간 평균')}>{t('배치당 평균')}</dt><dd>{measured != null ? seconds(measured) : active ? t('측정 중') : '—'}</dd></div><div><dt>{t('이번 단계 예상 종료')}</dt><dd>{etaAt != null ? etaAt > clock + offset ? new Date(etaAt).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : t('예상보다 지연 중') : active && !stopping ? error || !jobWorkerOnline ? t('확인 불가') : nextRetry ? t('재시도 대기 중') : parallel && job.status !== 'RUNNING' ? '—' : t('측정치 수집 중') : '—'}</dd></div></dl>
        <dl className="ai-job-structure"><div><dt title={t('현재 통합 단계의 반복 횟수')}>{t('병합 iteration')}</dt><dd>{validCount(job.merge_iteration) ? t('{{count}}회', { count: job.merge_iteration }) : '—'}</dd></div><div><dt title={t('진행 중에는 아직 통합하지 않은 후보 그룹도 포함합니다.')}>{t('현재 그룹 수')}</dt><dd>{validCount(job.current_group_count) ? t('{{count}}개', { count: job.current_group_count.toLocaleString() }) : '—'}</dd></div></dl>
        <p className="ai-job-note">{stopping ? t('취소 요청됨 · 진행 중 응답 확인 후 종료') : nextRetry ? aiJobMessage(job) : active && p ? parallel ? p?.execution === 'parallel-v2' ? t('완료된 자리에 다음 배치를 이어서 처리합니다. 예상은 현재 동시 처리와 남은 작업량을 반영하며, 이번 단계 이후 통합·검증이 남을 수 있습니다.') : t('평균은 완료된 배치의 응답 시간입니다. 예상 종료는 이번 단계만 포함하며 이후 통합·검증이 남을 수 있습니다.') : t('예상 시간은 이번 단계의 완료된 호출 기준입니다. 이후 통합·검증이 남을 수 있습니다.') : job.can_resume && job.resumable && ['FAILED', 'CANCELLED'].includes(job.status) ? (p ? t('저장된 완료 배치를 유지하고 중단 지점부터 재개할 수 있습니다.') : t('현재 입력으로 작업을 재개할 수 있습니다.')) : aiJobMessage(job)}</p>
        {aiValidationMessage(job) && <p className="ai-job-note">{aiValidationMessage(job)}</p>}
        {(job.error || p?.retry_error) && <code className="ai-job-error">{job.error || p?.retry_error}{p?.retry_http_status ? ` · HTTP ${p.retry_http_status}` : ''}</code>}
        <footer><span>{t('등록 {{createdAt}}', { createdAt: workspaceTime(job.created_at) })}</span><div>{(job.can_cancel || stopping) && <Button size="sm" variant="ghost" disabled={!!cancelling || !!resuming || !!deleting || stopping} onClick={() => void cancel(job)}>{stopping ? t('취소 요청됨') : cancelling === job.id ? t('취소 중…') : t('작업 취소')}</Button>}{job.can_resume && job.resumable && ['FAILED', 'CANCELLED'].includes(job.status) && <Button size="sm" variant="ghost" disabled={!!resuming || !!cancelling || !!deleting} onClick={() => void resume(job)}>{resuming === job.id ? t('재개 요청 중…') : t('중단 지점부터 재개')}</Button>}<UnknownBatchRecovery job={job} disabled={!!cancelling || !!resuming || !!deleting} onAccessDenied={clearAccessSnapshot} onRefresh={() => setReload(v => v + 1)} /><Button size="sm" variant="outline" asChild><a href={appUrl(`/?${params}`)}>{t('검토 열기')}<ArrowUpRight size={13} /></a></Button></div></footer>
      </article>
    })}</div>}
    <Dialog open={!!removeTarget} onOpenChange={open => { if (!open && !deleting) { setRemoveTarget(null); setDeleteError('') } }}><DialogContent><DialogHeader><DialogTitle>{t('AI 작업 삭제')}</DialogTitle><DialogDescription>{t('{{itemId}} 작업의 실행 기록과 중간 결과를 DB에서 삭제합니다. 삭제한 작업은 재개할 수 없습니다. 보고서 원본과 이미 적용된 분류·판정은 유지됩니다.{{removeTarget}}', { itemId: removeTarget?.report.item_id, removeTarget: removeTarget && aiJobActive(removeTarget) ? ` ${t('이미 예약하거나 전송한 AI 요청은 완료될 수 있지만, 삭제 후 도착한 응답은 반영하지 않습니다.')}` : '' })}</DialogDescription></DialogHeader>{deleteError && <p className="ai-jobs-warning" role="alert">{deleteError}</p>}<DialogFooter><Button variant="outline" disabled={!!deleting} onClick={() => setRemoveTarget(null)}>{t('돌아가기')}</Button><Button variant="destructive" disabled={!!deleting} onClick={() => void removeJob()}>{deleting ? t('삭제 중…') : t('작업과 기록 삭제')}</Button></DialogFooter></DialogContent></Dialog>
  </section>
}
