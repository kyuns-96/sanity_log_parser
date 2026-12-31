import { appUrl } from '@/lib/appUrl'
import { useAtlas } from '@/features/atlas/atlasContext'
import { useTranslation } from 'react-i18next'

export function WorkspaceBrand({ href }: { href?: string }) {
  const { t } = useTranslation()
  const atlas = useAtlas()
  const content = <>
    <span className="console-mark" aria-hidden="true">
      <img src={appUrl('/design-atlas.svg')} alt="" width="100%" height="100%" />
    </span>
    <span className="console-wordmark"><strong className="console-brand-name">Design Atlas</strong></span>
  </>
  const target = href ?? '/'
  return <a className="console-brand console-studio-brand" href={atlas ? atlas.href(target) : appUrl(target)} aria-label={t('Design Atlas 홈')}>{content}</a>
}
