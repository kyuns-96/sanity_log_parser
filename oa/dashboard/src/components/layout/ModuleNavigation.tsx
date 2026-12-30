import { ArrowUpRight } from 'lucide-react'
import { appUrl } from '@/lib/appUrl'
import { useTranslation } from 'react-i18next'

/** Non-production (test) environments link back to the real service. */
export function ModuleNavigation({ production = true }: { production?: boolean }) {
  const { t } = useTranslation()
  if (production) return null
  return <nav className="module-navigation" aria-label={t('실제 서비스')}>
    <a href={appUrl('/')}><ArrowUpRight size={16} /><span>{t('Design Atlas 실제 서비스')}</span></a>
  </nav>
}
