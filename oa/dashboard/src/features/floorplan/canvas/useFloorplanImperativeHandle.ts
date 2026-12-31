import { useEffect, type MutableRefObject } from 'react'
import { normalizeOffsetMap, type ConnectivityPackSummary, type FlylineDirection, type FlylineMode, type NetRoutePackSummary } from '../floorplanApi'
import { type ModuleLayer } from '../moduleContours'
import { type CtsClockLongestPath } from './ctsLongestPath'
import { type NetRouteOverlayMode, type NetRouteRenderBuffer } from '../netRoutePack'
import { type PinColorMode } from '../pinGl'
import type { InstanceTerritoryMode } from '../stdUtilization'
import type { MatchedNetPin, MatchedNetPinsSummary } from '../pinPack'
import { type RoutingPackStore, type RoutingPackSummary } from '../routingPack'
import { DEFAULT_VT_TARGET_LVT_PCT, normalizeDensityMapMode, normalizeHeatmapCellScope, type DensityMapMode, type DriveFocusBucket, type HeatmapCellScope, type VtFilterMode, type VtFocusClass } from '../densityMap'
import { buildRulerObstacles, explodeRulerSegments, type RulerItem } from '../rulerGeometry'
import { parsePrimeTimeTimingReport, type PtTimingPath, type ResolvedPtTimingPath } from '../ptTiming'
import type { FloorplanStaController } from './useFloorplanPtTimingPaths'
import type { CellPackStore, ChunkBlockMeta } from '../cellPack'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import { DEFAULT_CANVAS_LAYERS, MAX_ZOOM, MAX_ZOOM_ABS, MIN_ZOOM, type CanvasCaptureFn, type CanvasHandle, type CanvasLayerKey, type CanvasViewState, type CellLabelMode } from './types'
import { cellHitToSelectedCell, highlightedEntryToFallbackCell, type PaintedCellItem, type SelectedCellItem } from './cellPaintOverlay'
import i18n from '@/lib/i18n'

