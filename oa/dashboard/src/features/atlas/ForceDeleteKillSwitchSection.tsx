import { ShieldAlert } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Trans, useTranslation } from 'react-i18next'

export interface ForceDeleteKillSwitchSectionProps {
  killSwitchAllowed: boolean
  killSwitchOn: boolean
  onKillSwitchChange: (checked: boolean) => void
  busy: boolean
  checkboxLabel: string
  warningText: string
  entityLabel: string
  targetName: string
  confirmName: string
  onConfirmNameChange: (value: string) => void
  reason: string
  onReasonChange: (value: string) => void
  reasonPlaceholder: string
}

export function ForceDeleteKillSwitchSection({
  killSwitchAllowed,
  killSwitchOn,
  onKillSwitchChange,
  busy,
  checkboxLabel,
  warningText,
  entityLabel,
  targetName,
  confirmName,
  onConfirmNameChange,
  reason,
  onReasonChange,
  reasonPlaceholder,
}: ForceDeleteKillSwitchSectionProps) {
  const { t } = useTranslation()
  if (!killSwitchAllowed) {
    return (
      <div className="rounded-md border border-border bg-muted/40 p-3 text-xs">
        <Trans t={t} i18nKey="서버 설정(<code>ATLAS_DISABLE_FORCE_PROJECT_DELETE</code>)에 의해 강제 삭제(Kill Switch)가 비활성화되어 있습니다." components={{ code: <code /> }} />
      </div>
    )
  }
  return (
    <div className="rounded-md border border-destructive/50 bg-destructive/5 p-3 space-y-3">
      <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-destructive">
        <input
          type="checkbox"
          checked={killSwitchOn}
          disabled={busy}
          onChange={e => onKillSwitchChange(e.target.checked)}
        />
        <ShieldAlert size={15} />
        {checkboxLabel}
      </label>
      {killSwitchOn && (
        <div className="space-y-2 text-xs">
          <p className="text-destructive">{warningText}</p>
          <label>
            {t('확인용 {{entityLabel}} 이름 (', { entityLabel })}<strong>{targetName}</strong>)
            <Input
              aria-label={t('강제 삭제 확인용 {{entityLabel}} 이름', { entityLabel })}
              value={confirmName}
              disabled={busy}
              placeholder={targetName}
              onChange={e => onConfirmNameChange(e.target.value)}
            />
          </label>
          <label>
            {t('강제 삭제 사유 (필수)')}
            <Textarea
              aria-label={t('강제 삭제 사유')}
              value={reason}
              required
              maxLength={1000}
              rows={2}
              disabled={busy}
              placeholder={reasonPlaceholder}
              onChange={e => onReasonChange(e.target.value)}
            />
          </label>
        </div>
      )}
    </div>
  )
}
