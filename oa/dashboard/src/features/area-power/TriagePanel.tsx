import { useEffect, useRef, useState } from 'react'
import { Check, LoaderCircle, Mail, MapPin, RotateCcw, Search, Sparkles } from 'lucide-react'
import { array, date, format, formatPercent, object, request, text, triagePreviewSchema, triageResultSchema, triageRunsSchema, triageStartedSchema, unknownSchema, type Auth, type TriageItem, type TriagePreview, type TriageResult, type TriageRun } from './api'
import { AnalysisDelete } from './AnalysisDelete'
import { Button, useAction } from './components/workspace'
import { EffectiveFormulaHint } from './EffectiveFormulaHint'
import { deriveTriageRunMetrics, TriageLiveProgress } from './TriageLiveProgress'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

export const VERDICT_LABEL: Record<string, string> = { get unexpected() { return i18n.t('이상') }, get needs_review() { return i18n.t('확인 필요') }, get expected() { return i18n.t('설명됨') }, get minor() { return i18n.t('변화 미미') } }
const CAUSE_LABEL: Record<string, string> = { get note() { return i18n.t('메모') }, get vth_shift() { return i18n.t('Vth 변화') }, get drive_shift() { return i18n.t('Drive 변화') }, get new_instance() { return i18n.t('신규 instance') }, get unknown() { return i18n.t('원인 불명') } }
const FLAG_LABEL: Record<string, string> = { get area_conditions_unconfirmed() { return i18n.t('Area 조건 미확인') }, get power_conditions_unconfirmed() { return i18n.t('Power 조건 미확인') }, get library_unknown() { return i18n.t('library 미확인') }, get library_different() { return i18n.t('library 다름 · Vth/Drive는 참고용') }, get removed_in_current() { return i18n.t('현재 실행에 없음') } }
const EXCLUSION_LABEL: Record<string, string> = { get area_only_no_power() { return i18n.t('Area 전용 자료(Power 미포함)') }, get corner_different() { return i18n.t('양쪽 corner가 다름') }, get analysis_conditions_different() { return i18n.t('분석 조건이 다름') }, get area_unit_different() { return i18n.t('area 단위가 다름') }, get baseline_missing() { return i18n.t('기준 실행 없음') } }
const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)$/
const running = (state: string) => ['queued', 'pending', 'running'].includes(state)
const signed = (value: unknown, unit: string) => value == null || value === '' ? '—' : `${text(value).startsWith('-') ? '' : '+'}${formatPercent(value)}${unit}`

const RANKING_LABEL: Record<string, string> = {
  get power_abs_top() { return i18n.t('Power 절대량 Top') },
  power_damped_top: 'Power Effective Δ% Top',
  get area_abs_top() { return i18n.t('Area 절대량 Top') },
  area_damped_top: 'Area Effective Δ% Top',
}

function summary(card: Record<string, unknown>) {
  const area = object(card.area), power = object(card.power_mw)
  const areaPart = `Logic Area ${signed(area.delta_pct, '%')}${area.damped_pct != null ? ` (Effective ${signed(area.damped_pct, '%')})` : ''}`
  const parts = [areaPart]
  if (!('excluded' in power)) {
    const pwrDelta = power.delta != null && text(power.delta) !== '' ? `${text(power.delta).startsWith('-') ? '' : '+'}${format(power.delta)} mW · ` : ''
    const pwrDamped = power.damped_pct != null ? ` (Effective ${signed(power.damped_pct, '%')})` : ''
    parts.unshift(`Total Power ${pwrDelta}${signed(power.delta_pct, '%')}${pwrDamped}`)
  }
  return parts.join(' · ')
}

