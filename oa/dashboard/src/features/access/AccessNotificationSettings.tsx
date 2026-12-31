import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Bell, BellOff, CheckCircle2, Clock, Mail, RefreshCw, Send, TriangleAlert, X } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatKoDateTime } from '@/lib/utils'
import { Toast } from '@/components/ui/toast'
import { accessError } from './accessApi'
import type {
  AccessApi,
  AccessNotificationDelivery,
  AccessNotificationSettingsData,
  AccessNotificationTestResponse,
} from './accessApi'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

const MAX_RECIPIENTS = 20
const SIMPLE_EMAIL_PATTERN = /^[^\s@,;<>()[\]\\"]+@[^\s@,;<>()[\]\\"]+$/
const MAIL_DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

function normalizeDomainInput(raw: string): string {
  const trimmed = raw.trim()
  const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1).trim() : trimmed
  return withoutAt.toLowerCase()
}

function deliveryTitle(item: AccessNotificationDelivery): string {
  if (item.kind === 'test') return i18n.t('테스트 메일')
  const subject = `${item.project_name || i18n.t('프로젝트')} · ${item.requester_display_name || item.requester_user_id || i18n.t('사용자')}`
  if (item.kind === 'access_approved') return i18n.t('[승인 완료] {{subject}}', { subject })
  if (item.kind === 'access_rejected') return i18n.t('[신청 거절] {{subject}}', { subject })
  return i18n.t('[신청 알림] {{subject}}', { subject })
}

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

function deliveryStatusMeta(delivery: AccessNotificationDelivery): { label: string; className: string } {
  switch (delivery.state) {
    case 'accepted':
      return { label: i18n.t('접수 완료'), className: 'am-status-approved' }
    case 'requested':
      return { label: i18n.t('발송 대기'), className: 'am-status-pending' }
    case 'partially_accepted':
      return { label: i18n.t('일부 접수'), className: 'am-status-pending' }
    case 'ambiguous':
      return { label: i18n.t('확인 필요'), className: 'am-status-pending' }
    case 'rejected':
    case 'failed':
      return { label: i18n.t('발송 실패'), className: 'am-status-rejected' }
    default:
      return { label: delivery.state || i18n.t('상태 확인'), className: '' }
  }
}

function summarizeRecipients(recipients: string[]): string {
  if (!recipients.length) return '—'
  if (recipients.length === 1) return recipients[0]
  return i18n.t('{{recipients}} 외 {{count}}명', { recipients: recipients[0], count: recipients.length - 1 })
}

type Props = {
  api: AccessApi
  initialData: AccessNotificationSettingsData
  users: { user_id: string; display_name: string }[]
}

