import { formatMessage } from '@/lib/i18n'

const HANGUL = /[가-힣]/
const ATTRIBUTES = ['title', 'aria-label', 'placeholder']

/**
 * Some Korean text is data rather than UI source: server status labels, default checklist titles, and
 * AI command prompts that the local engine parses. It must keep its value, so only the displayed copy
 * is translated. Text without a known message (logs, notes, names) is left exactly as written.
 */
export function translateServerText(messages: Record<string, string>) {
  const patterns = Object.entries(messages).filter(([key]) => key.includes('{0}')).map(([key, value]) => {
    const order = [...key.matchAll(/\{(\d+)\}/g)].map(match => Number(match[1]))
    const source = key.split(/\{\d+\}/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([\\s\\S]*?)')
    return { regex: new RegExp(`^${source}$`), order, value }
  })
  const cache = new Map<string, string | null>()

  function lookup(text: string): string | null {
    const known = cache.get(text)
    if (known !== undefined) return known
    let result: string | null = messages[text] ?? null
    for (const { regex, order, value } of result === null ? patterns : []) {
      const match = regex.exec(text)
      if (!match) continue
      const args: string[] = []
      order.forEach((index, position) => { args[index] = lookup(match[position + 1]) ?? match[position + 1] })
      result = formatMessage(value, args)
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

  function translateText(node: Text) {
    if (!HANGUL.test(node.data)) return
    const text = node.data.trim()
    const next = lookup(text)
    if (next !== null) node.data = node.data.replace(text, () => next)
  }
  function translateAttributes(element: Element) {
    for (const name of ATTRIBUTES) {
      const value = element.getAttribute(name)
      const next = value && HANGUL.test(value) ? lookup(value) : null
      if (next !== null) element.setAttribute(name, next)
    }
  }
  function translateTree(root: Node) {
    if (root instanceof Text) return translateText(root)
    if (!(root instanceof Element)) return
    translateAttributes(root)
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (node instanceof Text) translateText(node)
      else translateAttributes(node as Element)
    }
  }

  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'childList') record.addedNodes.forEach(translateTree)
      else if (record.type === 'characterData') translateText(record.target as Text)
      else translateAttributes(record.target as Element)
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES })
}
