import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type MutableRefObject, type ReactNode, type RefObject, type SetStateAction } from 'react'
import type { DensityMapMode } from '../densityMap'
import { normalizeOffsetMap, type EditableBlockage, type FloorplanScene, type MacroOverride } from '../floorplanApi'
import type { UserFloorplanBound } from '../boundCommands'
import { EDIT_HISTORY_LIMIT, changedEdits, createEditHistory, describeDeletion, type CanvasEditHistory } from './editHistory'
import { moduleLayerFocusKey, type ModuleLayer } from '../moduleContours'
import type { RulerItem } from '../rulerGeometry'
import type { CaptureFeedbackToast, CaptureFlashRect } from './FloorplanStageOverlays'
import { scrollOffset } from './helpers'
import {
  ARROW_PAN_HOLD_DELAY_MS,
  type ArrowKey,
  type CanvasCameraSnapshot,
  type CanvasTool,
  type CanvasViewState,
  type CaptureStageRect,
  type CellLabelMode,
  type DragState,
  type LayerKey,
} from './types'
import type { UtilDraftStore } from './UtilProbeOverlay'

export interface UseFloorplanViewSyncAndHistoryParams {
  isOffscreenCapture: boolean
  isFullscreen: boolean
  fillContainer: boolean
  bottomDock: ReactNode
  /** Height of the flowchart under the drawing. */
  flowDockH: number
  tool: CanvasTool
  scene: FloorplanScene
  dw: number
  dh: number
  k: number
  stageSize: { w: number; h: number }
  setStageSize: Dispatch<SetStateAction<{ w: number; h: number }>>
  view: { zoom: number; panX: number; panY: number }
  setView: Dispatch<SetStateAction<{ zoom: number; panX: number; panY: number }>>
  layers: Record<LayerKey, boolean>
  densityMap: DensityMapMode
  setDensityMap: (mode: DensityMapMode) => void
  cellOpacity: number
  cellBlurStrength: number
  cellLabelMode: CellLabelMode
  groupPillOffsets: Record<string, [number, number]>
  setGroupPillOffsets: Dispatch<SetStateAction<Record<string, [number, number]>>>
  groupFlowArcOffsets: Record<string, [number, number]>
  setGroupFlowArcOffsets: Dispatch<SetStateAction<Record<string, [number, number]>>>
  hoveredModule: string
  setHoveredModule: Dispatch<SetStateAction<string>>
  moduleLayers: ModuleLayer[]
  setHoveredName: Dispatch<SetStateAction<string>>
  setHoveredPinId: Dispatch<SetStateAction<number | null>>
  setSelectedSet: (next: Set<string>) => void
  overrides: Map<string, MacroOverride>
  userBlockages: EditableBlockage[] | undefined
  userBounds: UserFloorplanBound[] | undefined
  /** The version on screen. Edit steps start over when it changes. */
  versionKey: string
  histRef: MutableRefObject<CanvasEditHistory>
  onEditsDeleted: (what: string) => void
  setHistTick: Dispatch<SetStateAction<number>>
  setRulerState: Dispatch<SetStateAction<{ items: RulerItem[]; undo: RulerItem[][] }>>
  resetRulerToolTransient: () => void
  resetFlowInteractionState: () => void
  utilDraftStore: UtilDraftStore
  stageRef: RefObject<HTMLDivElement | null>
  subbarRef: RefObject<HTMLDivElement | null>
  dragRef: MutableRefObject<DragState | null>
  currentViewStateRef: MutableRefObject<CanvasViewState>
  emitViewStateFnRef: MutableRefObject<(state: CanvasViewState) => void>
  stopArrowPanFnRef: MutableRefObject<() => void>
  cameraMovingUntilRef: MutableRefObject<number>
  clearHoveredCellFnRef: MutableRefObject<() => void>
  onViewStateChange?: (state: CanvasViewState) => void
  onCameraChange?: (camera: CanvasCameraSnapshot) => void
}