export interface UseFloorplanImperativeHandleParams {
  canvasHandleRef: MutableRefObject<CanvasHandle | null> | undefined
  captureFnRef: import("react").RefObject<CanvasCaptureFn>
  copyCaptureToClipboardFnRef: import("react").RefObject<CanvasHandle['copyCaptureToClipboard']>
  currentViewStateRef: import("react").RefObject<CanvasViewState>
  stageSizeRef: import("react").RefObject<{ w: number; h: number; }>
  rulersRef: import("react").RefObject<RulerItem[]>
  stopArrowPan: () => void
  viewSyncTimerRef: import("react").RefObject<number | null>
  applyGenRef: import("react").RefObject<number>
  suppressViewSyncRef: import("react").RefObject<boolean>
  setLayers: import("react").Dispatch<import("react").SetStateAction<Record<CanvasLayerKey, boolean>>>
  canvasOpsRef: import("react").RefObject<{ ctsLongestPaths: readonly CtsClockLongestPath[]; fitLongestPaths: (targets: readonly CtsClockLongestPath[]) => void; netRoutePackSummary: NetRoutePackSummary | null | undefined; connectivityPackSummary: ConnectivityPackSummary | null | undefined; netRouteBuffer: NetRouteRenderBuffer | null; netRouteCanRunDiff: boolean; runNetRouteSearch: (overrideQuery?: string, overrideKind?: "prefix" | "exact", fit?: { fallbackBbox: [number, number, number, number] | null }) => void; matchedNetPinsSummary: MatchedNetPinsSummary | null; focusMatchedPin: (mp: MatchedNetPin) => void; clearCellSelection: (syncExternal?: boolean) => void; paintSelectedCells: (color: string, fillStyle?: 'outline' | 'fill') => void; unpaintSelectedCells: () => void; focusSelectedCells: () => void; focusCellsList: (items: Iterable<SelectedCellItem>) => void; selectPaintedColorGroup: (color: string, focus?: boolean) => void; clearPaintedColorGroup: (color: string) => void; clearAllPaintedCells: () => void; clearFlylines: () => void; rulerObstacles: ReturnType<typeof buildRulerObstacles>; undo: () => string; redo: () => string; canWrite: boolean; downloadClientExport: (format: "innovus" | "icc2" | "csv", overrideOnlyChanged?: boolean, overrideCleanSlate?: boolean) => void; onSelectCell?: (entry: ResolvedCellNameEntry | null) => void; onRequestRoutingPack?: () => void; routingPackSummary?: RoutingPackSummary | null; routingPackStore?: RoutingPackStore | null; cellPackStore: CellPackStore | null; scheduleCellPackRev: () => void; avgCellHeightUm: number; } | null>
  setDensityMap: import("react").Dispatch<import("react").SetStateAction<DensityMapMode>>
  setView: import("react").Dispatch<import("react").SetStateAction<{ zoom: number; panX: number; panY: number; }>>
  setCellLabelMode: import("react").Dispatch<import("react").SetStateAction<CellLabelMode>>
  setGroupPillOffsets: import("react").Dispatch<import("react").SetStateAction<Record<string, [number, number]>>>
  setGroupFlowArcOffsets: import("react").Dispatch<import("react").SetStateAction<Record<string, [number, number]>>>
  setHoveredName: import("react").Dispatch<import("react").SetStateAction<string>>
  setHoveredPinId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  setHoveredModule: import("react").Dispatch<import("react").SetStateAction<string>>
  releaseViewSyncSuppression: (gen: number) => void
  suppressCameraBroadcastRef: import("react").RefObject<boolean>
  centerX: number
  centerY: number
  canvasAuxRef: import("react").RefObject<{ heatmapCellScope: HeatmapCellScope; hasKindRatioData: boolean; vtFilterMode: VtFilterMode; vtSplitLlp: boolean; vtFocusClass: VtFocusClass; effectiveTargetLvtPct: number | null; targetLvtPct: number | null; driveFocusBucket: DriveFocusBucket; driveMinPct: number; driveRelativeScale: boolean; driveExcludeClock: boolean; driveShowHotspots: boolean; hasVtData: boolean; hasDriveData: boolean; routingLayerId: number; routingMinPct: number; modLegendOpen: boolean; ctsLegendOpen: boolean; ptPanelOpen: boolean; ptShowWaypoints: boolean; ptPathsCount: number; resolvedPtPaths: ResolvedPtTimingPath[]; visiblePtPaths: ResolvedPtTimingPath[]; staCtrl: FloorplanStaController; dw: number; dh: number; baseW: number; baseH: number; centerX: number; centerY: number; rulerSubMode: "measure" | "chop"; rulerAutoChop: boolean; rulerChannelsOnly: boolean; rulerSnapOn: boolean; rulerManhattan: boolean; utilProbeCount: number; utilInspectInstancePath: string | null; utilTerritoryMode: InstanceTerritoryMode; showPhysicalPins: boolean; pinColorMode: PinColorMode; netRouteEnabled: boolean; netRouteMode: NetRouteOverlayMode; netRouteShowVias: boolean; netRouteOpacity: number; netRouteShowDiffContext: boolean; netRouteLayerMask: number; netRouteSearchQuery: string; netRouteSearchKind: "prefix" | "exact"; flylineEnabled: boolean; flylineMode: FlylineMode; flylineDirection: FlylineDirection; flylineMaxFanout: number; flylineMaxDepth: number; flylineBundleByModule: boolean; flylineMinDistanceUm: number; flylinePinnedTargets: string[] | null; flylineShownLines: number; flylineFaninCount: number; flylineFanoutCount: number; cellSelectMode: boolean; snapEnabled: boolean; snapUm: number; moduleLayers: ModuleLayer[]; onToggleModuleLayer: (path: string) => void; setVtSplitLlp: (next: boolean) => void; setVtTargetDraftPct: (next: number | null) => void; resetAllFlowOffsets: () => void; handleApplyPtPaths: (incoming: PtTimingPath[], mode: "replace" | "append") => void; clearAllPtPaths: () => void; removePtPath: (id: string) => void; togglePtPathVisibility: (id: string) => void; focusPtCoord: (xUm: number, yUm: number) => void; undoRulers: () => void; onOnlyChangedTclChange: (val: boolean) => void; }>
  setHeatmapCellScope: import("react").Dispatch<import("react").SetStateAction<HeatmapCellScope>>
  setVtFocusClass: import("react").Dispatch<import("react").SetStateAction<VtFocusClass>>
  setVtFilterMode: import("react").Dispatch<import("react").SetStateAction<VtFilterMode>>
  setDriveFocusBucket: import("react").Dispatch<import("react").SetStateAction<DriveFocusBucket>>
  setDriveMinPct: import("react").Dispatch<import("react").SetStateAction<number>>
  setDriveRelativeScale: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setDriveExcludeClock: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setDriveShowHotspots: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setRoutingLayerId: import("react").Dispatch<import("react").SetStateAction<number>>
  setRoutingMinPct: import("react").Dispatch<import("react").SetStateAction<number>>
  setModLegendOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setCtsLegendOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setPtPanelOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setShowPhysicalPins: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setPinColorMode: import("react").Dispatch<import("react").SetStateAction<PinColorMode>>
  setNetRouteEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setNetRouteMode: import("react").Dispatch<import("react").SetStateAction<NetRouteOverlayMode>>
  setNetRouteDiffTick: import("react").Dispatch<import("react").SetStateAction<number>>
  setNetRouteShowVias: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setNetRouteOpacity: import("react").Dispatch<import("react").SetStateAction<number>>
  setNetRouteShowDiffContext: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setNetRouteForceViewport: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setNetRouteLayerMask: import("react").Dispatch<import("react").SetStateAction<number>>
  setNetRouteSearchQuery: import("react").Dispatch<import("react").SetStateAction<string>>
  setNetRouteSearchKind: import("react").Dispatch<import("react").SetStateAction<"prefix" | "exact">>
  setFlylineEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setFlylineMode: import("react").Dispatch<import("react").SetStateAction<FlylineMode>>
  setFlylineDirection: import("react").Dispatch<import("react").SetStateAction<FlylineDirection>>
  setFlylineMaxFanout: import("react").Dispatch<import("react").SetStateAction<number>>
  setFlylineMaxDepth: import("react").Dispatch<import("react").SetStateAction<number>>
  setFlylineBundleByModule: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setFlylineMinDistanceUm: import("react").Dispatch<import("react").SetStateAction<number>>
  setFlylinePinnedTargets: import("react").Dispatch<import("react").SetStateAction<string[] | null>>
  setCellSelectMode: import("react").Dispatch<import("react").SetStateAction<boolean>>
  selectedCellsRef: import("react").RefObject<Map<string, SelectedCellItem>>
  /** Shortest distance (µm) of the exactly-two selected items (cells and/or macros), else `null`. */
  cellPairDistanceRef: import("react").RefObject<number | null>
  setSelectedCells: import("react").Dispatch<import("react").SetStateAction<Map<string, SelectedCellItem>>>
  setSelectionTruncated: import("react").Dispatch<import("react").SetStateAction<boolean>>
  marqueeSelectReqRef: import("react").RefObject<number>
  lastCanvasEmittedCellRef: import("react").RefObject<string | null>
  setSnapEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setSnapUm: import("react").Dispatch<import("react").SetStateAction<number>>
  histRef: import("react").RefObject<import("./editHistory").CanvasEditHistory>
  makeRulerId: () => string
  commitRulers: (updater: (prev: RulerItem[]) => RulerItem[]) => void
  setRulerState: import("react").Dispatch<import("react").SetStateAction<{ items: RulerItem[]; undo: RulerItem[][]; }>>
  setRulerDraft: import("react").Dispatch<import("react").SetStateAction<{ x1: number; y1: number; x2: number; y2: number; manhattan?: "hv" | "vh"; clickMode: boolean; } | null>>
  setRulerSubMode: import("react").Dispatch<import("react").SetStateAction<"measure" | "chop">>
  setRulerAutoChop: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setRulerChannelsOnly: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setRulerSnapOn: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setRulerManhattan: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setFrontLegend: import("react").Dispatch<import("react").SetStateAction<"mod" | "cts" | "pt">>
  setPtImportOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setPtShowWaypoints: import("react").Dispatch<import("react").SetStateAction<boolean>>
  fitPtPaths: (targets: ResolvedPtTimingPath[]) => void
  setSelectedPtPathId: import("react").Dispatch<import("react").SetStateAction<string>>
  setExpandedPtStagesId: import("react").Dispatch<import("react").SetStateAction<string>>
  paintedCellsRef: import("react").RefObject<Map<string, PaintedCellItem>>
}

