import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import { clamp } from '@/lib/math'
import { areCellsDistinguishable, type CellGpuHeatmapKind, type CellHeatmapGpuOverlay, type CellHighlightLayer, type CellPlacementRenderer } from '../cellGl'
import type { CellPackStore } from '../cellPack'
import type { CtsOverlayRenderer } from '../ctsGl'
import type { CtsPackStore, CtsViewState } from '../ctsPack'
import {
  buildVtLegendSpec,
  computeDensityDeltaMap,
  computeDensityMap,
  hasDriveHeatmapData,
  hasKindRatioHeatmapData,
  hasPowerHeatmapData,
  hasPpaDeltaHeatmapData,
  hasVtHeatmapData,
  heatmapCellScopeToMask,
  normalizeDensityMapMode,
  type DensityMapMode,
  type DriveFocusBucket,
  type DriveHotspotCluster,
  type DriveHoverDetail,
  type DriveModuleRanking,
  type HeatmapCellScope,
  type VtFilterMode,
  type VtFocusClass,
} from '../densityMap'
import type { FloorplanMetricsData, FloorplanPpaContext, FloorplanScene } from '../floorplanApi'
import type { NetRouteOverlayRenderer } from '../netRouteGl'
import type { PinOverlayRenderer } from '../pinGl'
import type { RenderedRoutingHeatmap, RoutingPackStore, RoutingPackSummary, RoutingViewportRenderResult } from '../routingPack'
import { useVtTargetEditor } from '../VtTargetEditor'
import type { CellPaintOverlayRenderer } from './cellPaintOverlay'
import { MIN_ZOOM, MAX_ZOOM, type BistVisualGroup, type CanvasCameraSnapshot, type CanvasViewState, type CellLegendItem, type DragState, type LayerKey } from './types'
import { useTranslation } from 'react-i18next'

const GPU_COMPOSITE_WORLD_SELECTOR =
  '.fp-svg, .fp-ubound-overlay-svg, .fp-util-overlay-svg, .fp-blockage-overlay, .fp-cts-longest-overlay, .fp-group-flow-overlay, .fp-cell-pill-layer, .fp-flyline-canvas, .fp-pmk-canvas, .fp-routing-canvas, .fp-schematic-trace-canvas'

export interface UseFloorplanGpuCameraAndHeatmapsParams {
  isOffscreenCapture: boolean
  captureViewState: CanvasViewState | null
  scene: FloorplanScene
  compareScene: FloorplanScene | null
  metrics: FloorplanMetricsData | null
  ppaContext: FloorplanPpaContext | null
  cellPackStore: CellPackStore | null
  compareCellPackStore: CellPackStore | null
  ctsPackStore: CtsPackStore | null
  ctsView?: CtsViewState
  ctsActive: boolean
  routingPackStore: RoutingPackStore | null
  routingPackSummary: RoutingPackSummary | null
  onRequestRoutingPack?: () => void
  densityDeltaOn: boolean
  onDensityDeltaChange?: (on: boolean) => void
  onDensityMapChange?: (mode: DensityMapMode) => void
  targetLvtPct: number | null
  canEditTargetLvt?: boolean
  canWrite: boolean
  onSaveTargetLvtPct?: (next: number | null) => Promise<void> | void
  vtTargetDraftProp?: number | null
  onVtTargetDraftChange?: (next: number | null) => void
  vtSplitLlpProp?: boolean
  onVtSplitLlpChange?: (split: boolean) => void
  cellCovRev: number
  scheduleCellCovRev: () => void
  routingCanvasRef: RefObject<HTMLCanvasElement | null>
  hoveredDriveBinRef: MutableRefObject<number>
  setHoveredDrive: Dispatch<SetStateAction<DriveHoverDetail | null>>
  stageRef: RefObject<HTMLDivElement | null>
  svgRef: RefObject<SVGSVGElement | null>
  zoomPctRef: RefObject<HTMLElement | null>
  cellRendererRef: MutableRefObject<CellPlacementRenderer | null>
  cellPaintRendererRef: MutableRefObject<CellPaintOverlayRenderer | null>
  pinRendererRef: MutableRefObject<PinOverlayRenderer | null>
  ctsRendererRef: MutableRefObject<CtsOverlayRenderer | null>
  netRouteRendererRef: MutableRefObject<NetRouteOverlayRenderer | null>
  view: { zoom: number; panX: number; panY: number }
  setView: Dispatch<SetStateAction<{ zoom: number; panX: number; panY: number }>>
  stageSize: { w: number; h: number }
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  k: number
  baseW: number
  baseH: number
  centerX: number
  centerY: number
  dw: number
  dh: number
  effectiveMaxZoom: number
  snapUm: number
  cellBlurStrength: number
  layers: Record<LayerKey, boolean>
  cellSelectMode: boolean
  cellHighlightLayers: CellHighlightLayer[]
  cellLegendItems: CellLegendItem[]
  bistVisualGroups: BistVisualGroup[]
  onFocusModule: (path: string) => void
  onCameraChange?: (camera: CanvasCameraSnapshot) => void
  cameraMovingUntilRef: MutableRefObject<number>
  clearHoveredCellFnRef: MutableRefObject<() => void>
  stopArrowPanFnRef: MutableRefObject<() => void>
  dragRef: MutableRefObject<DragState | null>
}

