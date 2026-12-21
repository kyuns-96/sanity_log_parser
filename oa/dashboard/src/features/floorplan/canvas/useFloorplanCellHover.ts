import { useCallback, useEffect } from 'react'
import type { CellPackStore } from '../cellPack'
import { type CellHighlightLayer } from '../cellGl'
import type { CellKindFilter, CellNamePackStore, ResolvedCellNameEntry } from '../cellNamePack'
import { type ArrowKey, type CanvasLayerKey, type CanvasTool, type DragState, type HoveredCellInfo } from './types'

export interface HoveredCellStore {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => HoveredCellInfo | null
  set: (next: HoveredCellInfo | null) => void
  update: (updater: (cur: HoveredCellInfo | null) => HoveredCellInfo | null) => void
}

export function createHoveredCellStore(): HoveredCellStore {
  let snap: HoveredCellInfo | null = null
  const listeners = new Set<() => void>()
  const emit = (next: HoveredCellInfo | null) => {
    if (snap === next) return
    snap = next
    for (const fn of listeners) fn()
  }
  return {
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => snap,
    set: emit,
    update: updater => {
      emit(updater(snap))
    },
  }
}

export interface UseFloorplanCellHoverParams {
  stageRef: import("react").RefObject<HTMLDivElement | null>
  popoverRef: import("react").RefObject<HTMLDivElement | null>
  pointerRef: import("react").RefObject<{ x: number; y: number; }>
  pendingHoverUmRef: import("react").RefObject<[number, number] | null>
  cellHoverMoveRafRef: import("react").RefObject<number | null>
  cellHoverSettleRafRef: import("react").RefObject<number | null>
  cellHoverSettleTimerRef: import("react").RefObject<number | null>
  cellHoverReqRef: import("react").RefObject<number>
  cellHoverTimerRef: import("react").RefObject<number | null>
  cellHoverAbortRef: import("react").RefObject<AbortController | null>
  hoveredCellRef: import("react").RefObject<HoveredCellInfo | null>
  hoveredCellStore: HoveredCellStore
  cameraMovingUntilRef: import("react").RefObject<number>
  isOffscreenCapture: boolean
  reprobeHoveredCellAtPointerRef: import("react").RefObject<() => void>
  cellPackRevRafRef: import("react").RefObject<number | null>
  cellHoverZoomReady: boolean
  cellPackStore: CellPackStore | null
  cellHoverLayers: { entries: { nodeIds: Set<number>; color: string | null; label: string | null; groupName: string | null; bistGroup: string | null; isHighlightedLayer: boolean; }[]; nodeIdSets: Set<number>[]; bistNodeToGroup: Map<number, string>; }
  tool: CanvasTool
  boundDrawMode: boolean
  boundTransformDraftRef: import("react").RefObject<{ boundId: string; points: [number, number][]; extra_polygons?: [number, number][][]; } | null>
  legendInteractingRef: import("react").RefObject<boolean>
  ctsActive: boolean
  cellKindMask: number
  k: number
  cellNamePackStore: CellNamePackStore | null
  cellKindFilter: CellKindFilter
  probeHoveredCellAtRef: import("react").RefObject<(ux: number, uy: number) => void>
  dragRef: import("react").RefObject<DragState | null>
  flowDragRef: import("react").RefObject<{ kind: "pill" | "arc"; id: string; } | null>
  arrowPanRef: import("react").RefObject<{ keys: Set<ArrowKey>; shift: boolean; rafId: number | null; holdSince: number; lastFrame: number; }>
  pointerInsideRef: import("react").RefObject<boolean>
  hoveredName: string
  hoveredPinId: number | null
  hoveredPtOnCanvas: boolean
  clientToUm: (clientX: number, clientY: number) => [number, number]
  prevCameraRef: import("react").RefObject<{ zoom: number; panX: number; panY: number; } | null>
  view: { zoom: number; panX: number; panY: number; }
  cellPackRev: number
  layers: Record<CanvasLayerKey, boolean>
  cellHighlightLayers: CellHighlightLayer[]
}

