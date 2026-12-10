import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Bell, BellOff, CheckCircle2, Clock, Mail, RefreshCw, Send, TriangleAlert, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { accessError } from './accessApi'
import type {
  AccessApi,
  AccessNotificationDelivery,
  AccessNotificationSettingsData,
  AccessNotificationTestResponse,
} from './accessApi'

const MAX_RECIPIENTS = 20
const SIMPLE_EMAIL_PATTERN = /^[^\s@,;<>()[\]\\"]+@[^\s@,;<>()[\]\\"]+$/

function parseRecipientTokens(raw: string): string[] {
  const tokens = raw
    .split(/[\s,;]+/)
    .map(item => item.trim())
    .filter(Boolean)
  const seen = new Set<string>()
  const unique: string[] = []
  for (const token of tokens) {
    const key = token.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(token)
    }
  }
  return unique
}

function sameRecipients(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, idx) => item === b[idx])
}

function formatDateTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('ko-KR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function deliveryStatusMeta(delivery: AccessNotificationDelivery): { label: string; className: string } {
  switch (delivery.state) {
    case 'accepted':
      return { label: '접수 완료', className: 'am-status-approved' }
    case 'requested':
      return { label: '발송 대기', className: 'am-status-pending' }
    case 'partially_accepted':
      return { label: '일부 접수', className: 'am-status-pending' }
    case 'ambiguous':
      return { label: '확인 필요', className: 'am-status-pending' }
    case 'rejected':
    case 'failed':
      return { label: '발송 실패', className: 'am-status-rejected' }
    default:
      return { label: delivery.state || '상태 확인', className: '' }
  }
}

function summarizeRecipients(recipients: string[]): string {
  if (!recipients.length) return '—'
  if (recipients.length === 1) return recipients[0]
  return `${recipients[0]} 외 ${recipients.length - 1}명`
}

type Props = {
  api: AccessApi
  initialData: AccessNotificationSettingsData
  users: { user_id: string; display_name: string }[]
}

