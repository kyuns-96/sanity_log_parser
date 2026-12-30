import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatKoNumber as n } from '@/lib/utils'
import { useTranslation } from 'react-i18next'

export interface PaginationBarProps {
  offset: number
  limit: number
  total: number | null
  onChange: (offset: number) => void
  label?: string
  className?: string
  size?: 'icon' | 'icon-sm'
  disabled?: boolean
  statusText?: string
}

export function PaginationBar({
  offset,
  limit,
  total,
  onChange,
  label,
  className = 'pagination',
  size = 'icon',
  disabled = false,
  statusText,
}: PaginationBarProps) {
  const { t } = useTranslation()
  const prevLabel = label ? t('이전 {{label}} 페이지', { label }) : t('이전 페이지')
  const nextLabel = label ? t('다음 {{label}} 페이지', { label }) : t('다음 페이지')
  const summary = statusText
    ?? (total === null
      ? '— / —'
      : `${total ? `${n(offset + 1)}–${n(Math.min(offset + limit, total))}` : '0'} / ${n(total)}`)
  return (
    <div className={className}>
      <span>{summary}</span>
      <Button
        aria-label={prevLabel}
        size={size}
        variant="outline"
        disabled={disabled || total === null || offset <= 0}
        onClick={() => onChange(Math.max(0, offset - limit))}
      >
        <ChevronLeft />
      </Button>
      <Button
        aria-label={nextLabel}
        size={size}
        variant="outline"
        disabled={disabled || total === null || offset + limit >= total}
        onClick={() => onChange(offset + limit)}
      >
        <ChevronRight />
      </Button>
    </div>
  )
}