export function useFloorplanImperativeHandle({
  canvasHandleRef,
  captureFnRef,
  copyCaptureToClipboardFnRef,
  currentViewStateRef,
  stageSizeRef,
  rulersRef,
  stopArrowPan,
  viewSyncTimerRef,
  applyGenRef,
  suppressViewSyncRef,
  setLayers,
  canvasOpsRef,
  setDensityMap,
  setView,
  setCellLabelMode,
  setGroupPillOffsets,
  setGroupFlowArcOffsets,
  setHoveredName,
  setHoveredPinId,
  setHoveredModule,
  releaseViewSyncSuppression,
  suppressCameraBroadcastRef,
  centerX,
  centerY,
  canvasAuxRef,
  setHeatmapCellScope,
  setVtFocusClass,
  setVtFilterMode,
  setDriveFocusBucket,
  setDriveMinPct,
  setDriveRelativeScale,
  setDriveExcludeClock,
  setDriveShowHotspots,
  setRoutingLayerId,
  setRoutingMinPct,
  setModLegendOpen,
  setCtsLegendOpen,
  setPtPanelOpen,
  setShowPhysicalPins,
  setPinColorMode,
  setNetRouteEnabled,
  setNetRouteMode,
  setNetRouteDiffTick,
  setNetRouteShowVias,
  setNetRouteOpacity,
  setNetRouteShowDiffContext,
  setNetRouteForceViewport,
  setNetRouteLayerMask,
  setNetRouteSearchQuery,
  setNetRouteSearchKind,
  setFlylineEnabled,
  setFlylineMode,
  setFlylineDirection,
  setFlylineMaxFanout,
  setFlylineMaxDepth,
  setFlylineBundleByModule,
  setFlylineMinDistanceUm,
  setFlylinePinnedTargets,
  setCellSelectMode,
  selectedCellsRef,
  cellPairDistanceRef,
  setSelectedCells,
  setSelectionTruncated,
  marqueeSelectReqRef,
  lastCanvasEmittedCellRef,
  setSnapEnabled,
  setSnapUm,
  histRef,
  makeRulerId,
  commitRulers,
  setRulerState,
  setRulerDraft,
  setRulerSubMode,
  setRulerAutoChop,
  setRulerChannelsOnly,
  setRulerSnapOn,
  setRulerManhattan,
  setFrontLegend,
  setPtImportOpen,
  setPtShowWaypoints,
  fitPtPaths,
  setSelectedPtPathId,
  setExpandedPtStagesId,
  paintedCellsRef,
}: UseFloorplanImperativeHandleParams) {
  useEffect(() => {
    if (!canvasHandleRef) return
    canvasHandleRef.current = {
      capture: opts => captureFnRef.current(opts),
      copyCaptureToClipboard: opts => copyCaptureToClipboardFnRef.current(opts),
      getViewState: () => ({
        ...currentViewStateRef.current,
        layers: { ...currentViewStateRef.current.layers },
        groupPillOffsets: normalizeOffsetMap(currentViewStateRef.current.groupPillOffsets),
        groupFlowArcOffsets: normalizeOffsetMap(currentViewStateRef.current.groupFlowArcOffsets),
      }),
      getStageSize: () => ({ w: stageSizeRef.current.w, h: stageSizeRef.current.h }),
      getRulers: () => rulersRef.current.map(r => ({ ...r })),
      applyViewState: next => {
        stopArrowPan()
        if (viewSyncTimerRef.current !== null) {
          window.clearTimeout(viewSyncTimerRef.current)
          viewSyncTimerRef.current = null
        }
        const gen = ++applyGenRef.current
        suppressViewSyncRef.current = true
        const nextLayers = next.layers ? { ...DEFAULT_CANVAS_LAYERS, ...next.layers } : currentViewStateRef.current.layers
        const nextDensityMap: DensityMapMode = next.densityMap !== undefined
          ? normalizeDensityMapMode(next.densityMap)
          : (next.layers ? (next.layers.density ? 'cell_fc' : 'off') : normalizeDensityMapMode(currentViewStateRef.current.densityMap))
        const nextZoom = next.zoom ?? currentViewStateRef.current.zoom
        const nextPanX = next.panX ?? currentViewStateRef.current.panX
        const nextPanY = next.panY ?? currentViewStateRef.current.panY
        const nextCellLabelMode = next.cellLabelMode ?? currentViewStateRef.current.cellLabelMode
        const nextPillOffsets = next.groupPillOffsets !== undefined
          ? normalizeOffsetMap(next.groupPillOffsets)
          : normalizeOffsetMap(currentViewStateRef.current.groupPillOffsets)
        const nextArcOffsets = next.groupFlowArcOffsets !== undefined
          ? normalizeOffsetMap(next.groupFlowArcOffsets)
          : normalizeOffsetMap(currentViewStateRef.current.groupFlowArcOffsets)

        currentViewStateRef.current = {
          layers: { ...nextLayers },
          densityMap: nextDensityMap,
          zoom: nextZoom,
          panX: nextPanX,
          panY: nextPanY,
          cellOpacity: 1.0,
          cellBlurStrength: 1.0,
          cellLabelMode: nextCellLabelMode,
          groupPillOffsets: nextPillOffsets,
          groupFlowArcOffsets: nextArcOffsets,
        }

        if (next.layers) setLayers(nextLayers)
        if (next.densityMap !== undefined || next.layers) {
          if (nextDensityMap === 'routing_density') {
            const ops = canvasOpsRef.current
            if (ops && !ops.routingPackStore && ops.routingPackSummary) {
              ops.onRequestRoutingPack?.()
            }
          }
          setDensityMap(nextDensityMap)
        }
        if (next.zoom !== undefined || next.panX !== undefined || next.panY !== undefined) {
          setView(prev => ({
            zoom: next.zoom ?? prev.zoom,
            panX: next.panX ?? prev.panX,
            panY: next.panY ?? prev.panY,
          }))
        }
        if (next.cellLabelMode !== undefined) setCellLabelMode(next.cellLabelMode)
        if (next.groupPillOffsets !== undefined) setGroupPillOffsets(nextPillOffsets)
        if (next.groupFlowArcOffsets !== undefined) setGroupFlowArcOffsets(nextArcOffsets)
        setHoveredName('')
        setHoveredPinId(null)
        setHoveredModule('')
        releaseViewSyncSuppression(gen)
      },
      setCamera: next => {
        const cur = currentViewStateRef.current
        if (
          Math.abs(cur.zoom - next.zoom) < 1e-4 &&
          Math.abs(cur.panX - next.panX) < 1e-5 &&
          Math.abs(cur.panY - next.panY) < 1e-5
        ) {
          return
        }
        suppressCameraBroadcastRef.current = true
        currentViewStateRef.current = {
          ...cur,
          zoom: next.zoom,
          panX: next.panX,
          panY: next.panY,
        }
        setView({ zoom: next.zoom, panX: next.panX, panY: next.panY })
      },
      focusPoint: (xUm, yUm, minZoom = 1.6) => {
        const aux = canvasAuxRef.current
        const auxMaxZoom = Math.min(MAX_ZOOM_ABS, Math.max(MAX_ZOOM, Math.ceil(Math.max(aux.baseW, aux.baseH) / 0.01)))
        const clampedMin = Math.min(auxMaxZoom, Math.max(MIN_ZOOM, minZoom))
        stopArrowPan()
        setView(prev => ({
          zoom: Math.max(prev.zoom, clampedMin),
          panX: xUm - aux.centerX,
          panY: -yUm - aux.centerY,
        }))
      },
      focusBbox: (bbox, paddingRatio = 0.28) => {
        const aux = canvasAuxRef.current
        const [bx0, by0, bx1, by1] = bbox
        const minX = Math.min(bx0, bx1)
        const maxX = Math.max(bx0, bx1)
        const minY = Math.min(by0, by1)
        const maxY = Math.max(by0, by1)
        // Adaptive minimum span: keeps small macros/deep submodules crisp on 10,000x7,500um large dies
        const minSpanFloor = Math.min(24, Math.min(aux.dw, aux.dh) * 0.015)
        const spanX = Math.max(maxX - minX, minSpanFloor)
        const spanY = Math.max(maxY - minY, minSpanFloor)
        const pad = Math.max(0.05, Math.min(1, paddingRatio))
        const padX = Math.max(4, spanX * pad)
        const padY = Math.max(4, spanY * pad)
        const targetW = spanX + padX * 2
        const targetH = spanY + padY * 2
        const auxMaxZoom = Math.min(MAX_ZOOM_ABS, Math.max(MAX_ZOOM, Math.ceil(Math.max(aux.baseW, aux.baseH) / 0.01)))
        const nextZoom = Math.min(auxMaxZoom, Math.max(MIN_ZOOM, Math.min(aux.baseW / targetW, aux.baseH / targetH)))
        const midX = (minX + maxX) * 0.5
        const midY = (minY + maxY) * 0.5
        stopArrowPan()
        setView({
          zoom: Number(nextZoom.toFixed(4)),
          panX: midX - aux.centerX,
          panY: -midY - aux.centerY,
        })
      },
      fitToDie: () => {
        stopArrowPan()
        setView({ zoom: 1, panX: 0, panY: 0 })
      },
      setHeatmapOptions: opts => {
        const aux = canvasAuxRef.current
        if (opts.cellScope !== undefined) setHeatmapCellScope(normalizeHeatmapCellScope(opts.cellScope))
        if (opts.vtSplitLlp !== undefined) aux.setVtSplitLlp(opts.vtSplitLlp)
        if (opts.vtFocusClass !== undefined) setVtFocusClass(opts.vtFocusClass)
        if (opts.vtTargetPct !== undefined) {
          if (opts.vtTargetPct === null) {
            aux.setVtTargetDraftPct(null)
          } else {
            const clampedTarget = Math.max(0.1, Math.min(100, Math.round(opts.vtTargetPct * 10) / 10))
            aux.setVtTargetDraftPct(clampedTarget)
          }
        }
        if (opts.vtFilterMode !== undefined) {
          setVtFilterMode(opts.vtFilterMode)
        } else if (opts.vtMinLvtPct !== undefined) {
          const clamped = Math.max(0, Math.min(100, Math.round(opts.vtMinLvtPct)))
          if (clamped <= 0) {
            setVtFilterMode('all')
            aux.setVtTargetDraftPct(null)
          } else {
            aux.setVtTargetDraftPct(Math.max(0.1, clamped))
            setVtFilterMode('over')
          }
        }
        if (opts.driveFocusBucket !== undefined) setDriveFocusBucket(opts.driveFocusBucket)
        if (opts.driveMinPct !== undefined) setDriveMinPct(Math.max(0, Math.min(100, Math.round(opts.driveMinPct))))
        if (opts.driveRelativeScale !== undefined) setDriveRelativeScale(Boolean(opts.driveRelativeScale))
        if (opts.driveExcludeClock !== undefined) setDriveExcludeClock(Boolean(opts.driveExcludeClock))
        if (opts.driveShowHotspots !== undefined) setDriveShowHotspots(Boolean(opts.driveShowHotspots))
        if (opts.routingLayerId !== undefined) setRoutingLayerId(opts.routingLayerId)
        if (opts.routingMinPct !== undefined) setRoutingMinPct(Math.max(0, Math.min(150, Math.round(opts.routingMinPct))))
      },
      setFloatingPanels: opts => {
        if (opts.modLegendOpen !== undefined) setModLegendOpen(opts.modLegendOpen)
        if (opts.ctsLegendOpen !== undefined) setCtsLegendOpen(opts.ctsLegendOpen)
        if (opts.ptPanelOpen !== undefined) setPtPanelOpen(opts.ptPanelOpen)
      },
      setPhysicalPinsState: opts => {
        if (opts.enabled !== undefined) setShowPhysicalPins(opts.enabled)
        if (opts.colorMode !== undefined) setPinColorMode(opts.colorMode)
      },
      setNetRoutesState: opts => {
        const ops = canvasOpsRef.current
        if (!ops?.netRoutePackSummary) {
          return { ok: false, detail: i18n.t('이 버전에 Net Routes (DAFPNET1) 데이터가 없습니다.') }
        }
        if (opts.mode === 'diff' && !ops.netRouteCanRunDiff) {
          return { ok: false, detail: i18n.t('ECO Diff를 실행하려면 DAFPNET1이 있는 비교 버전을 먼저 선택해야 합니다.') }
        }
        if (opts.enabled !== undefined) setNetRouteEnabled(opts.enabled)
        if (opts.mode !== undefined) {
          setNetRouteMode(opts.mode)
          if (opts.mode === 'diff') setNetRouteDiffTick(t => t + 1)
        }
        if (opts.showVias !== undefined) setNetRouteShowVias(opts.showVias)
        if (opts.opacity !== undefined) setNetRouteOpacity(Math.max(0.1, Math.min(1, opts.opacity)))
        if (opts.showDiffContext !== undefined) setNetRouteShowDiffContext(opts.showDiffContext)
        if (opts.forceViewport !== undefined) setNetRouteForceViewport(opts.forceViewport)
        if (opts.layers !== undefined) {
          if (opts.layers === 'all') {
            setNetRouteLayerMask(0xffffff)
          } else if (opts.layers === 'none') {
            setNetRouteLayerMask(0)
          } else {
            const metalLayers = ops.netRouteBuffer?.meta.metal_layers?.length
              ? ops.netRouteBuffer.meta.metal_layers
              : (ops.netRoutePackSummary.metal_layers?.length ? ops.netRoutePackSummary.metal_layers : ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'])
            const upperWanted = new Set(opts.layers.map(l => l.trim().toUpperCase()))
            let mask = 0
            for (let i = 0; i < Math.min(24, metalLayers.length); i++) {
              if (upperWanted.has(metalLayers[i].toUpperCase())) mask |= 1 << i
            }
            setNetRouteLayerMask(mask)
          }
        }
        return { ok: true, detail: i18n.t('Net Routes 상태 업데이트') }
      },
      searchNetRoutes: (query, kind = 'prefix', enable = true, fit) => {
        const ops = canvasOpsRef.current
        if (!ops?.netRoutePackSummary) {
          return { ok: false, detail: i18n.t('이 버전에 Net Routes (DAFPNET1) 데이터가 없습니다.') }
        }
        const trimmed = query.trim()
        if (!trimmed) return { ok: false, detail: i18n.t('검색할 넷 이름 또는 프리픽스가 비어 있습니다.') }
        if (enable) setNetRouteEnabled(true)
        setNetRouteMode('search')
        setNetRouteSearchQuery(trimmed)
        setNetRouteSearchKind(kind)
        ops.runNetRouteSearch(trimmed, kind, fit)
        return { ok: true, detail: i18n.t('Net Routes {{kind}} 검색: {{trimmed}}', { kind: kind === 'exact' ? i18n.t('정확') : i18n.t('프리픽스'), trimmed }) }
      },
      setFlylineState: opts => {
        const ops = canvasOpsRef.current
        if (!ops?.connectivityPackSummary && opts.enabled !== false && !opts.clear) {
          return { ok: false, detail: i18n.t('이 버전에 통합 Netlist (DAFPNETL) 데이터가 없습니다.') }
        }
        if (opts.clear) ops?.clearFlylines()
        if (opts.enabled !== undefined) setFlylineEnabled(opts.enabled)
        if (opts.mode !== undefined) setFlylineMode(opts.mode)
        if (opts.direction !== undefined) setFlylineDirection(opts.direction)
        if (opts.maxFanout !== undefined) setFlylineMaxFanout(Math.max(1, Math.min(8192, Math.round(opts.maxFanout))))
        if (opts.maxDepth !== undefined) setFlylineMaxDepth(Math.max(1, Math.min(32, Math.round(opts.maxDepth))))
        if (opts.bundleByModule !== undefined) setFlylineBundleByModule(opts.bundleByModule)
        if (opts.minDistanceUm !== undefined) setFlylineMinDistanceUm(Math.max(0, opts.minDistanceUm))
        if (opts.targets !== undefined) {
          setFlylinePinnedTargets(opts.targets && opts.targets.length > 0 ? opts.targets.slice(0, 200) : null)
          if (opts.targets && opts.targets.length > 0 && opts.enabled === undefined) setFlylineEnabled(true)
        }
        return { ok: true, detail: opts.enabled === false ? i18n.t('Data Flyline 끄기') : i18n.t('Data Flyline 상태 업데이트') }
      },
      getMatchedNetPins: () => {
        const ops = canvasOpsRef.current
        return ops?.matchedNetPinsSummary?.items ?? []
      },
      focusMatchedNetPin: opts => {
        const ops = canvasOpsRef.current
        const items = ops?.matchedNetPinsSummary?.items ?? []
        if (!items.length) {
          return { ok: false, detail: i18n.t('현재 활성 배선과 매칭된 물리 핀이 없습니다.') }
        }
        let target: MatchedNetPin | undefined
        if (opts.pinId) {
          target = items.find(p => p.id === opts.pinId)
        }
        if (!target && opts.pinName) {
          const q = opts.pinName.toLowerCase()
          target = items.find(p => `${p.instLabel}/${p.pinName}`.toLowerCase().includes(q) || p.pinName.toLowerCase() === q)
        }
        if (!target && opts.index !== undefined) {
          const idx = Math.max(0, Math.min(items.length - 1, Math.trunc(opts.index)))
          target = items[idx]
        }
        if (!target) target = items[0]
        ops?.focusMatchedPin(target)
        return { ok: true, detail: i18n.t('매칭 핀 포커스: {{instLabel}}/{{pinName}} ({{layer}})', { instLabel: target.instLabel, pinName: target.pinName, layer: target.layer }) }
      },
      controlCellsSelection: cmd => {
        const ops = canvasOpsRef.current
        if (cmd.selectMode !== undefined) setCellSelectMode(cmd.selectMode)
        if (cmd.mode === 'clear') {
          ops?.clearCellSelection(true)
          return { ok: true, count: 0, detail: i18n.t('셀 선택 해제') }
        }
        const entries = cmd.entries ?? []
        if (!entries.length) {
          return { ok: true, count: selectedCellsRef.current.size, detail: cmd.selectMode !== undefined ? i18n.t('셀 선택 모드 {{selectMode}}', { selectMode: cmd.selectMode ? 'ON' : 'OFF' }) : i18n.t('변경된 셀 없음') }
        }
        marqueeSelectReqRef.current++
        const next = cmd.mode === 'add' ? new Map(selectedCellsRef.current) : new Map<string, SelectedCellItem>()
        const avgH = ops?.avgCellHeightUm ?? 1.2
        const cpStore = ops?.cellPackStore ?? null
        const missingByKey = new Map<string, ChunkBlockMeta>()
        for (const entry of entries) {
          let item: SelectedCellItem | null = null
          if (cpStore) {
            const res = cpStore.findCellByOrigin(entry.x, entry.y, {
              preferredPath: entry.parentPath,
              kind: entry.kind,
              anchor: entry.anchor,
            })
            for (const mc of res.missingChunks) missingByKey.set(mc.key, mc)
            if (res.hit && res.missingChunks.length === 0) {
              item = cellHitToSelectedCell(res.hit, entry)
            }
          }
          if (!item) {
            item = highlightedEntryToFallbackCell(entry, avgH)
          } else {
            next.delete(`name:${entry.fullPath}`)
          }
          next.set(item.key, item)
        }
        if (cpStore && missingByKey.size > 0 && ops?.scheduleCellPackRev) {
          cpStore.ensureVisibleChunks(Array.from(missingByKey.values()), ops.scheduleCellPackRev)
        }
        setSelectedCells(next)
        setSelectionTruncated(false)
        if (next.size === 1 && entries.length === 1 && ops?.onSelectCell) {
          lastCanvasEmittedCellRef.current = entries[0].fullPath
          ops.onSelectCell(entries[0])
        } else if (ops?.onSelectCell && next.size !== 1) {
          lastCanvasEmittedCellRef.current = '__clearing__'
          ops.onSelectCell(null)
        }
        if (cmd.focus !== false && next.size > 0) {
          ops?.focusCellsList(next.values())
        }
        return { ok: true, count: next.size, detail: i18n.t('셀 {{count}}개 선택', { count: next.size }) }
      },
      controlCellsPaint: cmd => {
        const ops = canvasOpsRef.current
        if (!ops) return { ok: false, detail: i18n.t('캔버스가 준비되지 않았습니다.') }
        if (cmd.action === 'clear_all') {
          ops.clearAllPaintedCells()
          return { ok: true, detail: i18n.t('모든 셀 색칠 해제') }
        }
        if (cmd.action === 'focus_selected') {
          if (selectedCellsRef.current.size === 0) return { ok: false, detail: i18n.t('선택된 셀이 없습니다.') }
          ops.focusSelectedCells()
          return { ok: true, detail: i18n.t('선택 셀 {{count}}개 포커스', { count: selectedCellsRef.current.size }) }
        }
        if (cmd.action === 'unpaint') {
          if (selectedCellsRef.current.size === 0) return { ok: false, detail: i18n.t('선택된 셀이 없습니다.') }
          ops.unpaintSelectedCells()
          return { ok: true, detail: i18n.t('선택 셀 {{count}}개 색칠 해제', { count: selectedCellsRef.current.size }) }
        }
        const color = (cmd.color || '#ef4444').trim()
        if (cmd.action === 'paint') {
          if (selectedCellsRef.current.size === 0) return { ok: false, detail: i18n.t('색칠할 선택 셀이 없습니다. 먼저 cells.select로 셀을 선택하거나 color.apply에 패턴/조건을 지정하세요.') }
          ops.paintSelectedCells(color, cmd.fillStyle)
          if (cmd.focus) ops.focusSelectedCells()
          return { ok: true, detail: i18n.t('선택 셀 {{count}}개 색칠 ({{color}}{{fillStyle}})', { count: selectedCellsRef.current.size, color, fillStyle: cmd.fillStyle === 'outline' ? ` ${i18n.t('· 윤곽선')}` : '' }) }
        }
        if (cmd.action === 'select_color') {
          ops.selectPaintedColorGroup(color, Boolean(cmd.focus))
          return { ok: true, detail: i18n.t('색칠 그룹 선택 ({{color}})', { color }) }
        }
        if (cmd.action === 'clear_color') {
          ops.clearPaintedColorGroup(color)
          return { ok: true, detail: i18n.t('색칠 그룹 해제 ({{color}})', { color }) }
        }
        return { ok: false, detail: i18n.t('알 수 없는 셀 색칠 동작입니다.') }
      },
      resetFlowOffsets: () => {
        canvasAuxRef.current.resetAllFlowOffsets()
      },
      fitCtsLongestPaths: () => {
        const ops = canvasOpsRef.current
        if (!ops?.ctsLongestPaths.length) {
          return { ok: false, detail: i18n.t('현재 표시 중인 CTS 최장 경로가 없습니다.') }
        }
        ops.fitLongestPaths(ops.ctsLongestPaths)
        return { ok: true, detail: i18n.t('CTS 최장 경로 {{count}}개 맞춤 확대', { count: ops.ctsLongestPaths.length }) }
      },
      setSandboxSnapOptions: opts => {
        if (opts.enabled !== undefined) setSnapEnabled(opts.enabled)
        if (opts.gridUm !== undefined) setSnapUm(opts.gridUm)
      },
      runSandboxHistory: direction => {
        const ops = canvasOpsRef.current
        if (!ops?.canWrite) return { ok: false, detail: i18n.t('쓰기 권한이 없어 도면 편집을 되돌릴 수 없습니다.') }
        if (direction === 'undo') {
          if (!histRef.current.undo.length) return { ok: false, detail: i18n.t('되돌릴 도면 편집이 없습니다.') }
          return { ok: true, detail: i18n.t('{{undo}} 실행 취소', { undo: ops.undo() }) }
        }
        if (!histRef.current.redo.length) return { ok: false, detail: i18n.t('다시 실행할 도면 편집이 없습니다.') }
        return { ok: true, detail: i18n.t('{{redo}} 다시 실행', { redo: ops.redo() }) }
      },
      exportSandboxTcl: (format, onlyChanged, cleanSlate) => {
        const ops = canvasOpsRef.current
        if (!ops) return { ok: false, detail: i18n.t('캔버스가 준비되지 않았습니다.') }
        if (onlyChanged !== undefined) canvasAuxRef.current.onOnlyChangedTclChange(onlyChanged)
        ops.downloadClientExport(format, onlyChanged, cleanSlate)
        return { ok: true, detail: i18n.t('Sandbox {{format}}{{cleanSlate}} 파일 내보내기 완료', { format: format.toUpperCase(), cleanSlate: cleanSlate ? ' (Clean-Slate)' : '' }) }
      },
      addRuler: (x1, y1, x2, y2, opts) => {
        const aux = canvasAuxRef.current
        const nextItem: RulerItem = {
          id: makeRulerId(),
          x1,
          y1,
          x2,
          y2,
          manhattan: opts?.manhattan ? 'hv' : undefined,
          autoChop: aux.rulerAutoChop,
          channelsOnly: aux.rulerChannelsOnly,
        }
        commitRulers(prev => [...prev, nextItem])
      },
      setRulers: items => {
        setRulerState({ items: items.map(r => ({ ...r })), undo: [] })
      },
      clearRulers: () => {
        commitRulers(() => [])
        setRulerDraft(null)
      },
      setRulerOptions: opts => {
        const aux = canvasAuxRef.current
        const ops = canvasOpsRef.current
        if (opts.subMode !== undefined) setRulerSubMode(opts.subMode)
        if (opts.autoChop !== undefined) setRulerAutoChop(opts.autoChop)
        if (opts.channelsOnly !== undefined) setRulerChannelsOnly(opts.channelsOnly)
        if (opts.snapOn !== undefined) setRulerSnapOn(opts.snapOn)
        if (opts.manhattan !== undefined) setRulerManhattan(opts.manhattan)
        if (opts.undo) {
          aux.undoRulers()
          return { ok: true, detail: i18n.t('자 실행 취소') }
        }
        if (opts.removeIndex !== undefined) {
          const cur = rulersRef.current
          if (opts.removeIndex < 0 || opts.removeIndex >= cur.length) {
            return { ok: false, detail: i18n.t('자 인덱스({{removeIndex}})가 범위를 벗어났습니다.', { removeIndex: opts.removeIndex }) }
          }
          commitRulers(prev => prev.filter((_, idx) => idx !== opts.removeIndex))
          return { ok: true, detail: i18n.t('자 #{{removeIndex}} 삭제', { removeIndex: opts.removeIndex + 1 }) }
        }
        if (opts.explode && ops) {
          commitRulers(prev => prev.flatMap(r => (r.autoChop || r.manhattan ? explodeRulerSegments(r, ops.rulerObstacles, makeRulerId) : [r])))
          return { ok: true, detail: i18n.t('자동 분할 자를 개별 자로 분해') }
        }
        return { ok: true, detail: i18n.t('자 옵션 업데이트') }
      },
      controlPtTiming: cmd => {
        const aux = canvasAuxRef.current
        if (cmd.action === 'open_panel') {
          setPtPanelOpen(true)
          setFrontLegend('pt')
          return { ok: true, detail: i18n.t('PT 타이밍 패널 열기') }
        }
        if (cmd.action === 'close_panel') {
          setPtPanelOpen(false)
          return { ok: true, detail: i18n.t('PT 타이밍 패널 닫기') }
        }
        if (cmd.action === 'open_import') {
          setPtImportOpen(true)
          return { ok: true, detail: i18n.t('PT 타이밍 임포트 창 열기') }
        }
        if (cmd.action === 'import_text') {
          const raw = (cmd.reportText || '').trim()
          if (!raw) return { ok: false, detail: i18n.t('파싱할 PrimeTime 리포트 텍스트가 비어 있습니다.') }
          const parsed = parsePrimeTimeTimingReport(raw, cmd.timeUnit ?? 'ps')
          if (!parsed.paths.length) return { ok: false, detail: i18n.t('유효한 PrimeTime 경로를 파싱하지 못했습니다.') }
          aux.handleApplyPtPaths(parsed.paths, cmd.importMode === 'append' ? 'append' : 'replace')
          return { ok: true, detail: i18n.t('PT 타이밍 경로 {{count}}개 임포트 ({{format}})', { count: parsed.paths.length, format: parsed.format }) }
        }
        if (cmd.action === 'clear_all') {
          aux.clearAllPtPaths()
          return { ok: true, detail: i18n.t('PT 타이밍 경로 전체 삭제') }
        }
        if (cmd.action === 'toggle_waypoints') {
          setPtShowWaypoints(prev => (cmd.showWaypoints !== undefined ? cmd.showWaypoints : !prev))
          return { ok: true, detail: i18n.t('PT 경유지 표시 전환') }
        }
        if (cmd.action === 'load_db') {
          if (!aux.staCtrl?.matched) {
            return { ok: false, detail: i18n.t('현재 블록/버전에 연결된 DB STA(DATIM2) 팩이 없습니다.') }
          }
          void aux.staCtrl.loadFromDb({
            scenario: cmd.scenario,
            mode: cmd.mode,
            checkType: cmd.checkType,
            cause: cmd.cause,
            topN: cmd.topN,
            openPanel: true,
          })
          return { ok: true, detail: i18n.t('DB STA({{scenario}}) 로드 요청 시작', { scenario: cmd.scenario || 'ALL_WORST' }) }
        }
        if (cmd.action === 'set_sta_filter') {
          if (!aux.staCtrl?.matched) {
            return { ok: false, detail: i18n.t('연결된 DB STA(DATIM2) 팩이 없습니다.') }
          }
          if (!aux.staCtrl.active) {
            void aux.staCtrl.loadFromDb({
              scenario: cmd.scenario,
              mode: cmd.mode,
              checkType: cmd.checkType,
              cause: cmd.cause,
              topN: cmd.topN,
              openPanel: true,
            })
            return { ok: true, detail: i18n.t('DB STA 로드 및 필터 적용') }
          }
          if (cmd.scenario !== undefined) aux.staCtrl.setScenario(cmd.scenario)
          if (cmd.mode !== undefined) aux.staCtrl.setModeFilter(cmd.mode)
          if (cmd.checkType !== undefined) aux.staCtrl.setCheckFilter(cmd.checkType)
          if (cmd.cause !== undefined) aux.staCtrl.setCauseFilter(cmd.cause)
          if (cmd.topN !== undefined) aux.staCtrl.setTopN(cmd.topN)
          return { ok: true, detail: i18n.t('DB STA 필터 업데이트') }
        }
        if (cmd.action === 'set_sta_overlay') {
          if (cmd.heatmap !== undefined) aux.staCtrl?.setHeatmapMetric(cmd.heatmap)
          if (cmd.showBundles !== undefined) aux.staCtrl?.setShowBundles(cmd.showBundles)
          if (cmd.showClockPaths !== undefined) aux.staCtrl?.setShowClockPaths(cmd.showClockPaths)
          if (cmd.showWaypoints !== undefined) setPtShowWaypoints(cmd.showWaypoints)
          if (aux.staCtrl?.matched && !aux.staCtrl.active && (cmd.heatmap && cmd.heatmap !== 'off' || cmd.showBundles || cmd.showClockPaths)) {
            void aux.staCtrl.loadFromDb({ openPanel: true })
          }
          return { ok: true, detail: i18n.t('STA 공간 오버레이 설정 업데이트') }
        }
        if (!aux.resolvedPtPaths.length) {
          return { ok: false, detail: i18n.t('임포트된 PT 타이밍 경로가 없습니다.') }
        }
        if (cmd.action === 'fit_all') {
          fitPtPaths(aux.visiblePtPaths.length ? aux.visiblePtPaths : aux.resolvedPtPaths)
          return { ok: true, detail: i18n.t('PT 경로 {{count}}개 맞춤 확대', { count: aux.visiblePtPaths.length || aux.resolvedPtPaths.length }) }
        }
        const target = cmd.pathId
          ? aux.resolvedPtPaths.find(rp => rp.path.id === cmd.pathId || String(rp.path.index + 1) === cmd.pathId)
          : aux.resolvedPtPaths[0]
        if (!target) {
          return { ok: false, detail: i18n.t('PT 경로 \'{{pathId}}\'를 찾지 못했습니다.', { pathId: cmd.pathId }) }
        }
        if (cmd.action === 'select') {
          setSelectedPtPathId(target.path.id)
          setPtPanelOpen(true)
          setFrontLegend('pt')
          fitPtPaths([target])
          return { ok: true, detail: i18n.t('PT 경로 #{{index}} 선택 및 확대', { index: target.path.index + 1 }) }
        }
        if (cmd.action === 'toggle_path') {
          aux.togglePtPathVisibility(target.path.id)
          return { ok: true, detail: i18n.t('PT 경로 #{{index}} 표시 전환', { index: target.path.index + 1 }) }
        }
        if (cmd.action === 'remove_path') {
          aux.removePtPath(target.path.id)
          return { ok: true, detail: i18n.t('PT 경로 #{{index}} 삭제', { index: target.path.index + 1 }) }
        }
        if (cmd.action === 'focus_stage') {
          const idx = Math.max(0, Math.trunc(cmd.stageIndex ?? 0))
          const stagePt = target.stages[idx]?.resolved
          if (stagePt && stagePt.x !== null && stagePt.y !== null) {
            setSelectedPtPathId(target.path.id)
            setExpandedPtStagesId(target.path.id)
            aux.focusPtCoord(stagePt.x, stagePt.y)
            return { ok: true, detail: i18n.t('PT 경로 #{{index}} 스테이지 #{{idx}} 포커스', { index: target.path.index + 1, idx: idx + 1 }) }
          }
          const wp = target.waypoints[idx]
          if (wp) {
            setSelectedPtPathId(target.path.id)
            aux.focusPtCoord(wp.x, wp.y)
            return { ok: true, detail: i18n.t('PT 경로 #{{index}} 경유지 #{{idx}} 포커스', { index: target.path.index + 1, idx: idx + 1 }) }
          }
          return { ok: false, detail: i18n.t('스테이지 #{{idx}}의 좌표를 찾지 못했습니다.', { idx: idx + 1 }) }
        }
        if (cmd.action === 'color_hierarchies') {
          const hiers = Array.from(new Set([target.start.hierPath, target.end.hierPath].filter((h): h is string => Boolean(h))))
          if (!hiers.length) return { ok: false, detail: i18n.t('매칭된 계층이 없습니다.') }
          for (const h of hiers) {
            if (!aux.moduleLayers.some(l => l.path === h)) aux.onToggleModuleLayer(h)
          }
          return { ok: true, detail: i18n.t('PT 경로 계층 {{count}}개 색칠', { count: hiers.length }) }
        }
        return { ok: false, detail: i18n.t('알 수 없는 PT 동작입니다.') }
      },
      getPtPaths: () => canvasAuxRef.current.resolvedPtPaths,
      getCanvasAuxState: () => {
        const aux = canvasAuxRef.current
        const ops = canvasOpsRef.current
        const effTarget = aux.effectiveTargetLvtPct ?? DEFAULT_VT_TARGET_LVT_PCT
        const vtMinLvtPct = aux.vtFilterMode === 'over'
          ? Math.round(effTarget)
          : aux.vtFilterMode === 'near'
            ? Math.round(effTarget * 0.8)
            : 0
        return {
          vtMinLvtPct,
          vtSplitLlp: aux.vtSplitLlp,
          vtFocusClass: aux.vtFocusClass,
          vtFilterMode: aux.vtFilterMode,
          targetLvtPct: aux.effectiveTargetLvtPct,
          heatmapCellScope: aux.heatmapCellScope,
          driveFocusBucket: aux.driveFocusBucket,
          driveMinPct: aux.driveMinPct,
          driveRelativeScale: aux.driveRelativeScale,
          driveExcludeClock: aux.driveExcludeClock,
          driveShowHotspots: aux.driveShowHotspots,
          hasVtData: aux.hasVtData,
          hasDriveData: aux.hasDriveData,
          hasKindRatioData: aux.hasKindRatioData,
          routingLayerId: aux.routingLayerId,
          routingMinPct: aux.routingMinPct,
          modLegendOpen: aux.modLegendOpen,
          ctsLegendOpen: aux.ctsLegendOpen,
          ptPanelOpen: aux.ptPanelOpen,
          ptShowWaypoints: aux.ptShowWaypoints,
          ptPathCount: aux.ptPathsCount,
          hasDbSta: Boolean(aux.staCtrl?.matched),
          staActive: Boolean(aux.staCtrl?.active),
          staScenarioCount: aux.staCtrl?.scenarioCount ?? 0,
          staScenario: aux.staCtrl?.scenario ?? '__ALL_WORST__',
          staCheckFilter: aux.staCtrl?.checkFilter ?? 'all',
          staCauseFilter: aux.staCtrl?.causeFilter ?? 'all',
          staHeatmapMetric: aux.staCtrl?.heatmapMetric ?? 'off',
          staShowBundles: Boolean(aux.staCtrl?.showBundles),
          staShowClockPaths: Boolean(aux.staCtrl?.showClockPaths),
          staSetupWnsPs: aux.staCtrl?.setupWnsPs ?? null,
          staHoldWnsPs: aux.staCtrl?.holdWnsPs ?? null,
          staSetupNvp: aux.staCtrl?.setupNvp ?? 0,
          staHoldNvp: aux.staCtrl?.holdNvp ?? 0,
          rulerCount: rulersRef.current.length,
          rulerSubMode: aux.rulerSubMode,
          rulerAutoChop: aux.rulerAutoChop,
          rulerChannelsOnly: aux.rulerChannelsOnly,
          rulerSnapOn: aux.rulerSnapOn,
          rulerManhattan: aux.rulerManhattan,
          utilProbeCount: aux.utilProbeCount,
          utilInspectInstancePath: aux.utilInspectInstancePath,
          utilTerritoryMode: aux.utilTerritoryMode,
          showPhysicalPins: aux.showPhysicalPins,
          pinColorMode: aux.pinColorMode,
          netRouteEnabled: aux.netRouteEnabled,
          netRouteMode: aux.netRouteMode,
          netRouteShowVias: aux.netRouteShowVias,
          netRouteOpacity: aux.netRouteOpacity,
          netRouteShowDiffContext: aux.netRouteShowDiffContext,
          netRouteLayerMask: aux.netRouteLayerMask,
          netRouteSearchQuery: aux.netRouteSearchQuery,
          netRouteSearchKind: aux.netRouteSearchKind,
          netRouteMatchedPinCount: ops?.matchedNetPinsSummary?.items.length ?? 0,
          flylineEnabled: aux.flylineEnabled,
          flylineMode: aux.flylineMode,
          flylineDirection: aux.flylineDirection,
          flylineMaxFanout: aux.flylineMaxFanout,
          flylineMaxDepth: aux.flylineMaxDepth,
          flylineBundleByModule: aux.flylineBundleByModule,
          flylineMinDistanceUm: aux.flylineMinDistanceUm,
          flylinePinnedTargets: aux.flylinePinnedTargets,
          flylineShownLines: aux.flylineShownLines,
          flylineFaninCount: aux.flylineFaninCount,
          flylineFanoutCount: aux.flylineFanoutCount,
          cellSelectMode: aux.cellSelectMode,
          selectedCellsCount: selectedCellsRef.current.size,
          selectedCellsPairDistanceUm: cellPairDistanceRef.current,
          paintedCellsCount: paintedCellsRef.current.size,
          snapEnabled: aux.snapEnabled,
          snapUm: aux.snapUm,
        }
      },
    }
    return () => { canvasHandleRef.current = null }
  }, [canvasHandleRef, centerX, centerY])

}
