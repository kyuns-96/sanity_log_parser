import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { EyeOff, GripVertical, RotateCcw } from 'lucide-react'

export interface FloatingLegendLayout {
  left: number | null
  top: number | null
  width: number | null
  height: number | null
}

const EMPTY_LAYOUT: FloatingLegendLayout = {
  left: null,
  top: null,
  width: null,
  height: null,
}

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

const RESIZE_DIRS: readonly ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

const RESIZE_CURSOR: Record<ResizeDir, string> = {
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize',
}

const STAGE_MARGIN = 8

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(max, Math.max(min, value))
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null
}

function loadLayout(storageKey: string): FloatingLegendLayout {
  if (typeof window === 'undefined') return EMPTY_LAYOUT
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return EMPTY_LAYOUT
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return EMPTY_LAYOUT
    const left = finiteOrNull(parsed.left)
    const top = finiteOrNull(parsed.top)
    return {
      left: left !== null && top !== null ? left : null,
      top: left !== null && top !== null ? top : null,
      width: finiteOrNull(parsed.width),
      height: finiteOrNull(parsed.height),
    }
  } catch {
    return EMPTY_LAYOUT
  }
}

function saveLayout(storageKey: string, layout: FloatingLegendLayout): void {
  if (typeof window === 'undefined') return
  try {
    if (layout.left === null && layout.top === null && layout.width === null && layout.height === null) {
      window.localStorage.removeItem(storageKey)
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(layout))
    }
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export interface FloatingLegendPanelProps {
  storageKey: string
  className?: string
  ariaLabel: string
  title: ReactNode
  count?: ReactNode
  stageSize: { w: number; h: number }
  stageRef: RefObject<HTMLDivElement | null>
  topInset?: number
  defaultTop?: number
  defaultRight?: number
  defaultMaxWidth?: number
  defaultMaxHeightRatio?: number
  minWidth?: number
  minHeight?: number
  zIndex?: number
  onFocus?: () => void
  onHide: () => void
  hideLabel?: string
  hideTitle?: string
  onInteractingChange?: (interacting: boolean) => void
  onAnchoredRightSpanChange?: (spanPx: number) => void
  children: ReactNode
}

export function FloatingLegendPanel({
  storageKey,
  className,
  ariaLabel,
  title,
  count,
  stageSize,
  stageRef,
  topInset = 0,
  defaultTop = 12,
  defaultRight = 12,
  defaultMaxWidth = 320,
  defaultMaxHeightRatio = 0.45,
  minWidth = 220,
  minHeight = 110,
  zIndex = 10,
  onFocus,
  onHide,
  hideLabel = '범례 숨기기',
  hideTitle = '범례 숨기기 (상단 툴바에서 다시 켜기)',
  onInteractingChange,
  onAnchoredRightSpanChange,
  children,
}: FloatingLegendPanelProps) {
  const [layout, setLayout] = useState<FloatingLegendLayout>(() => loadLayout(storageKey))
  const layoutRef = useRef(layout)
  layoutRef.current = layout

  const panelRef = useRef<HTMLDivElement>(null)
  const [measuredSize, setMeasuredSize] = useState({ w: 0, h: 0 })
  const [interaction, setInteraction] = useState<'idle' | 'drag' | 'resize'>('idle')
  const cleanupRef = useRef<(() => void) | null>(null)
  const onInteractingChangeRef = useRef(onInteractingChange)
  onInteractingChangeRef.current = onInteractingChange
  const onAnchoredRightSpanChangeRef = useRef(onAnchoredRightSpanChange)
  onAnchoredRightSpanChangeRef.current = onAnchoredRightSpanChange

  useEffect(() => {
    setLayout(loadLayout(storageKey))
  }, [storageKey])

  useEffect(() => () => {
    cleanupRef.current?.()
  }, [])

  useEffect(() => {
    const el = panelRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(entries => {
      const box = entries[0]?.borderBoxSize?.[0]
      const nextW = Math.round(box ? box.inlineSize : el.offsetWidth)
      const nextH = Math.round(box ? box.blockSize : el.offsetHeight)
      if (nextW <= 0 || nextH <= 0) return
      setMeasuredSize(prev => (
        Math.abs(prev.w - nextW) <= 1 && Math.abs(prev.h - nextH) <= 1
          ? prev
          : { w: nextW, h: nextH }
      ))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const cb = onAnchoredRightSpanChangeRef.current
    if (!cb) return
    if (layout.left !== null && layout.top !== null) {
      cb(0)
      return
    }
    const width = layout.width ?? (measuredSize.w > 0 ? measuredSize.w : defaultMaxWidth)
    cb(defaultRight + width)
  }, [layout.left, layout.top, layout.width, measuredSize.w, defaultMaxWidth, defaultRight])

  useEffect(() => () => {
    onAnchoredRightSpanChangeRef.current?.(0)
  }, [])

  const isCustomized =
    layout.left !== null ||
    layout.top !== null ||
    layout.width !== null ||
    layout.height !== null

  const safeTopInset = Math.max(0, Math.round(topInset))
  const minTop = STAGE_MARGIN + safeTopInset

  const panelStyle = useMemo<CSSProperties>(() => {
    const stageW = Math.max(stageSize.w, 1)
    const stageH = Math.max(stageSize.h, 1)
    const effMinW = Math.min(minWidth, Math.max(120, stageW - STAGE_MARGIN * 2))
    const effMinH = Math.min(minHeight, Math.max(72, stageH - minTop - STAGE_MARGIN))
    const maxAllowedW = Math.max(effMinW, stageW - STAGE_MARGIN * 2)
    const maxAllowedH = Math.max(effMinH, stageH - minTop - STAGE_MARGIN)
    const appliedW = layout.width !== null ? clamp(layout.width, effMinW, maxAllowedW) : null
    const appliedH = layout.height !== null ? clamp(layout.height, effMinH, maxAllowedH) : null
    const defaultMaxH = Math.max(effMinH, Math.round((stageH - safeTopInset) * defaultMaxHeightRatio))

    if (layout.left !== null && layout.top !== null) {
      const estW = appliedW ?? Math.min(measuredSize.w > 0 ? measuredSize.w : defaultMaxWidth, maxAllowedW)
      const estH = appliedH ?? Math.min(measuredSize.h > 0 ? measuredSize.h : defaultMaxH, maxAllowedH)
      const clampedLeft = Math.round(clamp(layout.left, STAGE_MARGIN, Math.max(STAGE_MARGIN, stageW - estW - STAGE_MARGIN)))
      const clampedTop = Math.round(clamp(layout.top, minTop, Math.max(minTop, stageH - estH - STAGE_MARGIN)))
      const availW = Math.max(effMinW, stageW - clampedLeft - STAGE_MARGIN)
      const availH = Math.max(effMinH, stageH - clampedTop - STAGE_MARGIN)
      return {
        left: clampedLeft,
        top: clampedTop,
        right: 'auto',
        width: appliedW !== null ? Math.round(Math.min(appliedW, availW)) : undefined,
        height: appliedH !== null ? Math.round(Math.min(appliedH, availH)) : undefined,
        minWidth: effMinW,
        maxWidth: appliedW !== null ? availW : Math.min(defaultMaxWidth, availW),
        maxHeight: appliedH !== null ? availH : Math.min(defaultMaxH, availH),
        zIndex,
      }
    }

    const effRight = Math.round(clamp(defaultRight, STAGE_MARGIN, Math.max(STAGE_MARGIN, stageW - effMinW - STAGE_MARGIN)))
    const effTop = Math.round(clamp(defaultTop + safeTopInset, minTop, Math.max(minTop, stageH - effMinH - STAGE_MARGIN)))
    const availW = Math.max(effMinW, stageW - effRight - STAGE_MARGIN)
    const availH = Math.max(effMinH, stageH - effTop - STAGE_MARGIN)
    return {
      top: effTop,
      right: effRight,
      left: 'auto',
      width: appliedW !== null ? Math.round(Math.min(appliedW, availW)) : undefined,
      height: appliedH !== null ? Math.round(Math.min(appliedH, availH)) : undefined,
      minWidth: effMinW,
      maxWidth: appliedW !== null ? availW : Math.min(defaultMaxWidth, availW),
      maxHeight: appliedH !== null ? availH : Math.min(defaultMaxH, availH),
      zIndex,
    }
  }, [
    layout,
    stageSize.w,
    stageSize.h,
    measuredSize.w,
    measuredSize.h,
    minWidth,
    minHeight,
    safeTopInset,
    minTop,
    defaultTop,
    defaultRight,
    defaultMaxWidth,
    defaultMaxHeightRatio,
    zIndex,
  ])

  function resetLayout() {
    cleanupRef.current?.()
    layoutRef.current = EMPTY_LAYOUT
    setLayout(EMPTY_LAYOUT)
    saveLayout(storageKey, EMPTY_LAYOUT)
  }

  function startMove(e: ReactMouseEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    const target = e.target as Element | null
    if (target?.closest('button, input, select, textarea, a, label, [data-no-drag]')) return
    const panel = panelRef.current
    const stage = stageRef.current
    if (!panel || !stage) return

    e.stopPropagation()
    e.preventDefault()
    onFocus?.()
    cleanupRef.current?.()

    const panelRect = panel.getBoundingClientRect()
    const stageRect = stage.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const startLeft = panelRect.left - stageRect.left
    const startTop = panelRect.top - stageRect.top
    const panelW = panelRect.width
    const panelH = panelRect.height
    const stageW = Math.max(stageRect.width, 1)
    const stageH = Math.max(stageRect.height, 1)

    const prevBodyCursor = document.body.style.cursor
    const prevBodySelect = document.body.style.userSelect
    let moved = false
    let latest = layoutRef.current

    const onMove = (ev: globalThis.MouseEvent) => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!moved && Math.hypot(dx, dy) < 2) return
      if (!moved) {
        moved = true
        setInteraction('drag')
        onInteractingChangeRef.current?.(true)
        document.body.style.cursor = 'grabbing'
        document.body.style.userSelect = 'none'
      }
      const nextLeft = Math.round(clamp(startLeft + dx, STAGE_MARGIN, Math.max(STAGE_MARGIN, stageW - panelW - STAGE_MARGIN)))
      const nextTop = Math.round(clamp(startTop + dy, minTop, Math.max(minTop, stageH - panelH - STAGE_MARGIN)))
      latest = {
        ...layoutRef.current,
        left: nextLeft,
        top: nextTop,
      }
      layoutRef.current = latest
      setLayout(latest)
    }

    const detach = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onEnd)
      window.removeEventListener('blur', onEnd)
      document.body.style.cursor = prevBodyCursor
      document.body.style.userSelect = prevBodySelect
      if (cleanupRef.current === cleanup) cleanupRef.current = null
      if (moved) {
        setInteraction('idle')
        onInteractingChangeRef.current?.(false)
      }
    }

    const cleanup = () => {
      detach()
    }

    const onEnd = () => {
      detach()
      if (moved) saveLayout(storageKey, latest)
    }

    cleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onEnd)
    window.addEventListener('blur', onEnd)
  }

  function startResize(e: ReactMouseEvent<HTMLDivElement>, dir: ResizeDir) {
    if (e.button !== 0) return
    const panel = panelRef.current
    const stage = stageRef.current
    if (!panel || !stage) return

    e.stopPropagation()
    e.preventDefault()
    onFocus?.()
    cleanupRef.current?.()

    const panelRect = panel.getBoundingClientRect()
    const stageRect = stage.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const startLeft = panelRect.left - stageRect.left
    const startTop = panelRect.top - stageRect.top
    const startW = panelRect.width
    const startH = panelRect.height
    const stageW = Math.max(stageRect.width, 1)
    const stageH = Math.max(stageRect.height, 1)
    const effMinW = Math.min(minWidth, Math.max(120, stageW - STAGE_MARGIN * 2))
    const effMinH = Math.min(minHeight, Math.max(72, stageH - minTop - STAGE_MARGIN))

    const hasW = dir.includes('w')
    const hasE = dir.includes('e')
    const hasN = dir.includes('n')
    const hasS = dir.includes('s')
    const startLayout = layoutRef.current
    const keepRightTopAnchor =
      startLayout.left === null &&
      startLayout.top === null &&
      !hasE &&
      !hasN

    const prevBodyCursor = document.body.style.cursor
    const prevBodySelect = document.body.style.userSelect
    setInteraction('resize')
    onInteractingChangeRef.current?.(true)
    document.body.style.cursor = RESIZE_CURSOR[dir]
    document.body.style.userSelect = 'none'

    let latest = startLayout
    let changed = false

    const onMove = (ev: globalThis.MouseEvent) => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!changed && Math.hypot(dx, dy) < 1) return
      changed = true

      if (keepRightTopAnchor) {
        const nextW = hasW
          ? Math.round(clamp(startW - dx, effMinW, Math.max(effMinW, startLeft + startW - STAGE_MARGIN)))
          : startLayout.width
        const nextH = hasS
          ? Math.round(clamp(startH + dy, effMinH, Math.max(effMinH, stageH - startTop - STAGE_MARGIN)))
          : startLayout.height
        latest = {
          left: null,
          top: null,
          width: nextW,
          height: nextH,
        }
      } else {
        let nextLeft = startLeft
        let nextTop = startTop
        let nextW: number | null = startLayout.width
        let nextH: number | null = startLayout.height

        if (hasE) {
          nextW = Math.round(clamp(startW + dx, effMinW, Math.max(effMinW, stageW - startLeft - STAGE_MARGIN)))
        } else if (hasW) {
          const rightEdge = startLeft + startW
          nextLeft = Math.round(clamp(startLeft + dx, STAGE_MARGIN, Math.max(STAGE_MARGIN, rightEdge - effMinW)))
          nextW = Math.round(Math.max(effMinW, rightEdge - nextLeft))
        }

        if (hasS) {
          nextH = Math.round(clamp(startH + dy, effMinH, Math.max(effMinH, stageH - startTop - STAGE_MARGIN)))
        } else if (hasN) {
          const bottomEdge = startTop + startH
          nextTop = Math.round(clamp(startTop + dy, minTop, Math.max(minTop, bottomEdge - effMinH)))
          nextH = Math.round(Math.max(effMinH, bottomEdge - nextTop))
        }

        latest = {
          left: Math.round(nextLeft),
          top: Math.round(nextTop),
          width: nextW,
          height: nextH,
        }
      }

      layoutRef.current = latest
      setLayout(latest)
    }

    const detach = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onEnd)
      window.removeEventListener('blur', onEnd)
      document.body.style.cursor = prevBodyCursor
      document.body.style.userSelect = prevBodySelect
      if (cleanupRef.current === cleanup) cleanupRef.current = null
      setInteraction('idle')
      onInteractingChangeRef.current?.(false)
    }

    const cleanup = () => {
      detach()
    }

    const onEnd = () => {
      detach()
      if (changed) saveLayout(storageKey, latest)
    }

    cleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onEnd)
    window.addEventListener('blur', onEnd)
  }

  return (
    <div
      ref={panelRef}
      className={`fp-floating-legend${className ? ` ${className}` : ''}${interaction === 'drag' ? ' is-dragging' : ''}${interaction === 'resize' ? ' is-resizing' : ''}`}
      style={panelStyle}
      aria-label={ariaLabel}
      onMouseDownCapture={() => onFocus?.()}
    >
      <div
        className="fp-fl-head"
        title="드래그하여 이동 · 더블클릭으로 기본 위치·크기 복원"
        onMouseDown={startMove}
        onDoubleClick={e => {
          if ((e.target as Element | null)?.closest('button, input, select, textarea, a, label, [data-no-drag]')) return
          if (isCustomized) resetLayout()
        }}
      >
        <GripVertical size={13} className="fp-fl-grip" aria-hidden="true" />
        <div className="fp-fl-title">
          {title}
          {count !== undefined && count !== null && <span className="fp-fl-count">{count}</span>}
        </div>
        <div className="fp-fl-actions" data-no-drag>
          {isCustomized && (
            <button
              type="button"
              className="fp-fl-icon-btn"
              aria-label="범례 위치·크기 초기화"
              title="기본 위치·크기로 복원"
              onClick={resetLayout}
            >
              <RotateCcw size={12} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="fp-fl-icon-btn"
            aria-label={hideLabel}
            title={hideTitle}
            onClick={onHide}
          >
            <EyeOff size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="fp-fl-body">{children}</div>

      {RESIZE_DIRS.map(dir => (
        <div
          key={dir}
          className={`fp-fl-resize is-${dir}`}
          aria-hidden="true"
          onMouseDown={e => startResize(e, dir)}
        />
      ))}
    </div>
  )
}
