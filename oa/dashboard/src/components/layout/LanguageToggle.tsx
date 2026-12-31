import { useTranslation } from 'react-i18next'
import { setLanguage } from '@/lib/i18n'

export function LanguageToggle() {
  const { i18n } = useTranslation()
  const korean = i18n.language === 'ko'
  // The hint is written in the language it switches to, so the person who needs it can read it.
  const hint = korean ? 'Switch to English' : '한국어로 전환'
  return <button type="button" className="language-toggle" aria-label={hint} title={hint} onClick={() => void setLanguage(korean ? 'en' : 'ko')}>
    <span aria-hidden="true" data-active={korean || undefined}>KR</span>
    <span aria-hidden="true" data-active={!korean || undefined}>EN</span>
  </button>
}
