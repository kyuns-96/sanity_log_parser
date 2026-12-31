import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

export interface VersionCardPopoverData {
  rect: DOMRect
  slotTag?: string
  defaultSlotTag?: string
  isCustomTag?: boolean
  slotColor?: string
  isBaseline?: boolean
  fullVersionLabel: string
  netVer?: string
  revision?: string
  layout?: string
  isPor?: boolean
  ecos: string[]
  cornerLabel: string
  uploadLabel: string
  uploadCount?: number
  cornerWarning?: boolean
}

export function VersionCardPopover({ data }: { data: VersionCardPopoverData | null }) {
  const { t } = useTranslation()
  const popRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  })

  useLayoutEffect(() => {
    if (!data) {
      setPos(prev => (prev.ready ? { ...prev, ready: false } : prev))
      return
    }
    const el = popRef.current
    const margin = 12
    const gap = 8
    const popW = el ? el.offsetWidth : 340
    const popH = el ? el.offsetHeight : 160
    const { rect } = data
    const spaceBelow = window.innerHeight - rect.bottom
    const spaceAbove = rect.top
    const placeBelow = spaceBelow >= popH + margin || spaceBelow >= spaceAbove
    const rawTop = placeBelow ? rect.bottom + gap : rect.top - popH - gap
    const top = Math.max(margin, Math.min(rawTop, window.innerHeight - popH - margin))
    const rawLeft = rect.left
    const left = Math.max(margin, Math.min(rawLeft, window.innerWidth - popW - margin))
    setPos({ top, left, ready: true })
  }, [data])

  if (!data || typeof document === 'undefined') return null

  const showUploadSeparate = Boolean(data.uploadLabel && data.uploadLabel !== data.cornerLabel)
  const hasBadges = Boolean(data.slotTag || data.layout || data.isPor)

  return createPortal(
    <div
      ref={popRef}
      className="multi-version-popover"
      role="tooltip"
      style={{
        top: pos.top,
        left: pos.left,
        visibility: pos.ready ? 'visible' : 'hidden',
        ...(data.slotColor ? { '--slot-color': data.slotColor } as React.CSSProperties : {}),
      }}
    >
      {hasBadges && (
        <div className="mvp-head">
          {data.slotTag && (
            <span className="mvp-slot-tag">
              <i className="mvp-slot-dot" aria-hidden="true" />
              {data.slotTag}
              {data.isBaseline ? ` ${t('★ 기준')}` : ''}
            </span>
          )}
          {data.isCustomTag && data.defaultSlotTag && (
            <span className="mvp-pill is-custom">{t('기본 {{defaultTag}}', { defaultTag: data.defaultSlotTag })}</span>
          )}
          {data.layout && <span className="mvp-pill">{data.layout}</span>}
          {data.isPor && <span className="mvp-pill is-por">PoR</span>}
        </div>
      )}

      <div className="mvp-block">
        <span className="mvp-k">{t('전체 이름')}</span>
        <div className="mvp-full-name">{data.fullVersionLabel}</div>
      </div>

      <dl className="mvp-meta">
        {data.netVer && (
          <div>
            <dt>NET_VER</dt>
            <dd>{data.netVer}</dd>
          </div>
        )}
        {data.revision && (
          <div>
            <dt>REVISION</dt>
            <dd>{data.revision}</dd>
          </div>
        )}
        {data.ecos.length > 0 && (
          <div>
            <dt>ECO</dt>
            <dd>{data.ecos.join(', ')}</dd>
          </div>
        )}
        {data.cornerLabel && (
          <div>
            <dt>Corner</dt>
            <dd className={data.cornerWarning ? 'is-warn' : undefined}>
              {data.cornerLabel}
              {data.uploadCount && data.uploadCount > 1 ? ` ${t('· 실행 {{count}}건', { count: data.uploadCount })}` : ''}
            </dd>
          </div>
        )}
        {showUploadSeparate && (
          <div>
            <dt>{t('실행')}</dt>
            <dd>{data.uploadLabel}</dd>
          </div>
        )}
      </dl>

      {data.slotTag && (
        <p className="mvp-hint">{t('V1·V2 태그를 클릭하면 비교 화면의 표시 태그를 직접 변경할 수 있습니다.')}</p>
      )}
    </div>,
    document.body,
  )
}