export default function AccessNotificationSettings({ api, initialData, users }: Props) {
  const { t } = useTranslation()
  const inputId = useId()
  const toggleId = useId()
  const decisionToggleId = useId()
  const domainInputId = useId()
  const [data, setData] = useState<AccessNotificationSettingsData>(initialData)
  const [enabled, setEnabled] = useState(initialData.enabled)
  const [recipientsText, setRecipientsText] = useState(initialData.recipients.join(', '))
  const [notifyRequesterOnDecision, setNotifyRequesterOnDecision] = useState(
    initialData.notify_requester_on_decision ?? true,
  )
  const [userMailDomain, setUserMailDomain] = useState(initialData.user_mail_domain ?? '')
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
    setNotifyRequesterOnDecision(initialData.notify_requester_on_decision ?? true)
    setUserMailDomain(initialData.user_mail_domain ?? '')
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
        setNotifyRequesterOnDecision(next.notify_requester_on_decision ?? true)
        setUserMailDomain(next.user_mail_domain ?? '')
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
  const savedNotifyDecision = data.notify_requester_on_decision ?? true
  const savedDomain = data.user_mail_domain ?? ''
  const normalizedDomain = useMemo(() => normalizeDomainInput(userMailDomain), [userMailDomain])
  const invalidDomain = normalizedDomain.length > 0 && (
    normalizedDomain.length > 253 || !MAIL_DOMAIN_PATTERN.test(normalizedDomain)
  )
  const dirty = (
    enabled !== data.enabled
    || !sameRecipients(parsedRecipients, savedRecipients)
    || notifyRequesterOnDecision !== savedNotifyDecision
    || normalizedDomain !== savedDomain
  )
  const missingRecipientsWhenEnabled = enabled && parsedRecipients.length === 0
  const canSave = (
    !loading
    && !busy
    && !testing
    && dirty
    && !invalidRecipients.length
    && !tooManyRecipients
    && !missingRecipientsWhenEnabled
    && !invalidDomain
  )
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
        notify_requester_on_decision: notifyRequesterOnDecision,
        user_mail_domain: normalizedDomain || null,
        expected_revision: data.revision,
      })
      setData(saved)
      setEnabled(saved.enabled)
      setRecipientsText(saved.recipients.join(', '))
      setNotifyRequesterOnDecision(saved.notify_requester_on_decision ?? true)
      setUserMailDomain(saved.user_mail_domain ?? '')
      setNotice(t('권한 알림 메일 설정을 저장했습니다.'))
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
      setNotice(t('테스트 메일 발송을 요청했습니다 ({{recipients}}). 잠시 후 ‘상태 새로고침’으로 접수 여부를 확인하세요.', { recipients: summarizeRecipients(result.delivery.recipients) }))
    } catch (cause) {
      setError(accessError(cause))
    } finally {
      setTesting(false)
    }
  }

  const queue = data?.mail_queue
  const deliveries = data?.recent_deliveries ?? []
  const hasEffectiveDomain = Boolean(normalizedDomain || queue?.env_user_mail_domain_configured)

  return (
    <section className="am-panel an-panel" aria-label={t('권한 신청 알림 메일 설정')}>
      <div className="am-panel-heading">
        <div className="an-heading-title">
          <div>
            <h2>{t('권한 신청 · 승인 알림 메일')}</h2>
            <p className="studio-section-description">
              <Trans t={t} i18nKey="권한 신청 시 관리자에게 알림을 보내고, 승인·거절 시 신청자(<code>사내ID@도메인</code>)에게 결과를 자동 발송합니다." components={{ code: <code /> }} />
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
              {data.enabled ? t('관리자 알림 켜짐 · {{count}}명', { count: savedRecipients.length }) : t('관리자 알림 꺼짐')}
            </Badge>
          )}
          {data && (
            <Badge
              variant="outline"
              className={`am-status ${
                savedNotifyDecision
                  ? (savedDomain || queue?.env_user_mail_domain_configured ? 'am-status-approved' : 'am-status-pending')
                  : ''
              }`}
            >
              {savedNotifyDecision
                ? (savedDomain || queue?.env_user_mail_domain_configured ? t('결과 메일 켜짐') : t('결과 메일 · 도메인 필요'))
                : t('결과 메일 꺼짐')}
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
                ? t('메일 워커 실행 중')
                : queue.available
                  ? t('발송 대기열 준비됨')
                  : t('메일 서비스 미연결')}
            </Badge>
          )}
          <Mail size={18} aria-hidden="true" />
        </div>
      </div>

      <form className="am-form an-form" onSubmit={event => void handleSave(event)}>
        {error && !data && <p className="am-error" role="alert">{error}</p>}
        <Toast tone="error" message={data ? error : ''} onDismiss={() => setError('')} /><Toast message={notice} onDismiss={() => setNotice('')} />

        {loading && !data ? (
          <p className="an-muted" role="status">{t('알림 설정을 불러오고 있습니다.')}</p>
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
                <strong>{t('권한 신청 시 메일 알림 받기')}</strong>
                <small>{t('새 권한 신청이 접수될 때마다 아래 수신자에게 신청자·프로젝트 정보와 승인 링크를 메일로 발송합니다.')}</small>
              </span>
            </label>

            <label htmlFor={inputId}>
              {t('알림 수신 이메일')}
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
                {t('쉼표(,)·세미콜론(;)·공백으로 여러 이메일을 구분해 입력할 수 있습니다 (최대 {{count}}명). 권한 신청 알림은 여기 등록한 수신자에게만 발송되며 Area·Power 기본 수신자에는 발송되지 않습니다.', { count: MAX_RECIPIENTS })}
              </small>
            </label>

            {parsedRecipients.length > 0 && (
              <div className="an-chip-list" aria-label={t('입력된 수신자 목록')}>
                {parsedRecipients.map(email => {
                  const invalid = !SIMPLE_EMAIL_PATTERN.test(email)
                  return (
                    <span key={email} className={`an-chip ${invalid ? 'is-invalid' : ''}`}>
                      <span>{email}</span>
                      <button
                        type="button"
                        disabled={busy || testing}
                        aria-label={t('{{email}} 수신자 제거', { email })}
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
                {t('이메일 형식을 확인해 주세요: {{invalidRecipients}}', { invalidRecipients: invalidRecipients.join(', ') })}
              </p>
            )}
            {tooManyRecipients && (
              <p className="an-inline-warn" role="alert">
                <TriangleAlert size={14} aria-hidden="true" />
                {t('수신자는 최대 {{count}}명까지 등록할 수 있습니다.', { count: MAX_RECIPIENTS })}
              </p>
            )}
            {missingRecipientsWhenEnabled && (
              <p className="an-inline-warn">
                <TriangleAlert size={14} aria-hidden="true" />
                {t('알림을 켜려면 수신자 이메일을 1개 이상 입력해 주세요.')}
              </p>
            )}

            <div className="an-subsection">
              <label className="an-toggle-row" htmlFor={decisionToggleId}>
                <input
                  id={decisionToggleId}
                  type="checkbox"
                  checked={notifyRequesterOnDecision}
                  disabled={busy || testing}
                  onChange={event => {
                    setNotifyRequesterOnDecision(event.target.checked)
                    setError('')
                    setNotice('')
                  }}
                />
                <span>
                  <strong>{t('승인 · 거절 시 신청자에게 결과 메일 자동 발송')}</strong>
                  <small>
                    <Trans t={t} i18nKey="관리자가 권한 요청을 승인하거나 거절하면 신청자의 사내 ID에 아래 도메인을 붙여 (<code>사내ID@도메인</code>) 승인·거절 결과를 즉시 메일로 보냅니다." components={{ code: <code /> }} />
                  </small>
                </span>
              </label>

              <label htmlFor={domainInputId}>
                {t('신청자 사내 이메일 도메인')}
                <Input
                  id={domainInputId}
                  type="text"
                  value={userMailDomain}
                  disabled={busy || testing}
                  placeholder={queue?.env_user_mail_domain_configured ? t('서버 환경변수 도메인 사용 중 (필요 시 덮어쓰기)') : 'company.com'}
                  aria-invalid={invalidDomain}
                  onChange={event => {
                    setUserMailDomain(event.target.value)
                    setError('')
                    setNotice('')
                  }}
                />
                <small>
                  <Trans t={t} i18nKey="<code>@</code> 없이 도메인만 입력해도 됩니다 (예: <code2>company.com</code2>). 비워 두면 OA 서버 환경변수<code3>ACCESS_MAIL_USER_DOMAIN</code3>을 사용합니다." components={{ code: <code />, code2: <code />, code3: <code /> }} />
                </small>
              </label>

              {invalidDomain && (
                <p className="an-inline-warn" role="alert">
                  <TriangleAlert size={14} aria-hidden="true" />
                  {t('이메일 도메인 형식을 확인해 주세요. (예: company.com)')}
                </p>
              )}
              {notifyRequesterOnDecision && !invalidDomain && !hasEffectiveDomain && (
                <p className="an-hint">
                  <TriangleAlert size={14} aria-hidden="true" />
                  <Trans t={t} i18nKey="도메인이 아직 설정되지 않았습니다. 위 도메인을 입력해 저장하거나 OA 서버 환경변수<code>ACCESS_MAIL_USER_DOMAIN</code>을 설정해야 신청자에게 결과 메일이 발송됩니다." components={{ code: <code /> }} />
                </p>
              )}
              {notifyRequesterOnDecision && !normalizedDomain && queue?.env_user_mail_domain_configured && (
                <p className="an-hint">
                  <Trans t={t} i18nKey="서버 환경변수(<code>ACCESS_MAIL_USER_DOMAIN</code>)에 설정된 도메인으로 신청자 결과 메일을 발송합니다." components={{ code: <code /> }} />
                </p>
              )}
            </div>

            <div className="an-actions-bar">
              <div className="an-actions-buttons">
                <Button type="submit" disabled={!canSave}>
                  <StableLabel reserve={t('알림 설정 저장')}>{busy ? t('저장 중…') : t('알림 설정 저장')}</StableLabel>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!canSendTest}
                  title={
                    dirty
                      ? t('변경한 설정을 먼저 저장한 뒤 테스트 메일을 발송하세요.')
                      : !data.mail_queue.available
                        ? t('OA 메일 발송 대기열이 연결되어 있지 않습니다.')
                        : !savedRecipients.length
                          ? t('수신자 이메일을 먼저 저장해 주세요.')
                          : t('현재 저장된 수신자에게 테스트 메일을 발송합니다.')
                  }
                  onClick={() => void handleSendTest()}
                >
                  <Send size={14} />
                  <StableLabel reserve={t('테스트 메일 발송')}>{testing ? t('발송 요청 중…') : t('테스트 메일 발송')}</StableLabel>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={loading || busy || testing}
                  onClick={() => void load(dirty)}
                >
                  <RefreshCw size={14} />
                  {t('상태 새로고침')}
                </Button>
              </div>
              {data.revision > 0 && (
                <span className="an-meta">
                  {t('마지막 저장: {{updatedByLabel}} · {{updatedAt}}', { updatedByLabel, updatedAt: formatKoDateTime(data.updated_at) })}
                </span>
              )}
            </div>

            {dirty && !enabled && parsedRecipients.length > 0 && (
              <p className="an-hint">{t('알림이 꺼진 상태입니다. 권한 신청 시 메일을 받으려면 위 ‘권한 신청 시 메일 알림 받기’를 켜고 저장해 주세요.')}</p>
            )}
            {dirty && savedRecipients.length > 0 && (
              <p className="an-hint">{t('변경 사항을 저장한 뒤 테스트 메일을 발송할 수 있습니다.')}</p>
            )}

            {!data.mail_queue.available && (
              <p className="an-queue-note">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  <Trans t={t} i18nKey="설정은 DB에 저장되지만 현재 서버에 메일 발송 대기열이 연결되어 있지 않습니다. 운영 OA 서버에서 Area/Power DB(<code>AREA_POWER_ENABLED=true</code>)와 사내 메일 워커(<code2>python -m oa.mail_app</code2>)가 연결되면 저장된 수신자로 알림이 자동 발송됩니다." components={{ code: <code />, code2: <code /> }} />
                </span>
              </p>
            )}

            {data.mail_queue.available && !data.mail_queue.worker_online && (
              <p className="an-hint">
                <Clock size={14} aria-hidden="true" />
                <Trans t={t} i18nKey="발송 요청은 DB 대기열에 기록되며 OA 메일 워커(<code>python -m oa.mail_app</code>)가 실행 중일 때 사내 메일 서비스로 전송됩니다." components={{ code: <code /> }} />
              </p>
            )}

            {deliveries.length > 0 && (
              <div className="an-deliveries">
                <div className="an-deliveries-head">
                  <h3>{t('최근 알림 발송 상태')}</h3>
                  <span>{t('최근 {{count}}건', { count: deliveries.length })}</span>
                </div>
                <ul className="an-delivery-list">
                  {deliveries.map(item => {
                    const meta = deliveryStatusMeta(item)
                    const title = deliveryTitle(item)
                    return (
                      <li key={item.mail_id}>
                        <div className="an-delivery-main">
                          <strong>
                            {item.state === 'accepted' && <CheckCircle2 size={14} aria-hidden="true" />}
                            {title}
                          </strong>
                          <span>
                            {summarizeRecipients(item.recipients)} · {formatKoDateTime(item.created_at)}
                          </span>
                          {item.error && (
                            <span className="an-delivery-error">
                              {t('오류: {{code}}{{message}}', { code: item.error.code, message: item.error.message ? ` — ${item.error.message}` : '' })}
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
