import { useEffect, useRef, useState } from 'react'
import { isTypingTarget, shortcutKey } from '@/lib/shortcuts'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { PAGE_KEYS, SHORTCUT_GROUPS, type ShortcutGroup } from './shortcutGuide'
import { useTranslation } from 'react-i18next'

const SECOND_KEY_MS = 1500

/** The search box of the open screen: pages kept hidden by <Activity> have no visible one. */
function findPageSearch(): HTMLInputElement | undefined {
  const inputs = document.querySelectorAll<HTMLInputElement>(
    '#atlas-content :is(input[type="search"], input[aria-label*="검색"], input[placeholder*="검색"], input[aria-label*="search" i], input[placeholder*="search" i])',
  )
  return Array.from(inputs).find(input => !input.disabled && input.checkVisibility({ visibilityProperty: true }))
}

/** Shortcuts that work on every screen. They listen first, so the key after G never reaches the screen below. */
function useAtlasShortcuts(actions: {
  openPage: (page: string) => void
  toggleSidebar: () => void
  showGuide: () => void
}) {
  const latest = useRef(actions)
  latest.current = actions
  useEffect(() => {
    let goUntil = 0
    const onKeyDown = (event: KeyboardEvent) => {
      const key = shortcutKey(event)
      if (['shift', 'control', 'alt', 'meta'].includes(key)) return
      const waiting = performance.now() < goUntil
      goUntil = 0
      if (event.isComposing || event.repeat || isTypingTarget(event)) return
      const take = () => { event.preventDefault(); event.stopImmediatePropagation() }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === 'b') {
        take()
        latest.current.toggleSidebar()
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (waiting) {
        const page = Object.keys(PAGE_KEYS).find(name => PAGE_KEYS[name] === key)
        if (page) { take(); latest.current.openPage(page) }
        return
      }
      if (key === 'g' && !event.shiftKey) {
        take()
        goUntil = performance.now() + SECOND_KEY_MS
      } else if (key === '?') {
        take()
        latest.current.showGuide()
      } else if (key === '/') {
        const search = findPageSearch()
        if (!search) return
        take()
        search.focus()
        search.select()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}

/** The shortcuts of the open screen, then the ones that work everywhere. */
function ShortcutsDialog({ page, pages, onClose }: {
  page: string
  pages: { page: string; title: string }[]
  onClose: () => void
}) {
  const { t } = useTranslation()
  const moves: ShortcutGroup = {
    title: t('페이지 이동'),
    rows: pages.filter(link => PAGE_KEYS[link.page]).map(link => ({ keys: ['G', PAGE_KEYS[link.page].toUpperCase()], label: link.title })),
  }
  const [screen] = useState(() => Array.from(document.querySelectorAll<HTMLElement>('#atlas-content [data-shortcut-screen]'))
    .find(element => element.checkVisibility())?.dataset.shortcutScreen ?? page)
  const groups = [...SHORTCUT_GROUPS.filter(group => !group.pages || group.pages.includes(screen)), moves]
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="atlas-shortcuts" onOpenAutoFocus={event => { event.preventDefault(); (event.target as HTMLElement).focus() }}>
        <DialogHeader>
          <DialogTitle>{t('단축키')}</DialogTitle>
          <DialogDescription className="sr-only">{t('지금 화면과 모든 화면에서 쓰는 단축키 목록입니다.')}</DialogDescription>
        </DialogHeader>
        <div className="atlas-shortcut-groups">
          {groups.map(group => (
            <section key={group.title}>
              <h3>{group.title}</h3>
              <dl>
                {group.rows.map(row => (
                  <div key={row.keys.join() + row.label}>
                    <dt>{row.keys.map(key => <kbd key={key}>{key}</kbd>)}</dt>
                    <dd>{row.label}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default function AtlasShortcuts({ page, links, guideOpen, onGuideOpenChange, openPage, toggleSidebar }: {
  page: string
  links: { page: string; title: string; path: string }[]
  guideOpen: boolean
  onGuideOpenChange: (open: boolean) => void
  openPage: (path: string) => void
  toggleSidebar: () => void
}) {
  useAtlasShortcuts({
    openPage: name => { const link = links.find(item => item.page === name); if (link) openPage(link.path) },
    toggleSidebar,
    showGuide: () => onGuideOpenChange(true),
  })
  return guideOpen ? <ShortcutsDialog page={page} pages={links} onClose={() => onGuideOpenChange(false)} /> : null
}
