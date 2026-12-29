import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { clamp } from '@/lib/math'
import type { ViewerTabItem } from './types'

export interface TabDragState {
  tabId: string
  fromIndex: number
  insertSlot: number
  indicatorX: number | null
  pointerX: number
  pointerY: number
  startY: number
  top: number
  trackLeft: number
  trackRight: number
  offsetX: number
  width: number
  height: number
}

export interface UseFloorplanViewerTabStripParams {
  isOffscreenCapture: boolean
  activeViewerTabId: string
  viewerTabs?: ViewerTabItem[]
  onRenameViewerTab?: (tabId: string, nextTitle: string) => void
  onReorderViewerTabs?: (fromTabId: string, toIndex: number) => void
}

export function useFloorplanViewerTabStrip({
  isOffscreenCapture,
  activeViewerTabId,
  viewerTabs,
  onRenameViewerTab,
  onReorderViewerTabs,
}: UseFloorplanViewerTabStripParams) {
  const activeTabElRef = useRef<HTMLDivElement | null>(null)
  const tabTrackRef = useRef<HTMLDivElement>(null)
  const tabElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const viewerTabsRef = useRef<ViewerTabItem[]>(viewerTabs || [])
  viewerTabsRef.current = viewerTabs || []
  const onReorderViewerTabsRef = useRef(onReorderViewerTabs)
  onReorderViewerTabsRef.current = onReorderViewerTabs
  const tabDragCleanupRef = useRef<(() => void) | null>(null)
  const suppressTabClickRef = useRef(false)
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameDoneRef = useRef(false)
  const [tabDragState, setTabDragState] = useState<TabDragState | null>(null)

  useEffect(() => {
    if (isOffscreenCapture || !activeViewerTabId) return
    activeTabElRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [isOffscreenCapture, activeViewerTabId])

  useEffect(() => {
    if (!renamingTabId) return
    const input = renameInputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [renamingTabId])

  useEffect(() => {
    if (!renamingTabId) return
    const stillValid = Boolean(viewerTabs?.some(t => t.id === renamingTabId && t.renameable))
    if (!stillValid) setRenamingTabId(null)
  }, [viewerTabs, renamingTabId])

  useEffect(() => () => {
    tabDragCleanupRef.current?.()
  }, [])

  function startRenamingTab(tab: ViewerTabItem) {
    if (!tab.renameable || !onRenameViewerTab) return
    if (renamingTabId === tab.id) return
    renameDoneRef.current = false
    setRenamingTabId(tab.id)
    setRenameDraft(tab.label)
  }

  function commitRenamingTab(tabId: string) {
    if (renameDoneRef.current) return
    renameDoneRef.current = true
    const trimmed = renameDraft.trim()
    setRenamingTabId(null)
    if (trimmed && onRenameViewerTab) {
      onRenameViewerTab(tabId, trimmed)
    }
  }

  function cancelRenamingTab() {
    renameDoneRef.current = true
    setRenamingTabId(null)
  }

  function handleTabPointerDown(e: ReactPointerEvent<HTMLDivElement>, tab: ViewerTabItem, tabIndex: number) {
    if (e.button !== 0) return
    if (!onReorderViewerTabsRef.current || viewerTabsRef.current.length <= 1) return
    if (renamingTabId === tab.id) return
    const target = e.target as HTMLElement | null
    if (target?.closest('.fp-vtab-close, input, textarea')) return
    const el = tabElsRef.current.get(tab.id)
    if (!el) return

    tabDragCleanupRef.current?.()
    const rect = el.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const offsetX = startX - rect.left
    let started = false
    let currentSlot = tabIndex

    const computeInsertSlot = (clientX: number): number => {
      const tabs = viewerTabsRef.current
      const fromIdx = tabs.findIndex(x => x.id === tab.id)
      for (let i = 0; i < tabs.length; i += 1) {
        const tabEl = tabElsRef.current.get(tabs[i].id)
        if (!tabEl) continue
        const r = tabEl.getBoundingClientRect()
        const mid = r.left + r.width / 2
        if (fromIdx >= 0 && i < fromIdx ? clientX <= mid : clientX < mid) return i
      }
      return tabs.length
    }

    const cleanup = (cancel: boolean) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', onCancel)
      tabDragCleanupRef.current = null
      document.body.classList.remove('fp-tab-dragging')
      setTabDragState(null)
      if (!started) return
      window.setTimeout(() => {
        suppressTabClickRef.current = false
      }, 0)
      if (cancel) return
      const tabs = viewerTabsRef.current
      const latestFrom = tabs.findIndex(x => x.id === tab.id)
      if (latestFrom < 0) return
      const clampedSlot = clamp(currentSlot, 0, tabs.length)
      if (clampedSlot !== latestFrom && clampedSlot !== latestFrom + 1) {
        const destIdx = clampedSlot > latestFrom ? clampedSlot - 1 : clampedSlot
        onReorderViewerTabsRef.current?.(tab.id, destIdx)
      }
    }

    const onMove = (ev: PointerEvent) => {
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return
        started = true
        suppressTabClickRef.current = true
        window.getSelection()?.removeAllRanges()
        document.body.classList.add('fp-tab-dragging')
      }
      const track = tabTrackRef.current
      if (track) {
        const tr = track.getBoundingClientRect()
        if (ev.clientX < tr.left + 28 && track.scrollLeft > 0) {
          track.scrollLeft -= 14
        } else if (ev.clientX > tr.right - 28 && track.scrollLeft + track.clientWidth < track.scrollWidth) {
          track.scrollLeft += 14
        }
      }
      const latestFrom = viewerTabsRef.current.findIndex(x => x.id === tab.id)
      const effectiveFrom = latestFrom >= 0 ? latestFrom : tabIndex
      currentSlot = computeInsertSlot(ev.clientX)
      const tabsNow = viewerTabsRef.current
      let indicatorX: number | null = null
      if (currentSlot !== effectiveFrom && currentSlot !== effectiveFrom + 1 && tabsNow.length > 0) {
        if (currentSlot < tabsNow.length) {
          const targetEl = tabElsRef.current.get(tabsNow[currentSlot].id)
          if (targetEl) indicatorX = targetEl.getBoundingClientRect().left - 1.5
        } else {
          const lastEl = tabElsRef.current.get(tabsNow[tabsNow.length - 1].id)
          if (lastEl) indicatorX = lastEl.getBoundingClientRect().right + 1.5
        }
      }
      const tr = track?.getBoundingClientRect()
      const liveRect = tabElsRef.current.get(tab.id)?.getBoundingClientRect()
      setTabDragState({
        tabId: tab.id,
        fromIndex: effectiveFrom,
        insertSlot: currentSlot,
        indicatorX,
        pointerX: ev.clientX,
        pointerY: ev.clientY,
        startY,
        top: liveRect ? liveRect.top : (tr ? tr.top : rect.top),
        trackLeft: tr ? tr.left : rect.left,
        trackRight: tr ? tr.right : rect.right,
        offsetX,
        width: liveRect ? liveRect.width : rect.width,
        height: liveRect ? liveRect.height : rect.height,
      })
    }

    const onUp = () => cleanup(false)
    const onCancel = () => cleanup(true)
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        cleanup(true)
      }
    }

    tabDragCleanupRef.current = () => cleanup(true)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onCancel)
  }

  return {
    activeTabElRef,
    tabTrackRef,
    tabElsRef,
    suppressTabClickRef,
    renamingTabId,
    renameDraft,
    setRenameDraft,
    renameInputRef,
    tabDragState,
    startRenamingTab,
    commitRenamingTab,
    cancelRenamingTab,
    handleTabPointerDown,
  }
}
