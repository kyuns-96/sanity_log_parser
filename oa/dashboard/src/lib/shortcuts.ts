/** Reading and naming keyboard shortcuts the same way on every screen. */

const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)

/** `mod+shift+Z` → `⇧⌘Z` on a Mac, `Ctrl+Shift+Z` elsewhere. */
export function shortcutLabel(combo: string): string {
  const parts = combo.split('+')
  const key = parts.pop()!
  const has = (name: string) => parts.includes(name)
  if (isMac) return `${has('alt') ? '⌥' : ''}${has('shift') ? '⇧' : ''}${has('mod') ? '⌘' : ''}${key}`
  return [has('mod') && 'Ctrl', has('alt') && 'Alt', has('shift') && 'Shift', key].filter(Boolean).join('+')
}

/** The pressed key in lower case. Letters still work while the Korean input source is on. */
export function shortcutKey(event: KeyboardEvent): string {
  const key = event.key.toLowerCase()
  if (/^[\x21-\x7e]$/.test(key)) return key
  return /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : key
}

/** True while the key belongs to a text field or to an open dialog. */
export function isTypingTarget(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null
  if (document.querySelector('[data-slot="dialog-content"]')) return true
  return !!target?.closest?.('input:not([type="range"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')
}
