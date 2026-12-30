import { aiConnectionNotice, needsPersonalCredential, taskDefaultNotice } from '@/features/ai/AiModelSelect'
import type { CodexCapability } from './workspaceApi'
import { useTranslation } from 'react-i18next'

export interface WorkspaceAiNoticesProps {
  production: boolean
  ai?: CodexCapability
  choice?: CodexCapability
  stage: 'cluster' | 'review'
}

export function WorkspaceAiNotices({ production, ai, choice, stage }: WorkspaceAiNoticesProps) {
  const { t } = useTranslation()
  if (!production) return null
  const personalTokenMessage = stage === 'cluster'
    ? t('개인 AI 토큰을 사용할 수 없습니다. 화면 상단의 ‘개인 AI 토큰’에서 등록 상태와 만료일을 확인해 주세요.')
    : t('화면 상단의 ‘개인 AI 토큰’에서 본인의 토큰을 등록하거나 교체해 주세요.')
  const connectionMessage = aiConnectionNotice(choice)
  const defaultMessage = taskDefaultNotice(ai, stage === 'cluster' ? t('분류') : t('판정'))

  return (
    <>
      {needsPersonalCredential(choice) && <p className="ws-notice" role="status">{personalTokenMessage}</p>}
      {connectionMessage && <p className="ws-notice" role="status">{connectionMessage}</p>}
      {defaultMessage && <p className="ws-notice" role="status">{defaultMessage}</p>}
    </>
  )
}