export function useFloorplanGpuCameraAndHeatmaps({
  isOffscreenCapture,
  captureViewState,
  scene,
  compareScene,
  metrics,
  ppaContext,
  cellPackStore,
  compareCellPackStore,
  ctsPackStore,
  ctsView,
  ctsActive,
  routingPackStore,
  routingPackSummary,
  onRequestRoutingPack,
  densityDeltaOn,
  onDensityDeltaChange,
  onDensityMapChange,
  targetLvtPct,
  canEditTargetLvt,
  canWrite,
  onSaveTargetLvtPct,
  vtTargetDraftProp,
  onVtTargetDraftChange,
  vtSplitLlpProp,
  onVtSplitLlpChange,
  cellCovRev,
  scheduleCellCovRev,
  routingCanvasRef,
  hoveredDriveBinRef,
  setHoveredDrive,
  stageRef,
  svgRef,
  zoomPctRef,
  cellRendererRef,
  cellPaintRendererRef,
  pinRendererRef,
  ctsRendererRef,
  netRouteRendererRef,
  view,
  setView,
  stageSize,
  vbX,
  vbY,
  vbW,
  vbH,
  k,
  baseW,
  baseH,
  centerX,
  centerY,
  dw,
  dh,
  effectiveMaxZoom,
  snapUm,
  cellBlurStrength,
  layers,
  cellSelectMode,
  cellHighlightLayers,
  cellLegendItems,
  bistVisualGroups,
  onFocusModule,
  onCameraChange,
  cameraMovingUntilRef,
  clearHoveredCellFnRef,
  stopArrowPanFnRef,
  dragRef,
}: UseFloorplanGpuCameraAndHeatmapsParams) {
  const { t } = useTranslation()
  const onCameraChangeRef = useRef(onCameraChange)
  onCameraChangeRef.current = onCameraChange

  const [routingLayerRev, setRoutingLayerRev] = useState(0)
  const lastRoutingHeatmapRef = useRef<{ store: RoutingPackStore; result: RenderedRoutingHeatmap } | null>(null)
  const [densityMapState, setDensityMap] = useState<DensityMapMode>('off')
  const [heatmapCellScope, setHeatmapCellScope] = useState<HeatmapCellScope>('all')
  const [vtFilterMode, setVtFilterMode] = useState<VtFilterMode>('all')
  const [vtSplitLlpLocal, setVtSplitLlpLocal] = useState<boolean>(false)
  const [vtFocusClass, setVtFocusClass] = useState<VtFocusClass>('all')
  const [vtCellsActive, setVtCellsActive] = useState<boolean>(false)
  const [gpuHeatmapKind, setGpuHeatmapKind] = useState<CellGpuHeatmapKind>('none')
  const [routingTileRev, setRoutingTileRev] = useState(0)
  const [routingRenderInfo, setRoutingRenderInfo] = useState<RoutingViewportRenderResult | null>(null)

  const vtSplitLlp = vtSplitLlpProp ?? vtSplitLlpLocal
  const setVtSplitLlp = (next: boolean) => {
    setVtSplitLlpLocal(next)
    onVtSplitLlpChange?.(next)
    if (!next) setVtFocusClass('all')
  }

  const {
    vtTargetDraftPct,
    setVtTargetDraftPct,
    effectiveTargetLvtPct: editorEffectiveTargetLvtPct,
    vtTargetSaving,
    vtTargetSavedFlash,
    setVtTargetSavedFlash,
    canPersistTargetLvt,
    vtTargetDirty,
    commitVtTarget,
  } = useVtTargetEditor({
    targetLvtPct,
    resetKey: scene.design_name,
    canEditTargetLvt,
    canWrite,
    onSaveTargetLvtPct,
    liveTargetLvtPct: vtTargetDraftProp,
    onLiveTargetLvtPctChange: onVtTargetDraftChange,
  })

  const [driveFocusBucket, setDriveFocusBucket] = useState<DriveFocusBucket>('all')
  const [driveMinPct, setDriveMinPct] = useState<number>(0)
  const [driveRelativeScale, setDriveRelativeScale] = useState<boolean>(true)
  const [driveExcludeClock, setDriveExcludeClock] = useState<boolean>(false)
  const [driveShowHotspots, setDriveShowHotspots] = useState<boolean>(true)
  const [routingLayerId, setRoutingLayerId] = useState<number>(0)
  const [routingMinPct, setRoutingMinPct] = useState<number>(0)

  useEffect(() => {
    setHeatmapCellScope('all')
    setVtFilterMode('all')
    setVtFocusClass('all')
    setDriveFocusBucket('all')
    setDriveMinPct(0)
    setDriveRelativeScale(true)
    setDriveExcludeClock(false)
    setDriveShowHotspots(true)
    hoveredDriveBinRef.current = -1
    setHoveredDrive(null)
  }, [scene, hoveredDriveBinRef, setHoveredDrive])

  useEffect(() => {
    if (!vtSplitLlp) setVtFocusClass('all')
  }, [vtSplitLlp])

  const effectiveTargetLvtPct = captureViewState
    ? (targetLvtPct ?? null)
    : editorEffectiveTargetLvtPct

  useEffect(() => {
    if (!routingPackStore) {
      setRoutingLayerId(0)
      setRoutingMinPct(0)
      return
    }
    setRoutingLayerId(routingPackStore.getDefaultLayerId())
    setRoutingMinPct(0)
  }, [routingPackStore])

  const densityMap: DensityMapMode = captureViewState ? normalizeDensityMapMode(captureViewState.densityMap) : densityMapState
  const hasKindRatioData = useMemo(() => hasKindRatioHeatmapData(scene, cellPackStore), [scene, cellPackStore])
  const hasVtData = useMemo(() => hasVtHeatmapData(scene, metrics, cellPackStore), [scene, metrics, cellPackStore])
  const hasDriveData = useMemo(() => hasDriveHeatmapData(scene, metrics, cellPackStore), [scene, metrics, cellPackStore])
  const hasPowerData = useMemo(() => hasPowerHeatmapData(metrics), [metrics])
  const hasPpaAreaDelta = useMemo(() => hasPpaDeltaHeatmapData(ppaContext, 'ppa_area_delta'), [ppaContext])
  const hasPpaPowerDelta = useMemo(() => hasPpaDeltaHeatmapData(ppaContext, 'ppa_power_delta'), [ppaContext])

  const selectDensityMap = (next: DensityMapMode) => {
    const mode = normalizeDensityMapMode(next)
    if (mode !== 'off' && densityDeltaOn) onDensityDeltaChange?.(false)
    if (mode === 'routing_density' && !routingPackStore && routingPackSummary) {
      onRequestRoutingPack?.()
    }
    setDensityMap(mode)
  }

  useEffect(() => {
    if (!captureViewState) onDensityMapChange?.(densityMap)
  }, [captureViewState, densityMap, onDensityMapChange])

  const allCellNodeIds = useMemo(
    () => (cellPackStore ? Array.from(cellPackStore.coverageMetaByNode.keys()) : []),
    [cellPackStore],
  )
  const compareAllCellNodeIds = useMemo(
    () => (compareCellPackStore ? Array.from(compareCellPackStore.coverageMetaByNode.keys()) : []),
    [compareCellPackStore],
  )
  const [compareCellPackRev, setCompareCellPackRev] = useState(0)

  useEffect(() => {
    if (!cellPackStore) return
    if (
      cellPackStore.hasKindRaster
      && (densityMap === 'cell_kind_ratio' || (densityMap === 'cell_fc' && heatmapCellScope !== 'all'))
    ) {
      cellPackStore.ensureKindRaster(scheduleCellCovRev)
    }
    if (
      cellPackStore.hasKindVtRaster
      && densityMap === 'vt_ratio'
      && (heatmapCellScope === 'comb' || heatmapCellScope === 'ff' || heatmapCellScope === 'seq')
    ) {
      cellPackStore.ensureKindVtRaster(scheduleCellCovRev)
    }
    if (
      cellPackStore.hasKindDriveRaster
      && densityMap === 'drive_strength'
      && (heatmapCellScope === 'comb' || heatmapCellScope === 'ff' || heatmapCellScope === 'seq')
    ) {
      cellPackStore.ensureKindDriveRaster(scheduleCellCovRev)
    }
    if (
      cellPackStore.hasVtRaster
      && (densityMap === 'vt_ratio' || densityMap === 'cell_fc' || densityMap === 'drive_strength' || densityDeltaOn)
    ) {
      cellPackStore.ensureVtRaster(scheduleCellCovRev)
    }
    if (
      cellPackStore.hasDriveRaster
      && (densityMap === 'drive_strength' || densityMap === 'cell_fc' || densityDeltaOn)
    ) {
      cellPackStore.ensureDriveRaster(scheduleCellCovRev)
    }
    if (!allCellNodeIds.length) return
    if (densityMap !== 'off' || densityDeltaOn) {
      cellPackStore.ensureCoverage(allCellNodeIds, scheduleCellCovRev)
    }
  }, [cellPackStore, allCellNodeIds, densityMap, heatmapCellScope, densityDeltaOn, scheduleCellCovRev])

  useEffect(() => {
    if (!compareCellPackStore) return
    if (compareCellPackStore.hasVtRaster && densityDeltaOn) {
      compareCellPackStore.ensureVtRaster(() => setCompareCellPackRev(v => v + 1))
    }
    if (compareCellPackStore.hasDriveRaster && (densityDeltaOn || (densityMap === 'drive_strength' && driveFocusBucket === 'delta'))) {
      compareCellPackStore.ensureDriveRaster(() => setCompareCellPackRev(v => v + 1))
    }
    if (!compareAllCellNodeIds.length || !densityDeltaOn) return
    compareCellPackStore.ensureCoverage(compareAllCellNodeIds, () => setCompareCellPackRev(v => v + 1))
  }, [compareCellPackStore, compareAllCellNodeIds, densityDeltaOn, densityMap, driveFocusBucket])

  const densityDeltaResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || !densityDeltaOn || !compareScene) return null
    void cellCovRev
    void compareCellPackRev
    return computeDensityDeltaMap(
      scene,
      cellPackStore,
      allCellNodeIds,
      compareScene,
      compareCellPackStore,
      compareAllCellNodeIds,
    )
  }, [ctsPackStore, ctsView?.enabled, densityDeltaOn, compareScene, scene, cellPackStore, allCellNodeIds, cellCovRev, compareCellPackStore, compareAllCellNodeIds, compareCellPackRev])

  const densityMapResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || densityMap === 'off' || densityMap === 'routing_density') return null
    void cellCovRev
    void compareCellPackRev
    return computeDensityMap(
      densityMap,
      scene,
      cellPackStore,
      allCellNodeIds,
      metrics,
      vtFilterMode,
      effectiveTargetLvtPct,
      vtSplitLlp,
      vtFocusClass,
      driveFocusBucket,
      driveMinPct,
      ppaContext,
      driveRelativeScale,
      driveExcludeClock,
      compareScene,
      compareCellPackStore,
      heatmapCellScope,
    )
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, scene, cellPackStore, allCellNodeIds, cellCovRev, metrics, vtFilterMode, effectiveTargetLvtPct, vtSplitLlp, vtFocusClass, driveFocusBucket, driveMinPct, ppaContext, driveRelativeScale, driveExcludeClock, compareScene, compareCellPackStore, compareCellPackRev, heatmapCellScope, t])

  useEffect(() => {
    hoveredDriveBinRef.current = -1
    setHoveredDrive(null)
  }, [densityMapResult, hoveredDriveBinRef, setHoveredDrive])

  const vtLegendSpec = useMemo(
    () => (
      densityMapResult?.vtBreakdown
        ? buildVtLegendSpec(
            densityMapResult.vtBreakdown.targetLvtPct,
            densityMapResult.vtBreakdown.splitLlp,
            densityMapResult.vtBreakdown.focusClass,
            densityMapResult.vtBreakdown.hiLvtPct,
          )
        : null
    ),
    [
      densityMapResult?.vtBreakdown?.targetLvtPct,
      densityMapResult?.vtBreakdown?.splitLlp,
      densityMapResult?.vtBreakdown?.focusClass,
      densityMapResult?.vtBreakdown?.hiLvtPct, t,
    ],
  )

  useEffect(() => {
    if (densityMap !== 'routing_density') return
    if (!routingPackStore) {
      if (routingPackSummary) onRequestRoutingPack?.()
      return
    }
    routingPackStore.ensureLayer(routingLayerId, () => {
      setRoutingLayerRev(v => v + 1)
    })
  }, [densityMap, routingPackStore, routingPackSummary, onRequestRoutingPack, routingLayerId])

  const routingHeatmapResult = useMemo(() => {
    void routingLayerRev
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || densityMap !== 'routing_density' || !routingPackStore) {
      lastRoutingHeatmapRef.current = null
      return null
    }
    const rendered = routingPackStore.renderLayerHeatmap(routingLayerId, routingMinPct)
    if (rendered) {
      lastRoutingHeatmapRef.current = { store: routingPackStore, result: rendered }
      return rendered
    }
    const prev = lastRoutingHeatmapRef.current
    return prev && prev.store === routingPackStore ? prev.result : null
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, routingPackStore, routingLayerId, routingMinPct, routingLayerRev])

  const cellHoverZoomReady = useMemo(() => {
    if (isOffscreenCapture || !cellPackStore) return false
    return areCellsDistinguishable(
      cellPackStore.avgCellHeightUm,
      k,
      view.zoom,
      Math.min(stageSize.w, stageSize.h),
      cellBlurStrength,
    )
  }, [isOffscreenCapture, cellPackStore, k, view.zoom, stageSize.w, stageSize.h, cellBlurStrength])

  const cellHoverLayers = useMemo(() => {
    const emptyBistMap = new Map<number, string>()
    if (!cellPackStore) {
      return {
        entries: [] as {
          nodeIds: Set<number>
          color: string | null
          label: string | null
          groupName: string | null
          bistGroup: string | null
          isHighlightedLayer: boolean
        }[],
        nodeIdSets: [] as Set<number>[],
        bistNodeToGroup: emptyBistMap,
      }
    }
    const legendByKey = new Map(cellLegendItems.map(it => [it.key, it]))
    const bistByKey = new Map(bistVisualGroups.map(bg => [bg.key, bg]))
    const bistNodeToGroup = new Map<number, string>()
    for (const bg of bistVisualGroups) {
      for (const nid of bg.ctrlNodeIds) bistNodeToGroup.set(nid, bg.bist.bist_group)
    }
    const hasFocused = (cellHighlightLayers.length > 1 && cellHighlightLayers.some(l => l.focused)) || cellHighlightLayers.some(l => l.dimmed)
    const orderedLayers = hasFocused
      ? [...cellHighlightLayers.filter(l => !l.focused), ...cellHighlightLayers.filter(l => l.focused)]
      : cellHighlightLayers
    const entries: {
      nodeIds: Set<number>
      color: string | null
      label: string | null
      groupName: string | null
      bistGroup: string | null
      isHighlightedLayer: boolean
    }[] = []
    for (let i = orderedLayers.length - 1; i >= 0; i--) {
      const layer = orderedLayers[i]
      if (!layer.nodeIds.length) continue
      const bg = bistByKey.get(layer.path)
      const leg = legendByKey.get(layer.path)
      entries.push({
        nodeIds: new Set(layer.nodeIds),
        color: layer.color,
        label: bg ? bg.bist.bist_group : (leg?.groupName || leg?.layer.path || layer.path),
        groupName: leg?.groupName || null,
        bistGroup: bg ? bg.bist.bist_group : null,
        isHighlightedLayer: true,
      })
    }
    if (
      !ctsActive
      && allCellNodeIds.length > 0
      && (layers.cellOutline || cellSelectMode || (densityMap === 'vt_ratio' && cellPackStore.hasCellAttrs))
    ) {
      entries.push({
        nodeIds: new Set(allCellNodeIds),
        color: null,
        label: null,
        groupName: null,
        bistGroup: null,
        isHighlightedLayer: false,
      })
    }
    return { entries, nodeIdSets: entries.map(item => item.nodeIds), bistNodeToGroup }
  }, [cellPackStore, cellHighlightLayers, cellLegendItems, bistVisualGroups, ctsActive, layers.cellOutline, cellSelectMode, densityMap, allCellNodeIds])

  const vtColorOverlay = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (
      isCts
      || densityDeltaResult
      || densityMap !== 'vt_ratio'
      || !cellPackStore?.hasCellAttrs
      || !cellPackStore?.hasVtRaster
      || !allCellNodeIds.length
    ) {
      return null
    }
    return {
      nodeIds: allCellNodeIds,
      splitLlp: vtSplitLlp,
      focusClass: vtFocusClass,
      filterMode: vtFilterMode,
      onVtCellsReady: (ready: boolean) => setVtCellsActive(prev => (prev === ready ? prev : ready)),
    }
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, cellPackStore, allCellNodeIds, vtSplitLlp, vtFocusClass, vtFilterMode])

  useEffect(() => {
    if (!vtColorOverlay) setVtCellsActive(false)
  }, [vtColorOverlay])

  const heatmapGpuOverlay = useMemo<CellHeatmapGpuOverlay | null>(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || !cellPackStore || !allCellNodeIds.length) return null
    const scopeOverride = heatmapCellScope !== 'all'
      ? { cellScope: heatmapCellScope, scopeMask: heatmapCellScopeToMask(heatmapCellScope) }
      : {}
    if (densityMap === 'cell_fc') {
      return {
        mode: 'cell_fc',
        nodeIds: allCellNodeIds,
        ...scopeOverride,
        onGpuHeatmapReady: (active, kind) => {
          setGpuHeatmapKind(prev => (prev === (active ? kind : 'none') ? prev : (active ? kind : 'none')))
        },
      }
    }
    if (densityMap === 'vt_ratio' && cellPackStore.hasCellAttrs) {
      const vt = densityMapResult?.vtBreakdown
      return {
        mode: 'vt_ratio',
        nodeIds: allCellNodeIds,
        ...scopeOverride,
        vtSplitLlp,
        vtFocusClass,
        vtFilterMode,
        vtTargetFrac: vt ? vt.targetLvtPct / 100 : 0.30,
        vtNearFrac: vt ? vt.nearLvtPct / 100 : 0.22,
        vtHiFrac: vt ? vt.hiLvtPct / 100 : 0.55,
        onGpuHeatmapReady: (active, kind) => {
          const nextKind: CellGpuHeatmapKind = active ? kind : 'none'
          setGpuHeatmapKind(prev => (prev === nextKind ? prev : nextKind))
          const isVtCells = active && kind === 'gpu_cells'
          setVtCellsActive(prev => (prev === isVtCells ? prev : isVtCells))
        },
      }
    }
    if (densityMap === 'drive_strength' && cellPackStore.hasCellAttrs) {
      const drv = densityMapResult?.driveBreakdown
      if ((drv?.focusBucket ?? driveFocusBucket) === 'delta') return null
      return {
        mode: 'drive_strength',
        nodeIds: allCellNodeIds,
        ...scopeOverride,
        driveFocusBucket: drv?.focusBucket ?? driveFocusBucket,
        driveMinPct,
        driveExcludeClock: drv?.excludeClock ?? driveExcludeClock,
        driveScaleLo: drv?.activeScaleLo,
        driveScaleHi: drv?.activeScaleHi,
        driveLvtCut: drv?.lvtCrossCutPct != null ? drv.lvtCrossCutPct / 100 : 0.30,
        driveDriveCut: drv?.driveCrossCutPct != null ? drv.driveCrossCutPct / 100 : 0.25,
        onGpuHeatmapReady: (active, kind) => {
          const nextKind: CellGpuHeatmapKind = active ? kind : 'none'
          setGpuHeatmapKind(prev => (prev === nextKind ? prev : nextKind))
        },
      }
    }
    return null
  }, [
    ctsPackStore,
    ctsView?.enabled,
    densityDeltaResult,
    densityMap,
    heatmapCellScope,
    cellPackStore,
    allCellNodeIds,
    vtSplitLlp,
    vtFocusClass,
    vtFilterMode,
    driveFocusBucket,
    driveMinPct,
    driveExcludeClock,
    densityMapResult?.vtBreakdown?.targetLvtPct,
    densityMapResult?.vtBreakdown?.nearLvtPct,
    densityMapResult?.vtBreakdown?.hiLvtPct,
    densityMapResult?.driveBreakdown?.focusBucket,
    densityMapResult?.driveBreakdown?.excludeClock,
    densityMapResult?.driveBreakdown?.activeScaleLo,
    densityMapResult?.driveBreakdown?.activeScaleHi,
    densityMapResult?.driveBreakdown?.lvtCrossCutPct,
    densityMapResult?.driveBreakdown?.driveCrossCutPct,
  ])

  useEffect(() => {
    if (!heatmapGpuOverlay) setGpuHeatmapKind('none')
  }, [heatmapGpuOverlay])

  // Viewport-resolution tiled Routing Density canvas renderer (`DAFPRTG1` v1 & v2 L0+L1 tiles)
  useLayoutEffect(() => {
    const activeRouting = Boolean(
      routingPackStore
      && routingHeatmapResult
      && densityMap === 'routing_density'
      && !ctsActive
      && !densityDeltaResult,
    )
    const canvas = routingCanvasRef.current
    if (!activeRouting || !routingPackStore || !canvas) {
      setRoutingRenderInfo(prev => (prev === null ? prev : null))
      return
    }
    void routingTileRev
    const info = routingPackStore.renderViewportToCanvas(canvas, {
      layerId: routingHeatmapResult!.layer.id,
      minPct: routingMinPct,
      vbX,
      vbY,
      vbW,
      vbH,
      cssW: stageSize.w,
      cssH: stageSize.h,
      diePolygon: scene.die_polygon,
      onTileReady: () => setRoutingTileRev(v => v + 1),
    })
    setRoutingRenderInfo(prev => (
      prev
      && prev.active === info.active
      && prev.mode === info.mode
      && prev.loadedTiles === info.loadedTiles
      && prev.totalVisibleTiles === info.totalVisibleTiles
        ? prev
        : info
    ))
  }, [
    routingPackStore,
    routingHeatmapResult,
    routingMinPct,
    routingTileRev,
    densityMap,
    ctsActive,
    densityDeltaResult,
    vbX,
    vbY,
    vbW,
    vbH,
    stageSize.w,
    stageSize.h,
    scene.die_polygon,
    routingCanvasRef,
  ])

  // ── Zero-React GPU-Direct wheel / compositor camera ──
  const committedCamRef = useRef({
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    w: stageSize.w,
    h: stageSize.h,
    baseW,
    baseH,
    centerX,
    centerY,
    dw,
    dh,
  })
  committedCamRef.current = {
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    w: stageSize.w,
    h: stageSize.h,
    baseW,
    baseH,
    centerX,
    centerY,
    dw,
    dh,
  }
  const liveCamRef = useRef<{ active: boolean; zoom: number; panX: number; panY: number }>({
    active: false,
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
  })
  const liveCamCommitTimerRef = useRef<number | null>(null)
  const gpuWorldElsRef = useRef<HTMLElement[] | null>(null)
  const wheelStageRectRef = useRef<DOMRect | null>(null)

  function flagCameraMoving(cooldownMs = 220) {
    cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + cooldownMs)
    clearHoveredCellFnRef.current()
  }

  function clearGpuCameraTransform() {
    wheelStageRectRef.current = null
    const stage = stageRef.current
    if (!stage) {
      gpuWorldElsRef.current = null
      return
    }
    if (stage.classList.contains('is-gpu-camera-active')) {
      stage.classList.remove('is-gpu-camera-active')
    }
    const els = gpuWorldElsRef.current ?? Array.from(stage.querySelectorAll<HTMLElement>(GPU_COMPOSITE_WORLD_SELECTOR))
    gpuWorldElsRef.current = null
    for (let i = 0; i < els.length; i++) {
      if (els[i].style.transform) els[i].style.transform = ''
      if (els[i].style.transformOrigin) els[i].style.transformOrigin = ''
    }
  }

  useLayoutEffect(() => {
    if (liveCamCommitTimerRef.current !== null) {
      window.clearTimeout(liveCamCommitTimerRef.current)
      liveCamCommitTimerRef.current = null
    }
    clearGpuCameraTransform()
    liveCamRef.current = { active: false, zoom: view.zoom, panX: view.panX, panY: view.panY }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stageRef is stable
  }, [view.zoom, view.panX, view.panY, stageSize.w, stageSize.h])

  useEffect(() => () => {
    if (liveCamCommitTimerRef.current !== null) {
      window.clearTimeout(liveCamCommitTimerRef.current)
      liveCamCommitTimerRef.current = null
    }
  }, [])

  function getEffectiveCamera() {
    const cm = committedCamRef.current
    const cam = liveCamRef.current.active ? liveCamRef.current : { zoom: cm.zoom, panX: cm.panX, panY: cm.panY }
    const effVbW = cm.baseW / cam.zoom
    const effVbH = cm.baseH / cam.zoom
    const effVbX = cm.centerX - effVbW / 2 + cam.panX
    const effVbY = cm.centerY - effVbH / 2 + cam.panY
    const effK = effVbW / Math.max(cm.w, 1)
    return { ...cam, vbX: effVbX, vbY: effVbY, vbW: effVbW, vbH: effVbH, k: effK }
  }

  function redrawAllGlWithCamera(
    liveVbX: number,
    liveVbY: number,
    liveVbW: number,
    liveVbH: number,
    liveK: number,
    liveZoom: number,
    deferChunkFetch: boolean,
  ) {
    cellRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, liveK, liveZoom, deferChunkFetch)
    cellPaintRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveK)
    pinRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, deferChunkFetch)
    ctsRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, liveZoom)
    netRouteRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, deferChunkFetch)
  }

  const pendingWheelZoomRef = useRef<{ factor: number; rx: number; ry: number } | null>(null)

  function commitLiveCameraNow() {
    if (liveCamCommitTimerRef.current !== null) {
      window.clearTimeout(liveCamCommitTimerRef.current)
      liveCamCommitTimerRef.current = null
    }
    if (!liveCamRef.current.active) return
    const { zoom, panX, panY } = liveCamRef.current
    liveCamRef.current.active = false
    const cm = committedCamRef.current
    if (cm.zoom === zoom && cm.panX === panX && cm.panY === panY) {
      clearGpuCameraTransform()
      redrawAllGlWithCamera(cm.vbX, cm.vbY, cm.vbW, cm.vbH, cm.k, cm.zoom, false)
      return
    }
    setView({ zoom, panX, panY })
  }

  function driveLiveCamera(
    next: { zoom: number; panX: number; panY: number },
    opts?: { scheduleSettle?: boolean },
  ) {
    const cm = committedCamRef.current
    const stage = stageRef.current
    if (!stage || cm.w <= 0 || cm.h <= 0 || isOffscreenCapture) {
      setView(next)
      return
    }
    flagCameraMoving(220)
    const liveVbW = cm.baseW / next.zoom
    const liveVbH = cm.baseH / next.zoom
    const liveVbX = cm.centerX - liveVbW / 2 + next.panX
    const liveVbY = cm.centerY - liveVbH / 2 + next.panY
    const liveK = liveVbW / Math.max(cm.w, 1)
    const scale = next.zoom / Math.max(1e-6, cm.zoom)
    const tx = ((cm.vbX - liveVbX) / Math.max(1e-6, liveVbW)) * cm.w
    const ty = ((cm.vbY - liveVbY) / Math.max(1e-6, liveVbH)) * cm.h

    onCameraChangeRef.current?.({ zoom: next.zoom, panX: next.panX, panY: next.panY, dieW: cm.dw, dieH: cm.dh })

    const maxBlankX = Math.max(Math.max(0, tx), Math.max(0, cm.w - (tx + scale * cm.w)))
    const maxBlankY = Math.max(Math.max(0, ty), Math.max(0, cm.h - (ty + scale * cm.h)))
    if (scale >= 2.4 || scale <= 0.42 || maxBlankX > cm.w * 0.45 || maxBlankY > cm.h * 0.45) {
      if (liveCamCommitTimerRef.current !== null) {
        window.clearTimeout(liveCamCommitTimerRef.current)
        liveCamCommitTimerRef.current = null
      }
      liveCamRef.current = { active: false, zoom: next.zoom, panX: next.panX, panY: next.panY }
      setView(next)
      return
    }

    liveCamRef.current = { active: true, zoom: next.zoom, panX: next.panX, panY: next.panY }
    redrawAllGlWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, liveK, next.zoom, true)

    if (!gpuWorldElsRef.current) {
      stage.classList.add('is-gpu-camera-active')
      const found = Array.from(stage.querySelectorAll<HTMLElement>(GPU_COMPOSITE_WORLD_SELECTOR))
      for (let i = 0; i < found.length; i++) {
        found[i].style.transformOrigin = '0 0'
      }
      gpuWorldElsRef.current = found
    }
    const transformStr = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(6)})`
    const els = gpuWorldElsRef.current
    for (let i = 0; i < els.length; i++) {
      els[i].style.transform = transformStr
    }

    if (zoomPctRef.current) {
      zoomPctRef.current.textContent = Math.round(next.zoom * 100).toLocaleString()
    }

    if (opts?.scheduleSettle !== false) {
      if (liveCamCommitTimerRef.current !== null) window.clearTimeout(liveCamCommitTimerRef.current)
      liveCamCommitTimerRef.current = window.setTimeout(() => {
        liveCamCommitTimerRef.current = null
        if (pendingWheelZoomRef.current || dragRef.current?.kind === 'macro') return
        commitLiveCameraNow()
      }, 160)
    }
  }

  function clientToUm(clientX: number, clientY: number): [number, number] {
    const host = stageRef.current ?? svgRef.current
    if (!host) return [0, 0]
    const rect = host.getBoundingClientRect()
    const rx = (clientX - rect.left) / Math.max(rect.width, 1)
    const ry = (clientY - rect.top) / Math.max(rect.height, 1)
    const eff = getEffectiveCamera()
    return [eff.vbX + rx * eff.vbW, -(eff.vbY + ry * eff.vbH)]
  }

  function snap(val: number) {
    return snapUm > 0 ? Math.round(val / snapUm) * snapUm : Number(val.toFixed(2))
  }

  function zoomAt(factor: number, rx = 0.5, ry = 0.5) {
    commitLiveCameraNow()
    flagCameraMoving(220)
    setView(prev => {
      const zoom = clamp(Number((prev.zoom * factor).toFixed(4)), MIN_ZOOM, effectiveMaxZoom)
      if (zoom === prev.zoom) return prev
      const w0 = baseW / prev.zoom
      const h0 = baseH / prev.zoom
      const ux = centerX - w0 / 2 + prev.panX + rx * w0
      const uy = centerY - h0 / 2 + prev.panY + ry * h0
      const w1 = baseW / zoom
      const h1 = baseH / zoom
      return { zoom, panX: ux - rx * w1 - centerX + w1 / 2, panY: uy - ry * h1 - centerY + h1 / 2 }
    })
  }

  function wheelZoomDirect(factor: number, rx: number, ry: number) {
    const cm = committedCamRef.current
    const cur = liveCamRef.current.active ? liveCamRef.current : { zoom: cm.zoom, panX: cm.panX, panY: cm.panY }
    const zoom = clamp(Number((cur.zoom * factor).toFixed(4)), MIN_ZOOM, effectiveMaxZoom)
    if (zoom === cur.zoom) return
    const w0 = cm.baseW / cur.zoom
    const h0 = cm.baseH / cur.zoom
    const ux = cm.centerX - w0 / 2 + cur.panX + rx * w0
    const uy = cm.centerY - h0 / 2 + cur.panY + ry * h0
    const w1 = cm.baseW / zoom
    const h1 = cm.baseH / zoom
    driveLiveCamera(
      { zoom, panX: ux - rx * w1 - cm.centerX + w1 / 2, panY: uy - ry * h1 - cm.centerY + h1 / 2 },
      { scheduleSettle: true },
    )
  }

  const wheelZoomRafRef = useRef<number | null>(null)
  const wheelZoomDirectRef = useRef(wheelZoomDirect)
  wheelZoomDirectRef.current = wheelZoomDirect
  useEffect(() => () => {
    if (wheelZoomRafRef.current !== null) {
      window.cancelAnimationFrame(wheelZoomRafRef.current)
      wheelZoomRafRef.current = null
    }
    pendingWheelZoomRef.current = null
  }, [])

  const wheelRef = useRef<(e: globalThis.WheelEvent) => void>(() => {})
  wheelRef.current = e => {
    e.preventDefault()
    const host = stageRef.current ?? svgRef.current
    if (!host) return
    let rect = wheelStageRectRef.current
    if (!rect || !liveCamRef.current.active) {
      rect = host.getBoundingClientRect()
      wheelStageRectRef.current = rect
    }
    const step = e.shiftKey ? 1.35 : 1.18
    const f = e.deltaY < 0 ? step : 1 / step
    const rx = (e.clientX - rect.left) / Math.max(rect.width, 1)
    const ry = (e.clientY - rect.top) / Math.max(rect.height, 1)
    const cur = pendingWheelZoomRef.current
    pendingWheelZoomRef.current = cur ? { factor: cur.factor * f, rx, ry } : { factor: f, rx, ry }
    if (wheelZoomRafRef.current === null) {
      wheelZoomRafRef.current = window.requestAnimationFrame(() => {
        wheelZoomRafRef.current = null
        const p = pendingWheelZoomRef.current
        pendingWheelZoomRef.current = null
        if (p) wheelZoomDirectRef.current(p.factor, p.rx, p.ry)
      })
    }
  }

  useEffect(() => {
    if (isOffscreenCapture) return
    const stage = stageRef.current
    if (!stage) return
    const handler = (e: globalThis.WheelEvent) => {
      if ((e.target as Element | null)?.closest('.fp-floating-legend, .fp-mod-legend, .fp-stage-subbar')) return
      wheelRef.current(e)
    }
    stage.addEventListener('wheel', handler, { passive: false })
    return () => stage.removeEventListener('wheel', handler)
  }, [isOffscreenCapture, stageRef])

  const focusDriveHotspot = (hs: DriveHotspotCluster) => {
    const [bx0, by0, bx1, by1] = hs.bboxUm
    const spanX = Math.max(bx1 - bx0, Math.min(dw, dh) * 0.10)
    const spanY = Math.max(by1 - by0, Math.min(dw, dh) * 0.10)
    const targetW = spanX * 2.2
    const targetH = spanY * 2.2
    const nextZoom = Math.min(MAX_ZOOM, Math.max(2.0, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (bx0 + bx1) * 0.5
    const midY = (by0 + by1) * 0.5
    stopArrowPanFnRef.current()
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
    if (hs.modulePath) {
      onFocusModule(hs.modulePath)
    }
  }

  const focusDriveModule = (mod: DriveModuleRanking) => {
    onFocusModule(mod.path)
    if (mod.bboxUm) {
      const [bx0, by0, bx1, by1] = mod.bboxUm
      const spanX = Math.max(bx1 - bx0, Math.min(dw, dh) * 0.10)
      const spanY = Math.max(by1 - by0, Math.min(dw, dh) * 0.10)
      const nextZoom = Math.min(MAX_ZOOM, Math.max(1.6, Math.min(baseW / (spanX * 1.9), baseH / (spanY * 1.9))))
      const midX = (bx0 + bx1) * 0.5
      const midY = (by0 + by1) * 0.5
      stopArrowPanFnRef.current()
      setView({
        zoom: Number(nextZoom.toFixed(4)),
        panX: midX - centerX,
        panY: -midY - centerY,
      })
    } else if (mod.cxUm !== null && mod.cyUm !== null) {
      stopArrowPanFnRef.current()
      setView(prev => ({
        zoom: Math.max(prev.zoom, 2.0),
        panX: mod.cxUm! - centerX,
        panY: -mod.cyUm! - centerY,
      }))
    }
  }

  return {
    densityMap,
    setDensityMap,
    selectDensityMap,
    heatmapCellScope,
    setHeatmapCellScope,
    vtFilterMode,
    setVtFilterMode,
    vtSplitLlp,
    setVtSplitLlp,
    vtFocusClass,
    setVtFocusClass,
    vtCellsActive,
    gpuHeatmapKind,
    routingRenderInfo,
    vtTargetDraftPct,
    setVtTargetDraftPct,
    effectiveTargetLvtPct,
    vtTargetSaving,
    vtTargetSavedFlash,
    setVtTargetSavedFlash,
    canPersistTargetLvt,
    vtTargetDirty,
    commitVtTarget,
    driveFocusBucket,
    setDriveFocusBucket,
    driveMinPct,
    setDriveMinPct,
    driveRelativeScale,
    setDriveRelativeScale,
    driveExcludeClock,
    setDriveExcludeClock,
    driveShowHotspots,
    setDriveShowHotspots,
    routingLayerId,
    setRoutingLayerId,
    routingMinPct,
    setRoutingMinPct,
    hasKindRatioData,
    hasVtData,
    hasDriveData,
    hasPowerData,
    hasPpaAreaDelta,
    hasPpaPowerDelta,
    allCellNodeIds,
    densityDeltaResult,
    densityMapResult,
    vtLegendSpec,
    routingHeatmapResult,
    cellHoverZoomReady,
    cellHoverLayers,
    vtColorOverlay,
    heatmapGpuOverlay,
    getEffectiveCamera,
    commitLiveCameraNow,
    driveLiveCamera,
    clientToUm,
    snap,
    zoomAt,
    focusDriveHotspot,
    focusDriveModule,
  }
}
