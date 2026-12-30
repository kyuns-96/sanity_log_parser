import { getLanguage, setLanguage } from '@/lib/i18n'

export function LanguageToggle() {
  const language = getLanguage()
  // The hint is written in the language it switches to, so the person who needs it can read it.
  const hint = language === 'ko' ? 'Switch to English' : /* i18n-ignore */ '한국어로 전환'
  return <button type="button" className="language-toggle" aria-label={hint} title={hint} onClick={() => setLanguage(language === 'ko' ? 'en' : 'ko')}>
    <span aria-hidden="true" data-active={language === 'ko' || undefined}>KR</span>
    <span aria-hidden="true" data-active={language === 'en' || undefined}>EN</span>
  </button>
}
