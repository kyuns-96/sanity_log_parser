import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { type EffectiveMacroBox, type FloorplanScene } from '../floorplanApi'
import { drawModuleDetailCanvas, type ModuleLayer, type PreparedModuleRegion } from '../moduleContours'
import type { CellPackStore, ChunkBlockMeta } from '../cellPack'
import { CellPlacementRenderer, type CellHeatmapGpuOverlay, type CellHighlightLayer, type CellRenderMode, type CellVtColorOverlay } from '../cellGl'
import { PinOverlayRenderer, type PinColorMode } from '../pinGl'
import type { MatchedNetPinsSummary, PinPackStore } from '../pinPack'
import { type DensityMapMode } from '../densityMap'
import type { CellKindFilter, CellNamePackStore, ResolvedCellNameEntry } from '../cellNamePack'
import { PIN_CLUSTER_SAMPLE_LIMIT, PIN_DEDUP_CELL_PX, PIN_DIR_ORDER, PIN_LABEL_MAX_COUNT, PIN_SIDE_ORDER, type CanvasLayerKey, type CanvasTool, type IndexedPin, type VisiblePinEntry } from './types'
import { resolvePinMarker, resolvePinMarkerScale } from './helpers'
import {
  cellHitToSelectedCell,
  CellPaintOverlayRenderer,
  highlightedEntryToFallbackCell,
  type PaintedCellItem,
  type SelectedCellItem,
} from './cellPaintOverlay'

export interface UseFloorplanPackGlRenderersParams {
  glHibernated: boolean
  glCanvasEpoch: number
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  cellRendererRef: import("react").RefObject<CellPlacementRenderer | null>
  setCellRenderMode: import("react").Dispatch<import("react").SetStateAction<CellRenderMode>>
  cellGlCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  stageSize: { w: number; h: number; }
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  k: number
  view: { zoom: number; panX: number; panY: number; }
  cellOpacity: 1
  cellBlurStrength: 1
  cellKindMask: number
  cellHighlightLayers: CellHighlightLayer[]
  vtColorOverlay?: CellVtColorOverlay | null
  heatmapGpuOverlay?: CellHeatmapGpuOverlay | null
  ctsActive: boolean
  layers: Record<CanvasLayerKey, boolean>
  allCellNodeIds: number[]
  activeFocusModule: string
  activeFocusBist: string
  densityMap: DensityMapMode
  moduleLayers: ModuleLayer[]
  scheduleCellPackRev: () => void
  scheduleCellCovRev: () => void
  cameraMovingUntilRef: import("react").RefObject<number>
  isOffscreenCapture: boolean
  cellPackRev: number
  cellKindFilter: CellKindFilter
  pinGlCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  netRouteEnabled: boolean
  matchedNetPinsSummary: MatchedNetPinsSummary | null
  pinPackStore: PinPackStore | null
  showPhysicalPins: boolean
  pinRendererRef: import("react").RefObject<PinOverlayRenderer | null>
  pinColorMode: PinColorMode
  sandbox: { effectiveMacros: EffectiveMacroBox[]; outOfBounds: Set<string>; overlapping: Set<string>; liveBist: import("../floorplanApi").BistGroupSummary[]; changedCount: number; lockedCount: number; }
  focusedMatchedPinId: string | null
  isDarkTheme: boolean
  schedulePinPackRev: () => void
  pinPackRev: number
  scene: FloorplanScene
  setSelectedCells: import("react").Dispatch<import("react").SetStateAction<Map<string, SelectedCellItem>>>
  setPaintedCells: import("react").Dispatch<import("react").SetStateAction<Map<string, PaintedCellItem>>>
  setSelectionTruncated: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setCellSelectMode: import("react").Dispatch<import("react").SetStateAction<boolean>>
  lastCanvasEmittedCellRef: import("react").RefObject<string | null>
  prevHighlightedPathRef: import("react").RefObject<string | null>
  cellSelectMode: boolean
  tool: CanvasTool
  boundDrawMode: boolean
  highlightedCell: ResolvedCellNameEntry | null
  setCellPackRev: import("react").Dispatch<import("react").SetStateAction<number>>
  selectedCellsRef: import("react").RefObject<Map<string, SelectedCellItem>>
  paintedCellsRef: import("react").RefObject<Map<string, PaintedCellItem>>
  selectedCells: Map<string, SelectedCellItem>
  paintedCells: Map<string, PaintedCellItem>
  cellPaintCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  cellPaintRendererRef: import("react").RefObject<CellPaintOverlayRenderer | null>
  marqueeSelectReqRef: import("react").RefObject<number>
  detailCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  lod: import("../moduleContours").ModuleLodTier
  allLegacyShapes: { layer: ModuleLayer; mr: import("../floorplanApi").ModuleRegionSummary; prepared: PreparedModuleRegion; contour: import("../moduleContours").ModuleContour; }[]
  selectedModule: string
}

