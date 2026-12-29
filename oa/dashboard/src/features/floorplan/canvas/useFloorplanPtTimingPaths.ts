import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import type { CellPackStore } from '../cellPack'
import type { CellNamePackStore, ResolvedCellNameEntry } from '../cellNamePack'
import type { CtsPackStore } from '../ctsPack'
import type { EffectiveMacroBox, FloorplanScene } from '../floorplanApi'
import { extractPtLookupCandidates, resolvePtTimingPaths, type PtTimingPath, type ResolvedPtTimingPath } from '../ptTiming'
import { MAX_ZOOM } from './types'

export interface UseFloorplanPtTimingPathsParams {
  isOffscreenCapture: boolean
  scene: FloorplanScene
  effectiveMacros: EffectiveMacroBox[]
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  ctsPackStore: CtsPackStore | null
  dw: number
  dh: number
  baseW: number
  baseH: number
  centerX: number
  centerY: number
  setView: Dispatch<SetStateAction<{ zoom: number; panX: number; panY: number }>>
  setFrontLegend: Dispatch<SetStateAction<'mod' | 'cts' | 'pt'>>
}

export function useFloorplanPtTimingPaths({
  isOffscreenCapture,
  scene,
  effectiveMacros,
  cellPackStore,
  cellNamePackStore,
  ctsPackStore,
  dw,
  dh,
  baseW,
  baseH,
  centerX,
  centerY,
  setView,
  setFrontLegend,
}: UseFloorplanPtTimingPathsParams) {
  const [ptPaths, setPtPaths] = useState<PtTimingPath[]>([])
  const [hiddenPtPathIds, setHiddenPtPathIds] = useState<Set<string>>(() => new Set())
  const [selectedPtPathId, setSelectedPtPathId] = useState('')
  const [hoveredPtPathId, setHoveredPtPathId] = useState('')
  const [hoveredPtOnCanvas, setHoveredPtOnCanvas] = useState(false)
  const [ptShowWaypoints, setPtShowWaypoints] = useState(false)
  const [ptPanelOpen, setPtPanelOpen] = useState(false)
  const [ptImportOpen, setPtImportOpen] = useState(false)
  const [expandedPtStagesId, setExpandedPtStagesId] = useState('')
  const [ptExactCellHits, setPtExactCellHits] = useState<Map<string, ResolvedCellNameEntry> | null>(null)

  // Clear imported PrimeTime paths when switching to a different design block; keep them across
  // PnR steps of the same block so paths re-resolve automatically onto each step's placement.
  useEffect(() => {
    setPtPaths([])
    setHiddenPtPathIds(new Set())
    setSelectedPtPathId('')
    setHoveredPtPathId('')
    setExpandedPtStagesId('')
    setPtPanelOpen(false)
    setPtExactCellHits(null)
  }, [scene.design_name])

  // On-demand browser lookup for exact std-cell / FF / LAT coordinates of imported PrimeTime paths
  useEffect(() => {
    if (isOffscreenCapture || !cellNamePackStore || ptPaths.length === 0) {
      setPtExactCellHits(null)
      return
    }
    const ctrl = new AbortController()
    const candidates = extractPtLookupCandidates(ptPaths)
    void cellNamePackStore
      .lookupExactBatch(candidates, ctrl.signal)
      .then(hits => {
        if (!ctrl.signal.aborted) setPtExactCellHits(hits)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setPtExactCellHits(null)
      })
    return () => ctrl.abort()
  }, [isOffscreenCapture, cellNamePackStore, ptPaths])

  const resolvedPtPaths = useMemo(
    () => (
      isOffscreenCapture || ptPaths.length === 0
        ? []
        : resolvePtTimingPaths(ptPaths, scene, effectiveMacros, cellPackStore, ctsPackStore, ptExactCellHits)
    ),
    [isOffscreenCapture, ptPaths, scene, effectiveMacros, cellPackStore, ctsPackStore, ptExactCellHits],
  )
  const visiblePtPaths = useMemo(
    () => resolvedPtPaths.filter(rp => rp.resolved && !hiddenPtPathIds.has(rp.path.id)),
    [resolvedPtPaths, hiddenPtPathIds],
  )
  const ptResolvedCount = useMemo(
    () => resolvedPtPaths.filter(rp => rp.resolved).length,
    [resolvedPtPaths],
  )
  const ptViolatedCount = useMemo(
    () => resolvedPtPaths.filter(rp => rp.path.status === 'VIOLATED').length,
    [resolvedPtPaths],
  )

  function handleApplyPtPaths(incoming: PtTimingPath[], mode: 'replace' | 'append') {
    if (!incoming.length) return
    setPtPaths(prev => {
      if (mode === 'append' && prev.length > 0) {
        const merged = [...prev, ...incoming]
        return merged.map((p, idx) => ({ ...p, index: idx }))
      }
      return incoming.map((p, idx) => ({ ...p, index: idx }))
    })
    if (mode === 'replace') {
      setHiddenPtPathIds(new Set())
      setSelectedPtPathId('')
      setExpandedPtStagesId('')
    }
    setPtPanelOpen(true)
    setFrontLegend('pt')
  }

  function clearAllPtPaths() {
    setPtPaths([])
    setHiddenPtPathIds(new Set())
    setSelectedPtPathId('')
    setHoveredPtPathId('')
    setExpandedPtStagesId('')
    setPtPanelOpen(false)
  }

  function removePtPath(id: string) {
    setPtPaths(prev => prev.filter(p => p.id !== id).map((p, idx) => ({ ...p, index: idx })))
    setHiddenPtPathIds(prev => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    if (selectedPtPathId === id) setSelectedPtPathId('')
    if (hoveredPtPathId === id) setHoveredPtPathId('')
    if (expandedPtStagesId === id) setExpandedPtStagesId('')
  }

  function togglePtPathVisibility(id: string) {
    setHiddenPtPathIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function fitPtPaths(targets: ResolvedPtTimingPath[]) {
    const xs: number[] = []
    const ys: number[] = []
    for (const rp of targets) {
      if (!rp.resolved || rp.start.x === null || rp.start.y === null || rp.end.x === null || rp.end.y === null) continue
      if (ptShowWaypoints && rp.waypoints.length >= 2) {
        for (const wp of rp.waypoints) {
          xs.push(wp.x)
          ys.push(wp.y)
        }
      } else {
        xs.push(rp.start.x, rp.end.x)
        ys.push(rp.start.y, rp.end.y)
      }
    }
    if (!xs.length) return
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    const spanX = Math.max(maxX - minX, Math.min(dw, dh) * 0.08)
    const spanY = Math.max(maxY - minY, Math.min(dw, dh) * 0.08)
    const padX = Math.max(24, spanX * 0.3)
    const padY = Math.max(24, spanY * 0.3)
    const targetW = spanX + padX * 2
    const targetH = spanY + padY * 2
    const nextZoom = Math.min(Math.min(MAX_ZOOM, 12), Math.max(1, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (minX + maxX) * 0.5
    const midY = (minY + maxY) * 0.5
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }

  function focusPtCoord(xUm: number, yUm: number) {
    setView(prev => ({
      zoom: Math.max(prev.zoom, 2.2),
      panX: xUm - centerX,
      panY: -yUm - centerY,
    }))
  }

  return {
    ptPaths,
    hiddenPtPathIds,
    selectedPtPathId,
    setSelectedPtPathId,
    hoveredPtPathId,
    setHoveredPtPathId,
    hoveredPtOnCanvas,
    setHoveredPtOnCanvas,
    ptShowWaypoints,
    setPtShowWaypoints,
    ptPanelOpen,
    setPtPanelOpen,
    ptImportOpen,
    setPtImportOpen,
    expandedPtStagesId,
    setExpandedPtStagesId,
    resolvedPtPaths,
    visiblePtPaths,
    ptResolvedCount,
    ptViolatedCount,
    handleApplyPtPaths,
    clearAllPtPaths,
    removePtPath,
    togglePtPathVisibility,
    fitPtPaths,
    focusPtCoord,
  }
}
