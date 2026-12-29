import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react'
import type { CanvasHandle, CanvasTool } from '../FloorplanCanvas'
import { MODULE_PALETTE, type ModuleLayer } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import type { CellKindFilter } from '../cellNamePack'
import {
  detectTopCmuTargets,
  evaluateSandboxState,
  type BlockageKind,
  type ConfluenceUserBoundSummary,
  type EditableBlockage,
  type FloorplanVersionDetail,
  type MacroOverride,
} from '../floorplanApi'
import {
  boundBbox,
  evaluateBoundContainment,
  formatBoundCommand,
  pickUserBoundColor,
  rectToPolygon,
  syncBoundCommandGeometry,
  type BoundContainmentSummary,
  type BoundSourceTool,
  type UserFloorplanBound,
} from '../boundCommands'
import { blockageBbox } from '../canvas/blockageModel'

export interface UseBoundsAndBlockagesControllerParams {
  detail: FloorplanVersionDetail | null
  overrides: Map<string, MacroOverride>
  selectedBlockName?: string
  cellPackStore: CellPackStore | null
  canvasHandleRef: RefObject<CanvasHandle | null>
  pendingCellPackDefaultRef: MutableRefObject<{ itemId: string; viewId: string; itemTitle: string } | null>
  setTool: Dispatch<SetStateAction<CanvasTool>>
  setModuleLayers: Dispatch<SetStateAction<ModuleLayer[]>>
  setSelectedModule: Dispatch<SetStateAction<string>>
  setCellKindFilter: Dispatch<SetStateAction<CellKindFilter>>
}

