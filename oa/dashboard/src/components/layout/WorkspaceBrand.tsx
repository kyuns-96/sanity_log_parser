import { appUrl } from '@/lib/appUrl'
import { useAtlas } from '@/features/atlas/atlasContext'

export function WorkspaceBrand({ href }: { href?: string }) {
  const atlas = useAtlas()
  const content = <>
    <span className="console-mark" aria-hidden="true">
      <img src={appUrl('/design-atlas.svg')} alt="" width="100%" height="100%" />
    </span>
    <span className="console-wordmark"><strong className="console-brand-name">Design Atlas</strong></span>
  </>
  const target = href ?? '/'
  return <a className="console-brand console-studio-brand" href={atlas ? atlas.href(target) : appUrl(target)} aria-label="Design Atlas 홈">{content}</a>
}
