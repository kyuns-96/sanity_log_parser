import { shortcutKey } from '@/lib/shortcuts'
import CaseSource from './CaseSource'
import RationaleDisclosure from './RationaleDisclosure'
import { useEffect, useId, useRef, useState } from 'react'
import { Check, FileText, GitBranch, History, Pencil } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { workspaceTime as time } from './workspaceApi'
import type { RationaleContent, RationaleDetail, WorkspaceReport, WorkspaceVersion } from './workspaceApi'
import { getCachedGroupRationale, loadGroupRationale } from './workbenchCache'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

export const rationaleLabels = { get MISSING() { return i18n.t('근거 누락') }, get DRAFT() { return i18n.t('검토 전') }, get CONFIRMED() { return i18n.t('검토 완료') }, get STALE() { return i18n.t('재검토') } }
const sources: Record<string, string> = { get AI() { return i18n.t('AI 제안') }, get HUMAN() { return i18n.t('사용자 작성') }, get REFERENCE_ENGINE() { return i18n.t('참고 엔진 제안') } }
function isTypingTarget(e: KeyboardEvent) {
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return true
  const target = e.target as HTMLElement | null
  return !!target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable || !!target.closest('[role="dialog"]'))
}

export default function GroupRationale({ base, groupId, report, version, revision, eventId, editable, busy, selected,
  prefetched, detailPending = false,
  onSave, onDirty, onError, onAccepted, strip = false }: { base: string; groupId: string; report?: WorkspaceReport; version?: WorkspaceVersion; revision: number; eventId: string | null;
  editable: boolean; busy: boolean; selected: Set<string>;
  prefetched?: RationaleDetail | null; detailPending?: boolean;
  onSave: (body: Record<string, unknown>) => Promise<boolean>;
  onDirty: (value: boolean) => void; onError: (value: unknown) => void; onAccepted?: () => void; strip?: boolean }) {
  const { t } = useTranslation()
  const id = useId()
  const [data, setData] = useState<RationaleDetail | null>(() => prefetched ?? getCachedGroupRationale(base, groupId, revision, eventId, 0))
  const [editing, setEditing] = useState(false)
  const [reason, setReason] = useState('')
  const [summary, setSummary] = useState('')
  const [evidence, setEvidence] = useState<string[]>([])
  const [references, setReferences] = useState<RationaleContent['reference_groups']>([])
  const [change, setChange] = useState('')
  const [historyOffset, setHistoryOffset] = useState(0)
  const [showHistory, setShowHistory] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [moreSamples, setMoreSamples] = useState(false)
  const [more, setMore] = useState(false)
  useEffect(() => {
    if (historyOffset === 0) {
      const provided = prefetched ?? getCachedGroupRationale(base, groupId, revision, eventId, 0)
      if (provided) { setData(provided); return }
      // Parent's single composite GET .../groups/{id}/detail is in flight; avoid duplicate /rationale fetch.
      if (detailPending) return
    }
    const hit = getCachedGroupRationale(base, groupId, revision, eventId, historyOffset)
    if (hit) { setData(hit); return }
    const controller = new AbortController()
    loadGroupRationale(base, groupId, revision, eventId, historyOffset, controller.signal)
      .then(value => { if (!controller.signal.aborted) setData(value) }).catch(error => { if (!controller.signal.aborted) onError(error) })
    return () => controller.abort()
  }, [base, groupId, revision, eventId, historyOffset, prefetched, detailPending])
  function loadHistoryOnDemand() {
    if (!data || data.history_loaded !== false || data.history.total === 0 || historyLoading) return
    setHistoryLoading(true)
    loadGroupRationale(base, groupId, revision, eventId, historyOffset, undefined, true)
      .then(value => setData(value))
      .catch(onError)
      .finally(() => setHistoryLoading(false))
  }
  useEffect(() => { onDirty(editing); return () => onDirty(false) }, [editing])
  // A = accept this group's rationale and move on, like "waive & next" in a checker GUI.
  const acceptKey = useRef<(() => void) | null>(null)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) { if (shortcutKey(e) === 'a' && !isTypingTarget(e) && acceptKey.current) { e.preventDefault(); acceptKey.current() } }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  if (!data) return <section className="ws-rationale ws-studio-rationale" aria-label={t('그룹별 분류 근거')} aria-busy="true"><div className="ws-studio-panel-heading"><h3>{t('분류 근거')}</h3></div><p className="ws-muted" role="status">{t('그룹 근거를 불러오는 중…')}</p></section>
  const row = data.rationale
  function edit() {
    setSummary(row?.content.summary || '')
    setReason(row?.content.reason || ''); setEvidence(row?.content.evidence_ids || [])
    setReferences(row?.content.reference_groups || []); setChange(''); setEditing(true)
  }
  const canAccept = editable && !editing && !busy && !!row && data.status !== 'CONFIRMED' && data.samples.length === row.content.evidence_ids.length
  async function accept() {
    if (!canAccept) return
    if (await onSave({ action: 'ACCEPT', reason: t('현재 그룹의 분류 근거·대표 로그·참고 사례를 검토하여 채택했습니다.') })) onAccepted?.()
  }
  acceptKey.current = canAccept ? () => void accept() : null
  async function save(reviewed: boolean) {
    const saved = await onSave({ action: 'SAVE', content: { reason, ...(summary.trim() ? { summary: summary.trim() } : {}), evidence_ids: evidence, reference_groups: references }, reason: change, reviewed })
    if (saved) setEditing(false)
  }
  const editor = <div className="ws-rationale-editor ws-studio-rationale-editor">
      <label htmlFor={`${id}-summary`}>{t('한 줄 요약 (선택)')}<Input aria-label={t('한 줄 요약')} id={`${id}-summary`} value={summary} maxLength={120} disabled={busy} onChange={e => setSummary(e.target.value)} placeholder={t('공통 패턴과 구분 기준을 짧게 적어 주세요.')} /><small className="ws-muted">{t('{{fromCount}} / 120자 · 상세 근거는 아래에 보존합니다.', { fromCount: Array.from(summary).length })}</small></label>
      <label htmlFor={`${id}-reason`}>{t('분류 기준')}<Textarea aria-label={t('분류 기준')} id={`${id}-reason`} value={reason} maxLength={2000} disabled={busy} onChange={e => setReason(e.target.value)} placeholder={t('공통 패턴, 다른 그룹과의 구분 기준 및 예외를 작성하세요.')} /></label>
      <div><span className="ws-caption">{t('대표 로그 {{evidenceCount}} / 20건', { evidenceCount: evidence.length })}</span><p className="ws-muted">{t('로그 목록에서 선택한 항목을 대표 근거로 지정할 수 있습니다.')}</p><Button variant="outline" size="sm" disabled={busy || !selected.size || selected.size > 20} onClick={() => setEvidence([...selected])}>{t('선택한 로그를 대표 근거로 지정')}</Button><div className="ws-rationale-evidence">{evidence.map(key => <Button key={key} variant="secondary" size="sm" type="button" disabled={busy} onClick={() => setEvidence(evidence.filter(value => value !== key))} aria-label={t('대표 로그 {{key}} 제거', { key })}>{key}<span aria-hidden="true">×</span></Button>)}</div></div>
      {!!references.length && <div><p className="ws-muted">{t('참고한 과거 그룹 {{count}}건. 만료된 사례를 더 이상 적용하지 않으면 연결을 해제하고 수정 사유를 남기세요.', { count: references.length })}</p><Button variant="outline" size="sm" disabled={busy} onClick={() => setReferences([])}>{t('과거 참고 사례 연결 해제')}</Button></div>}
      <label htmlFor={`${id}-change`}>{t('작성·수정 사유')}<Textarea aria-label={t('작성·수정 사유')} id={`${id}-change`} value={change} maxLength={2000} disabled={busy} onChange={e => setChange(e.target.value)} placeholder={t('근거를 작성하거나 수정한 사유를 입력하세요.')} /></label>
      <div className="ws-rationale-actions ws-studio-rationale-editor-actions"><Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(false)}>{t('취소')}</Button><Button variant="outline" size="sm" disabled={busy || !reason.trim() || !change.trim() || !evidence.length || evidence.length > 20} onClick={() => save(false)}>{t('초안 저장')}</Button><Button size="sm" disabled={busy || !reason.trim() || !change.trim() || !evidence.length || evidence.length > 20} onClick={() => save(true)}>{t('근거 저장·확인')}</Button></div>
    </div>
  if (strip) {
    const line = row?.content.summary || row?.content.reason || ''
    return <section className="ws-rationale ws-decide-strip-host" aria-label={t('그룹별 분류 근거')} data-rationale-state={data.status}>
      <div className="ws-decide-strip">
        <Badge variant="outline" className={`ws-rationale-state ws-rationale-${data.status.toLowerCase()}`}>{rationaleLabels[data.status]}</Badge>
        <p className="ws-decide-reason" title={dataText(row?.content.reason) || ''}>{line || t('아직 분류 근거가 없습니다. 공통 패턴과 구분 기준을 작성하세요.')}</p>
        <div className="ws-decide-actions">
          {editable && row && data.status !== 'CONFIRMED' && <Button size="sm" disabled={!canAccept} onClick={() => void accept()} title={t('근거를 채택하고 다음 미검토 그룹으로 이동 (A)')}><Check size={14} />{t('채택 · 다음')}<kbd aria-hidden="true">A</kbd></Button>}
          {editable && <Button size="sm" variant="ghost" disabled={busy || editing} onClick={edit}><Pencil size={14} />{row ? t('수정') : t('작성')}</Button>}
          {row && <Button size="sm" variant="ghost" aria-expanded={more} aria-label={t('상세 분류 근거 {{more}}', { more: more ? t('접기') : t('보기') })} disabled={editing} onClick={() => setMore(value => !value)}><StableLabel reserve={[t('상세'), t('접기')]}>{more ? t('접기') : t('상세')}</StableLabel></Button>}
        </div>
      </div>
      {(data.status === 'STALE' || (row && data.samples.length !== row.content.evidence_ids.length)) && <p className="ws-rationale-warning">{data.status === 'STALE' ? t('그룹 구성 또는 이름이 변경되었습니다. 분류 근거를 재검토하세요.') : t('대표 로그가 다른 그룹으로 이동했습니다. 근거와 대표 로그를 갱신하세요.')}</p>}
      {editing ? <div className="ws-decide-panel" data-editing>{editor}</div> : more && row && <div className="ws-decide-panel ws-decide-more"><p className="ws-rationale-text">{dataText(row.content.reason)}</p><div className="ws-rationale-meta ws-studio-meta-row"><span>{sources[row.source] || row.source}</span>{row.reviewed_by && <span><Check size={12} />{t('{{name}} 확인', { name: row.reviewed_by.name })}</span>}</div></div>}
    </section>
  }
  return <section className="ws-rationale ws-studio-rationale" aria-label={t('그룹별 분류 근거')} data-rationale-state={data.status}>
    <div className="ws-rationale-heading ws-studio-panel-heading"><div><h3><GitBranch size={17} />{t('분류 근거')}</h3></div><Badge variant="outline" className={`ws-rationale-state ws-rationale-${data.status.toLowerCase()}`}>{rationaleLabels[data.status]}</Badge></div>
    {!editing ? <>
      {editable && <div className="ws-rationale-actions ws-oneclick-actions">{row && data.status !== 'CONFIRMED' && <Button size="sm" disabled={!canAccept} onClick={() => void accept()} title={t('근거를 채택하고 다음 미검토 그룹으로 이동 (A)')}><Check size={14} />{t('근거 채택 · 다음')}<kbd aria-hidden="true">A</kbd></Button>}<Button variant="ghost" size="sm" disabled={busy} onClick={edit}><Pencil size={14} />{row ? t('근거 수정') : t('근거 작성')}</Button></div>}
      {row ? <><RationaleDisclosure label={t('분류 근거')} reason={row.content.reason} summary={dataText(row.content.summary)} /><div className="ws-rationale-meta ws-studio-meta-row"><span>{sources[row.source] || row.source}</span>{row.reviewed_by && <span><Check size={12} />{t('{{name}} 확인', { name: row.reviewed_by.name })}</span>}</div></>
        : <div className="ws-studio-empty"><GitBranch size={22} /><p>{t('아직 분류 근거가 없습니다.')}</p><small>{t('공통 패턴과 구분 기준을 작성하고 대표 로그를 지정하세요.')}</small></div>}
      {data.status === 'STALE' && <p className="ws-rationale-warning">{t('그룹 구성 또는 이름이 변경되었습니다. 현재 분류 근거를 재검토하세요.')}</p>}
      {row && data.samples.length !== row.content.evidence_ids.length && <p className="ws-rationale-warning">{t('대표 로그가 다른 그룹으로 이동했습니다. 분류 근거와 대표 로그를 갱신하세요.')}</p>}
      {row && <details className="ws-rationale-samples"><summary><FileText size={14} />{t('대표 근거 로그 {{count}}건 보기', { count: row.content.evidence_ids.length })}</summary>{data.samples.slice(0, moreSamples ? 20 : 3).map(sample => <details key={sample.id}><summary>{t('원문 {{lineStart}}–{{count}}행', { lineStart: sample.line_start, count: sample.line_end })} <code>{sample.id}</code></summary><pre>{sample.raw}</pre>{sample.raw_display_truncated && <small>{t('표시 길이를 초과한 원문은 보고서에서 확인하세요.')}</small>}</details>)}
        {data.samples.length > 3 && <Button variant="ghost" size="sm" type="button" onClick={() => setMoreSamples(!moreSamples)}>{moreSamples ? t('대표 로그 접기') : t('대표 로그 {{count}}건 모두 보기', { count: data.samples.length })}</Button>}
      </details>}
    </> : editor}
    <details className="ws-rationale-more"><summary><History size={14} />{t('원안·참고 사례·이력')}</summary>
    {row?.proposal && <details className="ws-rationale-disclosure"><summary>{t('{{sources}} 원안', { sources: sources[row.proposal.source] })}</summary><p className="ws-rationale-text">{dataText(row.proposal.content.reason)}</p><small>{t('최초 제안 개정 ID: {{eventId}}', { eventId: row.proposal.event_id })}</small></details>}
    {!!row?.content.reference_groups.length && <details className="ws-rationale-disclosure"><summary>{t('참고한 공유 확정 그룹 · {{count}}건', { count: row.content.reference_groups.length })}</summary><p className="ws-muted">{t('과거 확정 근거를 참고하며 원문은 기존 조회 권한을 따릅니다.')}</p>{row.content.reference_groups.map(ref => {
      const source = data.references.find(value => value.id === ref.case_id && value.group.id === ref.group_id)
      return <article key={`${ref.case_id}:${ref.group_id}`}><strong>{source ? t('{{reportId}} · 개정 {{revision}} · {{label}}', { reportId: source.report_id, revision: source.revision, label: dataText(source.group.label) }) : t('만료되었거나 더 이상 사용할 수 없는 사례')}</strong><p>{dataText(ref.reason)}</p><small>{ref.case_id} / {ref.group_id}</small>{source && <CaseSource value={source} report={report} version={version} />}{source?.rationale && <p>{dataText(source.rationale.content.reason)}</p>}</article>
    })}</details>}
    <details className="ws-rationale-disclosure" onToggle={e => { const open = e.currentTarget.open; setShowHistory(open); if (open) loadHistoryOnDemand() }}><summary>{t('이 그룹의 근거 변경 이력 · {{count}}건', { count: data.history.total })}</summary>{showHistory && (historyLoading ? <p className="ws-muted" role="status">{t('근거 변경 이력을 불러오는 중…')}</p> : <>{data.history.items.map(event => <article key={event.id}><strong>{t('분류 개정 {{revision}} · {{name}}', { revision: event.revision, name: event.actor.name })}</strong><small>{time(event.at)} · {rationaleLabels[event.rationale.status]}</small><p>{dataText(event.rationale.content.reason)}</p>{event.rationale.change_reason && <p className="ws-muted">{t('변경·확인 사유: {{changeReason}}', { changeReason: event.rationale.change_reason })}</p>}</article>)}{data.history.total > 5 && <div className="ws-rationale-actions"><Button variant="outline" size="sm" disabled={!historyOffset} onClick={() => setHistoryOffset(Math.max(0, historyOffset-5))}>{t('이전 근거 이력')}</Button><span>{historyOffset+1}–{Math.min(historyOffset+5, data.history.total)} / {data.history.total}</span><Button variant="outline" size="sm" disabled={historyOffset+5 >= data.history.total} onClick={() => setHistoryOffset(historyOffset+5)}>{t('다음 근거 이력')}</Button></div>}</>)}</details>
    </details>
  </section>
}
