import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { setDataMessages } from '@/lib/dataText'

export type Language = 'ko' | 'en'

const STORAGE_KEY = 'design-atlas-language'

/**
 * The Korean text itself is the key, so Korean needs no dictionary and a missing English entry shows
 * Korean. Components take `t` from useTranslation(); code outside rendering calls `i18n.t`.
 */
void i18n.use(initReactI18next).init({
  lng: 'ko',
  supportedLngs: ['ko', 'en'],
  fallbackLng: false,
  resources: { ko: { translation: {} } },
  keySeparator: false,
  nsSeparator: false,
  interpolation: { escapeValue: false },
  react: { useSuspense: false, transDefaultProps: { shouldUnescape: true } },
  initAsync: false,
  showSupportNotice: false,
})
i18n.on('languageChanged', language => { document.documentElement.lang = language })

/** The English dictionary is a separate chunk, loaded the first time English is used. */
async function applyLanguage(language: Language) {
  if (language === 'en' && !i18n.hasResourceBundle('en', 'translation')) {
    const { messages, dataMessages } = await import('@/locales/en')
    i18n.addResourceBundle('en', 'translation', messages)
    setDataMessages(dataMessages)
  }
  await i18n.changeLanguage(language)
}

/** Before the first render; Korean stays when browser storage or the dictionary is unavailable. */
export async function restoreLanguage() {
  try {
    if (localStorage.getItem(STORAGE_KEY) === 'en') await applyLanguage('en')
  } catch { /* Korean is already active. */ }
}

export async function setLanguage(language: Language) {
  await applyLanguage(language)
  try { localStorage.setItem(STORAGE_KEY, language) } catch { /* Applies to this visit only. */ }
}

export default i18n
