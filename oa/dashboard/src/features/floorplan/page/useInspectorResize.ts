import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react'
import {
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_CANVAS_WIDTH,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_RESIZER_TRACK_WIDTH,
  readStoredInspectorWidth,
  writeStoredInspectorWidth,
  type InspectorResizeDrag,
} from './pageHelpers'

export function useInspectorResize(params: {
  isCtsPanelActive: boolean
  isAutoWideInspector: boolean
  inspectorWidthOverride: 'auto' | 'narrow' | 'wide'
  setInspectorWidthOverride: Dispatch<SetStateAction<'auto' | 'narrow' | 'wide'>>
}) {
  const {
    isCtsPanelActive,
    isAutoWideInspector,
    inspectorWidthOverride,
    setInspectorWidthOverride,
  } = params
  const [customInspectorWidth, setCustomInspectorWidth] = useState<number | null>(readStoredInspectorWidth)
  const [inspectorResizing, setInspectorResizing] = useState(false)
  const [workspaceGridEl, setWorkspaceGridEl] = useState<HTMLDivElement | null>(null)
  const [gridContainerWidth, setGridContainerWidth] = useState<number | null>(null)
  const [isUltraWideViewport, setIsUltraWideViewport] = useState<boolean>(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 2560px)').matches
      : false
  ))
  const inspectorDragRef = useRef<InspectorResizeDrag | null>(null)
  const inspectorDragFrameRef = useRef<number>(0)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(min-width: 2560px)')
    const onChange = () => setIsUltraWideViewport(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    if (!workspaceGridEl) return
    const sync = () => {
      const w = workspaceGridEl.clientWidth
      if (w > 0) setGridContainerWidth(prev => (prev === w ? prev : w))
    }
    sync()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', sync)
      return () => window.removeEventListener('resize', sync)
    }
    const ro = new ResizeObserver(sync)
    ro.observe(workspaceGridEl)
    return () => ro.disconnect()
  }, [workspaceGridEl])

  const computeMaxInspectorWidth = useCallback((containerWidth: number | null) => {
    const fallbackContainer = typeof window !== 'undefined' ? window.innerWidth - 104 : 1600
    const width = containerWidth && containerWidth > 0 ? containerWidth : fallbackContainer
    const available = Math.floor(width - INSPECTOR_RESIZER_TRACK_WIDTH - INSPECTOR_MIN_CANVAS_WIDTH)
    return Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, available))
  }, [])

  const maxInspectorWidth = computeMaxInspectorWidth(gridContainerWidth)
  const presetBaseWidth = isUltraWideViewport ? 540 : 430
  const presetWideWidth = isUltraWideViewport ? 660 : 540
  const autoWideActive = isCtsPanelActive && (
    inspectorWidthOverride === 'wide'
      ? true
      : inspectorWidthOverride === 'narrow'
        ? false
        : isAutoWideInspector
  )
  const autoTargetInspectorWidth = autoWideActive ? presetWideWidth : presetBaseWidth
  const desiredInspectorWidth = customInspectorWidth ?? autoTargetInspectorWidth
  const effectiveInspectorWidth = Math.round(
    Math.max(INSPECTOR_MIN_WIDTH, Math.min(maxInspectorWidth, desiredInspectorWidth)),
  )
  const isInspectorWide = customInspectorWidth !== null
    ? effectiveInspectorWidth > presetBaseWidth + 20
    : autoWideActive

  const stopInspectorResize = useCallback((cancel: boolean) => {
    const current = inspectorDragRef.current
    if (!current) return
    inspectorDragRef.current = null
    if (inspectorDragFrameRef.current) {
      cancelAnimationFrame(inspectorDragFrameRef.current)
      inspectorDragFrameRef.current = 0
    }
    document.documentElement.classList.remove('fp-inspector-pointer-resizing')
    setInspectorResizing(false)
    if (cancel) {
      setCustomInspectorWidth(current.previousCustomWidth)
    } else {
      setCustomInspectorWidth(current.nextWidth)
      writeStoredInspectorWidth(current.nextWidth)
    }
    if (current.target.hasPointerCapture(current.id)) {
      current.target.releasePointerCapture(current.id)
    }
  }, [])

  useEffect(() => () => stopInspectorResize(true), [stopInspectorResize])

  const handleInspectorResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || inspectorDragRef.current) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    event.currentTarget.focus({ preventScroll: true })
    inspectorDragRef.current = {
      id: event.pointerId,
      startX: event.clientX,
      startWidth: effectiveInspectorWidth,
      previousCustomWidth: customInspectorWidth,
      nextWidth: effectiveInspectorWidth,
      target: event.currentTarget,
    }
    document.documentElement.classList.add('fp-inspector-pointer-resizing')
    setInspectorResizing(true)
  }, [customInspectorWidth, effectiveInspectorWidth])

  const handleInspectorResizePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const current = inspectorDragRef.current
    if (!current || current.id !== event.pointerId) return
    const liveMax = computeMaxInspectorWidth(workspaceGridEl?.clientWidth ?? gridContainerWidth)
    const rawNext = current.startWidth + (current.startX - event.clientX)
    current.nextWidth = Math.round(Math.max(INSPECTOR_MIN_WIDTH, Math.min(liveMax, rawNext)))
    if (!inspectorDragFrameRef.current) {
      inspectorDragFrameRef.current = requestAnimationFrame(() => {
        inspectorDragFrameRef.current = 0
        if (inspectorDragRef.current) {
          setCustomInspectorWidth(inspectorDragRef.current.nextWidth)
        }
      })
    }
  }, [computeMaxInspectorWidth, gridContainerWidth, workspaceGridEl])

  const handleInspectorResizePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (inspectorDragRef.current?.id === event.pointerId) stopInspectorResize(false)
  }, [stopInspectorResize])

  const handleInspectorResizePointerCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (inspectorDragRef.current?.id === event.pointerId) stopInspectorResize(true)
  }, [stopInspectorResize])

  const handleInspectorResizeLostCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (inspectorDragRef.current?.id === event.pointerId) stopInspectorResize(true)
  }, [stopInspectorResize])

  const handleInspectorResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && inspectorDragRef.current) {
      event.preventDefault()
      stopInspectorResize(true)
      return
    }
    const step = event.shiftKey ? 32 : 12
    const next = event.key === 'Home'
      ? INSPECTOR_MIN_WIDTH
      : event.key === 'End'
        ? maxInspectorWidth
        : event.key === 'ArrowLeft'
          ? effectiveInspectorWidth + step
          : event.key === 'ArrowRight'
            ? effectiveInspectorWidth - step
            : null
    if (next === null) return
    event.preventDefault()
    const clamped = Math.round(Math.max(INSPECTOR_MIN_WIDTH, Math.min(maxInspectorWidth, next)))
    setCustomInspectorWidth(clamped)
    writeStoredInspectorWidth(clamped)
  }, [effectiveInspectorWidth, maxInspectorWidth, stopInspectorResize])

  const handleInspectorResizeDoubleClick = useCallback(() => {
    setCustomInspectorWidth(null)
    writeStoredInspectorWidth(null)
    setInspectorWidthOverride('auto')
  }, [])

  return {
    customInspectorWidth,
    setCustomInspectorWidth,
    inspectorResizing,
    workspaceGridEl,
    setWorkspaceGridEl,
    isUltraWideViewport,
    maxInspectorWidth,
    effectiveInspectorWidth,
    isInspectorWide,
    handleInspectorResizePointerDown,
    handleInspectorResizePointerMove,
    handleInspectorResizePointerUp,
    handleInspectorResizePointerCancel,
    handleInspectorResizeLostCapture,
    handleInspectorResizeKeyDown,
    handleInspectorResizeDoubleClick,
  }
}
