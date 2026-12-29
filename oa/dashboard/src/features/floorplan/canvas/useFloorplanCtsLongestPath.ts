import { useEffect, useLayoutEffect, useMemo, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import type { CellPackStore } from '../cellPack'
import type { CellNamePackStore } from '../cellNamePack'
import { CtsOverlayRenderer } from '../ctsGl'
import { resolveLegacyCtsSinkNames, useCtsFallbackSinkNameVersion } from '../ctsLegacySinkNames'
import type { CtsPackStore, CtsViewState } from '../ctsPack'
import type { EffectiveMacroBox, FloorplanScene } from '../floorplanApi'
import { computeCtsMacroOutlineMap, computeCtsMacroSinkBindings } from './ctsCanvasHelpers'
import { computeClockLongestPaths, computeLongestPathSinkScale, resolveLongestPathSinkClockMap, type CtsClockLongestPath } from './ctsLongestPath'
import type { CtsLongestPathHoverInfo } from './CtsLongestPathOverlay'
import { MAX_ZOOM } from './types'

export interface UseFloorplanCtsLongestPathParams {
  isOffscreenCapture: boolean
  glHibernated: boolean
  glCanvasEpoch: number
  ctsGlCanvasRef: RefObject<HTMLCanvasElement | null>
  ctsRendererRef: MutableRefObject<CtsOverlayRenderer | null>
  ctsPackStore: CtsPackStore | null
  ctsView?: CtsViewState
  ctsHoveredNodeId: number | null
  ctsHoveredSinkIdx: number | null
  onCtsHoverSink?: (sinkIdx: number | null) => void
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  scene: FloorplanScene
  effectiveMacros: EffectiveMacroBox[]
  isDarkTheme: boolean
  stageSize: { w: number; h: number }
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  zoom: number
  dw: number
  dh: number
  baseW: number
  baseH: number
  centerX: number
  centerY: number
  setView: Dispatch<SetStateAction<{ zoom: number; panX: number; panY: number }>>
}

export function useFloorplanCtsLongestPath({
  isOffscreenCapture,
  glHibernated,
  glCanvasEpoch,
  ctsGlCanvasRef,
  ctsRendererRef,
  ctsPackStore,
  ctsView,
  ctsHoveredNodeId,
  ctsHoveredSinkIdx,
  onCtsHoverSink,
  cellPackStore,
  cellNamePackStore,
  scene,
  effectiveMacros,
  isDarkTheme,
  stageSize,
  vbX,
  vbY,
  vbW,
  vbH,
  zoom,
  dw,
  dh,
  baseW,
  baseH,
  centerX,
  centerY,
  setView,
}: UseFloorplanCtsLongestPathParams) {
  const ctsActive = Boolean(ctsPackStore && ctsView?.enabled)
  const ctsBoundByName = useMemo(
    () => (ctsPackStore ? new Map(ctsPackStore.index.bounds.map(b => [b.name, b])) : null),
    [ctsPackStore],
  )
  const preparedRegions = useMemo(
    () => scene.regions.map((reg, idx) => {
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      const pts: string[] = new Array(reg.points.length)
      for (let i = 0; i < reg.points.length; i++) {
        const [pxu, pyu] = reg.points[i]
        if (pxu < minX) minX = pxu
        if (pxu > maxX) maxX = pxu
        if (pyu < minY) minY = pyu
        if (pyu > maxY) maxY = pyu
        pts[i] = `${pxu},${-pyu}`
      }
      return { reg, idx, pointsStr: pts.join(' '), minX, maxX, minY, maxY }
    }),
    [scene.regions],
  )

  const ctsSubtreeNodeIds = useMemo(
    () => (ctsPackStore && ctsView?.selectedNodeId !== null && ctsView?.selectedNodeId !== undefined
      ? ctsPackStore.collectSubtreeNodeIds(ctsView.selectedNodeId)
      : null),
    [ctsPackStore, ctsView?.selectedNodeId],
  )

  const ctsMacroSinkBindings = useMemo(
    () => computeCtsMacroSinkBindings(ctsPackStore, effectiveMacros),
    [ctsPackStore, effectiveMacros],
  )

  const [focusedLongestClockId, setFocusedLongestClockId] = useState<number | null>(null)
  const [hoveredLongestInfo, setHoveredLongestInfo] = useState<CtsLongestPathHoverInfo | null>(null)
  const ctsFallbackNameVer = useCtsFallbackSinkNameVersion(ctsPackStore)

  const ctsLongestPaths = useMemo(
    () => computeClockLongestPaths(ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme),
    [ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme, ctsFallbackNameVer],
  )

  const ctsLongestPathSinkClockMap = useMemo(
    () => resolveLongestPathSinkClockMap(ctsPackStore, ctsView?.longestPathClockIds, focusedLongestClockId),
    [ctsPackStore, ctsView?.longestPathClockIds, focusedLongestClockId],
  )

  const ctsLongestPathSinkScale = useMemo(
    () => computeLongestPathSinkScale(ctsPackStore, ctsLongestPathSinkClockMap),
    [ctsPackStore, ctsLongestPathSinkClockMap],
  )

  const ctsLongestSinksActive = Boolean(
    ctsPackStore
    && ctsView
    && !ctsView.enabled
    && ctsView.showLongestPathSinks !== false
    && ctsLongestPathSinkClockMap.size > 0,
  )

  const ctsMacroOutlineMap = useMemo(
    () => computeCtsMacroOutlineMap({
      ctsPackStore,
      ctsView,
      ctsSubtreeNodeIds,
      ctsMacroSinkBindings,
      isDarkTheme,
      longestPathSinkClockMap: ctsLongestPathSinkClockMap,
      longestPathSinkScale: ctsLongestPathSinkScale,
      focusedLongestClockId,
    }),
    [ctsPackStore, ctsView, ctsSubtreeNodeIds, ctsMacroSinkBindings, isDarkTheme, ctsLongestPathSinkClockMap, ctsLongestPathSinkScale, focusedLongestClockId],
  )

  useEffect(() => {
    if (!ctsActive && !ctsLongestSinksActive && ctsHoveredSinkIdx !== null) {
      onCtsHoverSink?.(null)
    }
  }, [ctsActive, ctsLongestSinksActive, ctsHoveredSinkIdx, onCtsHoverSink])

  useEffect(() => {
    if (focusedLongestClockId !== null && !ctsLongestPaths.some(p => p.clockId === focusedLongestClockId)) {
      setFocusedLongestClockId(null)
    }
    if (hoveredLongestInfo && !ctsLongestPaths.some(p => p.clockId === hoveredLongestInfo.path.clockId)) {
      setHoveredLongestInfo(null)
    }
  }, [ctsLongestPaths, focusedLongestClockId, hoveredLongestInfo])

  function fitLongestPaths(targets: readonly CtsClockLongestPath[]) {
    if (!targets.length) return
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const lp of targets) {
      if (lp.bbox[0] < minX) minX = lp.bbox[0]
      if (lp.bbox[1] < minY) minY = lp.bbox[1]
      if (lp.bbox[2] > maxX) maxX = lp.bbox[2]
      if (lp.bbox[3] > maxY) maxY = lp.bbox[3]
    }
    if (!Number.isFinite(minX)) return
    const spanX = Math.max(maxX - minX, Math.min(dw, dh) * 0.12)
    const spanY = Math.max(maxY - minY, Math.min(dw, dh) * 0.12)
    const padX = Math.max(28, spanX * 0.25)
    const padY = Math.max(28, spanY * 0.25)
    const targetW = spanX + padX * 2
    const targetH = spanY + padY * 2
    const nextZoom = Math.min(Math.min(MAX_ZOOM, 10), Math.max(1, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (minX + maxX) * 0.5
    const midY = (minY + maxY) * 0.5
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }

  const selectedSinkPath = useMemo(() => {
    if (!ctsPackStore || (!ctsView?.enabled && !ctsLongestSinksActive) || ctsView?.selectedSinkIdx === null || ctsView?.selectedSinkIdx === undefined) return []
    return ctsPackStore.getSinkPathToRoot(ctsView.selectedSinkIdx)
  }, [ctsPackStore, ctsView?.enabled, ctsLongestSinksActive, ctsView?.selectedSinkIdx, ctsFallbackNameVer])

  const hoveredSinkRec = useMemo(() => {
    if (!ctsPackStore || (!ctsView?.enabled && !ctsLongestSinksActive) || ctsHoveredSinkIdx === null || ctsHoveredSinkIdx === undefined) return null
    return ctsPackStore.getSinkRecord(ctsHoveredSinkIdx)
  }, [ctsPackStore, ctsView?.enabled, ctsLongestSinksActive, ctsHoveredSinkIdx, ctsFallbackNameVer])

  useEffect(() => {
    if (isOffscreenCapture || !ctsPackStore || ctsPackStore.hasSinkNames || !cellNamePackStore) return
    if (!ctsView?.enabled && !ctsLongestSinksActive && ctsLongestPaths.length === 0) return
    const targetIdxs: number[] = []
    if (ctsHoveredSinkIdx !== null && ctsHoveredSinkIdx !== undefined) targetIdxs.push(ctsHoveredSinkIdx)
    if (ctsView?.selectedSinkIdx !== null && ctsView?.selectedSinkIdx !== undefined) targetIdxs.push(ctsView.selectedSinkIdx)
    for (const lp of ctsLongestPaths) {
      if (lp.sinkIdx !== null) targetIdxs.push(lp.sinkIdx)
    }
    if (!targetIdxs.length) return
    const ctrl = new AbortController()
    void resolveLegacyCtsSinkNames(ctsPackStore, cellNamePackStore, cellPackStore, targetIdxs, {
      maxBatch: 24,
      signal: ctrl.signal,
    })
    return () => ctrl.abort()
  }, [isOffscreenCapture, ctsPackStore, cellNamePackStore, cellPackStore, ctsView?.enabled, ctsView?.selectedSinkIdx, ctsLongestSinksActive, ctsHoveredSinkIdx, ctsLongestPaths])

  useLayoutEffect(() => {
    if (glHibernated) return
    if (!ctsPackStore || !ctsView || (!ctsView.enabled && !ctsLongestSinksActive)) {
      ctsRendererRef.current?.dispose()
      ctsRendererRef.current = null
      return
    }
    const canvas = ctsGlCanvasRef.current
    if (!canvas) {
      ctsRendererRef.current?.dispose()
      ctsRendererRef.current = null
      return
    }
    if (!ctsRendererRef.current) {
      ctsRendererRef.current = new CtsOverlayRenderer(canvas)
    }
    ctsRendererRef.current.render(ctsPackStore, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      zoom,
      view: ctsView,
      subtreeNodeIds: ctsSubtreeNodeIds,
      hoveredNodeId: ctsHoveredNodeId,
      hoveredSinkIdx: ctsHoveredSinkIdx,
      darkMode: isDarkTheme,
      longestPathSinkClockMap: ctsLongestPathSinkClockMap,
      longestPathSinkScale: ctsLongestPathSinkScale,
      focusedLongestClockId,
    })
  }, [ctsPackStore, ctsView, ctsLongestSinksActive, ctsLongestPathSinkClockMap, ctsLongestPathSinkScale, focusedLongestClockId, ctsSubtreeNodeIds, ctsHoveredNodeId, ctsHoveredSinkIdx, stageSize.w, stageSize.h, vbX, vbY, vbW, vbH, zoom, isDarkTheme, glHibernated, glCanvasEpoch, ctsGlCanvasRef, ctsRendererRef])

  return {
    ctsActive,
    ctsBoundByName,
    preparedRegions,
    ctsSubtreeNodeIds,
    focusedLongestClockId,
    setFocusedLongestClockId,
    hoveredLongestInfo,
    setHoveredLongestInfo,
    ctsLongestPaths,
    ctsLongestPathSinkClockMap,
    ctsLongestPathSinkScale,
    ctsLongestSinksActive,
    ctsMacroOutlineMap,
    fitLongestPaths,
    selectedSinkPath,
    hoveredSinkRec,
  }
}