export default function AccessNotificationSettings({ api, initialData, users }: Props) {
  const inputId = useId()
  const toggleId = useId()
  const [data, setData] = useState<AccessNotificationSettingsData>(initialData)
  const [enabled, setEnabled] = useState(initialData.enabled)
  const [recipientsText, setRecipientsText] = useState(initialData.recipients.join(', '))
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    setData(initialData)
    setEnabled(initialData.enabled)
    setRecipientsText(initialData.recipients.join(', '))
  }, [initialData])

  const load = useCallback(async (keepDraft = false) => {
    setLoading(true)
    try {
      const next = await api<AccessNotificationSettingsData>('/api/admin/access/notifications')
      if (!mountedRef.current) return
      setData(next)
      if (!keepDraft) {
        setEnabled(next.enabled)
        setRecipientsText(next.recipients.join(', '))
      }
      setError('')
    } catch (cause) {
      if (mountedRef.current) setError(accessError(cause))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [api])

  const parsedRecipients = useMemo(() => parseRecipientTokens(recipientsText), [recipientsText])
  const invalidRecipients = useMemo(
    () => parsedRecipients.filter(item => !SIMPLE_EMAIL_PATTERN.test(item)),
    [parsedRecipients],
  )
  const tooManyRecipients = parsedRecipients.length > MAX_RECIPIENTS
  const savedRecipients = data.recipients
  const dirty = enabled !== data.enabled || !sameRecipients(parsedRecipients, savedRecipients)
  const missingRecipientsWhenEnabled = enabled && parsedRecipients.length === 0
  const canSave = !loading && !busy && !testing && dirty && !invalidRecipients.length && !tooManyRecipients && !missingRecipientsWhenEnabled
  const canSendTest = !loading && !busy && !testing && !dirty && savedRecipients.length > 0 && data.mail_queue.available

  const updatedByLabel = useMemo(() => {
    if (!data?.updated_by) return ''
    const found = users.find(u => u.user_id === data.updated_by)
    return found ? `${found.display_name} (${found.user_id})` : data.updated_by
  }, [data?.updated_by, users])

  function removeRecipient(target: string) {
    const remaining = parsedRecipients.filter(item => item !== target)
    setRecipientsText(remaining.join(', '))
    setError('')
    setNotice('')
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault()
    if (!data || !canSave) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const saved = await api<AccessNotificationSettingsData>('/api/admin/access/notifications', {
        enabled,
        recipients: parsedRecipients,
        expected_revision: data.revision,
      })
      setData(saved)
      setEnabled(saved.enabled)
      setRecipientsText(saved.recipients.join(', '))
      setNotice(
        saved.enabled
          ? `권한 신청 알림 메일을 켰습니다. (${saved.recipients.length}명 수신)`
          : '권한 신청 알림 메일을 껐습니다.',
      )
    } catch (cause) {
      setError(accessError(cause))
    } finally {
      setBusy(false)
    }
  }

  async function handleSendTest() {
    if (!data || !canSendTest) return
    setTesting(true)
    setError('')
    setNotice('')
    try {
      const result = await api<AccessNotificationTestResponse>('/api/admin/access/notifications/test', {})
      setData(prev => ({ ...prev, mail_queue: result.mail_queue, recent_deliveries: result.recent_deliveries }))
      setNotice(`테스트 메일 발송을 요청했습니다 (${summarizeRecipients(result.delivery.recipients)}). 잠시 후 ‘상태 새로고침’으로 접수 여부를 확인하세요.`)
    } catch (cause) {
      setError(accessError(cause))
    } finally {
      setTesting(false)
    }
  }

  const queue = data?.mail_queue
  const deliveries = data?.recent_deliveries ?? []

  return (
    <section className="am-panel an-panel" aria-label="권한 신청 알림 메일 설정">
      <div className="am-panel-heading">
        <div className="an-heading-title">
          <div>
            <h2>권한 신청 알림 메일</h2>
            <p className="studio-section-description">
              사용자가 프로젝트 수정 권한을 신청하면 지정한 이메일로 즉시 알림을 보냅니다.
            </p>
          </div>
        </div>
        <div className="an-status-badges">
          {data && (
            <Badge
              variant="outline"
              className={`am-status ${data.enabled ? 'am-status-approved' : ''}`}
            >
              {data.enabled ? <Bell size={12} aria-hidden="true" /> : <BellOff size={12} aria-hidden="true" />}
              {data.enabled ? `알림 켜짐 · ${savedRecipients.length}명` : '알림 꺼짐'}
            </Badge>
          )}
          {queue && (
            <Badge
              variant="outline"
              className={`am-status ${
                queue.worker_online
                  ? 'am-status-approved'
                  : queue.available
                    ? 'am-status-pending'
                    : 'am-status-rejected'
              }`}
            >
              {queue.worker_online
                ? '메일 워커 실행 중'
                : queue.available
                  ? '발송 대기열 준비됨'
                  : '메일 서비스 미연결'}
            </Badge>
          )}
          <Mail size={18} aria-hidden="true" />
        </div>
      </div>

      <form className="am-form an-form" onSubmit={event => void handleSave(event)}>
        {error && <p className="am-error" role="alert">{error}</p>}
        {notice && <p className="am-notice" role="status">{notice}</p>}

        {loading && !data ? (
          <p className="an-muted" role="status">알림 설정을 불러오고 있습니다.</p>
        ) : data ? (
          <>
            <label className="an-toggle-row" htmlFor={toggleId}>
              <input
                id={toggleId}
                type="checkbox"
                checked={enabled}
                disabled={busy || testing}
                onChange={event => {
                  setEnabled(event.target.checked)
                  setError('')
                  setNotice('')
                }}
              />
              <span>
                <strong>권한 신청 시 메일 알림 받기</strong>
                <small>새 권한 신청이 접수될 때마다 아래 수신자에게 신청자·프로젝트·사유와 승인 링크를 메일로 발송합니다.</small>
              </span>
            </label>

            <label htmlFor={inputId}>
              알림 수신 이메일
              <Input
                id={inputId}
                type="text"
                value={recipientsText}
                disabled={busy || testing}
                placeholder="admin@company.com, backup@company.com"
                aria-invalid={invalidRecipients.length > 0 || tooManyRecipients || missingRecipientsWhenEnabled}
                onChange={event => {
                  setRecipientsText(event.target.value)
                  setError('')
                  setNotice('')
                }}
              />
              <small>
                쉼표(,)·세미콜론(;)·공백으로 여러 이메일을 구분해 입력할 수 있습니다 (최대 {MAX_RECIPIENTS}명).
                권한 신청 알림은 여기 등록한 수신자에게만 발송되며 Area·Power 기본 수신자에는 발송되지 않습니다.
              </small>
            </label>

            {parsedRecipients.length > 0 && (
              <div className="an-chip-list" aria-label="입력된 수신자 목록">
                {parsedRecipients.map(email => {
                  const invalid = !SIMPLE_EMAIL_PATTERN.test(email)
                  return (
                    <span key={email} className={`an-chip ${invalid ? 'is-invalid' : ''}`}>
                      <span>{email}</span>
                      <button
                        type="button"
                        disabled={busy || testing}
                        aria-label={`${email} 수신자 제거`}
                        onClick={() => removeRecipient(email)}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  )
                })}
              </div>
            )}

            {invalidRecipients.length > 0 && (
              <p className="an-inline-warn" role="alert">
                <TriangleAlert size={14} aria-hidden="true" />
                이메일 형식을 확인해 주세요: {invalidRecipients.join(', ')}
              </p>
            )}
            {tooManyRecipients && (
              <p className="an-inline-warn" role="alert">
                <TriangleAlert size={14} aria-hidden="true" />
                수신자는 최대 {MAX_RECIPIENTS}명까지 등록할 수 있습니다.
              </p>
            )}
            {missingRecipientsWhenEnabled && (
              <p className="an-inline-warn">
                <TriangleAlert size={14} aria-hidden="true" />
                알림을 켜려면 수신자 이메일을 1개 이상 입력해 주세요.
              </p>
            )}

            <div className="an-actions-bar">
              <div className="an-actions-buttons">
                <Button type="submit" disabled={!canSave}>
                  {busy ? '저장 중…' : '알림 설정 저장'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!canSendTest}
                  title={
                    dirty
                      ? '변경한 설정을 먼저 저장한 뒤 테스트 메일을 발송하세요.'
                      : !data.mail_queue.available
                        ? 'OA 메일 발송 대기열이 연결되어 있지 않습니다.'
                        : !savedRecipients.length
                          ? '수신자 이메일을 먼저 저장해 주세요.'
                          : '현재 저장된 수신자에게 테스트 메일을 발송합니다.'
                  }
                  onClick={() => void handleSendTest()}
                >
                  <Send size={14} />
                  {testing ? '발송 요청 중…' : '테스트 메일 발송'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={loading || busy || testing}
                  onClick={() => void load(dirty)}
                >
                  <RefreshCw size={14} />
                  상태 새로고침
                </Button>
              </div>
              {data.revision > 0 && (
                <span className="an-meta">
                  마지막 저장: {updatedByLabel} · {formatDateTime(data.updated_at)}
                </span>
              )}
            </div>

            {dirty && !enabled && parsedRecipients.length > 0 && (
              <p className="an-hint">알림이 꺼진 상태입니다. 권한 신청 시 메일을 받으려면 위 ‘권한 신청 시 메일 알림 받기’를 켜고 저장해 주세요.</p>
            )}
            {dirty && savedRecipients.length > 0 && (
              <p className="an-hint">변경 사항을 저장한 뒤 테스트 메일을 발송할 수 있습니다.</p>
            )}

            {!data.mail_queue.available && (
              <p className="an-queue-note">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  설정은 DB에 저장되지만 현재 서버에 메일 발송 대기열이 연결되어 있지 않습니다.
                  운영 OA 서버에서 Area/Power DB(<code>AREA_POWER_ENABLED=true</code>)와 사내 메일 워커(<code>python -m oa.mail_app</code>)가 연결되면 저장된 수신자로 알림이 자동 발송됩니다.
                </span>
              </p>
            )}

            {data.mail_queue.available && !data.mail_queue.worker_online && (
              <p className="an-hint">
                <Clock size={14} aria-hidden="true" />
                발송 요청은 DB 대기열에 기록되며 OA 메일 워커(<code>python -m oa.mail_app</code>)가 실행 중일 때 사내 메일 서비스로 전송됩니다.
              </p>
            )}

            {deliveries.length > 0 && (
              <div className="an-deliveries">
                <div className="an-deliveries-head">
                  <h3>최근 알림 발송 상태</h3>
                  <span>최근 {deliveries.length}건</span>
                </div>
                <ul className="an-delivery-list">
                  {deliveries.map(item => {
                    const meta = deliveryStatusMeta(item)
                    const isTest = item.kind === 'test'
                    const title = isTest
                      ? '테스트 메일'
                      : `${item.project_name || '프로젝트'} · ${item.requester_display_name || item.requester_user_id || '사용자'}`
                    return (
                      <li key={item.mail_id}>
                        <div className="an-delivery-main">
                          <strong>
                            {item.state === 'accepted' && <CheckCircle2 size={14} aria-hidden="true" />}
                            {title}
                          </strong>
                          <span>
                            {summarizeRecipients(item.recipients)} · {formatDateTime(item.created_at)}
                          </span>
                          {item.error && (
                            <span className="an-delivery-error">
                              오류: {item.error.code}{item.error.message ? ` — ${item.error.message}` : ''}
                            </span>
                          )}
                        </div>
                        <Badge variant="outline" className={`am-status ${meta.className}`}>
                          {meta.label}
                        </Badge>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </>
        ) : null}
      </form>
    </section>
  )
}
