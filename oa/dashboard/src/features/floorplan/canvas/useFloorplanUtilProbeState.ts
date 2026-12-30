import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CellPackStore } from '../cellPack'
import type { EditableBlockage, EffectiveMacroBox, FloorplanScene } from '../floorplanApi'
import type { RulerItem } from '../rulerGeometry'
import {
  buildStdUtilContext,
  computeRegionStdUtilization,
  pickUtilProbeColor,
  type RegionStdUtilResult,
  type StdUtilRasterContext,
  type UtilProbeRegion,
  type UtilProbeShape,
} from '../stdUtilization'
import { ensureCcwRoi, isPlainRectRoi, isRectilinearRoiPolygon } from '../utilProbePolygon'
import { EMPTY_RULERS, type CanvasTool } from './types'
import { createUtilDraftStore } from './UtilProbeOverlay'
import { useRulerToolState } from './useRulerToolState'

export interface UseFloorplanUtilProbeStateParams {
  isOffscreenCapture: boolean
  initialRulers?: RulerItem[]
  tool: CanvasTool
  scene: FloorplanScene
  cellPackStore: CellPackStore | null
  effectiveMacros: EffectiveMacroBox[]
  activeBlockages: EditableBlockage[]
  cellCovRev: number
  scheduleCellCovRev: () => void
  controlledStdUtilContext?: StdUtilRasterContext | null
  controlledUtilProbes?: UtilProbeRegion[]
  controlledUtilProbeResults?: Map<string, RegionStdUtilResult>
  onUtilProbesChange?: (next: UtilProbeRegion[]) => void
  controlledSelectedUtilProbeId?: string | null
  onSelectUtilProbeProp?: (id: string | null) => void
}

