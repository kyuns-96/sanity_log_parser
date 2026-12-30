import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import i18n from '@/lib/i18n'

export interface UtilTermDoc {
  title: string
  formula?: string
  desc: string
}

export const UTIL_TERM_DOCS = {
  effective: {
    get title() { return i18n.t('Effective STD Util (실효 활용률)') },
    get formula() { return i18n.t('STD 면적 ÷ Placeable 면적') },
    get desc() { return i18n.t('Macro·Halo·Hard Blockage를 제외한 실제 배치 가능 공간 대비 STD 셀 비율입니다. Floorplan 혼잡도 판단의 기준 지표입니다.') },
  },
  gross: {
    get title() { return i18n.t('Gross Util (전체 면적 기준)') },
    get formula() { return i18n.t('STD 면적 ÷ 선택 전체 면적') },
    get desc() { return i18n.t('Macro와 Blockage까지 포함한 전체 영역 대비 STD 셀 비율입니다. 영역에 Macro가 많이 걸치면 Effective보다 낮게 표시됩니다.') },
  },
  placeable: {
    get title() { return i18n.t('Placeable Area (배치 가능 면적)') },
    get formula() { return i18n.t('전체 면적 − (Macro + Halo + Hard Blk)') },
    get desc() { return i18n.t('실제로 STD 셀을 놓을 수 있는 유효 땅 면적입니다. Soft Blockage는 셀 배치가 가능해 제외하지 않습니다.') },
  },
  grossArea: {
    get title() { return i18n.t('Gross Area (전체 영역 면적)') },
    get formula() { return i18n.t('다이 내부 선택 영역 전체 면적') },
    get desc() { return i18n.t('Macro·Halo·Blockage를 빼지 않은 선택 영역의 총 면적입니다.') },
  },
  localPeak: {
    get title() { return i18n.t('Local Peak Util (국소 최대 밀집도)') },
    get formula() { return i18n.t('영역 내 국소 윈도우 최대 STD Util') },
    get desc() { return i18n.t('선택 영역 안에서 STD 셀이 가장 빽빽하게 몰린 국소 구간의 최대 활용률입니다.') },
  },
  selfUtil: {
    get title() { return i18n.t('자체 STD Util (Self)') },
    get formula() { return i18n.t('해당 Instance STD 면적 ÷ Placeable 면적') },
    get desc() { return i18n.t('구역 내 배치 가능 면적 중 선택한 Instance 소속 STD 셀만 차지하는 비율입니다.') },
  },
  otherUtil: {
    get title() { return i18n.t('타 인스턴스 STD Util (Other)') },
    get formula() { return i18n.t('다른 Instance STD 면적 ÷ Placeable 면적') },
    get desc() { return i18n.t('같은 구역 안에 섞여 배치된 다른 Instance 소속 STD 셀의 비율입니다.') },
  },
  purity: {
    get title() { return i18n.t('자체 비중 (Purity)') },
    get formula() { return i18n.t('자체 STD 면적 ÷ 구역 내 총 STD 면적') },
    get desc() { return i18n.t('구역 내 전체 STD 셀 중 선택한 Instance가 차지하는 비율입니다. 높을수록 다른 모듈과 덜 섞인 단독 배치입니다.') },
  },
} as const satisfies Record<string, UtilTermDoc>

export type UtilTermKey = keyof typeof UTIL_TERM_DOCS

export interface UtilTermTipProps {
  termKey?: UtilTermKey
  doc?: UtilTermDoc
  className?: string
  children: ReactNode
}

const TIP_MAX_W = 264

export function UtilTermTip({ termKey, doc, className, children }: UtilTermTipProps) {
  const info = doc ?? (termKey ? UTIL_TERM_DOCS[termKey] : null)
  const triggerRef = useRef<HTMLSpanElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number; placeBelow: boolean } | null>(null)

  const openTip = () => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const center = rect.left + rect.width * 0.5
    const left = Math.max(12, Math.min(vw - TIP_MAX_W - 12, center - TIP_MAX_W * 0.5))
    const placeBelow = rect.top < 115
    const top = placeBelow ? rect.bottom + 7 : rect.top - 7
    setPos({ left, top, placeBelow })
  }

  const closeTip = () => setPos(null)

  useEffect(() => {
    if (!pos) return
    const dismiss = () => setPos(null)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('mousedown', dismiss, true)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('mousedown', dismiss, true)
    }
  }, [pos])

  if (!info) return <span className={className}>{children}</span>

  return (
    <>
      <span
        ref={triggerRef}
        className={`fp-util-term-tip${className ? ` ${className}` : ''}`}
        tabIndex={0}
        onMouseEnter={openTip}
        onMouseLeave={closeTip}
        onFocus={openTip}
        onBlur={closeTip}
      >
        {children}
      </span>
      {pos && typeof document !== 'undefined' && createPortal(
        <div
          className={`fp-util-term-popover${pos.placeBelow ? ' is-below' : ' is-above'}`}
          style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
          role="tooltip"
        >
          <div className="fp-util-term-pop-title">{info.title}</div>
          {info.formula && <code className="fp-util-term-pop-formula">{info.formula}</code>}
          <div className="fp-util-term-pop-desc">{info.desc}</div>
        </div>,
        document.body,
      )}
    </>
  )
}