export function useFloorplanCellHover({
  stageRef,
  popoverRef,
  pointerRef,
  pendingHoverUmRef,
  cellHoverMoveRafRef,
  cellHoverSettleRafRef,
  cellHoverSettleTimerRef,
  cellHoverReqRef,
  cellHoverTimerRef,
  cellHoverAbortRef,
  hoveredCellRef,
  hoveredCellStore,
  cameraMovingUntilRef,
  isOffscreenCapture,
  reprobeHoveredCellAtPointerRef,
  cellPackRevRafRef,
  cellHoverZoomReady,
  cellPackStore,
  cellHoverLayers,
  tool,
  boundDrawMode,
  boundTransformDraftRef,
  legendInteractingRef,
  ctsActive,
  cellKindMask,
  k,
  cellNamePackStore,
  cellKindFilter,
  probeHoveredCellAtRef,
  dragRef,
  flowDragRef,
  arrowPanRef,
  pointerInsideRef,
  hoveredName,
  hoveredPinId,
  hoveredPtOnCanvas,
  clientToUm,
  prevCameraRef,
  view,
  cellPackRev,
  layers,
  cellHighlightLayers,
}: UseFloorplanCellHoverParams) {
  const placePopover = useCallback(() => {
    const stage = stageRef.current
    const pop = popoverRef.current
    if (!stage || !pop || !pop.isConnected) return
    const r = stage.getBoundingClientRect()
    const x = pointerRef.current.x - r.left
    const y = pointerRef.current.y - r.top
    let left = x + 16
    let top = y + 18
    if (left + pop.offsetWidth > r.width - 8) left = x - 16 - pop.offsetWidth
    if (top + pop.offsetHeight > r.height - 8) top = y - 14 - pop.offsetHeight
    pop.style.transform = `translate(${Math.round(Math.max(8, left))}px, ${Math.round(Math.max(8, top))}px)`
  }, [stageRef, popoverRef, pointerRef])

  function cancelCellHoverMoveRaf() {
    pendingHoverUmRef.current = null
    if (cellHoverMoveRafRef.current !== null) {
      window.cancelAnimationFrame(cellHoverMoveRafRef.current)
      cellHoverMoveRafRef.current = null
    }
  }

  function cancelCellHoverSettleTimer() {
    if (cellHoverSettleRafRef.current !== null) {
      window.cancelAnimationFrame(cellHoverSettleRafRef.current)
      cellHoverSettleRafRef.current = null
    }
    if (cellHoverSettleTimerRef.current !== null) {
      window.clearTimeout(cellHoverSettleTimerRef.current)
      cellHoverSettleTimerRef.current = null
    }
  }

  function cancelCellHoverLookup() {
    cellHoverReqRef.current++
    cancelCellHoverMoveRaf()
    if (cellHoverTimerRef.current !== null) {
      window.clearTimeout(cellHoverTimerRef.current)
      cellHoverTimerRef.current = null
    }
    if (cellHoverAbortRef.current) {
      cellHoverAbortRef.current.abort()
      cellHoverAbortRef.current = null
    }
  }

  function clearHoveredCell() {
    cancelCellHoverLookup()
    cancelCellHoverSettleTimer()
    if (hoveredCellRef.current !== null) {
      hoveredCellRef.current = null
      hoveredCellStore.set(null)
    }
  }

  function markCameraMoving(cooldownMs = 220) {
    cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + cooldownMs)
    clearHoveredCell()
  }

  function scheduleCellHoverSettleProbe(delayMs = 220, afterPaint = false) {
    cancelCellHoverSettleTimer()
    if (isOffscreenCapture || typeof window === 'undefined') return
    const armTimer = () => {
      cellHoverSettleTimerRef.current = window.setTimeout(() => {
        cellHoverSettleTimerRef.current = null
        reprobeHoveredCellAtPointerRef.current()
      }, delayMs)
    }
    if (afterPaint) {
      // Wait until the WebGL/paint frame actually completes before counting the settle delay
      // so slow 5K / heavy chunk frames never expire the cooldown mid-motion.
      cellHoverSettleRafRef.current = window.requestAnimationFrame(() => {
        cellHoverSettleRafRef.current = null
        cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + Math.max(0, delayMs - 10))
        armTimer()
      })
    } else {
      armTimer()
    }
  }

  useEffect(() => () => {
    if (cellPackRevRafRef.current !== null) {
      window.cancelAnimationFrame(cellPackRevRafRef.current)
      cellPackRevRafRef.current = null
    }
    if (cellHoverMoveRafRef.current !== null) {
      window.cancelAnimationFrame(cellHoverMoveRafRef.current)
      cellHoverMoveRafRef.current = null
    }
    if (cellHoverSettleRafRef.current !== null) {
      window.cancelAnimationFrame(cellHoverSettleRafRef.current)
      cellHoverSettleRafRef.current = null
    }
    if (cellHoverSettleTimerRef.current !== null) {
      window.clearTimeout(cellHoverSettleTimerRef.current)
      cellHoverSettleTimerRef.current = null
    }
    if (cellHoverTimerRef.current !== null) {
      window.clearTimeout(cellHoverTimerRef.current)
      cellHoverTimerRef.current = null
    }
    cellHoverAbortRef.current?.abort()
    cellHoverAbortRef.current = null
  }, [])

  function probeHoveredCellAt(ux: number, uy: number) {
    if (
      !cellHoverZoomReady
      || !cellPackStore
      || !cellHoverLayers.nodeIdSets.length
      || tool !== 'inspect'
      || boundDrawMode
      || Boolean(boundTransformDraftRef.current)
      || legendInteractingRef.current
      || ctsActive
    ) {
      clearHoveredCell()
      return
    }
    const found = cellPackStore.findCellAt(ux, uy, {
      nodeIdLayers: cellHoverLayers.nodeIdSets,
      kindMask: cellKindMask,
      padUm: Math.min(k * 1.5, cellPackStore.avgCellHeightUm * 0.45),
    })
    if (!found) {
      clearHoveredCell()
      return
    }
    const { hit, layerIndex } = found
    const prev = hoveredCellRef.current
    if (prev && prev.hit.key === hit.key) {
      placePopover()
      return
    }
    cancelCellHoverLookup()
    const matchedLayer = cellHoverLayers.entries[layerIndex]
    const bistGroup = matchedLayer?.bistGroup || cellHoverLayers.bistNodeToGroup.get(hit.nodeId) || null
    const hasNamePack = Boolean(cellNamePackStore)

    let resolvedName: ResolvedCellNameEntry | null = null
    let needsFetch = false
    if (cellNamePackStore) {
      const [x0, y0, x1, y1] = cellNamePackStore.index.die_bbox_um
      const qTol = (Math.hypot(x1 - x0, y1 - y0) / 65535) * 3.0
      const matchTolUm = Math.max(0.25, qTol, Math.min(hit.width, hit.height) * 0.55)
      const prefPrefixes = hit.nodePath && hit.nodePath !== '(top)' ? [hit.nodePath] : []
      const kindHint = hit.hasCellKinds ? hit.kind : (cellKindFilter === 'all' ? 'all' : cellKindFilter)
      const cached = cellNamePackStore.findNearestCachedCellAt(hit.llx, hit.lly, matchTolUm, {
        preferredPrefixes: prefPrefixes,
        kindFilter: kindHint,
      })
      if (cached.entry) {
        resolvedName = cached.entry
      } else if (cached.needsFetch) {
        needsFetch = true
      }
    }

    const nextInfo: HoveredCellInfo = {
      hit,
      layerColor: matchedLayer?.color ?? null,
      layerLabel: matchedLayer?.label ?? null,
      groupName: matchedLayer?.groupName ?? null,
      bistGroup,
      isHighlightedLayer: Boolean(matchedLayer?.isHighlightedLayer),
      resolvedName,
      nameLoading: needsFetch,
      hasNamePack,
    }
    hoveredCellRef.current = nextInfo
    hoveredCellStore.set(nextInfo)

    if (needsFetch && cellNamePackStore) {
      const reqId = ++cellHoverReqRef.current
      const store = cellNamePackStore
      const [x0, y0, x1, y1] = store.index.die_bbox_um
      const qTol = (Math.hypot(x1 - x0, y1 - y0) / 65535) * 3.0
      const matchTolUm = Math.max(0.25, qTol, Math.min(hit.width, hit.height) * 0.55)
      const prefPrefixes = hit.nodePath && hit.nodePath !== '(top)' ? [hit.nodePath] : []
      const kindHint = hit.hasCellKinds ? hit.kind : (cellKindFilter === 'all' ? 'all' : cellKindFilter)
      cellHoverTimerRef.current = window.setTimeout(() => {
        cellHoverTimerRef.current = null
        if (cellHoverReqRef.current !== reqId) return
        const ctrl = new AbortController()
        cellHoverAbortRef.current = ctrl
        void store
          .findNearestCellAt(
            hit.llx,
            hit.lly,
            matchTolUm,
            {
              preferredPrefixes: prefPrefixes,
              kindFilter: kindHint,
            },
            ctrl.signal,
          )
          .then(entry => {
            if (cellHoverReqRef.current !== reqId) return
            hoveredCellStore.update(cur => {
              if (!cur || cur.hit.key !== hit.key) return cur
              const updated: HoveredCellInfo = { ...cur, resolvedName: entry, nameLoading: false }
              hoveredCellRef.current = updated
              return updated
            })
          })
          .catch(() => {
            if (cellHoverReqRef.current !== reqId) return
            hoveredCellStore.update(cur => {
              if (!cur || cur.hit.key !== hit.key) return cur
              const updated: HoveredCellInfo = { ...cur, nameLoading: false }
              hoveredCellRef.current = updated
              return updated
            })
          })
      }, 110)
    }
  }

  probeHoveredCellAtRef.current = probeHoveredCellAt

  reprobeHoveredCellAtPointerRef.current = () => {
    if (
      !cellHoverZoomReady
      || tool !== 'inspect'
      || boundDrawMode
      || ctsActive
      || dragRef.current
      || flowDragRef.current
      || arrowPanRef.current.keys.size > 0
      || performance.now() < cameraMovingUntilRef.current
    ) {
      clearHoveredCell()
      return
    }
    if (!pointerInsideRef.current || hoveredName || hoveredPinId !== null || hoveredPtOnCanvas || legendInteractingRef.current) {
      clearHoveredCell()
      return
    }
    const elUnderPtr = typeof document !== 'undefined'
      ? document.elementFromPoint(pointerRef.current.x, pointerRef.current.y)
      : null
    if (!elUnderPtr || elUnderPtr.closest('.fp-macro-node, .fp-io-pin, .fp-pt-paths-layer, .fp-cell-pill, .fp-floating-legend, .fp-stage-subbar, .fp-cell-select-bar, .fp-zoom-stack')) {
      clearHoveredCell()
      return
    }
    const [ux, uy] = clientToUm(pointerRef.current.x, pointerRef.current.y)
    probeHoveredCellAt(ux, uy)
  }

  // Suspend cell hover probing during active pan/zoom camera motion and reprobe once settled
  useEffect(() => {
    const prev = prevCameraRef.current
    if (!prev) {
      prevCameraRef.current = { zoom: view.zoom, panX: view.panX, panY: view.panY }
      return
    }
    if (prev.zoom === view.zoom && prev.panX === view.panX && prev.panY === view.panY) return
    prevCameraRef.current = { zoom: view.zoom, panX: view.panX, panY: view.panY }
    markCameraMoving(220)
    if (
      !cellHoverZoomReady
      || tool !== 'inspect'
      || boundDrawMode
      || ctsActive
      || dragRef.current
      || flowDragRef.current
      || arrowPanRef.current.keys.size > 0
      || !pointerInsideRef.current
    ) {
      return
    }
    scheduleCellHoverSettleProbe(220, true)
  }, [view.zoom, view.panX, view.panY])

  // When newly decoded chunks land after the camera has settled, populate hover if nothing is shown yet
  useEffect(() => {
    if (!cellHoverZoomReady || tool !== 'inspect' || boundDrawMode || ctsActive) {
      clearHoveredCell()
      return
    }
    if (
      dragRef.current
      || flowDragRef.current
      || arrowPanRef.current.keys.size > 0
      || performance.now() < cameraMovingUntilRef.current
      || !pointerInsideRef.current
      || hoveredCellRef.current !== null
    ) {
      return
    }
    scheduleCellHoverSettleProbe(32)
  }, [cellPackRev])

  // Re-sync hover when mode, layers, or store change (skipping active camera motion)
  useEffect(() => {
    if (!cellHoverZoomReady || tool !== 'inspect' || boundDrawMode || ctsActive) {
      clearHoveredCell()
      return
    }
    if (
      dragRef.current
      || flowDragRef.current
      || arrowPanRef.current.keys.size > 0
      || performance.now() < cameraMovingUntilRef.current
      || !pointerInsideRef.current
    ) {
      return
    }
    scheduleCellHoverSettleProbe(40)
  }, [
    cellHoverZoomReady,
    cellPackStore,
    cellNamePackStore,
    cellKindFilter,
    tool,
    boundDrawMode,
    ctsActive,
    layers.cellOutline,
    cellHighlightLayers,
  ])
  return {
    clearHoveredCell,
    markCameraMoving,
    placePopover,
    scheduleCellHoverSettleProbe,
  }
}