export function useFloorplanViewSyncAndHistory({
  isOffscreenCapture,
  isFullscreen,
  fillContainer,
  bottomDock,
  flowDockH,
  tool,
  scene,
  dw,
  dh,
  k,
  stageSize,
  setStageSize,
  view,
  setView,
  layers,
  densityMap,
  setDensityMap,
  cellOpacity,
  cellBlurStrength,
  cellLabelMode,
  groupPillOffsets,
  setGroupPillOffsets,
  groupFlowArcOffsets,
  setGroupFlowArcOffsets,
  hoveredModule,
  setHoveredModule,
  moduleLayers,
  setHoveredName,
  setHoveredPinId,
  setSelectedSet,
  overrides,
  userBlockages,
  userBounds,
  versionKey,
  histRef,
  onEditsDeleted,
  setHistTick,
  setRulerState,
  resetRulerToolTransient,
  resetFlowInteractionState,
  utilDraftStore,
  stageRef,
  subbarRef,
  dragRef,
  currentViewStateRef,
  emitViewStateFnRef,
  stopArrowPanFnRef,
  cameraMovingUntilRef,
  clearHoveredCellFnRef,
  onViewStateChange,
  onCameraChange,
}: UseFloorplanViewSyncAndHistoryParams) {
  const [captureContinuous, setCaptureContinuous] = useState(false)
  const [captureToast, setCaptureToast] = useState<CaptureFeedbackToast | null>(null)
  const [captureFlashRect, setCaptureFlashRect] = useState<CaptureFlashRect | null>(null)
  const captureToastTimerRef = useRef<number | null>(null)
  const captureToastHoveredRef = useRef(false)
  const captureToastDurationRef = useRef(3800)
  const captureFlashTimerRef = useRef<number | null>(null)

  const dismissCaptureToast = useCallback(() => {
    if (captureToastTimerRef.current !== null) {
      window.clearTimeout(captureToastTimerRef.current)
      captureToastTimerRef.current = null
    }
    setCaptureToast(null)
  }, [])

  const scheduleCaptureToastDismiss = useCallback((durationMs: number) => {
    if (captureToastTimerRef.current !== null) {
      window.clearTimeout(captureToastTimerRef.current)
      captureToastTimerRef.current = null
    }
    captureToastDurationRef.current = durationMs
    if (captureToastHoveredRef.current) return
    captureToastTimerRef.current = window.setTimeout(() => {
      captureToastTimerRef.current = null
      setCaptureToast(null)
    }, durationMs)
  }, [])

  const handleCaptureToastHoverChange = useCallback((hovered: boolean) => {
    captureToastHoveredRef.current = hovered
    if (hovered) {
      if (captureToastTimerRef.current !== null) {
        window.clearTimeout(captureToastTimerRef.current)
        captureToastTimerRef.current = null
      }
    } else {
      scheduleCaptureToastDismiss(Math.min(2600, captureToastDurationRef.current))
    }
  }, [scheduleCaptureToastDismiss])

  const triggerCaptureFlash = useCallback((rect: CaptureStageRect) => {
    if (captureFlashTimerRef.current !== null) {
      window.clearTimeout(captureFlashTimerRef.current)
    }
    setCaptureFlashRect({ ...rect, key: Date.now() })
    captureFlashTimerRef.current = window.setTimeout(() => {
      captureFlashTimerRef.current = null
      setCaptureFlashRect(null)
    }, 340)
  }, [])

  useEffect(() => () => {
    if (captureToastTimerRef.current !== null) window.clearTimeout(captureToastTimerRef.current)
    if (captureFlashTimerRef.current !== null) window.clearTimeout(captureFlashTimerRef.current)
  }, [])

  const suppressContextMenuUntilRef = useRef(0)
  const setCanvasDrag = useCallback((next: DragState | null) => {
    dragRef.current = next
    stageRef.current?.classList.toggle('is-canvas-dragging', next !== null)
    stageRef.current?.classList.toggle('is-zoom-boxing', next?.kind === 'zoom-box')
    stageRef.current?.classList.toggle('is-macro-dragging', next?.kind === 'macro')
  }, [dragRef, stageRef])

  const panMetricRef = useRef({ k, w: stageSize.w, h: stageSize.h })
  panMetricRef.current = { k, w: stageSize.w, h: stageSize.h }
  const arrowPanRef = useRef<{
    keys: Set<ArrowKey>
    shift: boolean
    rafId: number | null
    holdSince: number
    lastFrame: number
  }>({ keys: new Set(), shift: false, rafId: null, holdSince: 0, lastFrame: 0 })

  const stopArrowPan = useCallback(() => {
    const ap = arrowPanRef.current
    if (ap.rafId !== null) {
      cancelAnimationFrame(ap.rafId)
      ap.rafId = null
    }
    ap.keys.clear()
    ap.shift = false
  }, [])
  stopArrowPanFnRef.current = stopArrowPan

  const startArrowPanLoop = useCallback(() => {
    const ap = arrowPanRef.current
    if (ap.rafId !== null) return
    const tick = (now: number) => {
      const cur = arrowPanRef.current
      if (!cur.keys.size) {
        cur.rafId = null
        return
      }
      const dtSec = Math.min(0.05, Math.max(0, (now - cur.lastFrame) / 1000))
      cur.lastFrame = now
      if (now - cur.holdSince >= ARROW_PAN_HOLD_DELAY_MS && dtSec > 0) {
        const vx = (cur.keys.has('ArrowRight') ? 1 : 0) - (cur.keys.has('ArrowLeft') ? 1 : 0)
        const vy = (cur.keys.has('ArrowDown') ? 1 : 0) - (cur.keys.has('ArrowUp') ? 1 : 0)
        if (vx !== 0 || vy !== 0) {
          const inv = vx !== 0 && vy !== 0 ? Math.SQRT1_2 : 1
          const { k: curK, w, h } = panMetricRef.current
          const speedPx = Math.max(520, Math.min(w, h) * 0.85) * (cur.shift ? 2.5 : 1)
          const dxUm = vx * inv * speedPx * dtSec * curK
          const dyUm = vy * inv * speedPx * dtSec * curK
          cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + 220)
          clearHoveredCellFnRef.current()
          setView(prev => ({ ...prev, panX: prev.panX + dxUm, panY: prev.panY + dyUm }))
        }
      }
      cur.rafId = requestAnimationFrame(tick)
    }
    ap.rafId = requestAnimationFrame(tick)
  }, [cameraMovingUntilRef, clearHoveredCellFnRef, setView])

  useEffect(() => {
    setCanvasDrag(null)
    if (tool !== 'ruler') {
      resetRulerToolTransient()
    } else {
      setHoveredName('')
      setHoveredPinId(null)
    }
    if (tool !== 'util') {
      utilDraftStore.clearLiveDrafts()
    } else {
      setHoveredName('')
      setHoveredPinId(null)
    }
    if (tool === 'capture') {
      setHoveredName('')
      setHoveredPinId(null)
    }
  }, [tool, utilDraftStore, resetRulerToolTransient, setCanvasDrag, setHoveredName, setHoveredPinId])

  const suppressViewSyncRef = useRef(false)
  const applyGenRef = useRef(0)
  const viewSyncTimerRef = useRef<number | null>(null)
  const onViewStateChangeRef = useRef(onViewStateChange)
  onViewStateChangeRef.current = onViewStateChange
  const onCameraChangeRef = useRef(onCameraChange)
  onCameraChangeRef.current = onCameraChange
  const onEditsDeletedRef = useRef(onEditsDeleted)
  onEditsDeletedRef.current = onEditsDeleted
  const suppressCameraBroadcastRef = useRef(false)

  currentViewStateRef.current = {
    layers,
    densityMap,
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    cellOpacity,
    cellBlurStrength,
    cellLabelMode,
    groupPillOffsets,
    groupFlowArcOffsets,
  }

  const releaseViewSyncSuppression = useCallback((gen: number) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (applyGenRef.current === gen) {
          suppressViewSyncRef.current = false
        }
      })
    })
  }, [])

  const emitViewStateNow = useCallback((state: CanvasViewState) => {
    if (viewSyncTimerRef.current !== null) {
      window.clearTimeout(viewSyncTimerRef.current)
      viewSyncTimerRef.current = null
    }
    if (suppressViewSyncRef.current) return
    onViewStateChangeRef.current?.({
      ...state,
      layers: { ...state.layers },
      groupPillOffsets: normalizeOffsetMap(state.groupPillOffsets),
      groupFlowArcOffsets: normalizeOffsetMap(state.groupFlowArcOffsets),
    })
  }, [])
  emitViewStateFnRef.current = emitViewStateNow

  useEffect(() => {
    if (isOffscreenCapture) return
    stopArrowPan()
    if (viewSyncTimerRef.current !== null) {
      window.clearTimeout(viewSyncTimerRef.current)
      viewSyncTimerRef.current = null
    }
    const gen = ++applyGenRef.current
    suppressViewSyncRef.current = true
    currentViewStateRef.current = {
      ...currentViewStateRef.current,
      densityMap: 'off',
      zoom: 1,
      panX: 0,
      panY: 0,
      groupPillOffsets: {},
      groupFlowArcOffsets: {},
    }
    resetFlowInteractionState()
    suppressCameraBroadcastRef.current = true
    setView({ zoom: 1, panX: 0, panY: 0 })
    setDensityMap('off')
    setHoveredName('')
    setHoveredModule('')
    setGroupPillOffsets({})
    setGroupFlowArcOffsets({})
    setSelectedSet(new Set())
    setRulerState({ items: [], undo: [] })
    resetRulerToolTransient()
    releaseViewSyncSuppression(gen)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the view restarts with the scene only
  }, [scene.design_name, scene.fp_ver])

  useEffect(() => {
    if (isOffscreenCapture || suppressViewSyncRef.current) return
    onViewStateChangeRef.current?.(currentViewStateRef.current)
  }, [isOffscreenCapture, layers, densityMap, cellLabelMode, currentViewStateRef])

  useEffect(() => {
    if (isOffscreenCapture || suppressViewSyncRef.current) return
    if (viewSyncTimerRef.current !== null) window.clearTimeout(viewSyncTimerRef.current)
    viewSyncTimerRef.current = window.setTimeout(() => {
      viewSyncTimerRef.current = null
      if (!suppressViewSyncRef.current) {
        onViewStateChangeRef.current?.(currentViewStateRef.current)
      }
    }, 160)
    return () => {
      if (viewSyncTimerRef.current !== null) {
        window.clearTimeout(viewSyncTimerRef.current)
        viewSyncTimerRef.current = null
      }
    }
  }, [isOffscreenCapture, view.zoom, view.panX, view.panY, groupPillOffsets, groupFlowArcOffsets, currentViewStateRef])

  useEffect(() => {
    if (hoveredModule && !moduleLayers.some(l => moduleLayerFocusKey(l) === hoveredModule || l.path === hoveredModule)) {
      setHoveredModule('')
    }
  }, [hoveredModule, moduleLayers, setHoveredModule])

  useEffect(() => {
    const h = histRef.current
    const now = { overrides, blockages: userBlockages, bounds: userBounds }
    if (h.versionKey !== versionKey) {
      histRef.current = createEditHistory(now, versionKey)
      setHistTick(t => t + 1)
      return
    }
    const before = h.prev
    h.prev = now
    if (h.applying) {
      h.applying = false
      return
    }
    const changed = changedEdits(before, now)
    // Saving or reloading the review hands back equal lists: that is not an edit.
    if (!changed.overrides && !changed.blockages && !changed.bounds) return
    if (h.inDrag && h.dragPushed) return
    h.undo.push(before)
    if (h.undo.length > EDIT_HISTORY_LIMIT) h.undo.shift()
    h.redo = []
    if (h.inDrag) h.dragPushed = true
    setHistTick(t => t + 1)
    const deleted = describeDeletion(before, now)
    if (deleted) onEditsDeletedRef.current(deleted)
  }, [overrides, userBlockages, userBounds, versionKey, histRef, setHistTick])

  const [stageHeight, setStageHeight] = useState(560)
  const [subbarHeight, setSubbarHeight] = useState(0)
  const hasBottomDock = Boolean(bottomDock)
  const hasStageSubbar = !isOffscreenCapture && (tool === 'sandbox' || tool === 'ruler' || tool === 'util' || tool === 'capture')

  useLayoutEffect(() => {
    if (isOffscreenCapture || isFullscreen || fillContainer) return
    function measure() {
      const el = stageRef.current
      if (!el) return
      const top = el.getBoundingClientRect().top + scrollOffset(el)
      const dockReserve = (hasBottomDock ? 276 : 0) + flowDockH
      const nextH = Math.max(dockReserve ? 340 : 480, Math.round(window.innerHeight - top - 58 - dockReserve))
      setStageHeight(prev => (prev === nextH ? prev : nextH))
      const nextW = Math.round(el.clientWidth || el.getBoundingClientRect().width)
      if (nextW > 0) {
        setStageSize(prev => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }))
      }
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [isOffscreenCapture, isFullscreen, fillContainer, hasBottomDock, flowDockH, stageRef, setStageSize])

  useLayoutEffect(() => {
    if (!hasStageSubbar) {
      setSubbarHeight(0)
      return
    }
    const el = subbarRef.current
    if (!el) return
    const sync = () => {
      const nextH = Math.round(el.getBoundingClientRect().height)
      setSubbarHeight(prev => (prev === nextH ? prev : nextH))
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasStageSubbar, tool, subbarRef])

  useEffect(() => {
    if (isOffscreenCapture) return
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(entries => {
      const r = entries[0]?.contentRect
      if (!r) return
      const nextW = Math.round(r.width)
      const nextH = Math.round(r.height)
      if (nextW > 0 && nextH > 0) {
        setStageSize(prev => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }))
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [isOffscreenCapture, stageRef, setStageSize])

  useEffect(() => {
    if (isOffscreenCapture) return
    if (suppressCameraBroadcastRef.current) {
      suppressCameraBroadcastRef.current = false
      return
    }
    onCameraChangeRef.current?.({
      zoom: view.zoom,
      panX: view.panX,
      panY: view.panY,
      dieW: dw,
      dieH: dh,
    })
  }, [isOffscreenCapture, view.zoom, view.panX, view.panY, dw, dh])

  return {
    captureContinuous,
    setCaptureContinuous,
    captureToast,
    setCaptureToast,
    captureFlashRect,
    dismissCaptureToast,
    scheduleCaptureToastDismiss,
    handleCaptureToastHoverChange,
    triggerCaptureFlash,
    suppressContextMenuUntilRef,
    setCanvasDrag,
    arrowPanRef,
    stopArrowPan,
    startArrowPanLoop,
    suppressViewSyncRef,
    applyGenRef,
    viewSyncTimerRef,
    suppressCameraBroadcastRef,
    releaseViewSyncSuppression,
    emitViewStateNow,
    stageHeight,
    subbarHeight,
    hasStageSubbar,
  }
}
