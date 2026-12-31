import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import i18n from '@/lib/i18n'

export function cn(...inputs: ClassValue[]) { return twMerge(clsx(inputs)) }

export function formatKoNumber(value: number): string {
  return value.toLocaleString(i18n.language)
}

export function formatKoDateTime(value: string | null | undefined, emptyFallback = '—'): string {
  if (!value) return emptyFallback
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(i18n.language, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