export function useBoundsAndBlockagesController({
  detail,
  overrides,
  selectedBlockName,
  cellPackStore,
  canvasHandleRef,
  pendingCellPackDefaultRef,
  setTool,
  setModuleLayers,
  setSelectedModule,
  setCellKindFilter,
}: UseBoundsAndBlockagesControllerParams) {
  const [userBounds, setUserBounds] = useState<UserFloorplanBound[]>([])
  const [selectedUserBoundId, setSelectedUserBoundId] = useState<string | null>(null)
  const [showUserBoundViolations, setShowUserBoundViolations] = useState(false)
  const [boundDrawMode, setBoundDrawMode] = useState(false)
  const [boundDrawFfOnly, setBoundDrawFfOnly] = useState(false)
  const [boundPreferredTool, setBoundPreferredTool] = useState<BoundSourceTool>('fusion_compiler')

  const [userBlockages, setUserBlockages] = useState<EditableBlockage[]>([])
  const [selectedBlockageId, setSelectedBlockageId] = useState<string | null>(null)
  const [blockageDrawKind, setBlockageDrawKind] = useState<BlockageKind | null>(null)

  const [boundCovRev, setBoundCovRev] = useState(0)
  const boundCovRevTimerRef = useRef<number | null>(null)
  const scheduleBoundCovRev = useCallback(() => {
    if (typeof window === 'undefined') {
      setBoundCovRev(n => n + 1)
      return
    }
    if (boundCovRevTimerRef.current !== null) return
    boundCovRevTimerRef.current = window.setTimeout(() => {
      boundCovRevTimerRef.current = null
      setBoundCovRev(n => n + 1)
    }, 220)
  }, [])

  useEffect(() => () => {
    if (boundCovRevTimerRef.current !== null) {
      window.clearTimeout(boundCovRevTimerRef.current)
      boundCovRevTimerRef.current = null
    }
  }, [])

  const boundEffectiveMacros = useMemo(
    () => (detail?.scene ? evaluateSandboxState(detail.scene, overrides).effectiveMacros : []),
    [detail?.scene, overrides],
  )

  const resetBoundsAndBlockagesForVersion = useCallback((d: FloorplanVersionDetail) => {
    setUserBounds(d.review.user_bounds || [])
    setSelectedUserBoundId(null)
    setBoundDrawMode(false)
    setUserBlockages(d.review.user_blockages || [])
    setSelectedBlockageId(null)
    setBlockageDrawKind(null)
    const detectedSceneTool = String(d.scene?.tool_name || d.fp_version?.tool_name || '').toLowerCase()
    if (detectedSceneTool.includes('innovus')) setBoundPreferredTool('innovus')
    else if (detectedSceneTool.includes('fc') || detectedSceneTool.includes('fusion') || detectedSceneTool.includes('icc')) {
      setBoundPreferredTool('fusion_compiler')
    }
  }, [])

  const boundAnalyses = useMemo(() => {
    const map = new Map<string, BoundContainmentSummary>()
    if (!detail?.scene || !userBounds.length) return map
    void boundCovRev
    for (const ub of userBounds) {
      map.set(
        ub.id,
        evaluateBoundContainment(ub, {
          scene: detail.scene,
          cellPackStore,
          effectiveMacros: boundEffectiveMacros,
        }),
      )
    }
    return map
  }, [detail?.scene, userBounds, cellPackStore, boundEffectiveMacros, boundCovRev])

  useEffect(() => {
    if (!cellPackStore || !boundAnalyses.size) return
    const missingCov = new Set<number>()
    const missingChunksByKey = new Map<string, BoundContainmentSummary['needsChunks'][number]>()
    for (const an of boundAnalyses.values()) {
      for (const nid of an.needsCoverageNodeIds) missingCov.add(nid)
      for (const ch of an.needsChunks) {
        if (!missingChunksByKey.has(ch.key)) missingChunksByKey.set(ch.key, ch)
      }
    }
    if (missingCov.size) {
      cellPackStore.ensureCoverage(Array.from(missingCov), scheduleBoundCovRev)
    }
    if (missingChunksByKey.size) {
      cellPackStore.ensureVisibleChunks(Array.from(missingChunksByKey.values()), scheduleBoundCovRev)
    }
  }, [cellPackStore, boundAnalyses, scheduleBoundCovRev])

  const userBoundsSummary = useMemo<ConfluenceUserBoundSummary[]>(
    () =>
      userBounds.map(ub => {
        const an = boundAnalyses.get(ub.id)
        return {
          id: ub.id,
          name: ub.name,
          ff_only: Boolean(ub.ff_only),
          inside_pct: an ? an.insidePct : null,
          total_cells: an ? an.totalCells : 0,
          outside_cells: an ? an.estimatedOutsideCells : 0,
          outside_macros: an ? an.outsideMacros : [],
        }
      }),
    [userBounds, boundAnalyses],
  )

  const handleEnsureBoundsLayerOn = useCallback(() => {
    const h = canvasHandleRef.current
    if (!h) return
    const cur = h.getViewState()
    if (!cur.layers.bounds) {
      h.applyViewState({ layers: { ...cur.layers, bounds: true } })
    }
  }, [canvasHandleRef])

  const handleEnsureHaloLayerOn = useCallback(() => {
    const h = canvasHandleRef.current
    if (!h) return
    const cur = h.getViewState()
    if (!cur.layers.halo) {
      h.applyViewState({ layers: { ...cur.layers, halo: true } })
    }
  }, [canvasHandleRef])

  const handleFocusBlockage = useCallback((blk: EditableBlockage) => {
    const h = canvasHandleRef.current
    if (!h) return
    const [bx0, by0, bx1, by1] = blockageBbox(blk.points)
    const cx = (bx0 + bx1) * 0.5
    const cy = (by0 + by1) * 0.5
    const curZoom = h.getViewState().zoom
    h.focusPoint(cx, cy, Math.max(1.15, curZoom))
  }, [canvasHandleRef])

  const handleFocusUserBound = useCallback((bound: UserFloorplanBound) => {
    const h = canvasHandleRef.current
    if (!h) return
    const [bx0, by0, bx1, by1] = boundBbox(bound)
    const cx = (bx0 + bx1) * 0.5
    const cy = (by0 + by1) * 0.5
    const curZoom = h.getViewState().zoom
    h.focusPoint(cx, cy, Math.max(1.15, curZoom))
  }, [canvasHandleRef])

  const handleBoundDrawModeChange = useCallback((active: boolean) => {
    setBoundDrawMode(active)
    if (active) {
      setTool('inspect')
      handleEnsureBoundsLayerOn()
    }
  }, [handleEnsureBoundsLayerOn, setTool])

  const handleFinishDrawBound = useCallback((bbox: [number, number, number, number]) => {
    setBoundDrawMode(false)
    const [bx0, by0, bx1, by1] = bbox
    const existingNames = new Set(userBounds.map(b => b.name))
    const cmuTargets = detail?.scene
      ? detectTopCmuTargets({
          treeRoots: cellPackStore?.treeRoots,
          hierSeparator: cellPackStore?.index.hier_separator,
          scene: detail.scene,
          blockName: selectedBlockName,
          designName: cellPackStore?.index.design_name || detail.scene.design_name,
        })
      : []
    const primaryCmu = cmuTargets[0]
    const baseRoot = primaryCmu
      ? (primaryCmu.groupName || primaryCmu.path).split('/')[0].replace(/[^A-Za-z0-9_]/g, '_')
      : 'CMU'
    let idx = 1
    const ffSuffix = boundDrawFfOnly ? '_FF' : ''
    let name = `BND_${baseRoot || 'CMU'}${ffSuffix}`
    while (existingNames.has(name)) {
      idx++
      name = `BND_${baseRoot || 'CMU'}${ffSuffix}_${idx}`
    }
    const memberPatterns = primaryCmu
      ? [primaryCmu.isMacro ? primaryCmu.path : `${primaryCmu.groupName || primaryCmu.path}/*`]
      : []
    const points = rectToPolygon(bx0, by0, bx1, by1)
    const color = pickUserBoundColor(userBounds.map(b => b.color || '').filter(Boolean), userBounds.length)
    const newBound: UserFloorplanBound = {
      id: `ubnd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      source_tool: boundPreferredTool,
      bound_type: 'fence',
      points,
      member_patterns: memberPatterns,
      ...(boundDrawFfOnly ? { ff_only: true } : {}),
      command: formatBoundCommand({
        name,
        source_tool: boundPreferredTool,
        bound_type: 'fence',
        points,
        member_patterns: memberPatterns,
        ff_only: boundDrawFfOnly,
      }),
      color,
      visible: true,
      note: '',
    }
    setUserBounds(prev => [...prev, newBound])
    setSelectedUserBoundId(newBound.id)
    handleEnsureBoundsLayerOn()
  }, [userBounds, detail?.scene, cellPackStore, selectedBlockName, boundPreferredTool, boundDrawFfOnly, handleEnsureBoundsLayerOn])

  const handleUpdateUserBoundGeometry = useCallback((
    id: string,
    nextPoints: [number, number][],
    nextExtraPolygons?: [number, number][][],
  ) => {
    setUserBounds(prev =>
      prev.map(b => {
        if (b.id !== id) return b
        const updated: UserFloorplanBound = {
          ...b,
          points: nextPoints,
          ...(nextExtraPolygons?.length ? { extra_polygons: nextExtraPolygons } : { extra_polygons: undefined }),
        }
        return {
          ...updated,
          command: syncBoundCommandGeometry(updated),
        }
      }),
    )
  }, [])

  const handleHighlightBoundTargets = useCallback((nodePaths: string[], _boundName: string, color?: string, ffOnly?: boolean) => {
    if (!nodePaths.length) return
    pendingCellPackDefaultRef.current = null
    setModuleLayers(prev => {
      const existing = new Set(prev.map(l => l.path))
      const added: ModuleLayer[] = []
      let ci = prev.length
      for (const p of nodePaths) {
        if (existing.has(p)) continue
        existing.add(p)
        added.push({
          path: p,
          color: color || MODULE_PALETTE[ci % MODULE_PALETTE.length],
        })
        ci++
      }
      return added.length ? [...prev, ...added] : prev
    })
    setSelectedModule(nodePaths[0])
    if (ffOnly && cellPackStore?.hasCellKinds) {
      setCellKindFilter('seq')
    } else if (!ffOnly) {
      setCellKindFilter(prev => (prev === 'seq' ? 'all' : prev))
    }
  }, [cellPackStore, pendingCellPackDefaultRef, setCellKindFilter, setModuleLayers, setSelectedModule])

  return {
    userBounds,
    setUserBounds,
    selectedUserBoundId,
    setSelectedUserBoundId,
    showUserBoundViolations,
    setShowUserBoundViolations,
    boundDrawMode,
    setBoundDrawMode,
    boundDrawFfOnly,
    setBoundDrawFfOnly,
    boundPreferredTool,
    setBoundPreferredTool,
    userBlockages,
    setUserBlockages,
    selectedBlockageId,
    setSelectedBlockageId,
    blockageDrawKind,
    setBlockageDrawKind,
    boundCovRev,
    scheduleBoundCovRev,
    boundEffectiveMacros,
    boundAnalyses,
    userBoundsSummary,
    handleEnsureBoundsLayerOn,
    handleEnsureHaloLayerOn,
    handleFocusBlockage,
    handleFocusUserBound,
    handleBoundDrawModeChange,
    handleFinishDrawBound,
    handleUpdateUserBoundGeometry,
    handleHighlightBoundTargets,
    resetBoundsAndBlockagesForVersion,
  }
}