function renderAttributionBox(rawAttr: unknown) {
  const attr = object(rawAttr)
  const sections: Array<{ key: string; title: string; unit: string }> = [
    { key: 'power', title: 'Total Power', unit: ' mW' },
    { key: 'area', title: 'Logic Area', unit: '' },
  ]
  const lines = sections.map(({ key, title, unit }) => {
    const info = object(attr[key])
    const rows = array(info.items).map(object)
    if (!info.analyzed || !rows.length) return null
    const chips = rows.slice(0, 5).map((r, idx) => (
      <span key={text(r.path) || idx} className="triage-attr-chip">
        <b>{idx + 1}. {text(r.path)}</b> {text(r.delta).startsWith('-') ? '' : '+'}{format(r.delta)}{unit} ({formatPercent(r.share_of_increase_pct)}%)
      </span>
    ))
    const restCount = Number(info.rest_count || 0)
    return (
      <div key={key} className="triage-attr-row">
        <span className="triage-attr-label">{i18n.t('{{title}} 1단계 기여 ({{rootDeltaPct}})', { title, rootDeltaPct: signed(info.root_delta_pct, '%') })}</span>
        <div className="triage-attr-chips">
          {chips}
          {restCount > 0 && <span className="triage-attr-rest">{i18n.t('외 {{count}}개 {{startsWith}}{{restDelta}}{{unit}}', { count: restCount, startsWith: text(info.rest_delta).startsWith('-') ? '' : '+', restDelta: format(info.rest_delta), unit })}</span>}
        </div>
      </div>
    )
  }).filter(Boolean)
  if (!lines.length) return null
  return <div className="triage-attribution" aria-label={i18n.t('1단계 Sub-block 증가 지분 요약')}>{lines}</div>
}

const VTH_SHARE_LABEL: Record<string, string> = {
  vt_slvt_all: 'SLVT+SLVT_LLP',
  vt_lvt_all: 'LVT+LVT_LLP',
  vt_rvt_all: 'RVT+RVT_LLP',
  vt_hvt_all: 'HVT+HVT_LLP',
  vt_slvt: 'SLVT',
  vt_slvt_llp: 'SLVT_LLP',
  vt_lvt: 'LVT',
  vt_lvt_llp: 'LVT_LLP',
  vt_rvt: 'RVT',
  vt_rvt_llp: 'RVT_LLP',
  vt_hvt: 'HVT',
  vt_hvt_llp: 'HVT_LLP',
}

const DRIVE_SHARE_LABEL: Record<string, string> = {
  drv_sub1x: 'sub-1x (<D1)',
  drv_d1_d3: 'D1-D3',
  drv_d4_plus: 'D4+',
  drv_other: 'other',
}

function shareLabel(raw: string, key: 'vth_groups' | 'vth' | 'drive_groups' | 'drive') {
  if (key === 'drive_groups' || key === 'drive') return DRIVE_SHARE_LABEL[raw] || raw.replace(/^drv_/, '')
  return VTH_SHARE_LABEL[raw] || raw.replace(/^vt_/, '').toUpperCase()
}

function shares(card: Record<string, unknown>, key: 'vth_groups' | 'vth' | 'drive_groups' | 'drive') {
  return array(card[key]).map(object).slice(0, 5).map(share => `${shareLabel(text(share.name), key)} ${formatPercent(share.baseline_pct)}% → ${formatPercent(share.current_pct)}% (${signed(share.delta_pp, '%p')})`).join(', ')
}