export function useFloorplanUtilProbeState({
  isOffscreenCapture,
  initialRulers,
  tool,
  scene,
  cellPackStore,
  effectiveMacros,
  activeBlockages,
  cellCovRev,
  scheduleCellCovRev,
  controlledStdUtilContext,
  controlledUtilProbes,
  controlledUtilProbeResults,
  onUtilProbesChange,
  controlledSelectedUtilProbeId,
  onSelectUtilProbeProp,
}: UseFloorplanUtilProbeStateParams) {
  // EDA Ruler & Chop state (built atop shared useRulerToolState)
  const [rulerState, setRulerState] = useState<{ items: RulerItem[]; undo: RulerItem[][] }>({ items: [], undo: [] })
  const rulers = isOffscreenCapture ? (initialRulers ?? EMPTY_RULERS) : rulerState.items
  const rulersRef = useRef(rulers)
  rulersRef.current = rulers
  const rulerUndoCount = rulerState.undo.length
  const [rulerSubMode, setRulerSubMode] = useState<'measure' | 'chop'>('measure')
  const [rulerSnapOn, setRulerSnapOn] = useState(true)
  const [rulerManhattan, setRulerManhattan] = useState(false)
  const rulerLastPtrRef = useRef<{ clientX: number; clientY: number } | null>(null)
  const [chopHover, setChopHover] = useState<{ rulerId: string; x: number; y: number; t: number } | null>(null)
  const [chopBox, setChopBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)

  const {
    rulerAutoChop,
    setRulerAutoChop,
    rulerChannelsOnly,
    setRulerChannelsOnly,
    rulerDraft,
    setRulerDraft,
    rulerSnapPreview,
    setRulerSnapPreview,
    rulerGuideRef,
    makeRulerId,
    resetRulerDraft,
  } = useRulerToolState({ idPrefix: 'r-' })

  const commitRulers = useCallback((updater: (prev: RulerItem[]) => RulerItem[]) => {
    setRulerState(state => {
      const next = updater(state.items)
      if (next === state.items) return state
      return { items: next, undo: [...state.undo.slice(-29), state.items] }
    })
  }, [])

  const undoRulers = useCallback(() => {
    setRulerState(state => {
      if (!state.undo.length) return state
      return { items: state.undo[state.undo.length - 1], undo: state.undo.slice(0, -1) }
    })
  }, [])

  const resetRulerToolTransient = useCallback(() => {
    resetRulerDraft()
    setChopBox(null)
    setChopHover(null)
    rulerLastPtrRef.current = null
  }, [resetRulerDraft])

  // STD Utilization ROI Probe tool state (supports controlled page state or standalone local fallback)
  const [localUtilProbes, setLocalUtilProbes] = useState<UtilProbeRegion[]>([])
  const [localSelectedUtilProbeId, setLocalSelectedUtilProbeId] = useState<string | null>(null)
  const utilProbes = controlledUtilProbes ?? localUtilProbes
  const utilProbesRef = useRef(utilProbes)
  utilProbesRef.current = utilProbes
  const selectedUtilProbeId = controlledSelectedUtilProbeId !== undefined ? controlledSelectedUtilProbeId : localSelectedUtilProbeId
  const setSelectedUtilProbeId = useCallback((id: string | null) => {
    if (onSelectUtilProbeProp) onSelectUtilProbeProp(id)
    else setLocalSelectedUtilProbeId(id)
  }, [onSelectUtilProbeProp])

  const commitUtilProbes = useCallback((updater: (prev: UtilProbeRegion[]) => UtilProbeRegion[]) => {
    const next = updater(utilProbesRef.current)
    if (onUtilProbesChange) onUtilProbesChange(next)
    else setLocalUtilProbes(next)
  }, [onUtilProbesChange])

  const utilProbeSeqRef = useRef(1)
  const utilDraftStore = useMemo(() => createUtilDraftStore(), [])

  const handleAddUtilProbe = useCallback((shape: UtilProbeShape, points: [number, number][]) => {
    if (points.length < 3) return
    const normPts = isRectilinearRoiPolygon(points) ? ensureCcwRoi(points) : points
    const cur = utilProbesRef.current
    const idx = Math.max(cur.length + 1, utilProbeSeqRef.current++)
    const id = `uprobe-${Date.now()}-${idx}`
    const created: UtilProbeRegion = {
      id,
      label: `ROI #${idx}`,
      shape: isPlainRectRoi(normPts) ? 'rect' : shape,
      points: normPts,
      color: pickUtilProbeColor(cur),
      visible: true,
      source: 'user',
    }
    commitUtilProbes(prev => [...prev, created])
    setSelectedUtilProbeId(id)
  }, [commitUtilProbes, setSelectedUtilProbeId])

  const handleUpdateUtilProbePoints = useCallback((probeId: string, points: [number, number][]) => {
    const normPts = isRectilinearRoiPolygon(points) ? ensureCcwRoi(points) : points
    const nextShape: UtilProbeShape = isPlainRectRoi(normPts) ? 'rect' : 'polygon'
    commitUtilProbes(prev => prev.map(p => (p.id === probeId ? { ...p, shape: nextShape, points: normPts } : p)))
  }, [commitUtilProbes])

  const handleDeleteUtilProbe = useCallback((probeId: string) => {
    commitUtilProbes(prev => prev.filter(p => p.id !== probeId))
    if (selectedUtilProbeId === probeId) setSelectedUtilProbeId(null)
  }, [commitUtilProbes, selectedUtilProbeId, setSelectedUtilProbeId])

  const handleClearUtilProbes = useCallback(() => {
    commitUtilProbes(() => [])
    setSelectedUtilProbeId(null)
  }, [commitUtilProbes, setSelectedUtilProbeId])

  const localStdUtilContext = useMemo(() => {
    if (controlledStdUtilContext !== undefined) return null
    if (tool !== 'util' && utilProbes.length === 0) return null
    void cellCovRev
    return buildStdUtilContext({
      scene,
      cellPackStore,
      effectiveMacros,
      effectiveBlockages: activeBlockages,
    })
  }, [controlledStdUtilContext, tool, utilProbes.length, cellCovRev, scene, cellPackStore, effectiveMacros, activeBlockages])

  const effectiveStdUtilContext = controlledStdUtilContext !== undefined ? controlledStdUtilContext : localStdUtilContext

  useEffect(() => {
    if (controlledStdUtilContext !== undefined || !cellPackStore || !localStdUtilContext) return
    if (localStdUtilContext.missingCoverageNodeIds.length) {
      cellPackStore.ensureCoverage(localStdUtilContext.missingCoverageNodeIds, scheduleCellCovRev)
    }
    if (cellPackStore.hasKindRaster && !cellPackStore.isKindRasterReady) {
      cellPackStore.ensureKindRaster(scheduleCellCovRev)
    }
  }, [controlledStdUtilContext, cellPackStore, localStdUtilContext, scheduleCellCovRev])

  const localUtilProbeResults = useMemo(() => {
    if (controlledUtilProbeResults !== undefined) return null
    const map = new Map<string, RegionStdUtilResult>()
    if (!effectiveStdUtilContext || !utilProbes.length) return map
    for (const p of utilProbes) {
      map.set(p.id, computeRegionStdUtilization(effectiveStdUtilContext, [p.points], { cellPackStore, topN: 5 }))
    }
    return map
  }, [controlledUtilProbeResults, effectiveStdUtilContext, utilProbes, cellPackStore])

  const effectiveUtilProbeResults = controlledUtilProbeResults ?? localUtilProbeResults ?? new Map<string, RegionStdUtilResult>()

  return {
    rulerState,
    setRulerState,
    rulers,
    rulersRef,
    rulerUndoCount,
    rulerSubMode,
    setRulerSubMode,
    rulerAutoChop,
    setRulerAutoChop,
    rulerChannelsOnly,
    setRulerChannelsOnly,
    rulerSnapOn,
    setRulerSnapOn,
    rulerManhattan,
    setRulerManhattan,
    rulerDraft,
    setRulerDraft,
    rulerGuideRef,
    rulerLastPtrRef,
    rulerSnapPreview,
    setRulerSnapPreview,
    chopHover,
    setChopHover,
    chopBox,
    setChopBox,
    makeRulerId,
    commitRulers,
    undoRulers,
    resetRulerToolTransient,
    utilProbes,
    selectedUtilProbeId,
    setSelectedUtilProbeId,
    utilDraftStore,
    handleAddUtilProbe,
    handleUpdateUtilProbePoints,
    handleDeleteUtilProbe,
    handleClearUtilProbes,
    effectiveStdUtilContext,
    effectiveUtilProbeResults,
  }
}
