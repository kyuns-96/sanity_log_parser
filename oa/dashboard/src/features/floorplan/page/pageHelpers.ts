import { useLayoutEffect, useState, type RefObject } from 'react'
import type { InspectorTab } from '../FloorplanInspector'
import type { CtsPanelTab } from '../CtsAnalyzerDock'
import {
  BIST_CHECKLIST_ITEM_ID,
  type ChecklistViewConfig,
  type MacroOverride,
} from '../floorplanApi'

export const EMPTY_SELECTED_SET = new Set<string>()
export const EMPTY_OVERRIDES_MAP = new Map<string, MacroOverride>()
export const NOOP = () => {}
export const NOOP_ASYNC = async () => {}

export const INSPECTOR_WIDTH_STORAGE_KEY = 'da-fp-inspector-width'
export const INSPECTOR_MIN_WIDTH = 340
export const INSPECTOR_MAX_WIDTH = 1200
export const INSPECTOR_MIN_CANVAS_WIDTH = 440
export const INSPECTOR_RESIZER_TRACK_WIDTH = 14

export type InspectorResizeDrag = {
  id: number
  startX: number
  startWidth: number
  previousCustomWidth: number | null
  nextWidth: number
  target: HTMLDivElement
}

export function readStoredInspectorWidth(): number | null {
  try {
    const raw = localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return null
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return null
    return Math.round(Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, parsed)))
  } catch {
    return null
  }
}

export function writeStoredInspectorWidth(width: number | null) {
  try {
    if (width === null) localStorage.removeItem(INSPECTOR_WIDTH_STORAGE_KEY)
    else localStorage.setItem(INSPECTOR_WIDTH_STORAGE_KEY, String(Math.round(width)))
  } catch {
    // Storage can be disabled.
  }
}

export interface ViewerTabRecord {
  id: string
  kind: 'window' | 'checklist' | 'custom'
  title: string
  checklistItemId?: string
  checklistViewId?: string
  customViewId?: string
  viewState?: ChecklistViewConfig
  inspectorTab: InspectorTab
  ctsPanelTab: CtsPanelTab
}

export function createInitialWindowTab(inspectorTab: InspectorTab = 'layout'): ViewerTabRecord {
  return {
    id: 'win-1',
    kind: 'window',
    title: 'Window 1',
    inspectorTab: inspectorTab === 'review' ? 'layout' : inspectorTab,
    ctsPanelTab: 'overview',
  }
}

export function normalizeChecklistViewsMap(
  views: Record<string, ChecklistViewConfig[]> | undefined,
): Record<string, ChecklistViewConfig[]> {
  if (!views) return {}
  const bist = views[BIST_CHECKLIST_ITEM_ID]
  if (bist && bist.length > 1) {
    return { ...views, [BIST_CHECKLIST_ITEM_ID]: bist.slice(0, 1) }
  }
  return views
}

export function allocateNextWindowTitle(tabs: ViewerTabRecord[]): string {
  const used = new Set<number>()
  for (const t of tabs) {
    if (t.kind !== 'window') continue
    const m = /^Window\s+(\d+)$/i.exec(t.title.trim())
    if (m) used.add(Number(m[1]))
  }
  let n = 1
  while (used.has(n)) n += 1
  return `Window ${n}`
}

export interface MeasuredStageBounds {
  w: number
  h: number
  topInset: number
  bottomInset: number
}

export function useMeasuredStageBounds(
  containerRef: RefObject<HTMLElement | null>,
  splitHostRef: RefObject<HTMLElement | null>,
  isSplit: boolean,
  initial: MeasuredStageBounds,
  enabled: boolean,
  deps: readonly unknown[],
): MeasuredStageBounds {
  const [bounds, setBounds] = useState<MeasuredStageBounds>(initial)
  useLayoutEffect(() => {
    if (!enabled) return
    const host = containerRef.current
    if (!host) return
    const sync = () => {
      const hostRect = host.getBoundingClientRect()
      const w = Math.max(1, Math.round(hostRect.width))
      const h = Math.max(1, Math.round(hostRect.height))
      let topInset = isSplit ? 42 : 85
      let bottomInset = isSplit ? 0 : 32
      const inner = isSplit ? splitHostRef.current : host.querySelector<HTMLElement>('.fp-svg-stage')
      if (inner) {
        const ir = inner.getBoundingClientRect()
        if (ir.height > 0) {
          topInset = Math.max(0, Math.round(ir.top - hostRect.top))
          bottomInset = Math.max(0, Math.round(hostRect.bottom - ir.bottom))
        }
      }
      setBounds(prev => (
        prev.w === w && prev.h === h && prev.topInset === topInset && prev.bottomInset === bottomInset
          ? prev
          : { w, h, topInset, bottomInset }
      ))
    }
    sync()
    const raf = typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame(sync) : 0
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    ro?.observe(host)
    const innerBound = isSplit ? splitHostRef.current : host.querySelector<HTMLElement>('.fp-svg-stage')
    if (innerBound) ro?.observe(innerBound)
    window.addEventListener('resize', sync)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      ro?.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [enabled, isSplit, containerRef, splitHostRef, ...deps])
  return bounds
}

