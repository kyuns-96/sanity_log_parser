import { Mail } from 'lucide-react'
import { date, text } from '../api'
import { Button } from '../components/workspace'
import { MAIL_STATE_LABEL, type TrackingMailSnapshot } from '../trackingApi'
import { MailPreviewFrame } from './MailPreviewFrame'
import { MailSnapshotBody } from './MailSnapshotBody'
import { useTranslation } from 'react-i18next'

interface TrackingMailSnapshotBannerProps {
  mailSnapshot: TrackingMailSnapshot
  onClose: () => void
  onOpenComparison: (comparisonId: string) => void
}

export function TrackingMailSnapshotBanner({
  mailSnapshot,
  onClose,
  onOpenComparison,
}: TrackingMailSnapshotBannerProps) {
  const { t } = useTranslation()
  return (
    <section className="panel tracking-snapshot-banner" aria-label={t('메일 발송 당시 고정 결과')}>
      <div className="tracking-snapshot-head">
        <div>
          <strong>
            <Mail size={15} aria-hidden="true" />{' '}
            {mailSnapshot.kind === 'tracking_top_mail' ? t('TOP 요약 발송 당시 결과') : t('블록 결과 메일 발송 당시 결과')}
          </strong>
          <small>
            {t('발송 시각 {{frozenAt}} · {{mailStateLabel}}{{hasNewerResults}}', { frozenAt: date(text(mailSnapshot.snapshot.frozen_at) || mailSnapshot.created_at), mailStateLabel: MAIL_STATE_LABEL[mailSnapshot.delivery.state] || mailSnapshot.delivery.state, hasNewerResults: mailSnapshot.has_newer_results ? ` ${t('· 발송 이후 수정본이 도착했습니다')}` : '' })}
          </small>
        </div>
        <Button variant="outline" size="sm" onClick={onClose}>
          {t('최신 현황으로 돌아가기')}
        </Button>
      </div>
      <MailSnapshotBody
        kind={mailSnapshot.kind}
        snapshot={mailSnapshot.snapshot}
        onOpenComparison={onOpenComparison}
      />
      {mailSnapshot.body && (
        <details className="settings-advanced">
          <summary><span>{t('메일 본문 보기')}</span>{mailSnapshot.subject && <small>{mailSnapshot.subject}</small>}</summary>
          <div className="settings-advanced-body">
            <MailPreviewFrame
              key={mailSnapshot.id}
              title={mailSnapshot.subject || t('메일 본문')}
              subject={mailSnapshot.subject}
              textBody={mailSnapshot.body}
              htmlBody={mailSnapshot.html_body}
              defaultHeight={560}
            />
          </div>
        </details>
      )}
    </section>
  )
}