export function TriagePanel({ auth, comparisonId, canWrite, labels, onItems, onLocate, onOpenFloorplan }: {
  auth: Auth
  comparisonId: string
  canWrite: boolean
  labels: { current: string; baseline: string }
  onItems: (items: TriageItem[]) => void
  onLocate: (item: TriageItem) => void
  onOpenFloorplan?: (path: string) => void
}) {
  const { t } = useTranslation()
  const action = useAction()
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const [thresholds, setThresholds] = useState({ area_increase_pct: '10', power_increase_pct: '10', noise_share_pct: '0.1', min_area: '50', decrease_pct: '25' })
  const [preview, setPreview] = useState<TriagePreview | null>(null)
  const [runs, setRuns] = useState<TriageRun[]>([])
  const [historyVersion, setHistoryVersion] = useState(0)
  const [runId, setRunId] = useState('')
  const [result, setResult] = useState<TriageResult | null>(null)
  const [loadError, setLoadError] = useState('')
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set())
  const [recipients, setRecipients] = useState('')
  const [tick, setTick] = useState(0)
  const [serverOffset, setServerOffset] = useState(0)
  const valid = Object.values(thresholds).every(value => NUMBER.test(value.trim()))
  const body = () => ({ thresholds: Object.fromEntries(Object.entries(thresholds).map(([key, value]) => [key, value.trim()])), labels })

  useEffect(() => {
    setPreview(null); setRuns([]); setRunId(''); setResult(null); setLoadError(''); setExcluded(new Set()); onItems([])
    const controller = new AbortController()
    request(auth, `/comparisons/${encodeURIComponent(comparisonId)}/triage`, triageRunsSchema, undefined, controller.signal).then(value => {
      if (controller.signal.aborted) return
      setRuns(value.runs); setRunId(value.runs[0]?.id || '')
    }).catch(cause => { if (!controller.signal.aborted) setLoadError(cause instanceof Error ? cause.message : i18n.t('분석 이력을 조회하지 못했습니다.')) })
    return () => controller.abort()
  }, [auth, comparisonId, historyVersion])

  useEffect(() => {
    if (!runId) { setResult(null); onItems([]); return }
    const controller = new AbortController()
    let timer: number | undefined
    request(auth, `/triage/${encodeURIComponent(runId)}`, triageResultSchema, undefined, controller.signal).then(value => {
      if (controller.signal.aborted) return
      setResult(value); setLoadError(''); onItems(value.items)
      // Hydrate persisted human exclusions from DB on load.
      const persistedExcluded = new Set<string>()
      for (const it of value.items) {
        if (object(it.human_review).excluded_from_mail === true) persistedExcluded.add(it.group_id)
      }
      if (persistedExcluded.size > 0) {
        setExcluded(prev => new Set([...prev, ...persistedExcluded]))
      }
      if (value.server_time) {
        const parsed = Date.parse(value.server_time)
        if (Number.isFinite(parsed)) setServerOffset(parsed - Date.now())
      }
      if (value.ai_run.id !== runId) {
        setRunId(value.ai_run.id)
        setExcluded(new Set())
        setRuns(rows => rows.some(row => row.id === value.ai_run.id) ? rows : [value.ai_run, ...rows])
      }
      setRuns(rows => rows.map(row => row.id === value.ai_run.id ? { ...row, state: value.ai_run.state, payload: value.ai_run.payload } : row))
      const jobFailed = running(value.ai_run.state) && value.job?.state === 'failed'
      if ((running(value.ai_run.state) && !jobFailed) || value.mails.some(mail => running(text(mail.job_state)))) {
        timer = window.setTimeout(() => setTick(current => current + 1), 2000)
      }
    }).catch(cause => { if (!controller.signal.aborted) setLoadError(cause instanceof Error ? cause.message : i18n.t('분석 결과를 조회하지 못했습니다.')) })
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [auth, runId, tick])

  const selectedRun = runs.find(row => row.id === runId)
  const run = result?.ai_run
  const job = result?.job ?? null
  const queue = result?.queue ?? null
  const worker = result?.worker ?? null
  const jobFailed = Boolean(run && running(run.state) && job?.state === 'failed')
  const isActive = Boolean(run && running(run.state) && !jobFailed)

  async function loadPreview() {
    const value = await request(auth, `/comparisons/${encodeURIComponent(comparisonId)}/triage/preview`, triagePreviewSchema, body())
    if (alive.current) setPreview(value)
  }
  async function start() {
    const value = await request(auth, `/comparisons/${encodeURIComponent(comparisonId)}/triage`, triageStartedSchema, body())
    if (!alive.current) return
    const created: TriageRun = { can_delete: true, id: value.ai_run.id, state: value.ai_run.state, created_at: value.ai_run.created_at, payload: value.ai_run.payload }
    setRuns(rows => [created, ...rows]); setExcluded(new Set()); setPreview(null); setRunId(created.id); setTick(current => current + 1)
  }
  async function sendMail() {
    const list = recipients.split(/[,;\s]+/).filter(Boolean)
    await request(auth, `/triage/${encodeURIComponent(runId)}/mail`, unknownSchema, { recipients: list, excluded_ids: [...excluded] })
    if (alive.current) setTick(current => current + 1)
  }

  async function saveHumanFeedback(item: TriageItem, patch: { verdict_override?: 'expected' | 'unexpected' | 'needs_review' | 'minor' | null; excluded_from_mail?: boolean; note?: string }) {
    if (!item.id || !canWrite) return
    const prev = object(item.human_review)
    const nextOverride = patch.verdict_override !== undefined ? patch.verdict_override : ((text(prev.verdict_override) || null) as 'expected' | 'unexpected' | 'needs_review' | 'minor' | null)
    const nextExcluded = patch.excluded_from_mail !== undefined ? patch.excluded_from_mail : Boolean(prev.excluded_from_mail)
    const nextNote = patch.note !== undefined ? patch.note : text(prev.note)
    await request(auth, `/triage/${encodeURIComponent(runId)}/judgements/${encodeURIComponent(item.id)}/feedback`, unknownSchema, {
      verdict_override: nextOverride,
      excluded_from_mail: nextExcluded,
      note: nextNote,
    })
    if (alive.current) setTick(current => current + 1)
  }

  async function rerunFailedJob() {
    if (!job?.id) return
    await request(auth, `/jobs/${encodeURIComponent(job.id)}/rerun`, unknownSchema, { reason: 'triage_rerun' })
    if (alive.current) setTick(current => current + 1)
  }

  const context = object(run?.payload.side_context)
  const items = result?.items || []
  const effectiveVerdict = (item: TriageItem) => text(object(item.human_review).verdict_override) || item.verdict
  const of = (verdict: string) => items.filter(item => effectiveVerdict(item) === verdict)
  const unexpectedList = of('unexpected')
  const needsReviewList = of('needs_review')
  const expectedAll = of('expected')
  const minorAll = of('minor')
  const watchedRest = items.filter(item => object(item.card).watched === true && ['expected', 'minor'].includes(item.verdict))
  const explained = items.filter(item => item.verdict === 'expected' && object(item.card).watched !== true)
  const failedItems = items.filter(item => item.failed).length
  const counts = preview?.counts
  const previewContext = object(preview?.context)

  const {
    expectedItems,
    processedItems,
    processedBatches,
    retryCalls,
    phaseText,
    subPhaseText,
    percent,
    batchesDisplay,
    modelDisplay,
  } = deriveTriageRunMetrics(run, job)

  function renderItem(item: TriageItem) {
    const card = object(item.card)
    const flags = array(card.flags).map(flag => FLAG_LABEL[text(flag)] || text(flag))
    const ancestors = array(card.rolled_up_ancestors).map(text)
    const rankingTags = array(card.ranking_tags).map(text).filter(Boolean)
    const depth1Block = text(card.depth1_block)
    const distMetrics = array(card.distributed_metrics).map(text)
    const topByMetric = object(card.top_children_by_metric)
    const distNotes = distMetrics.map(part => {
      const bucket = object(topByMetric[part])
      const rows = array(bucket.items).map(object)
      if (!rows.length) return ''
      const unit = part === 'power' ? ' mW' : ''
      const topText = rows.slice(0, 3).map(r => `${text(r.path)} (${text(r.delta).startsWith('-') ? '' : '+'}${format(r.delta)}${unit})`).join(', ')
      const rest = Math.max(0, Number(bucket.positive_count || rows.length) - Math.min(3, rows.length))
      return t('하위 분산({{part}}): {{topText}}{{rest}}', { part: part === 'power' ? 'Power' : 'Area', topText, rest: rest > 0 ? ` ${t('외 {{count}}개', { count: rest })}` : '' })
    }).filter(Boolean)
    const humanReview = object(item.human_review)
    const dispVerdict = effectiveVerdict(item)
    const targetPath = text(card.current_path) || text(card.baseline_path)
    return <li key={item.group_id} className={`triage-item verdict-${dispVerdict}`}>
      <label className="triage-exclude" title={t('메일에서 이 항목을 뺍니다 (DB에 저장됨)')}><input type="checkbox" checked={excluded.has(item.group_id)} onChange={event => {
        const checked = event.target.checked
        const next = new Set(excluded)
        if (checked) next.add(item.group_id); else next.delete(item.group_id)
        setExcluded(next)
        void saveHumanFeedback(item, { excluded_from_mail: checked }).catch(() => undefined)
      }} />{t('제외')}</label>
      <button type="button" onClick={() => onLocate(item)} title={t('표에서 이 instance로 이동')}>
        <span className="triage-head">
          <span className={`verdict-tag verdict-${dispVerdict}`}>{VERDICT_LABEL[dispVerdict] || dispVerdict}</span>
          {text(humanReview.verdict_override) && <span className="side-tag" title={t('사람 확정 ({{reviewedBy}})', { reviewedBy: text(humanReview.reviewed_by) })}>{t('사람 확정')}</span>}
          {depth1Block && <span className="side-tag" title={t('소속 1단계 Sub-block')}>{depth1Block}</span>}
          <strong>{targetPath}</strong>
          {object(item.card).watched === true && <span className="side-tag">{t('주요')}</span>}
          {rankingTags.map(tag => <span key={tag} className="side-tag">{RANKING_LABEL[tag] || tag}</span>)}
          <span className="triage-delta">{summary(card)}</span>
        </span>
        <span className="triage-reason">{t('원인: {{causeLabel}} · {{explanation}}', { causeLabel: CAUSE_LABEL[item.cause] || item.cause, explanation: dataText(item.explanation) })}</span>
        {distNotes.map(note => <span key={note} className="triage-evidence">{note}</span>)}
        {shares(card, 'vth_groups') && <span className="triage-evidence">{t('Vth (합산): {{card}}', { card: shares(card, 'vth_groups') })}</span>}
        {shares(card, 'vth') && <span className="triage-evidence">{shares(card, 'vth_groups') ? t('Vth (세부)') : 'Vth'}: {shares(card, 'vth')}</span>}
        {shares(card, 'drive_groups') && <span className="triage-evidence">{t('Drive (그룹): {{card}}', { card: shares(card, 'drive_groups') })}</span>}
        {shares(card, 'drive') && <span className="triage-evidence">{shares(card, 'drive_groups') ? t('Drive (세부)') : 'Drive'}: {shares(card, 'drive')}</span>}
        {(item.quotes || []).length > 0 && <span className="triage-evidence">{t('근거 메모: {{quotes}}', { quotes: (item.quotes || []).slice(0, 3).map(quote => `"${quote}"`).join(' / ') })}</span>}
        {(flags.length > 0 || item.failed || ancestors.length > 0) && <span className="triage-flags">{[...flags, item.failed ? t('AI 판정 실패({{failure}})', { failure: text(item.failure) }) : '', ancestors.length ? t('영향받은 상위 {{ancestors}}', { ancestors: ancestors.slice(0, 3).join(', ') }) : ''].filter(Boolean).join(' · ')}</span>}
      </button>
      <span className="triage-item-actions" style={{ display: 'inline-flex', gap: '4px', alignItems: 'center', flexShrink: 0 }}>
        {onOpenFloorplan && targetPath && (
          <Button variant="ghost" size="xs" onClick={() => onOpenFloorplan(targetPath)} title={t('Floorplan 도면에서 이 모듈 위치 보기')}>
            <MapPin size={12} />{t('도면')}
          </Button>
        )}
        {canWrite && item.id && dispVerdict !== 'expected' && (
          <Button variant="ghost" size="xs" onClick={() => void action.run(() => saveHumanFeedback(item, { verdict_override: 'expected' }), t('사람 확정(설명됨)으로 저장했습니다.'))} title={t('확인 완료 — 설명됨으로 확정')}>
            <Check size={12} />{t('설명됨 확정')}
          </Button>
        )}
      </span>
    </li>
  }
  const section = (title: string, list: TriageItem[], open = true) => <details className="triage-section" open={open} key={title}><summary>{t('{{title}} · {{count}}건', { title, count: list.length })}</summary>{list.length ? <ul>{list.map(renderItem)}</ul> : <p className="muted">{t('없음')}</p>}</details>

  return <section className="triage-panel" aria-label={t('AI 이상치 분석')}>
    <div className="triage-controls">
      <h3><Sparkles size={15} aria-hidden="true" />{t('AI 분석')}</h3>
      {([['area_increase_pct', t('Logic Area 증가 ≥'), '%'], ['power_increase_pct', t('Total Power 증가 ≥'), '%'], ['decrease_pct', t('급감 감지 ≥'), '%'], ['noise_share_pct', t('기본 노이즈 비율'), '%'], ['min_area', t('Logic Area 최소'), '']] as const).map(([key, label, unit]) => <label key={key} className="browser-threshold">{label}<input type="text" inputMode="decimal" value={thresholds[key]} aria-invalid={!NUMBER.test(thresholds[key].trim())} onChange={event => { setThresholds({ ...thresholds, [key]: event.target.value }); setPreview(null) }} />{unit}{key === 'noise_share_pct' && <EffectiveFormulaHint compact noiseSharePct={thresholds.noise_share_pct.trim() || '0.1'} thresholdPct={thresholds.power_increase_pct.trim() || '10'} />}</label>)}
      <Button variant="outline" size="sm" disabled={action.busy || !valid} onClick={() => action.run(loadPreview, t('후보를 계산했습니다.'))}><Search size={14} />{t('미리보기')}</Button>
      <Button size="sm" disabled={action.busy || !valid || !canWrite || preview?.over_limit === true} onClick={() => action.run(start, t('AI 분석을 요청했습니다. 진행 상황을 자동으로 갱신합니다.'))}><Sparkles size={14} />{t('AI 분석 실행')}</Button>
      <label className="triage-runs">{t('지난 분석')}<select value={runId} disabled={!runs.length} onChange={event => { setExcluded(new Set()); setRunId(event.target.value) }}>{!runs.length && <option value="">{t('아직 없음')}</option>}{runs.map(row => <option key={row.id} value={row.id}>{date(row.created_at)} · {row.state}</option>)}</select></label>
      {canWrite && <AnalysisDelete key={runId} auth={auth} id={runId} active={isActive} disabled={!selectedRun?.can_delete}
        onDeleted={() => { setRunId(''); setResult(null); onItems([]); setHistoryVersion(v => v + 1) }} />}
    </div>
    {!canWrite && <p className="notice">{t('조회 전용 · AI 분석 실행과 메일 발송에는 프로젝트 멤버 권한이 필요합니다.')}</p>}
    {action.feedback}
    {loadError && <div className="notice error" role="alert">{loadError}</div>}
    {preview && counts && <div className="triage-preview" role="status">
      {preview.ai_model && <p>{t('분석 모델: {{site}}{{error}}', { site: preview.ai_model.model ? `${preview.ai_model.site === 'vwp' ? 'VWP' : 'OA'} · ${preview.ai_model.connection_label} · ${preview.ai_model.model}` : t('미설정'), error: !preview.ai_model.ready ? ` · ${preview.ai_model.error === 'AI_TASK_MODEL_REQUIRED' ? t('관리자 → AI 연결·모델 관리 → Area · Power 비교 AI 분석에서 지정하세요.') : t('연결 또는 본인 인증값 확인 필요 ({{error}})', { error: preview.ai_model.error || 'AI_CONNECTION_UNAVAILABLE' })}` : '' })}</p>}
      <p><strong>{t('분석 대상 {{count}}개', { count: counts.total?.toLocaleString() ?? 0 })}</strong> {t('· Area 증가 {{areaIncrease}} (절대Top {{areaAbsTop}} · Effective Top {{areaDampedTop}}) · Power 증가 {{powerIncrease}} (절대Top {{powerAbsTop}} · Effective Top {{powerDampedTop}}) · 신규 {{newInstance}} · 주요 {{watched}} · 상위로 묶임 {{rolledUp}} · 최초 예상 AI 호출 {{count}}회', { areaIncrease: counts.area_increase ?? 0, areaAbsTop: counts.area_abs_top ?? 0, areaDampedTop: counts.area_damped_top ?? 0, powerIncrease: counts.power_increase ?? 0, powerAbsTop: counts.power_abs_top ?? 0, powerDampedTop: counts.power_damped_top ?? 0, newInstance: counts.new_instance ?? 0, watched: counts.watched ?? 0, rolledUp: counts.rolled_up ?? 0, count: preview.estimated_calls })}</p>
      {renderAttributionBox(preview.attribution)}
      <p>{t('적용 메모 {{noteCount}}건{{applicableNetVers}}{{sameRtl}} · 주요 instance {{watchedPathCount}}개 · library {{library}}', { noteCount: preview.notes.length, applicableNetVers: preview.applicable_net_vers.length ? ` (${preview.applicable_net_vers.join(', ')})` : '', sameRtl: preview.same_rtl ? ` ${t('· 같은 NET_VER(RTL 동일)')}` : '', watchedPathCount: preview.watched_paths.length, library: { same: t('같음'), unknown: t('미확인(공정 미등록)'), different: t('다름') }[text(previewContext.library)] || text(previewContext.library) })}</p>
      {preview.over_limit && <p className="notice warning">{t('분석 대상이 {{count}}개를 넘습니다. 기준을 올린 뒤 다시 미리보기 하세요. 일부만 분석하지 않습니다.', { count: preview.max_items })}</p>}
      {(['power', 'area'] as const).map(part => object(previewContext[part]).analyzed === false && <p className="notice warning" key={part}>{t('{{part}}는 분석에서 뺍니다 · {{exclusionLabel}}', { part: part === 'power' ? 'Power' : 'Area', exclusionLabel: EXCLUSION_LABEL[text(object(previewContext[part]).reason)] || text(object(previewContext[part]).reason) })}</p>)}
      {preview.missing_watched.length > 0 && <p className="notice warning">{t('현재 실행에 없는 주요 instance {{count}}개 · {{missingWatched}}', { count: preview.missing_watched.length, missingWatched: preview.missing_watched.slice(0, 5).join(', ') })}</p>}
      {preview.note_warnings.some(warning => text(warning.code).includes('net_ver_unresolved')) && <p className="notice warning">{t('공통 카탈로그와 연결되지 않은 버전이 계보에 있어 일부 NET_VER 메모를 적용하지 못합니다.')}</p>}
      {preview.note_warnings.some(warning => warning.code === 'baseline_lineage_unresolved') && <p className="notice warning">{t('기준이 현재 버전의 계보상 이전 버전이 아니어서 현재 NET_VER 메모만 적용합니다.')}</p>}
      {preview.notes.length === 0 && <p className="notice">{t('적용할 메모가 없습니다. 눈에 띄는 변화는 모두 이상 또는 확인 필요로 분류됩니다.')}</p>}
    </div>}
    {run && <details className="triage-result" open>
      <summary className="triage-summary" role="status">
        {isActive ? <span className="triage-progress">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          <span>{t('{{phaseText}}{{subPhaseText}} · 묶음 {{processedBatches}} / {{batchesDisplay}} · instance {{processedItems}} / {{expectedItems}}{{percent}}', { phaseText, subPhaseText: subPhaseText ? ` (${subPhaseText})` : '', processedBatches: format(processedBatches), batchesDisplay, processedItems: format(processedItems), expectedItems: format(expectedItems ?? '?'), percent: percent != null ? ` (${percent}%)` : '' })}</span>
        </span>
          : jobFailed ? <span className="triage-progress"><strong>{t('작업 실패')}</strong> · {text(object(job?.error_detail).code) || 'worker_job_failed'}</span>
          : <><strong>{t('이상 {{unexpected}}', { unexpected: unexpectedList.length })}</strong> {t('· 확인 필요 {{needsReviewListCount}} · 설명됨 {{expectedAllCount}} · 변화 미미 {{minorAllCount}} · 적용 메모 {{count}}건', { needsReviewListCount: needsReviewList.length, expectedAllCount: expectedAll.length, minorAllCount: minorAll.length, count: run.note_count ?? 0 })}</>}
      </summary>
      {isActive && (
        <TriageLiveProgress
          run={run}
          job={job}
          queue={queue}
          worker={worker}
          serverOffset={serverOffset}
          verdictSummary={{
            total: items.length,
            unexpected: unexpectedList.length,
            needsReview: needsReviewList.length,
            expected: expectedAll.length,
          }}
          onRefresh={() => setTick(current => current + 1)}
        />
      )}
      {!isActive && run.payload.retry_limit != null && <p className="muted">{t('자동 재시도 · 묶음당 최대 {{retryLimit}}회 · 전체 누적 {{retryCalls}}회{{modelDisplay}}', { retryLimit: format(run.payload.retry_limit), retryCalls: format(retryCalls), modelDisplay: modelDisplay ? ` ${t('· 모델 {{modelDisplay}}', { modelDisplay })}` : '' })}</p>}
      {jobFailed && <p className="notice error" role="alert">{t('중앙 VWP 작업 실행이 실패했습니다{{code}}. VWP 작업자 로그와 AI 연결을 확인한 뒤 다시 실행하세요.', { code: object(job?.error_detail).code ? ` (${text(object(job?.error_detail).code)})` : '' })}{canWrite && job?.id && <> <Button variant="outline" size="xs" disabled={action.busy} onClick={() => action.run(rerunFailedJob, t('실패한 AI 작업을 재실행 요청했습니다.'))}><RotateCcw size={12} />{t('작업 재실행')}</Button></>}</p>}
      {run.state === 'failed' && <p className="notice error">{t('이 분석은 완료되지 않았습니다{{code}}. AI 판정을 받지 못한 {{count}}건은 확인 필요로 남았습니다. AI 연결을 확인한 뒤 다시 실행하세요.', { code: object(run.error_detail).code ? ` (${text(object(run.error_detail).code)})` : '', count: failedItems })}{canWrite && job?.id && <> <Button variant="outline" size="xs" disabled={action.busy} onClick={() => action.run(rerunFailedJob, t('실패한 AI 작업을 재실행 요청했습니다.'))}><RotateCcw size={12} />{t('작업 재실행')}</Button></>}</p>}
      {(['power', 'area'] as const).map(part => object(context[part]).analyzed === false && <p className="notice warning" key={part}>{t('{{part}}는 분석에서 뺐습니다 · {{exclusionLabel}}', { part: part === 'power' ? 'Power' : 'Area', exclusionLabel: EXCLUSION_LABEL[text(object(context[part]).reason)] || text(object(context[part]).reason) })}</p>)}
      {array(run.payload.missing_watched).length > 0 && <p className="notice warning">{t('현재 실행에 없는 주요 instance · {{missingWatched}}', { missingWatched: array(run.payload.missing_watched).map(text).slice(0, 8).join(', ') })}</p>}
      {!isActive && !jobFailed && items.length === 0 && <p className="muted">{t('기준을 넘는 변화와 주요 instance가 없어 분석할 항목이 없습니다.')}</p>}
      {!isActive && !jobFailed && renderAttributionBox(run.payload.attribution)}
      {items.length > 0 && <>
        <div className="triage-lists">
          {section(t('이상'), unexpectedList)}
          {section(t('확인 필요'), needsReviewList)}
          {section(t('주요 instance (설명됨 · 변화 미미)'), watchedRest)}
          {section(t('설명됨'), explained, false)}
        </div>
        {!isActive && !jobFailed && <details className="triage-mail"><summary><Mail size={14} aria-hidden="true" />{t('메일 보내기')}</summary>
          <p className="muted">{t('이상 · 확인 필요 · 주요 instance 목록을 요약 메일 한 통으로 보냅니다. ‘제외’를 체크한 {{count}}건은 빠지고, 설명됨은 건수만 들어갑니다.', { count: excluded.size })}</p>
          <div className="triage-mail-form"><label className="field"><span>{t('수신자 (쉼표로 구분 · 비우면 기본 수신자)')}</span><input type="text" value={recipients} onChange={event => setRecipients(event.target.value)} placeholder="name@example.com, ..." autoComplete="off" spellCheck={false} /></label><Button size="sm" disabled={action.busy || !canWrite} onClick={() => action.run(sendMail, t('메일 발송을 요청했습니다.'))}><Mail size={14} />{t('메일 보내기')}</Button></div>
          {result.mails.length > 0 && <ul className="triage-mail-history">{result.mails.map(mail => <li key={text(mail.id)}>{t('{{createdAt}} · {{recipients}} · 제외 {{count}}건 · {{jobState}}', { createdAt: date(text(mail.created_at)), recipients: array(mail.recipients).map(text).join(', ') || t('기본 수신자'), count: array(mail.excluded_ids).length, jobState: { completed: t('발송 접수'), failed: t('발송 실패{{code}}', { code: object(mail.job_error).code ? ` (${text(object(mail.job_error).code)})` : '' }), pending: t('대기 중'), running: t('발송 중') }[text(mail.job_state)] || text(mail.job_state) || t('상태 미확인') })}</li>)}</ul>}
        </details>}
      </>}
    </details>}
    {!run && !preview && !loadError && <p className="muted">{t('메모와 주요 instance를 등록한 뒤 미리보기로 분석 대상을 확인하고 실행하세요. 결과는 화면에서 먼저 확인하고, ‘메일 보내기’를 눌러야 메일이 나갑니다.')}</p>}
  </section>
}