export function useFloorplanPackGlRenderers({
  glHibernated,
  glCanvasEpoch,
  cellPackStore,
  cellNamePackStore,
  cellRendererRef,
  setCellRenderMode,
  cellGlCanvasRef,
  stageSize,
  vbX,
  vbY,
  vbW,
  vbH,
  k,
  view,
  cellOpacity,
  cellBlurStrength,
  cellKindMask,
  cellHighlightLayers,
  vtColorOverlay,
  heatmapGpuOverlay,
  ctsActive,
  layers,
  allCellNodeIds,
  activeFocusModule,
  activeFocusBist,
  densityMap,
  moduleLayers,
  scheduleCellPackRev,
  scheduleCellCovRev,
  cameraMovingUntilRef,
  isOffscreenCapture,
  cellPackRev,
  cellKindFilter,
  pinGlCanvasRef,
  netRouteEnabled,
  matchedNetPinsSummary,
  pinPackStore,
  showPhysicalPins,
  pinRendererRef,
  pinColorMode,
  sandbox,
  focusedMatchedPinId,
  isDarkTheme,
  schedulePinPackRev,
  pinPackRev,
  scene,
  setSelectedCells,
  setPaintedCells,
  setSelectionTruncated,
  setCellSelectMode,
  lastCanvasEmittedCellRef,
  prevHighlightedPathRef,
  cellSelectMode,
  tool,
  boundDrawMode,
  highlightedCell,
  setCellPackRev,
  selectedCellsRef,
  paintedCellsRef,
  selectedCells,
  paintedCells,
  cellPaintCanvasRef,
  cellPaintRendererRef,
  marqueeSelectReqRef,
  detailCanvasRef,
  lod,
  allLegacyShapes,
  selectedModule,
}: UseFloorplanPackGlRenderersParams) {
  const chunkFetchSettleTimerRef = useRef<number | null>(null)
  const pinSettleTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (chunkFetchSettleTimerRef.current !== null) {
      window.clearTimeout(chunkFetchSettleTimerRef.current)
      chunkFetchSettleTimerRef.current = null
    }
    if (pinSettleTimerRef.current !== null) {
      window.clearTimeout(pinSettleTimerRef.current)
      pinSettleTimerRef.current = null
    }
  }, [])

  // WebGL2 EDA std-cell renderer when `cellPackStore` is active
  useLayoutEffect(() => {
    if (glHibernated) return
    if (!cellPackStore) {
      cellRendererRef.current?.dispose()
      cellRendererRef.current = null
      vtColorOverlay?.onVtCellsReady?.(false)
      heatmapGpuOverlay?.onGpuHeatmapReady?.(false, 'none')
      setCellRenderMode('idle')
      return
    }
    const canvas = cellGlCanvasRef.current
    if (!canvas) return
    if (!cellRendererRef.current) {
      cellRendererRef.current = new CellPlacementRenderer(canvas)
    }
    const deferRemainingMs = isOffscreenCapture ? 0 : (cameraMovingUntilRef.current - performance.now())
    const deferChunkFetch = deferRemainingMs > 100
    const mode = cellRendererRef.current.render(cellPackStore, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      k,
      zoom: view.zoom,
      baseOpacity: cellOpacity,
      blurStrength: cellBlurStrength,
      kindMask: cellKindMask,
      vtColorOverlay: vtColorOverlay ?? null,
      heatmapGpuOverlay: heatmapGpuOverlay ?? null,
      isDarkTheme,
      cellNamePackStore: cellNamePackStore ?? null,
      layers: cellHighlightLayers,
      backgroundOutline: !ctsActive && layers.cellOutline && allCellNodeIds.length > 0
        ? {
            nodeIds: allCellNodeIds,
            color: '#64748b',
            opacity: activeFocusModule || activeFocusBist || densityMap !== 'off'
              ? 0.11
              : (cellHighlightLayers.length > 0 || moduleLayers.length > 0 || paintedCells.size > 0 || selectedCells.size > 0 ? 0.13 : 0.30),
          }
        : null,
      onDataReady: scheduleCellPackRev,
      onCoverageDataReady: scheduleCellCovRev,
      deferChunkFetch,
      onDeferredChunkFetch: deferChunkFetch
        ? () => {
            if (typeof window === 'undefined') return
            if (chunkFetchSettleTimerRef.current !== null) {
              window.clearTimeout(chunkFetchSettleTimerRef.current)
            }
            const delayMs = Math.max(24, Math.min(180, Math.ceil(deferRemainingMs - 100) + 16))
            chunkFetchSettleTimerRef.current = window.setTimeout(() => {
              chunkFetchSettleTimerRef.current = null
              scheduleCellPackRev()
            }, delayMs)
          }
        : undefined,
    })
    setCellRenderMode(prev => (prev === mode ? prev : mode))
  }, [
    cellPackStore,
    cellNamePackStore,
    cellPackRev,
    scheduleCellPackRev,
    scheduleCellCovRev,
    cameraMovingUntilRef,
    isOffscreenCapture,
    cellKindFilter,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    view.zoom,
    cellOpacity,
    cellBlurStrength,
    cellHighlightLayers,
    vtColorOverlay,
    heatmapGpuOverlay,
    ctsActive,
    layers.cellOutline,
    allCellNodeIds,
    activeFocusModule,
    activeFocusBist,
    densityMap,
    moduleLayers.length,
    paintedCells.size,
    selectedCells.size,
    isDarkTheme,
    glHibernated,
    glCanvasEpoch,
  ])

  // WebGL2 physical pin geometry & Net↔Pin match overlay renderer (`DAFPPIN1` v1)
  useLayoutEffect(() => {
    if (pinSettleTimerRef.current !== null) {
      window.clearTimeout(pinSettleTimerRef.current)
      pinSettleTimerRef.current = null
    }
    if (glHibernated) return
    const activeMatched = netRouteEnabled ? (matchedNetPinsSummary?.items ?? []) : []
    if (!pinPackStore || (!showPhysicalPins && !netRouteEnabled)) {
      pinRendererRef.current?.dispose()
      pinRendererRef.current = null
      return
    }
    const canvas = pinGlCanvasRef.current
    if (!canvas) {
      pinRendererRef.current?.dispose()
      pinRendererRef.current = null
      return
    }
    if (!showPhysicalPins && activeMatched.length === 0) {
      // Keep GL context alive across Auto-LOD / debounced pin-match transitions (zero loseContext thrash)
      pinRendererRef.current?.clear()
      return
    }
    if (!pinRendererRef.current) {
      pinRendererRef.current = new PinOverlayRenderer(canvas)
    }
    const now = performance.now()
    const motionRemainingMs = isOffscreenCapture ? 0 : (cameraMovingUntilRef.current - now)
    const deferRebuild = motionRemainingMs > 0
    pinRendererRef.current.render(pinPackStore, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      showPhysicalPins: showPhysicalPins && !ctsActive,
      colorMode: pinColorMode,
      kindMask: cellKindMask,
      cellPackStore,
      effectiveMacros: sandbox.effectiveMacros,
      matchedNetPins: activeMatched,
      focusedMatchedPinId,
      darkMode: isDarkTheme,
      dataRev: cellPackRev * 1000003 + pinPackRev,
      onDataReady: schedulePinPackRev,
      deferRebuild,
    })
    if (deferRebuild) {
      const settleDelayMs = Math.max(36, Math.min(320, Math.ceil(motionRemainingMs) + 20))
      pinSettleTimerRef.current = window.setTimeout(() => {
        pinSettleTimerRef.current = null
        pinRendererRef.current?.redrawSettled()
      }, settleDelayMs)
    }
  }, [
    pinPackStore,
    pinPackRev,
    schedulePinPackRev,
    showPhysicalPins,
    pinColorMode,
    ctsActive,
    cellKindMask,
    cellPackStore,
    cellPackRev,
    sandbox.effectiveMacros,
    netRouteEnabled,
    matchedNetPinsSummary,
    focusedMatchedPinId,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    isDarkTheme,
    glHibernated,
    glCanvasEpoch,
    cameraMovingUntilRef,
    isOffscreenCapture,
  ])

  const cellPackResetKey = `${cellPackStore?.index.pack_id ?? ''}|${scene.design_name}|${scene.fp_ver}`
  useEffect(() => {
    marqueeSelectReqRef.current++
    setSelectedCells(prev => (prev.size ? new Map() : prev))
    setPaintedCells(prev => (prev.size ? new Map() : prev))
    setSelectionTruncated(false)
    setCellSelectMode(false)
    lastCanvasEmittedCellRef.current = null
    prevHighlightedPathRef.current = null
  }, [cellPackResetKey])

  useEffect(() => {
    if (cellSelectMode && (!cellPackStore || tool !== 'inspect' || ctsActive || boundDrawMode)) {
      setCellSelectMode(false)
    }
  }, [cellSelectMode, cellPackStore, tool, ctsActive, boundDrawMode])

  const highlightedCellResolution = useMemo(() => {
    if (!highlightedCell) return null
    if (cellPackStore) {
      const res = cellPackStore.findCellByOrigin(highlightedCell.x, highlightedCell.y, {
        preferredPath: highlightedCell.parentPath,
        kind: highlightedCell.kind,
        anchor: highlightedCell.anchor,
      })
      if (res.hit && res.missingChunks.length === 0) {
        return {
          item: cellHitToSelectedCell(res.hit, highlightedCell),
          isExact: true,
          missingChunks: res.missingChunks,
        }
      }
      return {
        item: highlightedEntryToFallbackCell(highlightedCell, cellPackStore.avgCellHeightUm),
        isExact: false,
        missingChunks: res.missingChunks,
      }
    }
    return {
      item: highlightedEntryToFallbackCell(highlightedCell, 1.8),
      isExact: false,
      missingChunks: [] as ReturnType<CellPackStore['visibleChunksForNodes']>,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cellPackRev triggers re-resolution after chunks decode
  }, [highlightedCell, cellPackStore, cellPackRev])

  useEffect(() => {
    if (!cellPackStore || !highlightedCellResolution?.missingChunks.length) return
    cellPackStore.ensureVisibleChunks(highlightedCellResolution.missingChunks, () => setCellPackRev(v => v + 1))
  }, [cellPackStore, highlightedCellResolution])

  useEffect(() => {
    const nextPath = highlightedCell?.fullPath ?? null
    if (nextPath === null) {
      if (prevHighlightedPathRef.current !== null && lastCanvasEmittedCellRef.current !== '__clearing__') {
        const cur = selectedCellsRef.current
        if (cur.size === 1) {
          const only = cur.values().next().value as SelectedCellItem | undefined
          if (only && (only.resolvedName?.fullPath === prevHighlightedPathRef.current || only.key === `name:${prevHighlightedPathRef.current}`)) {
            setSelectedCells(new Map())
            setSelectionTruncated(false)
          }
        }
      }
      prevHighlightedPathRef.current = null
      lastCanvasEmittedCellRef.current = null
      return
    }
    const prevPath = prevHighlightedPathRef.current
    prevHighlightedPathRef.current = nextPath
    if (lastCanvasEmittedCellRef.current === nextPath) return
    if (!highlightedCellResolution) return

    const item = highlightedCellResolution.item
    const fallbackKey = `name:${nextPath}`
    setSelectedCells(prev => {
      if (prevPath === nextPath && prev.size === 1 && prev.has(item.key)) return prev
      if (prevPath === nextPath && prev.size > 1) return prev
      return new Map([[item.key, item]])
    })
    if (highlightedCellResolution.isExact && paintedCellsRef.current.has(fallbackKey)) {
      setPaintedCells(prev => {
        const oldPainted = prev.get(fallbackKey)
        if (!oldPainted) return prev
        const next = new Map(prev)
        next.delete(fallbackKey)
        next.set(item.key, { ...item, color: oldPainted.color })
        return next
      })
    }
    setSelectionTruncated(false)
  }, [highlightedCell, highlightedCellResolution])

  // Upgrade synthetic `name:...` fallback boxes in `selectedCells` / `paintedCells`
  // (e.g. from schematic net/node selection or AI `cells.select` / `color.apply`) to their
  // exact physical `DAFPCELL` geometry once covering chunks finish decoding.
  useEffect(() => {
    if (!cellPackStore) return
    const pending = new Map<string, ResolvedCellNameEntry>()
    for (const [key, item] of selectedCells) {
      if (item.nodeId === -1 && item.resolvedName) pending.set(key, item.resolvedName)
    }
    for (const [key, item] of paintedCells) {
      if (item.nodeId === -1 && item.resolvedName && !pending.has(key)) pending.set(key, item.resolvedName)
    }
    if (pending.size === 0) return

    const resolved = new Map<string, SelectedCellItem>()
    const missingByKey = new Map<string, ChunkBlockMeta>()
    for (const [fallbackKey, entry] of pending) {
      const res = cellPackStore.findCellByOrigin(entry.x, entry.y, {
        preferredPath: entry.parentPath,
        kind: entry.kind,
        anchor: entry.anchor,
      })
      for (const mc of res.missingChunks) missingByKey.set(mc.key, mc)
      if (res.hit && res.missingChunks.length === 0) {
        resolved.set(fallbackKey, cellHitToSelectedCell(res.hit, entry))
      }
    }

    if (missingByKey.size > 0) {
      cellPackStore.ensureVisibleChunks(Array.from(missingByKey.values()), scheduleCellPackRev)
    }
    if (resolved.size === 0) return

    setSelectedCells(prev => {
      let changed = false
      for (const fk of resolved.keys()) {
        if (prev.has(fk)) { changed = true; break }
      }
      if (!changed) return prev
      const next = new Map<string, SelectedCellItem>()
      for (const [key, item] of prev) {
        const exact = resolved.get(key)
        if (exact) next.set(exact.key, exact)
        else next.set(key, item)
      }
      return next
    })

    setPaintedCells(prev => {
      let changed = false
      for (const fk of resolved.keys()) {
        if (prev.has(fk)) { changed = true; break }
      }
      if (!changed) return prev
      const next = new Map<string, PaintedCellItem>()
      for (const [key, item] of prev) {
        const exact = resolved.get(key)
        if (exact) {
          next.set(exact.key, {
            ...exact,
            color: item.color,
            ...(item.fillStyle ? { fillStyle: item.fillStyle } : {}),
          })
        } else {
          next.set(key, item)
        }
      }
      return next
    })
  }, [cellPackStore, cellPackRev, selectedCells, paintedCells, scheduleCellPackRev])

  const extraSelectedCell = useMemo<SelectedCellItem | null>(() => {
    if (!highlightedCell || selectedCells.size > 0) return null
    return highlightedCellResolution?.item ?? highlightedEntryToFallbackCell(highlightedCell, cellPackStore?.avgCellHeightUm ?? 1.8)
  }, [highlightedCell, selectedCells.size, highlightedCellResolution, cellPackStore])

  const previewPaintColorRef = useRef<string | null>(null)
  const paintPreviewRafRef = useRef<number | null>(null)
  const cellPaintDrawArgsRef = useRef({
    width: stageSize.w,
    height: stageSize.h,
    vbX,
    vbY,
    k,
    isDarkTheme,
    paintedCells,
    selectedCells,
    extraSelectedCell,
  })
  cellPaintDrawArgsRef.current = {
    width: stageSize.w,
    height: stageSize.h,
    vbX,
    vbY,
    k,
    isDarkTheme,
    paintedCells,
    selectedCells,
    extraSelectedCell,
  }

  useEffect(() => {
    return () => {
      if (paintPreviewRafRef.current !== null) {
        cancelAnimationFrame(paintPreviewRafRef.current)
        paintPreviewRafRef.current = null
      }
    }
  }, [])

  // Dedicated WebGL2 instanced layer (with Canvas2D fallback) for custom painted cells & selected cells.
  // Keeps its GL context alive across selection changes (clear() instead of loseContext()) so repeated
  // multi-selection never triggers WebGL context loss or full canvas remounts.
  useLayoutEffect(() => {
    if (glHibernated) return
    const hasExtra = Boolean(extraSelectedCell && !selectedCells.has(extraSelectedCell.key))
    const hasOverlay = paintedCells.size > 0 || selectedCells.size > 0 || hasExtra
    const canvas = cellPaintCanvasRef.current
    if (!canvas) {
      cellPaintRendererRef.current?.dispose()
      cellPaintRendererRef.current = null
      return
    }
    if (!hasOverlay) {
      cellPaintRendererRef.current?.clear()
      return
    }
    if (cellPaintRendererRef.current && cellPaintRendererRef.current.canvas !== canvas) {
      cellPaintRendererRef.current.dispose()
      cellPaintRendererRef.current = null
    }
    if (!cellPaintRendererRef.current) {
      cellPaintRendererRef.current = new CellPaintOverlayRenderer(canvas)
    }
    cellPaintRendererRef.current.render({
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      k,
      isDarkTheme,
      paintedCells,
      selectedCells,
      extraSelectedCell,
      previewPaintColor: previewPaintColorRef.current,
    })
  }, [
    glHibernated,
    glCanvasEpoch,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    k,
    isDarkTheme,
    paintedCells,
    selectedCells,
    extraSelectedCell,
    cellPaintCanvasRef,
    cellPaintRendererRef,
  ])

  // Legacy 102 fallback canvas when `cellPackStore` is absent (pre-103 DB scenes)
  useLayoutEffect(() => {
    if (cellPackStore) return
    const canvas = detailCanvasRef.current
    if (!canvas) return
    drawModuleDetailCanvas(canvas, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      k,
      zoom: view.zoom,
      lod,
      dieBbox: scene.die_bbox,
      diePolygon: scene.die_polygon,
      macros: sandbox.effectiveMacros,
      entries: allLegacyShapes,
      selectedModule,
    })
  }, [
    cellPackStore,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    view.zoom,
    lod,
    scene.die_bbox,
    scene.die_polygon,
    sandbox.effectiveMacros,
    allLegacyShapes,
    selectedModule,
  ])

  const indexedPins = useMemo<IndexedPin[]>(() => {
    if (!scene.pins.length) return []
    return scene.pins
      .map((pin, origIdx) => ({ pin, origIdx, marker: resolvePinMarker(pin.direction) }))
      .sort((a, b) => {
        const sa = PIN_SIDE_ORDER[a.pin.side] ?? 4
        const sb = PIN_SIDE_ORDER[b.pin.side] ?? 4
        if (sa !== sb) return sa - sb
        const vertical = a.pin.side === 'L' || a.pin.side === 'R'
        const pa = vertical ? a.pin.y : a.pin.x
        const pb = vertical ? b.pin.y : b.pin.x
        if (pa !== pb) return pa - pb
        const qa = vertical ? a.pin.x : a.pin.y
        const qb = vertical ? b.pin.x : b.pin.y
        if (qa !== qb) return qa - qb
        const da = PIN_DIR_ORDER[a.marker.label] ?? 4
        const db = PIN_DIR_ORDER[b.marker.label] ?? 4
        if (da !== db) return da - db
        return a.pin.name.localeCompare(b.pin.name) || (a.origIdx - b.origIdx)
      })
      .map((entry, sortedIdx) => ({
        id: sortedIdx,
        pin: entry.pin,
        marker: entry.marker,
      }))
  }, [scene.pins])

  const pinMarkerScale = resolvePinMarkerScale(view.zoom)

  const visiblePins = useMemo<VisiblePinEntry[]>(() => {
    if (!layers.pins || !indexedPins.length) return []
    // World-space dyadic quadtree deduplication:
    // cellUm = 2^floor(log2(k * PIN_DEDUP_CELL_PX)) stays invariant across pans and within each 2× zoom octave,
    // and nests strictly across octaves (floor(x / 2c) === floor(floor(x / c) / 2)) so overlapping ports merge
    // monotonically by (cell, direction) without index-shift flickering or dropping isolated edge clusters.
    const rawCellUm = Math.max(k * PIN_DEDUP_CELL_PX, 1e-4)
    const cellUm = Math.pow(2, Math.floor(Math.log2(rawCellUm)))
    const allowLabels = Boolean(layers.pins && layers.pinLabels)
    const labelStepX = allowLabels ? Math.pow(2, Math.ceil(Math.log2(Math.max(k * 72, 1e-4)))) : 0
    const labelStepY = allowLabels ? Math.pow(2, Math.ceil(Math.log2(Math.max(k * 14, 1e-4)))) : 0

    const renderMargin = k * 28
    const scanMargin = Math.max(renderMargin, cellUm * 2, allowLabels ? labelStepX : 0)
    const scanMinX = vbX - scanMargin
    const scanMaxX = vbX + vbW + scanMargin
    const scanMinY = -(vbY + vbH) - scanMargin
    const scanMaxY = -vbY + scanMargin

    const renderMinX = vbX - renderMargin
    const renderMaxX = vbX + vbW + renderMargin
    const renderMinY = -(vbY + vbH) - renderMargin
    const renderMaxY = -vbY + renderMargin

    const cellMap = new Map<string, VisiblePinEntry>()
    const deduped: VisiblePinEntry[] = []

    for (let i = 0; i < indexedPins.length; i += 1) {
      const entry = indexedPins[i]
      const p = entry.pin
      if (p.x < scanMinX || p.x > scanMaxX || p.y < scanMinY || p.y > scanMaxY) continue
      const gx = Math.floor(p.x / cellUm)
      const gy = Math.floor(p.y / cellUm)
      const key = `${gx},${gy},${entry.marker.label}`
      const existing = cellMap.get(key)
      if (existing) {
        existing.clusterCount += 1
        if (existing.sampleNames.length < PIN_CLUSTER_SAMPLE_LIMIT) existing.sampleNames.push(p.name)
        if (p.layer && existing.clusterLayers.length < 4 && !existing.clusterLayers.includes(p.layer)) {
          existing.clusterLayers.push(p.layer)
        }
      } else {
        const next: VisiblePinEntry = {
          id: entry.id,
          pin: p,
          marker: entry.marker,
          clusterCount: 1,
          sampleNames: [p.name],
          clusterLayers: p.layer ? [p.layer] : [],
          showLabel: false,
        }
        cellMap.set(key, next)
        deduped.push(next)
      }
    }

    if (allowLabels && deduped.length > 0) {
      const crowdedLabelSlots = new Set<string>()
      for (let i = 0; i < deduped.length; i += 1) {
        const item = deduped[i]
        if (item.clusterCount > 1) {
          const lx = Math.floor(item.pin.x / labelStepX)
          const ly = Math.floor(item.pin.y / labelStepY)
          crowdedLabelSlots.add(`${lx},${ly}`)
        }
      }
      const usedLabelSlots = new Set<string>()
      let shownLabels = 0
      for (let i = 0; i < deduped.length; i += 1) {
        const item = deduped[i]
        if (item.clusterCount > 1) continue
        const p = item.pin
        const lx = Math.floor(p.x / labelStepX)
        const ly = Math.floor(p.y / labelStepY)
        const lkey = `${lx},${ly}`
        if (crowdedLabelSlots.has(lkey) || usedLabelSlots.has(lkey)) continue
        usedLabelSlots.add(lkey)
        const inRender = p.x >= renderMinX && p.x <= renderMaxX && p.y >= renderMinY && p.y <= renderMaxY
        if (inRender && shownLabels < PIN_LABEL_MAX_COUNT) {
          item.showLabel = true
          shownLabels += 1
        }
      }
    }

    return deduped.filter(item => {
      const p = item.pin
      return p.x >= renderMinX && p.x <= renderMaxX && p.y >= renderMinY && p.y <= renderMaxY
    })
  }, [layers.pins, layers.pinLabels, indexedPins, vbX, vbY, vbW, vbH, k])
  return {
    previewPaintColorRef,
    paintPreviewRafRef,
    cellPaintDrawArgsRef,
    visiblePins,
    pinMarkerScale,
    highlightedCellResolution,
  }
}
