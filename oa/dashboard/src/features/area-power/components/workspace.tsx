import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Check, Copy, Database, Download, LoaderCircle, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { extractErrorMessage } from '@/lib/apiErrors'
import { copyTextToClipboard } from '@/lib/clipboard'
import { downloadText } from '@/lib/download'
import { pretty, type TrackingRecord, nameOf, text } from '@/features/area-power/api'
import { StableLabel } from '@/components/ui/stable-label'
import { Toast } from '@/components/ui/toast'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export { Button }
export function Field({ label, hint, children, className = '' }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return <label className={`field ${className}`}><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}
export function Empty({ title = i18n.t('아직 등록된 데이터가 없습니다'), children }: { title?: string; children?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><Database size={23} /></span><h3>{title}</h3>{children && <p>{children}</p>}</div>
}
const BADGE_GOOD = () => new Set([
  'ready', 'completed', 'comparable', 'expected', 'published', 'active',
  i18n.t('조회 준비 완료'), i18n.t('사용'), i18n.t('접수 완료'), i18n.t('발송됨'), i18n.t('완료'), i18n.t('설명됨'), i18n.t('최신 현황'),
])
const BADGE_BAD = () => new Set([
  'failed', 'unexpected', 'open', 'anomaly',
  i18n.t('발송 실패'), i18n.t('수신자 거부'), i18n.t('분석 실패'), i18n.t('인증 오류'), i18n.t('이상'),
])
const BADGE_WARN = () => new Set([
  'pending', 'running', 'queued', 'contextual', 'needs_review', 'review',
  i18n.t('발송 후 수정'), i18n.t('발송 대기'), i18n.t('발송 요청됨'), i18n.t('일부 거부'), i18n.t('결과 불명'), i18n.t('발송 전 요약'),
  i18n.t('매핑 확인 필요'), i18n.t('기준 실행 미고정'), i18n.t('분석 대기'), i18n.t('분석 중'), i18n.t('미도착'),
])

// Raw API states are shown in Korean; the tone still comes from the raw value.
const BADGE_LABEL: Record<string, string> = {
  get ready() { return i18n.t('준비됨') }, get completed() { return i18n.t('완료') }, get comparable() { return i18n.t('비교 가능') }, get expected() { return i18n.t('예상 범위') }, get published() { return i18n.t('발행됨') }, get active() { return i18n.t('사용 중') },
  get failed() { return i18n.t('실패') }, get unexpected() { return i18n.t('예상 밖') }, get open() { return i18n.t('미해결') }, get anomaly() { return i18n.t('이상') },
  get pending() { return i18n.t('대기') }, get running() { return i18n.t('진행 중') }, get queued() { return i18n.t('대기열') }, get contextual() { return i18n.t('맥락 확인') }, get needs_review() { return i18n.t('검토 필요') }, get review() { return i18n.t('검토') },
  get cancelled() { return i18n.t('취소됨') }, get canceled() { return i18n.t('취소됨') }, get archived() { return i18n.t('보관됨') }, get loading() { return i18n.t('조회 중') }, get unknown() { return i18n.t('알 수 없음') },
}

export function Badge({ value }: { value: unknown }) {
  const raw = text(value) || 'unknown'
  const tone = BADGE_GOOD().has(raw) ? 'good' : BADGE_BAD().has(raw) ? 'bad' : BADGE_WARN().has(raw) ? 'warn' : ''
  const label = BADGE_LABEL[raw] || raw
  return <span className={`badge${tone ? ` ${tone}` : ''}`} title={label !== raw ? raw : undefined}>{label}</span>
}
export function Json({ value, label = i18n.t('전체 JSON 보기'), open = false }: { value: unknown; label?: string; open?: boolean }) {
  return <details className="json-details" open={open}><summary>{label}</summary><pre>{pretty(value)}</pre></details>
}
export function CopyButton({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { clearTimeout(timer.current) }, [])
  async function copy() {
    if (await copyTextToClipboard(value)) {
      setCopied(true); setError(''); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1800)
    } else {
      setError(t('클립보드 접근 불가: JSON 파일을 내려받아 사용하세요.'))
    }
  }
  function download() {
    downloadText(value, 'metadata.json', 'application/json')
  }
  return <span className="copy-control"><Button type="button" variant="ghost" size="sm" onClick={copy} aria-label={label}>{copied ? <Check size={14} /> : <Copy size={14} />}<StableLabel reserve={label.length > 3 ? label : t('복사됨')}>{copied ? t('복사됨') : label}</StableLabel></Button>{error && <small role="alert">{error}<Button type="button" variant="ghost" size="sm" onClick={download}><Download size={14} />{t('JSON 내려받기')}</Button></small>}</span>
}
export function RecordOptions({ records }: { records: TrackingRecord[] }) {
  return <>{records.map(record => <option key={record.id} value={record.id}>{nameOf(record)} · r{record.revision} · {record.id.slice(0, 8)}</option>)}</>
}
export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { const dialog = ref.current; dialog?.showModal(); return () => { dialog?.close() } }, [])
  return <dialog ref={ref} className="modal" aria-label={title} onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose() }}><div className="modal-head"><h2>{title}</h2><Button variant="ghost" size="icon" onClick={onClose} aria-label={t('대화상자 닫기')}><X size={19} /></Button></div>{children}</dialog>
}
export function useAction() {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const active = useRef(false)
  async function run(action: () => Promise<void>, success = t('저장되었습니다.')) {
    if (active.current) return
    active.current = true; setBusy(true); setError(''); setNotice('')
    try { await action(); setNotice(success) } catch (cause) { setError(extractErrorMessage(cause, t('요청에 실패했습니다.'))) }
    finally { active.current = false; setBusy(false) }
  }
  return { busy, error, notice, run, feedback: <><Toast tone="error" message={error} onDismiss={() => setError('')} /><Toast message={notice} onDismiss={() => setNotice('')} /></>,
    /** For native modal dialogs, which sit above every toast. */
    inlineFeedback: <>{error && <div className="notice error" role="alert">{error}</div>}{notice && <div className="notice success" role="status">{notice}</div>}</> }
}
export function Submit({ busy, children }: { busy: boolean; children: ReactNode }) {
  return <Button type="submit" disabled={busy}>{busy && <LoaderCircle size={16} className="spin" />}{children}</Button>
}
export function JsonEditor({ label, value, onChange, hint, required = true }: { label: string; value: string; onChange: (value: string) => void; hint?: string; required?: boolean }) {
  return <Field label={label} hint={hint}><textarea spellCheck={false} className="code-input" rows={9} value={value} onChange={event => onChange(event.target.value)} required={required} /></Field>
}
export const prevent = (event: FormEvent, action: () => void) => { event.preventDefault(); action() }
