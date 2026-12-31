import i18n from 'i18next'

const HANGUL = /[가-힣]/
const PLACEHOLDER = /\{\{(\w+)\}\}/g

interface Pattern { regex: RegExp; names: string[]; template: string }
let messages: Record<string, string> = {}
let patterns: Pattern[] = []
const cache = new Map<string, string | null>()

export function setDataMessages(next: Record<string, string>) {
  messages = next
  cache.clear()
  patterns = Object.entries(next).filter(([key]) => key.includes('{{')).map(([key, template]) => ({
    regex: new RegExp(`^${key.split(/\{\{\w+\}\}/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([\\s\\S]*?)')}$`),
    names: [...key.matchAll(PLACEHOLDER)].map(match => match[1]),
    template,
  }))
}

function lookup(text: string): string | null {
  const known = cache.get(text)
  if (known !== undefined) return known
  let result: string | null = messages[text] ?? null
  for (const { regex, names, template } of result === null ? patterns : []) {
    const match = regex.exec(text)
    if (!match) continue
    const values = Object.fromEntries(names.map((name, index) => [name, lookup(match[index + 1]) ?? match[index + 1]]))
    result = template.replace(PLACEHOLDER, (_, name: string) => values[name])
    break
  }
  if (result === null && text.includes(' · ')) {
    const parts = text.split(' · ')
    const translated = parts.map(part => lookup(part) ?? part)
    if (translated.some((part, index) => part !== parts[index])) result = translated.join(' · ')
  }
  if (cache.size > 5000) cache.clear()
  cache.set(text, result)
  return result
}

/**
 * Display copy of Korean text that is data: server messages and labels, default checklist titles, and
 * AI command examples. Use it only where the text is shown; what is stored, compared, or sent stays as
 * it is. Text without an entry in locales/en/data.json (logs, notes, names) is returned unchanged.
 */
export function dataText<T extends string | null | undefined>(text: T): T | string {
  if (!text || i18n.language !== 'en' || !HANGUL.test(text)) return text
  const trimmed = text.trim()
  const translated = lookup(trimmed)
  return translated === null ? text : text.replace(trimmed, () => translated)
}
