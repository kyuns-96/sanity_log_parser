import { useEffect, useMemo, useRef, type MouseEvent } from 'react'
import { orientedSize, type BlockageKind, type EditableBlockage, type EffectiveMacroBox, type FloorplanScene, type MacroOverride } from '../floorplanApi'
import { MAX_MULTI_SELECT_CELLS, type CellPackStore } from '../cellPack'
import type { PinPackStore } from '../pinPack'
import { type CtsPackStore, type CtsViewState } from '../ctsPack'
import { type RenderedRoutingHeatmap, type RoutingPackStore } from '../routingPack'
import { formatVtPct, isVtLvtFocus, sampleDensityAtUm, sampleDensityDeltaAtUm, sampleDriveDetailAtUm, sampleVtAtUm, VT_DETAIL_CLASS_MAP, type DriveHoverDetail } from '../densityMap'
import { buildRulerObstacles, chopRulersByBox, computeChopSegments, expandChannelRuler, findClosestRulerHit, getRulerLegs, resolveRulerEnd, snapRulerPoint, splitRulerAtParam, type ChopSegment, type RulerDragGuide, type RulerItem, type RulerObstacle, type RulerSnapResult } from '../rulerGeometry'
import { collectRulerCellObstacles, EMPTY_RULER_CELL_RESULT, MAX_RULER_CHUNK_FETCH, type RulerCellObstacleResult } from './rulerCellObstacles'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import { rectToPolygon, resizeRectFromHandle, translateBoundPoints } from '../boundCommands'
import type { UtilProbeShape } from '../stdUtilization'
import { moveRoiCornerVertex, moveRoiEdge } from '../utilProbePolygon'
import type { UtilDraftStore, UtilProbeTransformDraft } from './UtilProbeOverlay'
import { MIN_ZOOM, SNAP_PX, type ArrowKey, type Box, type CanvasLayerKey, type CanvasTool, type CanvasViewState, type CaptureStageRect, type DragState, type Guide, type HoveredCellInfo, type MacroOrigin, type SnapHit, type StageContextMenuTarget } from './types'
import { formatLength, macroBox, round2 } from './helpers'
import { type BlockageTransformDraft, type HaloResizeDraft } from './BlockageAndHaloOverlay'
import { createNewBlockage, findBlockageAtPoint, makeRectPoints, resizeBlockageBbox, translateBlockagePoints, upsertUserBlockage } from './blockageModel'
import { cellHitToSelectedCell, type PaintedCellItem, type SelectedCellItem } from './cellPaintOverlay'
import type { FlylineOverlayHandle, LiveMacroDragOffset } from './FlylineOverlay'

export interface UseFloorplanPointerDragParams {
  marqueeRef: import("react").RefObject<HTMLDivElement | null>
  svgRef: import("react").RefObject<SVGSVGElement | null>
  clientToUm: (clientX: number, clientY: number) => [number, number]
  baseW: number
  baseH: number
  effectiveMaxZoom: number
  centerX: number
  centerY: number
  stageRef: import("react").RefObject<HTMLDivElement | null>
  stopArrowPan: () => void
  markCameraMoving: (cooldownMs?: number) => void
  setView: import("react").Dispatch<import("react").SetStateAction<{ zoom: number; panX: number; panY: number; }>>
  driveLiveCamera?: (next: { zoom: number; panX: number; panY: number }, opts?: { scheduleSettle?: boolean }) => void
  flushLiveCamera?: () => void
  getEffectiveCamera?: () => { zoom: number; panX: number; panY: number; vbX: number; vbY: number; vbW: number; vbH: number; k: number }
  emitViewStateNow: (state: CanvasViewState) => void
  currentViewStateRef: import("react").RefObject<CanvasViewState>
  cellPackStore: CellPackStore | null
  cellHoverZoomReady: boolean
  cellHoverLayers: { entries: { nodeIds: Set<number>; color: string | null; label: string | null; groupName: string | null; bistGroup: string | null; isHighlightedLayer: boolean; }[]; nodeIdSets: Set<number>[]; bistNodeToGroup: Map<number, string>; }
  ctsActive: boolean
  ctsLongestSinksActive: boolean
  ctsLongestPathSinkClockMap: Map<number, number>
  boundDrawMode: boolean
  cellKindMask: number
  clearSelection: () => void
  selectedCellsRef: import("react").RefObject<Map<string, SelectedCellItem>>
  paintedCellsRef: import("react").RefObject<Map<string, PaintedCellItem>>
  setSelectedCells: import("react").Dispatch<import("react").SetStateAction<Map<string, SelectedCellItem>>>
  setSelectionTruncated: import("react").Dispatch<import("react").SetStateAction<boolean>>
  marqueeSelectReqRef: import("react").RefObject<number>
  scheduleCellPackRev: () => void
  highlightedCell: ResolvedCellNameEntry | null
  onSelectCell: ((cell: ResolvedCellNameEntry | null) => void) | undefined
  lastCanvasEmittedCellRef: import("react").RefObject<string | null>
  sandbox: { effectiveMacros: EffectiveMacroBox[]; outOfBounds: Set<string>; overlapping: Set<string>; liveBist: import("../floorplanApi").BistGroupSummary[]; changedCount: number; lockedCount: number; }
  clearCellSelection: (syncExternal?: boolean) => void
  currentSelection: () => Set<string>
  setSelectedSet: (next: Set<string>) => void
  onSelectInst: (inst: string) => void
  selectedInst: string
  scene: FloorplanScene
  layers: Record<CanvasLayerKey, boolean>
  effectiveBlockagesRes: { active: EditableBlockage[]; deletedDef: EditableBlockage[]; modifiedCount: number; }
  rulers: RulerItem[]
  rulerDraft: { x1: number; y1: number; x2: number; y2: number; manhattan?: "hv" | "vh"; clickMode: boolean; } | null
  rulerAutoChop: boolean
  rulerChannelsOnly: boolean
  rulerManhattan: boolean
  pinPackStore: PinPackStore | null
  cellPackRev: number
  pinPackRev: number
  allCellNodeIdSet: ReadonlySet<number>
  showPhysicalPins: boolean
  schedulePinPackRev: () => void
  k: number
  rulerSnapOn: boolean
  rulerGuideRef: import("react").RefObject<RulerDragGuide>
  tool: CanvasTool
  rulerSubMode: "measure" | "chop"
  setRulerDraft: import("react").Dispatch<import("react").SetStateAction<{ x1: number; y1: number; x2: number; y2: number; manhattan?: "hv" | "vh"; clickMode: boolean; } | null>>
  rulerLastPtrRef: import("react").RefObject<{ clientX: number; clientY: number; } | null>
  setCanvasDrag: (next: DragState | null) => void
  makeRulerId: () => string
  commitRulers: (updater: (prev: RulerItem[]) => RulerItem[]) => void
  hoveredCellRef: import("react").RefObject<HoveredCellInfo | null>
  pendingHoverUmRef: import("react").RefObject<[number, number] | null>
  mouseDownCellRef: import("react").RefObject<HoveredCellInfo | null>
  hoveredPinId: number | null
  setHoveredPinId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  hoveredName: string
  setHoveredName: import("react").Dispatch<import("react").SetStateAction<string>>
  clearHoveredCell: () => void
  probeNetRouteHover: (ux: number, uy: number) => boolean
  clearHoveredNetRoute: () => void
  suppressContextMenuUntilRef: import("react").RefObject<number>
  spaceRef: import("react").RefObject<boolean>
  view: { zoom: number; panX: number; panY: number; }
  canWrite: boolean
  setBoundDrawDraft: import("react").Dispatch<import("react").SetStateAction<[number, number, number, number] | null>>
  blockageDrawKind: BlockageKind | null
  setBlockageDrawDraft: import("react").Dispatch<import("react").SetStateAction<[number, number, number, number] | null>>
  selectedBlockageId: string | null
  setSelectedBlockageId: (id: string | null) => void
  setChopBox: import("react").Dispatch<import("react").SetStateAction<{ x1: number; y1: number; x2: number; y2: number; } | null>>
  setRulerSnapPreview: import("react").Dispatch<import("react").SetStateAction<RulerSnapResult | null>>
  allowReviewTools: boolean
  onAddPinAt: (xUm: number, yUm: number) => void
  cellSelectMode: boolean
  narrowRef: import("react").RefObject<{ name: string; x: number; y: number; } | null>
  ctsPackStore: CtsPackStore | null
  ctsView: CtsViewState | undefined
  onCtsViewChange: ((next: CtsViewState) => void) | undefined
  ctsSubtreeNodeIds: Set<number> | null
  ctsMacroOutlineMap: Map<string, { color: string; isSelected: boolean; isSibling: boolean; dimmed: boolean; primarySinkIdx: number | null; outOfBound: boolean; }>
  onOpenCtsDockTab: ((tab: "sinks" | "tree") => void) | undefined
  histRef: import("react").RefObject<{ undo: Map<string, MacroOverride>[]; redo: Map<string, MacroOverride>[]; prev: Map<string, MacroOverride>; applying: boolean; inDrag: boolean; dragPushed: boolean; }>
  x0: number
  x1: number
  y0: number
  y1: number
  setBoundTransformDraft: import("react").Dispatch<import("react").SetStateAction<{ boundId: string; points: [number, number][]; extra_polygons?: [number, number][][]; } | null>>
  snapUm: number
  setBlockageTransformDraft: import("react").Dispatch<import("react").SetStateAction<BlockageTransformDraft | null>>
  setHaloResizeDraft: import("react").Dispatch<import("react").SetStateAction<HaloResizeDraft | null>>
  pointerInsideRef: import("react").RefObject<boolean>
  flowDragRef: import("react").RefObject<{ kind: "pill" | "arc"; id: string; } | null>
  readoutRef: import("react").RefObject<HTMLSpanElement | null>
  densityReadoutRef: import("react").RefObject<HTMLSpanElement | null>
  densityDeltaResult: import("../densityMap").ComputedDensityDeltaMap | null
  routingHeatmapResult: RenderedRoutingHeatmap | null
  routingPackStore: RoutingPackStore | null
  densityMapResult: import("../densityMap").ComputedDensityMap | null
  setHoveredDrive: import("react").Dispatch<import("react").SetStateAction<DriveHoverDetail | null>>
  hoveredDriveBinRef: import("react").RefObject<number>
  dragRef: import("react").RefObject<DragState | null>
  setChopHover: import("react").Dispatch<import("react").SetStateAction<{ rulerId: string; x: number; y: number; t: number; } | null>>
  rulerSnapPreview: RulerSnapResult | null
  chopHover: { rulerId: string; x: number; y: number; t: number; } | null
  ctsHoveredSinkIdx: number | null
  onCtsHoverSink: ((sinkIdx: number | null) => void) | undefined
  setSinkTipPos: import("react").Dispatch<import("react").SetStateAction<{ x: number; y: number; } | null>>
  sinkTipPos: { x: number; y: number; } | null
  pointerRef: import("react").RefObject<{ x: number; y: number; }>
  arrowPanRef: import("react").RefObject<{ keys: Set<ArrowKey>; shift: boolean; rafId: number | null; holdSince: number; lastFrame: number; }>
  cameraMovingUntilRef: import("react").RefObject<number>
  placePopover: () => void
  cellHoverMoveRafRef: import("react").RefObject<number | null>
  probeHoveredCellAtRef: import("react").RefObject<(ux: number, uy: number) => void>
  snapEnabled: boolean
  overrides: Map<string, MacroOverride>
  snap: (val: number) => number
  onOverridesChange: (next: Map<string, MacroOverride>) => void
  guides: Guide[]
  setGuides: import("react").Dispatch<import("react").SetStateAction<Guide[]>>
  liveGuidesRef?: import("react").RefObject<SVGGElement | null>
  flylineOverlayRef?: import("react").RefObject<FlylineOverlayHandle | null>
  onStageContextMenu: ((pos: StageContextMenuTarget) => void) | undefined
  onFinishDrawBound: ((bbox: [number, number, number, number]) => void) | undefined
  boundTransformDraftRef: import("react").RefObject<{ boundId: string; points: [number, number][]; extra_polygons?: [number, number][][]; } | null>
  onUpdateUserBoundGeometry: ((id: string, nextPoints: [number, number][], nextExtraPolygons?: [number, number][][]) => void) | undefined
  onUserBlockagesChange: ((next: EditableBlockage[]) => void) | undefined
  userBlockages: EditableBlockage[] | undefined
  setBlockageDrawKind: (kind: BlockageKind | null) => void
  blockageTransformDraftRef: import("react").RefObject<BlockageTransformDraft | null>
  haloResizeDraftRef: import("react").RefObject<HaloResizeDraft | null>
  selectSingleOrToggleCell: (hit: import("../cellPack").CellPackCellHit, resolvedName: ResolvedCellNameEntry | null, toggle: boolean) => void
  scheduleCellHoverSettleProbe: (delayMs?: number, afterPaint?: boolean) => void
  utilDraftStore: UtilDraftStore
  onAddUtilProbe?: (shape: UtilProbeShape, points: [number, number][]) => void
  onUpdateUtilProbePoints?: (probeId: string, points: [number, number][]) => void
  onCaptureRegionRect?: (rect: CaptureStageRect, physicalSizeUm: { w: number; h: number }) => void
}

export function useFloorplanPointerDrag({
  marqueeRef,
  svgRef,
  clientToUm,
  baseW,
  baseH,
  effectiveMaxZoom,
  centerX,
  centerY,
  stageRef,
  stopArrowPan,
  markCameraMoving,
  setView,
  driveLiveCamera,
  flushLiveCamera,
  getEffectiveCamera,
  emitViewStateNow,
  currentViewStateRef,
  cellPackStore,
  cellHoverZoomReady,
  cellHoverLayers,
  ctsActive,
  ctsLongestSinksActive,
  ctsLongestPathSinkClockMap,
  boundDrawMode,
  cellKindMask,
  clearSelection,
  selectedCellsRef,
  paintedCellsRef,
  setSelectedCells,
  setSelectionTruncated,
  marqueeSelectReqRef,
  scheduleCellPackRev,
  highlightedCell,
  onSelectCell,
  lastCanvasEmittedCellRef,
  sandbox,
  clearCellSelection,
  currentSelection,
  setSelectedSet,
  onSelectInst,
  selectedInst,
  scene,
  layers,
  effectiveBlockagesRes,
  rulers,
  rulerDraft,
  rulerAutoChop,
  rulerChannelsOnly,
  pinPackStore,
  cellPackRev,
  pinPackRev,
  allCellNodeIdSet,
  showPhysicalPins,
  schedulePinPackRev,
  rulerManhattan,
  k,
  rulerSnapOn,
  rulerGuideRef,
  tool,
  rulerSubMode,
  setRulerDraft,
  rulerLastPtrRef,
  setCanvasDrag,
  makeRulerId,
  commitRulers,
  hoveredCellRef,
  pendingHoverUmRef,
  mouseDownCellRef,
  hoveredPinId,
  setHoveredPinId,
  hoveredName,
  setHoveredName,
  clearHoveredCell,
  probeNetRouteHover,
  clearHoveredNetRoute,
  suppressContextMenuUntilRef,
  spaceRef,
  view,
  canWrite,
  setBoundDrawDraft,
  blockageDrawKind,
  setBlockageDrawDraft,
  selectedBlockageId,
  setSelectedBlockageId,
  setChopBox,
  setRulerSnapPreview,
  allowReviewTools,
  onAddPinAt,
  cellSelectMode,
  narrowRef,
  ctsPackStore,
  ctsView,
  onCtsViewChange,
  ctsSubtreeNodeIds,
  ctsMacroOutlineMap,
  onOpenCtsDockTab,
  histRef,
  x0,
  x1,
  y0,
  y1,
  setBoundTransformDraft,
  snapUm,
  setBlockageTransformDraft,
  setHaloResizeDraft,
  pointerInsideRef,
  flowDragRef,
  readoutRef,
  densityReadoutRef,
  densityDeltaResult,
  routingHeatmapResult,
  routingPackStore,
  densityMapResult,
  setHoveredDrive,
  hoveredDriveBinRef,
  dragRef,
  setChopHover,
  rulerSnapPreview,
  chopHover,
  ctsHoveredSinkIdx,
  onCtsHoverSink,
  setSinkTipPos,
  sinkTipPos,
  pointerRef,
  arrowPanRef,
  cameraMovingUntilRef,
  placePopover,
  cellHoverMoveRafRef,
  probeHoveredCellAtRef,
  snapEnabled,
  overrides,
  snap,
  onOverridesChange,
  guides,
  setGuides,
  liveGuidesRef,
  flylineOverlayRef,
  onStageContextMenu,
  onFinishDrawBound,
  boundTransformDraftRef,
  onUpdateUserBoundGeometry,
  onUserBlockagesChange,
  userBlockages,
  setBlockageDrawKind,
  blockageTransformDraftRef,
  haloResizeDraftRef,
  selectSingleOrToggleCell,
  scheduleCellHoverSettleProbe,
  utilDraftStore,
  onAddUtilProbe,
  onUpdateUtilProbePoints,
  onCaptureRegionRect,
}: UseFloorplanPointerDragParams) {
  type UtilDragState = Extract<
    DragState,
    { kind: 'util-rect-draw' | 'util-move' | 'util-resize' | 'util-poly-edge' | 'util-poly-vertex' }
  >
  const panRafRef = useRef<number | null>(null)
  const pendingPanRef = useRef<{ panX: number; panY: number } | null>(null)
  const marqueeCountTsRef = useRef<number>(0)
  const marqueeCountTimerRef = useRef<number | null>(null)
  const utilDragRafRef = useRef<number | null>(null)
  const pendingUtilDragRef = useRef<{
    drag: UtilDragState
    clientX: number
    clientY: number
    altKey: boolean
  } | null>(null)
  const macroDragRafRef = useRef<number | null>(null)
  const pendingMacroDragRef = useRef<{
    drag: Extract<DragState, { kind: 'macro' }>
    clientX: number
    clientY: number
    altKey: boolean
  } | null>(null)
  const macroDragSessionRef = useRef<{
    drag: Extract<DragState, { kind: 'macro' }>
    domNodes: Map<string, SVGGElement[]>
    sizeMap: Map<string, [number, number]>
    lastOffsets: Map<string, LiveMacroDragOffset>
    lastNextPos: Map<string, { llx: number; lly: number }>
    moved: boolean
  } | null>(null)
  const netRouteHoverRafRef = useRef<number | null>(null)
  const pendingNetRouteHoverUmRef = useRef<[number, number] | null>(null)
  const hoverCallbacksRef = useRef({
    probeNetRouteHover,
    clearHoveredCell,
    placePopover,
    setHoveredDrive,
    cellHoverZoomReady,
  })
  hoverCallbacksRef.current = {
    probeNetRouteHover,
    clearHoveredCell,
    placePopover,
    setHoveredDrive,
    cellHoverZoomReady,
  }
  const cancelNetRouteHoverRaf = () => {
    pendingNetRouteHoverUmRef.current = null
    if (netRouteHoverRafRef.current !== null) {
      window.cancelAnimationFrame(netRouteHoverRafRef.current)
      netRouteHoverRafRef.current = null
    }
  }
  useEffect(() => () => {
    cancelNetRouteHoverRaf()
    if (panRafRef.current !== null) {
      window.cancelAnimationFrame(panRafRef.current)
      panRafRef.current = null
    }
    pendingPanRef.current = null
    if (marqueeCountTimerRef.current !== null) {
      window.clearTimeout(marqueeCountTimerRef.current)
      marqueeCountTimerRef.current = null
    }
    if (utilDragRafRef.current !== null) {
      window.cancelAnimationFrame(utilDragRafRef.current)
      utilDragRafRef.current = null
    }
    pendingUtilDragRef.current = null
    if (macroDragRafRef.current !== null) {
      window.cancelAnimationFrame(macroDragRafRef.current)
      macroDragRafRef.current = null
    }
    pendingMacroDragRef.current = null
    if (macroDragSessionRef.current) {
      for (const els of macroDragSessionRef.current.domNodes.values()) {
        for (let i = 0; i < els.length; i++) els[i].removeAttribute('transform')
      }
      macroDragSessionRef.current = null
    }
    if (liveGuidesRef?.current) {
      liveGuidesRef.current.replaceChildren()
    }
    flylineOverlayRef?.current?.redrawLiveDrag(null)
  }, [])

  function clearLiveMacroDragDom() {
    if (macroDragRafRef.current !== null) {
      window.cancelAnimationFrame(macroDragRafRef.current)
      macroDragRafRef.current = null
    }
    pendingMacroDragRef.current = null
    const session = macroDragSessionRef.current
    if (session) {
      for (const els of session.domNodes.values()) {
        for (let i = 0; i < els.length; i++) els[i].removeAttribute('transform')
      }
    }
    if (liveGuidesRef?.current && liveGuidesRef.current.childElementCount > 0) {
      liveGuidesRef.current.replaceChildren()
    }
  }

  function renderLiveSnapGuides(nextGuides: Guide[]) {
    const gEl = liveGuidesRef?.current
    if (!gEl) return
    if (nextGuides.length === 0) {
      if (gEl.childElementCount > 0) gEl.replaceChildren()
      return
    }
    const NS = 'http://www.w3.org/2000/svg'
    const pad = 16 * k
    while (gEl.childElementCount > nextGuides.length) {
      gEl.lastElementChild?.remove()
    }
    for (let i = 0; i < nextGuides.length; i++) {
      const g = nextGuides[i]
      let lineEl = gEl.children[i] as SVGLineElement | undefined
      if (!lineEl) {
        lineEl = document.createElementNS(NS, 'line')
        gEl.appendChild(lineEl)
      }
      lineEl.setAttribute('class', `fp-guide is-${g.kind}`)
      lineEl.setAttribute('stroke-width', String(k))
      if (g.kind === 'abut') {
        lineEl.setAttribute('stroke-dasharray', `${4 * k} ${3 * k}`)
      } else {
        lineEl.removeAttribute('stroke-dasharray')
      }
      if (g.axis === 'x') {
        lineEl.setAttribute('x1', String(g.line))
        lineEl.setAttribute('y1', String(-g.span[1] - pad))
        lineEl.setAttribute('x2', String(g.line))
        lineEl.setAttribute('y2', String(-g.span[0] + pad))
      } else {
        lineEl.setAttribute('x1', String(g.span[0] - pad))
        lineEl.setAttribute('y1', String(-g.line))
        lineEl.setAttribute('x2', String(g.span[1] + pad))
        lineEl.setAttribute('y2', String(-g.line))
      }
    }
  }

  function applyMacroDragFrame(
    drag: Extract<DragState, { kind: 'macro' }>,
    clientX: number,
    clientY: number,
    altKey: boolean,
  ) {
    const [ux, uy] = clientToUm(clientX, clientY)
    if (readoutRef.current) {
      readoutRef.current.textContent = `${ux.toFixed(1)}, ${uy.toFixed(1)} µm`
    }
    const dx = ux - drag.startUmX
    const dy = uy - drag.startUmY
    const snapOn = snapEnabled && !altKey
    const hitX = snapOn ? findSnap('x', drag, dx, dy) : null
    const hitY = snapOn ? findSnap('y', drag, hitX ? hitX.offset : dx, dy) : null

    const session = macroDragSessionRef.current?.drag === drag ? macroDragSessionRef.current : null
    if (!session) return

    for (const [name, orig] of drag.origins.entries()) {
      const nextLlx = hitX ? round2(orig.llx + hitX.offset) : snap(orig.llx + dx)
      const nextLly = hitY ? round2(orig.lly + hitY.offset) : snap(orig.lly + dy)
      const effDx = nextLlx - orig.llx
      const effDy = nextLly - orig.lly
      if (effDx !== 0 || effDy !== 0) session.moved = true
      session.lastOffsets.set(name, { dxUm: effDx, dyUm: effDy })
      session.lastNextPos.set(name, { llx: nextLlx, lly: nextLly })
      const domEls = session.domNodes.get(name)
      if (domEls) {
        const tr = `translate(${effDx} ${-effDy})`
        for (let i = 0; i < domEls.length; i++) domEls[i].setAttribute('transform', tr)
      }
    }

    const nextGuides: Guide[] = []
    if (hitX) nextGuides.push({ axis: 'x', line: hitX.line, kind: hitX.kind, span: hitX.span })
    if (hitY) nextGuides.push({ axis: 'y', line: hitY.line, kind: hitY.kind, span: hitY.span })
    renderLiveSnapGuides(nextGuides)
    flylineOverlayRef?.current?.redrawLiveDrag(session.lastOffsets)
  }

  function updateMacroDrag(
    drag: Extract<DragState, { kind: 'macro' }>,
    clientX: number,
    clientY: number,
    altKey: boolean,
  ) {
    pendingMacroDragRef.current = { drag, clientX, clientY, altKey }
    if (macroDragRafRef.current === null) {
      macroDragRafRef.current = window.requestAnimationFrame(() => {
        macroDragRafRef.current = null
        const p = pendingMacroDragRef.current
        pendingMacroDragRef.current = null
        if (!p || dragRef.current !== p.drag) return
        applyMacroDragFrame(p.drag, p.clientX, p.clientY, p.altKey)
      })
    }
  }

  function cancelPendingUtilDrag() {
    if (utilDragRafRef.current !== null) {
      window.cancelAnimationFrame(utilDragRafRef.current)
      utilDragRafRef.current = null
    }
    pendingUtilDragRef.current = null
  }

  function flushPendingPan(): { panX: number; panY: number } | null {
    if (panRafRef.current !== null) {
      window.cancelAnimationFrame(panRafRef.current)
      panRafRef.current = null
    }
    const p = pendingPanRef.current
    pendingPanRef.current = null
    if (p) {
      flushLiveCamera?.()
      setView(prev => (prev.panX === p.panX && prev.panY === p.panY ? prev : { ...prev, panX: p.panX, panY: p.panY }))
      return p
    }
    const eff = getEffectiveCamera?.()
    flushLiveCamera?.()
    return eff ? { panX: eff.panX, panY: eff.panY } : null
  }

  function hideMarquee() {
    if (marqueeCountTimerRef.current !== null) {
      window.clearTimeout(marqueeCountTimerRef.current)
      marqueeCountTimerRef.current = null
    }
    const box = marqueeRef.current
    if (!box) return
    box.style.display = 'none'
    delete box.dataset.label
    delete box.dataset.labelPos
  }

  function clampClientToStage(clientX: number, clientY: number): [number, number] {
    const rect = (stageRef.current ?? svgRef.current)?.getBoundingClientRect()
    if (!rect) return [clientX, clientY]
    return [
      Math.max(rect.left, Math.min(rect.right, clientX)),
      Math.max(rect.top, Math.min(rect.bottom, clientY)),
    ]
  }

  function computeZoomBoxResult(startX: number, startY: number, endX: number, endY: number) {
    const [cx1, cy1] = clampClientToStage(startX, startY)
    const [cx2, cy2] = clampClientToStage(endX, endY)
    const [ax, ay] = clientToUm(cx1, cy1)
    const [bx, by] = clientToUm(cx2, cy2)
    const boxW = Math.abs(bx - ax)
    const boxH = Math.abs(by - ay)
    const midX = (ax + bx) / 2
    const midY = (ay + by) / 2
    const padFactor = 1.04
    const rawZoom = Math.min(
      baseW / Math.max(boxW * padFactor, 1e-6),
      baseH / Math.max(boxH * padFactor, 1e-6),
    )
    const zoom = Math.min(effectiveMaxZoom, Math.max(MIN_ZOOM, Number(rawZoom.toFixed(4))))
    return {
      cx1,
      cy1,
      cx2,
      cy2,
      boxW,
      boxH,
      zoom,
      panX: midX - centerX,
      panY: -midY - centerY,
    }
  }

  function updateZoomBox(drag: Extract<DragState, { kind: 'zoom-box' }>, clientX: number, clientY: number) {
    const stage = stageRef.current
    const box = marqueeRef.current
    if (!stage || !box) return
    const [cx1, cy1] = clampClientToStage(drag.startX, drag.startY)
    const [cx2, cy2] = clampClientToStage(clientX, clientY)
    if (!drag.moved && Math.hypot(cx2 - cx1, cy2 - cy1) <= 5) return
    drag.moved = true
    const r = stage.getBoundingClientRect()
    const left = Math.min(cx1, cx2) - r.left
    const top = Math.min(cy1, cy2) - r.top
    const w = Math.abs(cx2 - cx1)
    const h = Math.abs(cy2 - cy1)
    const res = computeZoomBoxResult(cx1, cy1, cx2, cy2)
    box.style.display = 'block'
    box.style.transform = `translate(${left}px, ${top}px)`
    box.style.width = `${w}px`
    box.style.height = `${h}px`
    box.dataset.mode = 'zoom'
    box.dataset.label = `${formatLength(res.boxW)} × ${formatLength(res.boxH)} · ${Math.round(res.zoom * 100).toLocaleString()}%`
    box.dataset.labelPos = top < 26 ? 'inside' : 'above'
  }

  function finishZoomBox(drag: Extract<DragState, { kind: 'zoom-box' }>, clientX: number, clientY: number) {
    const [cx1, cy1] = clampClientToStage(drag.startX, drag.startY)
    const [cx2, cy2] = clampClientToStage(clientX, clientY)
    if (Math.abs(cx2 - cx1) < 8 && Math.abs(cy2 - cy1) < 8) return
    const res = computeZoomBoxResult(cx1, cy1, cx2, cy2)
    stopArrowPan()
    markCameraMoving(220)
    setView({ zoom: res.zoom, panX: res.panX, panY: res.panY })
    emitViewStateNow({
      ...currentViewStateRef.current,
      zoom: res.zoom,
      panX: res.panX,
      panY: res.panY,
    })
  }

  function updateCaptureBox(drag: Extract<DragState, { kind: 'capture-box' }>, clientX: number, clientY: number) {
    const stage = stageRef.current
    const box = marqueeRef.current
    if (!stage || !box) return
    const [cx1, cy1] = clampClientToStage(drag.startX, drag.startY)
    const [cx2, cy2] = clampClientToStage(clientX, clientY)
    if (!drag.moved && Math.hypot(cx2 - cx1, cy2 - cy1) <= 4) return
    drag.moved = true
    const r = stage.getBoundingClientRect()
    const left = Math.min(cx1, cx2) - r.left
    const top = Math.min(cy1, cy2) - r.top
    const w = Math.abs(cx2 - cx1)
    const h = Math.abs(cy2 - cy1)
    const [ax, ay] = clientToUm(cx1, cy1)
    const [bx, by] = clientToUm(cx2, cy2)
    const umW = Math.abs(bx - ax)
    const umH = Math.abs(by - ay)
    const outScale = Math.min(2, 2400 / Math.max(1, w, h))
    const outW = Math.max(1, Math.round(w * outScale))
    const outH = Math.max(1, Math.round(h * outScale))
    box.style.display = 'block'
    box.style.transform = `translate(${left}px, ${top}px)`
    box.style.width = `${w}px`
    box.style.height = `${h}px`
    box.dataset.mode = 'capture'
    box.dataset.label = `${outW} × ${outH} px · ${formatLength(umW)} × ${formatLength(umH)}`
    box.dataset.labelPos = top < 28 ? 'inside' : 'above'
  }

  function finishCaptureBox(drag: Extract<DragState, { kind: 'capture-box' }>, clientX: number, clientY: number) {
    const stage = stageRef.current
    if (!stage) return
    const [cx1, cy1] = clampClientToStage(drag.startX, drag.startY)
    const [cx2, cy2] = clampClientToStage(clientX, clientY)
    const r = stage.getBoundingClientRect()
    const left = Math.max(0, Math.min(cx1, cx2) - r.left)
    const top = Math.max(0, Math.min(cy1, cy2) - r.top)
    const w = Math.abs(cx2 - cx1)
    const h = Math.abs(cy2 - cy1)
    if (w < 8 || h < 8) return
    const [ax, ay] = clientToUm(cx1, cy1)
    const [bx, by] = clientToUm(cx2, cy2)
    onCaptureRegionRect?.(
      { x: left, y: top, w, h },
      { w: Math.abs(bx - ax), h: Math.abs(by - ay) },
    )
  }

  function finishMarquee(drag: Extract<DragState, { kind: 'marquee' }>, clientX: number, clientY: number) {
    const [ax, ay] = clientToUm(drag.startX, drag.startY)
    const [bx, by] = clientToUm(clientX, clientY)
    const rx0 = Math.min(ax, bx), rx1 = Math.max(ax, bx), ry0 = Math.min(ay, by), ry1 = Math.max(ay, by)
    // Left→right drag selects fully enclosed items, right→left selects anything the box touches.
    const enclose = clientX >= drag.startX

    if (
      (drag.target === 'cells' || (drag.target === 'auto' && cellHoverZoomReady))
      && cellPackStore
      && cellHoverLayers.nodeIdSets.length > 0
      && !ctsActive
      && !boundDrawMode
    ) {
      const store = cellPackStore
      const nodeIdLayers = cellHoverLayers.nodeIdSets
      const kindMask = cellKindMask
      const maxBudget = MAX_MULTI_SELECT_CELLS
      const reqId = ++marqueeSelectReqRef.current
      const res = store.findCellsInRect(rx0, ry0, rx1, ry1, {
        nodeIdLayers,
        kindMask,
        enclose,
        maxCells: maxBudget,
      })
      if (drag.target === 'cells' || res.hits.length > 0 || res.missingChunks.length > 0) {
        clearSelection()
        const next = drag.additive ? new Map(selectedCellsRef.current) : new Map<string, SelectedCellItem>()
        for (const hit of res.hits) {
          const prevSel = selectedCellsRef.current.get(hit.key)
          const prevPaint = paintedCellsRef.current.get(hit.key)
          next.set(hit.key, cellHitToSelectedCell(hit, prevSel?.resolvedName ?? prevPaint?.resolvedName ?? null))
        }
        setSelectedCells(next)
        setSelectionTruncated(res.truncated)
        if (highlightedCell && onSelectCell && next.size !== 1) {
          lastCanvasEmittedCellRef.current = '__clearing__'
          onSelectCell(null)
        }
        // Automatically fetch any undecoded chunks overlapping the selection box and incrementally
        // merge their cells so no tiles inside the marquee are ever silently dropped.
        if (res.missingChunks.length > 0 && !res.truncated) {
          const pendingKeys = new Set<string>(res.missingChunks.map(m => m.key))
          const attemptedKeys = new Set<string>()
          let runningCount = next.size
          const collectNewlyDecoded = () => {
            if (marqueeSelectReqRef.current !== reqId || pendingKeys.size === 0) return
            scheduleCellPackRev()
            const remaining = Math.max(0, maxBudget - runningCount)
            if (remaining <= 0) {
              setSelectionTruncated(true)
              pendingKeys.clear()
              return
            }
            const sub = store.findCellsInRect(rx0, ry0, rx1, ry1, {
              nodeIdLayers,
              kindMask,
              enclose,
              maxCells: remaining,
              onlyChunkKeys: pendingKeys,
            })
            if (sub.hits.length > 0) {
              runningCount += sub.hits.length
              setSelectedCells(prev => {
                if (marqueeSelectReqRef.current !== reqId) return prev
                const merged = new Map(prev)
                for (const hit of sub.hits) {
                  const prevSel = prev.get(hit.key)
                  const prevPaint = paintedCellsRef.current.get(hit.key)
                  merged.set(hit.key, cellHitToSelectedCell(hit, prevSel?.resolvedName ?? prevPaint?.resolvedName ?? null))
                }
                return merged
              })
            }
            if (sub.truncated) {
              setSelectionTruncated(true)
              pendingKeys.clear()
              return
            }
            const nextMissing = sub.missingChunks.filter(m => store.isChunkInflight(m.key) || !attemptedKeys.has(m.key))
            pendingKeys.clear()
            for (const m of nextMissing) pendingKeys.add(m.key)
            if (nextMissing.length > 0) {
              pumpMissing(nextMissing)
            }
          }
          const pumpMissing = (toEnsure: typeof res.missingChunks) => {
            if (marqueeSelectReqRef.current !== reqId || pendingKeys.size === 0) return
            for (const m of toEnsure) attemptedKeys.add(m.key)
            const allCachedNow = store.ensureVisibleChunks(toEnsure, collectNewlyDecoded)
            if (allCachedNow) {
              collectNewlyDecoded()
            }
          }
          pumpMissing(res.missingChunks)
        }
        return
      }
    }

    const hits = sandbox.effectiveMacros.filter(m => {
      const b = macroBox(m)
      return enclose
        ? b.x0 >= rx0 && b.x1 <= rx1 && b.y0 >= ry0 && b.y1 <= ry1
        : b.x0 < rx1 && b.x1 > rx0 && b.y0 < ry1 && b.y1 > ry0
    }).map(m => m.inst_name)
    if (hits.length > 0 && !drag.additive) clearCellSelection(true)
    const next = drag.additive ? new Set([...currentSelection(), ...hits]) : new Set(hits)
    setSelectedSet(next)
    onSelectInst(hits[0] ?? (drag.additive ? selectedInst : ''))
  }

  const rulerObstacles = useMemo(
    () => buildRulerObstacles(scene, sandbox.effectiveMacros, {
      includeHalo: layers.halo,
      includeBlockages: layers.halo,
      effectiveBlockages: effectiveBlockagesRes.active,
    }),
    [scene, sandbox.effectiveMacros, layers.halo, effectiveBlockagesRes.active],
  )

  type ComputedRulerLeg = {
    x1: number
    y1: number
    x2: number
    y2: number
    allSegs: ChopSegment[]
    visibleSegs: ChopSegment[]
  }

  // Std-cell / physical-pin Chop obstacles (lazy packs): only cells & pins touching each ruler leg are collected.
  const pinsDrawn = showPhysicalPins && !ctsActive && Boolean(pinPackStore)
  const cellPinsLod = pinsDrawn && Boolean(cellPackStore) && (cellPackStore?.avgCellHeightUm ?? 1.8) / k >= 4.5
  const macroPinsLod = pinsDrawn && k <= 1 / 0.55
  const cellOutlineLod = cellHoverZoomReady

  const visibleCellNodeSet = useMemo(() => {
    const merged = new Set<number>()
    for (const layer of cellHoverLayers.nodeIdSets) for (const nid of layer) merged.add(nid)
    return merged
  }, [cellHoverLayers.nodeIdSets])

  const collectForRuler = (r: RulerItem): RulerCellObstacleResult => {
    if (!r.autoChop) return EMPTY_RULER_CELL_RESULT
    const cells = cellOutlineLod
    if (!cells && !cellPinsLod && !macroPinsLod) return EMPTY_RULER_CELL_RESULT
    return collectRulerCellObstacles(getRulerLegs(r), {
      cellPackStore,
      pinPackStore,
      nodeIdLayers: cellPinsLod ? [allCellNodeIdSet] : cellHoverLayers.nodeIdSets,
      cellRectNodeFilter: cellPinsLod ? visibleCellNodeSet : null,
      kindMask: cellKindMask,
      effectiveMacros: sandbox.effectiveMacros,
      cells,
      cellPins: cellPinsLod,
      macroPins: macroPinsLod,
    })
  }

  const rulerCellChopRes = useMemo(() => {
    const byId = new Map<string, RulerObstacle[]>()
    const missingCellChunks = new Map<string, import('../cellPack').ChunkBlockMeta>()
    const missingPinChunks = new Set<number>()
    for (const r of rulers) {
      const res = collectForRuler(r)
      if (res.obstacles.length > 0) byId.set(r.id, res.obstacles)
      for (const m of res.missingCellChunks) missingCellChunks.set(m.key, m)
      for (const c of res.missingPinChunks) missingPinChunks.add(c)
    }
    return { byId, missingCellChunks: [...missingCellChunks.values()], missingPinChunks: [...missingPinChunks] }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- collectForRuler only reads the listed deps
  }, [rulers, cellPackStore, pinPackStore, cellPackRev, pinPackRev, cellHoverLayers.nodeIdSets, visibleCellNodeSet, allCellNodeIdSet, cellKindMask, sandbox.effectiveMacros, cellOutlineLod, cellPinsLod, macroPinsLod])

  const draftCellChopRes = useMemo(() => {
    if (!rulerDraft) return EMPTY_RULER_CELL_RESULT
    return collectForRuler({
      id: '__draft__',
      x1: rulerDraft.x1,
      y1: rulerDraft.y1,
      x2: rulerDraft.x2,
      y2: rulerDraft.y2,
      manhattan: rulerDraft.manhattan,
      autoChop: rulerAutoChop,
      channelsOnly: rulerChannelsOnly,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- collectForRuler only reads the listed deps
  }, [rulerDraft, rulerAutoChop, rulerChannelsOnly, cellPackStore, pinPackStore, cellPackRev, pinPackRev, cellHoverLayers.nodeIdSets, visibleCellNodeSet, allCellNodeIdSet, cellKindMask, sandbox.effectiveMacros, cellOutlineLod, cellPinsLod, macroPinsLod])

  // Fetch undecoded cell / pin chunks touched by rulers so Chop completes once they arrive (bounded per recompute).
  useEffect(() => {
    const cellMissing = [...rulerCellChopRes.missingCellChunks, ...draftCellChopRes.missingCellChunks].slice(0, MAX_RULER_CHUNK_FETCH)
    if (cellPackStore && cellMissing.length > 0) cellPackStore.ensureVisibleChunks(cellMissing, scheduleCellPackRev)
    const pinMissing = [...rulerCellChopRes.missingPinChunks, ...draftCellChopRes.missingPinChunks].slice(0, MAX_RULER_CHUNK_FETCH)
    if (pinPackStore && pinMissing.length > 0) pinPackStore.ensureChunks(pinMissing, schedulePinPackRev)
  }, [rulerCellChopRes, draftCellChopRes, cellPackStore, pinPackStore, scheduleCellPackRev, schedulePinPackRev])

  /** Base (Die / Macro / Halo / Blockage) obstacles plus this ruler's cell / pin Chop obstacles. */
  const rulerObstaclesFor = (r: RulerItem): RulerObstacle[] => {
    const extra = rulerCellChopRes.byId.get(r.id)
    return extra ? [...rulerObstacles, ...extra] : rulerObstacles
  }

  const computeLegsForRuler = (r: RulerItem, obstacles: RulerObstacle[] = rulerObstacles): { legs: ComputedRulerLeg[]; totalUm: number } => {
    const rawLegs = getRulerLegs(r)
    const legs: ComputedRulerLeg[] = rawLegs.map(leg => {
      const allSegs = computeChopSegments(leg, obstacles)
      const visibleSegs = leg.autoChop && leg.channelsOnly ? allSegs.filter(s => s.kind === 'channel') : allSegs
      return { x1: leg.x1, y1: leg.y1, x2: leg.x2, y2: leg.y2, allSegs, visibleSegs }
    })
    const totalUm = r.manhattan && legs.length === 2
      ? Math.abs(r.x2 - r.x1) + Math.abs(r.y2 - r.y1)
      : Math.hypot(r.x2 - r.x1, r.y2 - r.y1)
    return { legs, totalUm }
  }

  const computedRulers = useMemo(
    () => rulers.map(r => {
      const { legs, totalUm } = computeLegsForRuler(r, rulerObstaclesFor(r))
      return { ruler: r, legs, totalUm }
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- computeLegsForRuler only depends on rulerObstacles / rulerCellChopRes
    [rulers, rulerObstacles, rulerCellChopRes],
  )

  const draftComputed = useMemo(() => {
    if (!rulerDraft) return null
    const item: RulerItem = {
      id: '__draft__',
      x1: rulerDraft.x1,
      y1: rulerDraft.y1,
      x2: rulerDraft.x2,
      y2: rulerDraft.y2,
      manhattan: rulerDraft.manhattan,
      autoChop: rulerAutoChop,
      channelsOnly: rulerChannelsOnly,
    }
    const obstacles = draftCellChopRes.obstacles.length > 0 ? [...rulerObstacles, ...draftCellChopRes.obstacles] : rulerObstacles
    return { ruler: item, ...computeLegsForRuler(item, obstacles) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- computeLegsForRuler only depends on rulerObstacles / draftCellChopRes
  }, [rulerDraft, rulerAutoChop, rulerChannelsOnly, rulerObstacles, draftCellChopRes])

  const hasAutoChoppedRuler = useMemo(
    () => computedRulers.some(cr => cr.legs.length > 1 || cr.legs.some(leg => cr.ruler.autoChop && leg.allSegs.length > 1)),
    [computedRulers],
  )

  function resolveLiveRulerEnd(x1: number, y1: number, ux: number, uy: number, shiftKey: boolean, altKey: boolean) {
    const useManhattan = rulerManhattan ? !shiftKey : shiftKey
    const res = resolveRulerEnd(
      x1,
      y1,
      ux,
      uy,
      k,
      useManhattan,
      rulerSnapOn && !altKey,
      rulerObstacles,
      rulers,
      10 * k,
      rulerGuideRef.current,
    )
    rulerGuideRef.current = res.nextGuide
    return res
  }

  function onCanvasDoubleClick(e: MouseEvent<SVGSVGElement>) {
    if (tool !== 'ruler' || rulerSubMode !== 'measure' || e.button !== 0) return
    const [ux, uy] = clientToUm(e.clientX, e.clientY)
    setRulerDraft(null)
    rulerGuideRef.current = { primaryAxis: null, unfolded: false }
    rulerLastPtrRef.current = null
    setCanvasDrag(null)
    const axis: 'x' | 'y' = e.shiftKey ? 'y' : 'x'
    const expanded = expandChannelRuler(ux, uy, axis, scene.die_bbox, rulerObstacles, makeRulerId)
    if (expanded) {
      commitRulers(prev => [...prev, expanded])
    }
  }

  function onCanvasMouseDown(e: MouseEvent<SVGSVGElement>) {
    if (e.button === 0 && hoveredCellRef.current && pendingHoverUmRef.current === null) {
      const [downUx, downUy] = clientToUm(e.clientX, e.clientY)
      const curHover = hoveredCellRef.current
      const padX = Math.max(k * 1.5, curHover.hit.width * 0.5)
      const padY = Math.max(k * 1.5, curHover.hit.height * 0.5)
      const matchesDown = (
        downUx >= curHover.hit.llx - padX
        && downUx <= curHover.hit.llx + curHover.hit.width + padX
        && downUy >= curHover.hit.lly - padY
        && downUy <= curHover.hit.lly + curHover.hit.height + padY
      )
      mouseDownCellRef.current = matchesDown ? curHover : null
    } else {
      mouseDownCellRef.current = null
    }
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (hoveredName) setHoveredName('')
    cancelNetRouteHoverRaf()
    clearHoveredCell()
    clearHoveredNetRoute()
    if (e.button === 0 || e.button === 1 || e.button === 2) {
      stageRef.current?.focus({ preventScroll: true })
    }
    if (e.button === 2) {
      e.preventDefault()
      suppressContextMenuUntilRef.current = performance.now() + 400
      stopArrowPan()
      flushLiveCamera?.()
      setCanvasDrag({ kind: 'zoom-box', startX: e.clientX, startY: e.clientY, moved: false })
      return
    }
    if (e.button === 1 || (e.button === 0 && spaceRef.current)) {
      e.preventDefault()
      stopArrowPan()
      const eff = getEffectiveCamera ? getEffectiveCamera() : { panX: view.panX, panY: view.panY, k }
      setCanvasDrag({ kind: 'pan', startX: e.clientX, startY: e.clientY, umPerPx: eff.k, origPan: { x: eff.panX, y: eff.panY }, moved: false, clearOnClick: false })
      return
    }
    if (e.button !== 0) return
    if (boundDrawMode && canWrite) {
      const [rawX, rawY] = clientToUm(e.clientX, e.clientY)
      const sx = e.altKey ? Number(rawX.toFixed(2)) : Number((Math.round(rawX * 10) / 10).toFixed(2))
      const sy = e.altKey ? Number(rawY.toFixed(2)) : Number((Math.round(rawY * 10) / 10).toFixed(2))
      stopArrowPan()
      setBoundDrawDraft([sx, sy, sx, sy])
      setCanvasDrag({ kind: 'bound-draw', startUmX: sx, startUmY: sy, curUmX: sx, curUmY: sy, moved: false })
      return
    }
    if (blockageDrawKind && canWrite) {
      const [rawX, rawY] = clientToUm(e.clientX, e.clientY)
      const sx = e.altKey ? Number(rawX.toFixed(2)) : Number((Math.round(rawX * 10) / 10).toFixed(2))
      const sy = e.altKey ? Number(rawY.toFixed(2)) : Number((Math.round(rawY * 10) / 10).toFixed(2))
      stopArrowPan()
      setBlockageDrawDraft([sx, sy, sx, sy])
      setCanvasDrag({ kind: 'blockage-draw', blockageKind: blockageDrawKind, startUmX: sx, startUmY: sy, curUmX: sx, curUmY: sy, moved: false })
      return
    }
    if (selectedBlockageId) setSelectedBlockageId(null)
    if (tool === 'ruler') {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const snapLimit = 10 * k
      if (rulerSubMode === 'chop') {
        setCanvasDrag({ kind: 'ruler-chop', startClientX: e.clientX, startClientY: e.clientY, startUmX: ux, startUmY: uy, moved: false })
        setChopBox(null)
        return
      }
      if (rulerDraft?.clickMode) {
        const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
        const dist = res.manhattan
          ? Math.abs(res.x - rulerDraft.x1) + Math.abs(res.y - rulerDraft.y1)
          : Math.hypot(res.x - rulerDraft.x1, res.y - rulerDraft.y1)
        if (dist >= 0.2) {
          commitRulers(prev => [...prev, {
            id: makeRulerId(),
            x1: rulerDraft.x1,
            y1: rulerDraft.y1,
            x2: res.x,
            y2: res.y,
            manhattan: res.manhattan,
            autoChop: rulerAutoChop,
            channelsOnly: rulerChannelsOnly,
          }])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
        return
      }
      const start = snapRulerPoint(ux, uy, rulerObstacles, rulers, snapLimit, rulerSnapOn && !e.altKey)
      rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
      setRulerSnapPreview(start.snapped ? start : null)
      setRulerDraft({ x1: start.x, y1: start.y, x2: start.x, y2: start.y, clickMode: false })
      setCanvasDrag({ kind: 'ruler-draw', startClientX: e.clientX, startClientY: e.clientY, x1: start.x, y1: start.y, moved: false })
      return
    }
    if (tool === 'util') {
      const [rawX, rawY] = clientToUm(e.clientX, e.clientY)
      const q = (v: number) => (e.altKey ? Number(v.toFixed(2)) : Number((Math.round(v * 10) / 10).toFixed(2)))
      const sx = q(rawX)
      const sy = q(rawY)
      stopArrowPan()
      utilDraftStore.setRectDraft([sx, sy, sx, sy])
      setCanvasDrag({ kind: 'util-rect-draw', startUmX: sx, startUmY: sy, curUmX: sx, curUmY: sy, moved: false })
      return
    }
    if (tool === 'capture') {
      stopArrowPan()
      setCanvasDrag({ kind: 'capture-box', startX: e.clientX, startY: e.clientY, moved: false })
      return
    }
    if (tool === 'pin') {
      if (!allowReviewTools || !canWrite) return
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      onAddPinAt(Number(ux.toFixed(1)), Number(uy.toFixed(1)))
      return
    }
    const canExplicitCellMultiSelect =
      tool === 'inspect'
      && Boolean(cellPackStore)
      && cellHoverLayers.nodeIdSets.length > 0
      && !ctsActive
      && !boundDrawMode
    const canCellMultiSelect = canExplicitCellMultiSelect && cellHoverZoomReady
    if (tool === 'sandbox') {
      setCanvasDrag({ kind: 'marquee', startX: e.clientX, startY: e.clientY, additive: e.shiftKey || e.ctrlKey || e.metaKey, moved: false, target: 'macros' })
      return
    }
    if (canExplicitCellMultiSelect && cellSelectMode) {
      stopArrowPan()
      setCanvasDrag({ kind: 'marquee', startX: e.clientX, startY: e.clientY, additive: e.shiftKey || e.ctrlKey || e.metaKey, moved: false, target: 'cells' })
      return
    }
    if (e.shiftKey) {
      setCanvasDrag({
        kind: 'marquee',
        startX: e.clientX,
        startY: e.clientY,
        additive: true,
        moved: false,
        target: canCellMultiSelect ? 'auto' : 'macros',
      })
      return
    }
    stopArrowPan()
    const eff = getEffectiveCamera ? getEffectiveCamera() : { panX: view.panX, panY: view.panY, k }
    setCanvasDrag({
      kind: 'pan',
      startX: e.clientX,
      startY: e.clientY,
      umPerPx: eff.k,
      origPan: { x: eff.panX, y: eff.panY },
      moved: false,
      clearOnClick: true,
      toggleCell: e.ctrlKey || e.metaKey,
    })
  }

  function onMacroMouseDown(e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) {
    if (e.button === 2) {
      e.preventDefault()
      e.stopPropagation()
      if (hoveredPinId !== null) setHoveredPinId(null)
      if (hoveredName) setHoveredName('')
      clearHoveredCell()
      stageRef.current?.focus({ preventScroll: true })
      suppressContextMenuUntilRef.current = performance.now() + 400
      stopArrowPan()
      setCanvasDrag({
        kind: 'zoom-box',
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        contextMacroInst: macro.inst_name,
      })
      return
    }
    if (boundDrawMode || blockageDrawKind || cellSelectMode || tool === 'pin' || tool === 'ruler' || tool === 'util' || tool === 'capture' || e.button !== 0 || spaceRef.current) return
    e.preventDefault()
    e.stopPropagation()
    if (selectedBlockageId) setSelectedBlockageId(null)
    stopArrowPan()
    stageRef.current?.focus({ preventScroll: true })
    const toggle = e.shiftKey || e.ctrlKey || e.metaKey
    if (!toggle && (selectedCellsRef.current.size > 0 || highlightedCell)) {
      clearCellSelection(true)
    }
    const nextSel = new Set(currentSelection())
    narrowRef.current = !toggle && nextSel.has(macro.inst_name) && nextSel.size > 1 ? { name: macro.inst_name, x: e.clientX, y: e.clientY } : null
    if (toggle) {
      if (nextSel.has(macro.inst_name)) nextSel.delete(macro.inst_name)
      else nextSel.add(macro.inst_name)
    } else if (!nextSel.has(macro.inst_name)) {
      nextSel.clear()
      nextSel.add(macro.inst_name)
    }
    setSelectedSet(nextSel)
    onSelectInst(nextSel.has(macro.inst_name) ? macro.inst_name : ([...nextSel][0] || ''))

    if (tool === 'inspect' && !toggle && ctsActive && ctsPackStore && ctsView && onCtsViewChange) {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const hitSink = ctsView.showSinks
        ? ctsPackStore.findNearestSink(ux, uy, Math.max(10, 14 * k), ctsView, ctsSubtreeNodeIds)
        : null
      const targetSink = hitSink ?? ctsMacroOutlineMap.get(macro.inst_name)?.primarySinkIdx ?? null
      if (targetSink !== null) {
        const nextSink = ctsView.selectedSinkIdx === targetSink ? null : targetSink
        onCtsViewChange({ ...ctsView, selectedSinkIdx: nextSink })
        if (nextSink !== null) onOpenCtsDockTab?.('sinks')
      }
    }

    if (!toggle && tool === 'sandbox' && canWrite && nextSel.has(macro.inst_name)) {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const origins = new Map<string, MacroOrigin>()
      const moving: EffectiveMacroBox[] = []
      for (const name of nextSel) {
        const cur = sandbox.effectiveMacros.find(m => m.inst_name === name)
        if (cur && !cur.locked) {
          origins.set(name, { llx: cur.llx, lly: cur.lly, orient: cur.orient, halo_um: cur.halo_um })
          moving.push(cur)
        }
      }
      if (origins.size > 0) {
        const boxes = moving.map(macroBox)
        const pick = (better: (a: Box, b: Box) => boolean) => boxes.reduce((acc, b) => (better(b, acc) ? b : acc))
        const left = pick((a, b) => a.x0 < b.x0), right = pick((a, b) => a.x1 > b.x1)
        const bottom = pick((a, b) => a.y0 < b.y0), top = pick((a, b) => a.y1 > b.y1)
        const group: Box = { x0: left.x0, x1: right.x1, y0: bottom.y0, y1: top.y1, hl: left.hl, hr: right.hr, hb: bottom.hb, ht: top.ht }
        const statics = sandbox.effectiveMacros.filter(m => !origins.has(m.inst_name) && !m.unplaced).map(macroBox)
        const nextDrag: Extract<DragState, { kind: 'macro' }> = { kind: 'macro', startUmX: ux, startUmY: uy, origins, group, statics }
        const domNodes = new Map<string, SVGGElement[]>()
        const pushDom = (inst: string, el: SVGGElement) => {
          const arr = domNodes.get(inst)
          if (arr) arr.push(el)
          else domNodes.set(inst, [el])
        }
        const svgEl = svgRef.current
        if (svgEl) {
          const nodes = svgEl.querySelectorAll<SVGGElement>('.fp-macro-node[data-macro-inst]')
          for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i]
            const inst = el.dataset.macroInst
            if (inst && origins.has(inst)) pushDom(inst, el)
          }
        }
        const sizeMap = new Map<string, [number, number]>()
        for (let i = 0; i < moving.length; i++) {
          sizeMap.set(moving[i].inst_name, [moving[i].width, moving[i].height])
        }
        macroDragSessionRef.current = {
          drag: nextDrag,
          domNodes,
          sizeMap,
          lastOffsets: new Map(),
          lastNextPos: new Map(),
          moved: false,
        }
        setCanvasDrag(nextDrag)
        histRef.current.inDrag = true
        histRef.current.dragPushed = false
      }
    }
  }

  /** Nearest snap target for the moving group along one axis: edge/centre alignment, halo-to-halo abutment, die edges. */
  function findSnap(axis: 'x' | 'y', drag: Extract<DragState, { kind: 'macro' }>, dx: number, dy: number): SnapHit | null {
    const g = drag.group
    const cur = axis === 'x' ? dx : dy
    const [a0, a1] = axis === 'x' ? [g.x0, g.x1] : [g.y0, g.y1]
    const [gLo, gHi] = axis === 'x' ? [g.hl, g.hr] : [g.hb, g.ht]
    const [p0, p1] = axis === 'x' ? [g.y0 + dy, g.y1 + dy] : [g.x0 + dx, g.x1 + dx]
    const [pLo, pHi] = axis === 'x' ? [g.hb, g.ht] : [g.hl, g.hr]
    const state: { best: SnapHit | null } = { best: null }
    const limit = SNAP_PX * k
    const consider = (offset: number, line: number, kind: SnapHit['kind'], span: [number, number]) => {
      const dist = Math.abs(offset - cur)
      if (dist <= limit && (!state.best || dist < state.best.dist)) state.best = { offset, dist, line, kind, span }
    }
    for (const sb of drag.statics) {
      const [s0, s1] = axis === 'x' ? [sb.x0, sb.x1] : [sb.y0, sb.y1]
      const [sLo, sHi] = axis === 'x' ? [sb.hl, sb.hr] : [sb.hb, sb.ht]
      const [q0, q1] = axis === 'x' ? [sb.y0, sb.y1] : [sb.x0, sb.x1]
      const [qLo, qHi] = axis === 'x' ? [sb.hb, sb.ht] : [sb.hl, sb.hr]
      const union: [number, number] = [Math.min(p0, q0), Math.max(p1, q1)]
      consider(s0 - a0, s0, 'align', union)
      consider(s1 - a1, s1, 'align', union)
      consider((s0 + s1) / 2 - (a0 + a1) / 2, (s0 + s1) / 2, 'align', union)
      if (p0 - pLo < q1 + qHi && p1 + pHi > q0 - qLo) {
        const overlap: [number, number] = Math.max(p0, q0) < Math.min(p1, q1) ? [Math.max(p0, q0), Math.min(p1, q1)] : union
        consider(s0 - sLo - gHi - a1, s0 - sLo, 'abut', overlap)
        consider(s1 + sHi + gLo - a0, s1 + sHi, 'abut', overlap)
      }
    }
    const [d0, d1] = axis === 'x' ? [x0, x1] : [y0, y1]
    consider(d0 - a0, d0, 'die', [p0, p1])
    consider(d1 - a1, d1, 'die', [p0, p1])
    return state.best
  }

  function updateBoundDrag(
    drag: Extract<DragState, { kind: 'bound-draw' | 'bound-move' | 'bound-resize' }>,
    clientX: number,
    clientY: number,
    altKey: boolean,
  ) {
    const [rawX, rawY] = clientToUm(clientX, clientY)
    const q = (v: number) => (altKey ? Number(v.toFixed(2)) : Number((Math.round(v * 10) / 10).toFixed(2)))
    const ux = q(rawX)
    const uy = q(rawY)
    if (drag.kind === 'bound-draw') {
      if (!drag.moved && Math.hypot(ux - drag.startUmX, uy - drag.startUmY) > Math.max(0.5, 4 * k)) drag.moved = true
      drag.curUmX = ux
      drag.curUmY = uy
      setBoundDrawDraft([
        Math.min(drag.startUmX, ux),
        Math.min(drag.startUmY, uy),
        Math.max(drag.startUmX, ux),
        Math.max(drag.startUmY, uy),
      ])
      return
    }
    if (drag.kind === 'bound-move') {
      const dx = q(ux - drag.startUmX)
      const dy = q(uy - drag.startUmY)
      if (!drag.moved && Math.hypot(dx, dy) > Math.max(0.2, 2.5 * k)) drag.moved = true
      if (!drag.moved) return
      const nextPoints = translateBoundPoints(drag.origPoints, dx, dy)
      const nextExtra = drag.origExtra?.map(ep => translateBoundPoints(ep, dx, dy))
      setBoundTransformDraft({ boundId: drag.boundId, points: nextPoints, extra_polygons: nextExtra })
      return
    }
    if (drag.kind === 'bound-resize') {
      drag.moved = true
      const minSize = Math.max(2, Number((6 * k).toFixed(1)))
      const nextPoints = resizeRectFromHandle(drag.origBbox, drag.handle, ux, uy, minSize)
      setBoundTransformDraft({ boundId: drag.boundId, points: nextPoints })
    }
  }

  function computeUtilDragFrame(
    drag: UtilDragState,
    clientX: number,
    clientY: number,
    altKey: boolean,
  ): {
    rectDraft?: [number, number, number, number]
    transformDraft?: UtilProbeTransformDraft
  } {
    const [rawX, rawY] = clientToUm(clientX, clientY)
    const q = (v: number) => (altKey ? Number(v.toFixed(2)) : Number((Math.round(v * 10) / 10).toFixed(2)))
    const ux = q(rawX)
    const uy = q(rawY)
    if (drag.kind === 'util-rect-draw') {
      if (!drag.moved && Math.hypot(ux - drag.startUmX, uy - drag.startUmY) > Math.max(0.5, 4 * k)) drag.moved = true
      drag.curUmX = ux
      drag.curUmY = uy
      return {
        rectDraft: [
          Math.min(drag.startUmX, ux),
          Math.min(drag.startUmY, uy),
          Math.max(drag.startUmX, ux),
          Math.max(drag.startUmY, uy),
        ],
      }
    }
    if (drag.kind === 'util-move') {
      const dx = q(ux - drag.startUmX)
      const dy = q(uy - drag.startUmY)
      if (!drag.moved && Math.hypot(dx, dy) > Math.max(0.2, 2.5 * k)) drag.moved = true
      if (!drag.moved) return {}
      return {
        transformDraft: {
          probeId: drag.probeId,
          points: translateBoundPoints(drag.origPoints, dx, dy),
        },
      }
    }
    if (drag.kind === 'util-poly-edge') {
      const targetCoord = drag.isVert ? ux : uy
      if (!drag.moved && Math.abs(targetCoord - drag.origCoord) > Math.max(0.15, 2 * k)) drag.moved = true
      if (!drag.moved) return {}
      const res = moveRoiEdge(drag.origPoints, drag.edgeIndex, targetCoord, altKey ? 0 : 0.1)
      return {
        transformDraft: { probeId: drag.probeId, points: res.points },
      }
    }
    if (drag.kind === 'util-poly-vertex') {
      if (!drag.moved && Math.hypot(ux - drag.origX, uy - drag.origY) > Math.max(0.15, 2 * k)) drag.moved = true
      if (!drag.moved) return {}
      const res = moveRoiCornerVertex(drag.origPoints, drag.vertexIndex, ux, uy)
      return {
        transformDraft: { probeId: drag.probeId, points: res.points },
      }
    }
    drag.moved = true
    const minSize = Math.max(1, Number((5 * k).toFixed(1)))
    const nextPoints = resizeRectFromHandle(drag.origBbox, drag.handle, ux, uy, minSize)
    return {
      transformDraft: { probeId: drag.probeId, points: nextPoints },
    }
  }

  function updateUtilDrag(
    drag: UtilDragState,
    clientX: number,
    clientY: number,
    altKey: boolean,
  ) {
    // Coalesce high-frequency pointer moves into at most one React commit per animation frame
    pendingUtilDragRef.current = { drag, clientX, clientY, altKey }
    if (utilDragRafRef.current !== null) return
    utilDragRafRef.current = window.requestAnimationFrame(() => {
      utilDragRafRef.current = null
      const pending = pendingUtilDragRef.current
      pendingUtilDragRef.current = null
      if (!pending || dragRef.current !== pending.drag) return
      const res = computeUtilDragFrame(pending.drag, pending.clientX, pending.clientY, pending.altKey)
      if (res.rectDraft) {
        utilDraftStore.setRectDraft(res.rectDraft)
      } else if (res.transformDraft) {
        utilDraftStore.setTransformDraft(res.transformDraft)
      }
    })
  }

  function updateBlockageOrHaloDrag(
    drag: Extract<DragState, { kind: 'blockage-draw' | 'blockage-move' | 'blockage-resize' | 'halo-resize' }>,
    clientX: number,
    clientY: number,
    altKey: boolean,
    shiftKey: boolean,
  ) {
    const [rawX, rawY] = clientToUm(clientX, clientY)
    const step = !altKey && snapUm > 0 ? snapUm : 0.1
    const q = (v: number) => (altKey ? Number(v.toFixed(2)) : Number((Math.round(v / step) * step).toFixed(2)))
    const ux = q(rawX)
    const uy = q(rawY)
    if (drag.kind === 'blockage-draw') {
      if (!drag.moved && Math.hypot(ux - drag.startUmX, uy - drag.startUmY) > Math.max(0.5, 4 * k)) drag.moved = true
      drag.curUmX = ux
      drag.curUmY = uy
      setBlockageDrawDraft([
        Math.min(drag.startUmX, ux),
        Math.min(drag.startUmY, uy),
        Math.max(drag.startUmX, ux),
        Math.max(drag.startUmY, uy),
      ])
      return
    }
    if (drag.kind === 'blockage-move') {
      const dx = q(ux - drag.startUmX)
      const dy = q(uy - drag.startUmY)
      if (!drag.moved && Math.hypot(dx, dy) > Math.max(0.2, 2.5 * k)) drag.moved = true
      if (!drag.moved) return
      setBlockageTransformDraft({
        blockageId: drag.blockageId,
        points: translateBlockagePoints(drag.origPoints, dx, dy),
      })
      return
    }
    if (drag.kind === 'blockage-resize') {
      drag.moved = true
      const minSize = Math.max(2, Number((6 * k).toFixed(1)))
      const [nx0, ny0, nx1, ny1] = resizeBlockageBbox(drag.origBbox, drag.handle, ux, uy, minSize)
      setBlockageTransformDraft({
        blockageId: drag.blockageId,
        points: makeRectPoints(nx0, ny0, nx1, ny1),
      })
      return
    }
    if (drag.kind === 'halo-resize') {
      drag.moved = true
      const [mx0, my0, mx1, my1] = drag.macroBbox
      const nextHalo: [number, number, number, number] = [...drag.origHalo]
      let margin = 0
      if (drag.edge === 'left') margin = Math.max(0, Math.min(500, q(mx0 - rawX)))
      else if (drag.edge === 'right') margin = Math.max(0, Math.min(500, q(rawX - mx1)))
      else if (drag.edge === 'bottom') margin = Math.max(0, Math.min(500, q(my0 - rawY)))
      else margin = Math.max(0, Math.min(500, q(rawY - my1)))
      if (shiftKey) {
        nextHalo[0] = margin
        nextHalo[1] = margin
        nextHalo[2] = margin
        nextHalo[3] = margin
      } else {
        const idx = drag.edge === 'left' ? 0 : drag.edge === 'bottom' ? 1 : drag.edge === 'right' ? 2 : 3
        nextHalo[idx] = margin
      }
      setHaloResizeDraft({
        instName: drag.instName,
        edge: drag.edge,
        uniform: shiftKey,
        halo_um: nextHalo,
      })
    }
  }

  function onMouseMove(e: MouseEvent<SVGSVGElement>) {
    pointerInsideRef.current = true
    if (flowDragRef.current) return
    const [ux, uy] = clientToUm(e.clientX, e.clientY)
    const coordDigits = k < 0.05 ? 3 : k < 0.5 ? 2 : 1
    if (readoutRef.current) readoutRef.current.textContent = `${ux.toFixed(coordDigits)}, ${uy.toFixed(coordDigits)}`
    if (densityReadoutRef.current) {
      if (densityDeltaResult) {
        const dd = sampleDensityDeltaAtUm(densityDeltaResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = dd !== null ? `${dd > 0 ? '+' : ''}${dd}%p` : '—'
      } else if (routingHeatmapResult && routingPackStore) {
        const rd = routingPackStore.sampleAtUm(routingHeatmapResult.layer.id, ux, uy)
        densityReadoutRef.current.textContent = rd !== null ? `${rd}%` : '—'
      } else if (densityMapResult?.vtBreakdown) {
        const vb = densityMapResult.vtBreakdown
        const vt = sampleVtAtUm(densityMapResult, scene.die_bbox, ux, uy)
        if (vt !== null) {
          const tag = vt.status === 'over'
            ? (vt.deltaPct > 0 ? ` (목표 +${formatVtPct(vt.deltaPct)}%p)` : ' (목표 도달)')
            : vt.status === 'near'
              ? ' (목표 근접)'
              : ''
          if (vb.splitLlp) {
            if (vb.focusClass !== 'all') {
              const clsLabel = VT_DETAIL_CLASS_MAP[vb.focusClass].label
              const focusTag = isVtLvtFocus(vb.focusClass) ? tag : ''
              densityReadoutRef.current.textContent = `${clsLabel} ${vt.focusValPct}%${focusTag} · L ${vt.lvtReg}+${vt.lvtLlp}% · R ${vt.rvtReg}+${vt.rvtLlp}% · H ${vt.hvtReg}+${vt.hvtLlp}%`
            } else {
              densityReadoutRef.current.textContent = `L ${vt.lvtReg}+${vt.lvtLlp}%${tag} · R ${vt.rvtReg}+${vt.rvtLlp}% · H ${vt.hvtReg}+${vt.hvtLlp}%`
            }
          } else {
            densityReadoutRef.current.textContent = `L ${vt.lvt}%${tag} · R ${vt.rvt}% · H ${vt.hvt}%`
          }
        } else {
          densityReadoutRef.current.textContent = '—'
        }
      } else if (densityMapResult?.driveBreakdown) {
        const drv = sampleDriveDetailAtUm(densityMapResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = drv !== null
          ? `D4+밀도 ${drv.d4AreaDensityPct}% (셀 ${drv.cellUtilPct}% × D4+ ${drv.d4Plus}%${drv.d8Plus !== null && drv.d8Plus > 0 ? `, D8+ ${drv.d8Plus}%` : ''}) · ${drv.meanX.toFixed(1)}x${drv.modulePowerMw !== null ? ` · ${drv.modulePowerMw}mW` : ''}`
          : '—'
      } else if (densityMapResult) {
        const d = sampleDensityAtUm(densityMapResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = d !== null ? `${d}%` : '—'
      }
    }
    const drag = dragRef.current
    if (!drag) {
      if (tool === 'util' || tool === 'capture') {
        cancelNetRouteHoverRaf()
        clearHoveredNetRoute()
        return
      }
      if (tool === 'ruler') {
        cancelNetRouteHoverRaf()
        clearHoveredNetRoute()
        const snapLimit = 10 * k
        if (rulerSubMode === 'chop') {
          const hit = findClosestRulerHit(ux, uy, rulers, Math.max(8 * k, 0.5))
          setChopHover(hit ? { rulerId: hit.ruler.id, x: hit.x, y: hit.y, t: hit.t } : null)
          if (rulerSnapPreview) setRulerSnapPreview(null)
        } else {
          if (chopHover) setChopHover(null)
          if (rulerDraft?.clickMode) {
            rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
            const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
            setRulerDraft(prev => prev ? { ...prev, x2: res.x, y2: res.y, manhattan: res.manhattan } : null)
            setRulerSnapPreview(res.snap.snapped ? res.snap : null)
          } else {
            const sp = snapRulerPoint(ux, uy, rulerObstacles, rulers, snapLimit, rulerSnapOn && !e.altKey)
            setRulerSnapPreview(sp.snapped ? sp : null)
          }
        }
        return
      }
      if (ctsActive && ctsPackStore && ctsView?.showSinks && tool === 'inspect' && hoveredPinId === null) {
        cancelNetRouteHoverRaf()
        clearHoveredCell()
        clearHoveredNetRoute()
        const hit = ctsPackStore.findNearestSink(ux, uy, Math.max(8, 12 * k), ctsView, ctsSubtreeNodeIds)
        if (hit !== ctsHoveredSinkIdx) onCtsHoverSink?.(hit)
        if (hit !== null && stageRef.current) {
          const r = stageRef.current.getBoundingClientRect()
          setSinkTipPos({ x: e.clientX - r.left, y: e.clientY - r.top })
        } else if (sinkTipPos) {
          setSinkTipPos(null)
        }
        return
      }
      if (ctsLongestSinksActive && ctsPackStore && tool === 'inspect' && hoveredPinId === null) {
        const hit = ctsPackStore.findNearestSinkForClockMap(ux, uy, Math.max(6, 10 * k), ctsLongestPathSinkClockMap)
        if (hit !== null) {
          cancelNetRouteHoverRaf()
          clearHoveredCell()
          clearHoveredNetRoute()
          if (hit !== ctsHoveredSinkIdx) onCtsHoverSink?.(hit)
          if (stageRef.current) {
            const r = stageRef.current.getBoundingClientRect()
            setSinkTipPos({ x: e.clientX - r.left, y: e.clientY - r.top })
          }
          return
        }
        if (ctsHoveredSinkIdx !== null) onCtsHoverSink?.(null)
        if (sinkTipPos) setSinkTipPos(null)
      }
      if (sinkTipPos) {
        setSinkTipPos(null)
      }
      const targetEl = e.target as Element | null
      if (targetEl?.closest('.fp-macro-node, .fp-io-pin, .fp-pt-paths-layer, .fp-drive-hs-pin')) {
        cancelNetRouteHoverRaf()
        clearHoveredCell()
        clearHoveredNetRoute()
        if (hoveredDriveBinRef.current !== -1) {
          hoveredDriveBinRef.current = -1
          setHoveredDrive(null)
        }
        return
      }
      pointerRef.current = { x: e.clientX, y: e.clientY }
      const canProbeNetRoute =
        tool === 'inspect'
        && !ctsActive
        && !boundDrawMode
        && !blockageDrawKind
        && arrowPanRef.current.keys.size === 0
        && performance.now() >= cameraMovingUntilRef.current
      if (!canProbeNetRoute) {
        cancelNetRouteHoverRaf()
        clearHoveredNetRoute()
      }
      // Update floating Drive Strength cursor popover (O(1) bin lookup, re-renders only on bin change)
      if (
        densityMapResult?.driveBreakdown
        && !ctsActive
        && tool === 'inspect'
        && arrowPanRef.current.keys.size === 0
        && performance.now() >= cameraMovingUntilRef.current
      ) {
        const [dx0, dy0, dx1, dy1] = scene.die_bbox
        const insideDie = ux >= dx0 && ux <= dx1 && uy >= dy0 && uy <= dy1
        if (insideDie) {
          const bx = Math.max(0, Math.min(densityMapResult.cols - 1, Math.floor(((ux - dx0) / Math.max(1e-6, dx1 - dx0)) * densityMapResult.cols)))
          const by = Math.max(0, Math.min(densityMapResult.rows - 1, Math.floor(((uy - dy0) / Math.max(1e-6, dy1 - dy0)) * densityMapResult.rows)))
          const bi = by * densityMapResult.cols + bx
          if (bi !== hoveredDriveBinRef.current) {
            const detail = sampleDriveDetailAtUm(densityMapResult, scene.die_bbox, ux, uy)
            hoveredDriveBinRef.current = detail ? bi : -1
            setHoveredDrive(detail)
          } else if (hoveredDriveBinRef.current !== -1) {
            placePopover()
          }
        } else if (hoveredDriveBinRef.current !== -1) {
          hoveredDriveBinRef.current = -1
          setHoveredDrive(null)
        }
      } else if (hoveredDriveBinRef.current !== -1) {
        hoveredDriveBinRef.current = -1
        setHoveredDrive(null)
      }
      const canProbeCell =
        cellHoverZoomReady
        && arrowPanRef.current.keys.size === 0
        && performance.now() >= cameraMovingUntilRef.current
      if (!canProbeCell) {
        clearHoveredCell()
      }
      if (!canProbeNetRoute && !canProbeCell) {
        return
      }
      placePopover()
      // Coalesce both wire hit-testing and cell hit-testing into a single rAF per frame
      // (avoids synchronous 100k-wire spatial probes on every raw mousemove during high-Hz pointer motion).
      if (canProbeNetRoute) {
        pendingNetRouteHoverUmRef.current = [ux, uy]
        if (netRouteHoverRafRef.current === null) {
          netRouteHoverRafRef.current = window.requestAnimationFrame(() => {
            netRouteHoverRafRef.current = null
            const pt = pendingNetRouteHoverUmRef.current
            pendingNetRouteHoverUmRef.current = null
            if (!pt || !pointerInsideRef.current || dragRef.current || flowDragRef.current || arrowPanRef.current.keys.size > 0) return
            if (performance.now() < cameraMovingUntilRef.current) return
            const cb = hoverCallbacksRef.current
            if (cb.probeNetRouteHover(pt[0], pt[1])) {
              cb.clearHoveredCell()
              if (hoveredDriveBinRef.current !== -1) {
                hoveredDriveBinRef.current = -1
                cb.setHoveredDrive(null)
              }
              cb.placePopover()
              return
            }
            if (!cb.cellHoverZoomReady) return
            const curHover = hoveredCellRef.current
            if (
              curHover
              && pt[0] >= curHover.hit.llx
              && pt[0] <= curHover.hit.llx + curHover.hit.width
              && pt[1] >= curHover.hit.lly
              && pt[1] <= curHover.hit.lly + curHover.hit.height
            ) {
              cb.placePopover()
              return
            }
            probeHoveredCellAtRef.current(pt[0], pt[1])
          })
        }
        return
      }
      const curHover = hoveredCellRef.current
      if (
        curHover
        && ux >= curHover.hit.llx
        && ux <= curHover.hit.llx + curHover.hit.width
        && uy >= curHover.hit.lly
        && uy <= curHover.hit.lly + curHover.hit.height
      ) {
        placePopover()
        return
      }
      pendingHoverUmRef.current = [ux, uy]
      if (cellHoverMoveRafRef.current === null) {
        cellHoverMoveRafRef.current = window.requestAnimationFrame(() => {
          cellHoverMoveRafRef.current = null
          const pt = pendingHoverUmRef.current
          pendingHoverUmRef.current = null
          if (!pt || dragRef.current || flowDragRef.current || arrowPanRef.current.keys.size > 0) return
          if (performance.now() < cameraMovingUntilRef.current) return
          probeHoveredCellAtRef.current(pt[0], pt[1])
        })
      }
      return
    }
    if (drag.kind === 'ruler-draw') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) > 4) drag.moved = true
      rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
      const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, e.shiftKey, e.altKey)
      setRulerDraft({ x1: drag.x1, y1: drag.y1, x2: res.x, y2: res.y, manhattan: res.manhattan, clickMode: false })
      setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      return
    }
    if (drag.kind === 'ruler-chop') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) > 4) drag.moved = true
      if (drag.moved) {
        setChopBox({ x1: drag.startUmX, y1: drag.startUmY, x2: ux, y2: uy })
        if (chopHover) setChopHover(null)
      }
      return
    }
    if (drag.kind === 'pan') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 3) drag.moved = true
      if (drag.moved) cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + 220)
      pendingPanRef.current = {
        panX: drag.origPan.x - (e.clientX - drag.startX) * drag.umPerPx,
        panY: drag.origPan.y - (e.clientY - drag.startY) * drag.umPerPx,
      }
      if (panRafRef.current === null) {
        panRafRef.current = window.requestAnimationFrame(() => {
          panRafRef.current = null
          const p = pendingPanRef.current
          pendingPanRef.current = null
          if (p) {
            if (driveLiveCamera) {
              const curZoom = getEffectiveCamera ? getEffectiveCamera().zoom : view.zoom
              driveLiveCamera({ zoom: curZoom, panX: p.panX, panY: p.panY }, { scheduleSettle: false })
            } else {
              setView(prev => (prev.panX === p.panX && prev.panY === p.panY ? prev : { ...prev, panX: p.panX, panY: p.panY }))
            }
          }
        })
      }
      return
    }
    if (drag.kind === 'zoom-box') {
      updateZoomBox(drag, e.clientX, e.clientY)
      return
    }
    if (drag.kind === 'capture-box') {
      updateCaptureBox(drag, e.clientX, e.clientY)
      return
    }
    if (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize') {
      updateBoundDrag(drag, e.clientX, e.clientY, e.altKey)
      return
    }
    if (
      drag.kind === 'util-rect-draw'
      || drag.kind === 'util-move'
      || drag.kind === 'util-resize'
      || drag.kind === 'util-poly-edge'
      || drag.kind === 'util-poly-vertex'
    ) {
      // Handled exclusively by the window mousemove listener to avoid duplicate updates per event
      return
    }
    if (
      drag.kind === 'blockage-draw'
      || drag.kind === 'blockage-move'
      || drag.kind === 'blockage-resize'
      || drag.kind === 'halo-resize'
    ) {
      updateBlockageOrHaloDrag(drag, e.clientX, e.clientY, e.altKey, e.shiftKey)
      return
    }
    if (drag.kind === 'marquee') {
      const stage = stageRef.current
      const box = marqueeRef.current
      if (!stage || !box) return
      if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) <= 3) return
      drag.moved = true
      const r = stage.getBoundingClientRect()
      const left = Math.min(drag.startX, e.clientX) - r.left
      const top = Math.min(drag.startY, e.clientY) - r.top
      const enclose = e.clientX >= drag.startX
      box.style.display = 'block'
      box.style.transform = `translate(${left}px, ${top}px)`
      box.style.width = `${Math.abs(e.clientX - drag.startX)}px`
      box.style.height = `${Math.abs(e.clientY - drag.startY)}px`
      if ((drag.target === 'cells' || (drag.target === 'auto' && cellHoverZoomReady)) && cellPackStore && cellHoverLayers.nodeIdSets.length > 0 && !ctsActive && !boundDrawMode) {
        box.dataset.mode = enclose ? 'cell-enclose' : 'cell-touch'
        box.dataset.labelPos = top < 26 ? 'inside' : 'above'
        const runCount = (endX: number, endY: number, isEnclose: boolean) => {
          marqueeCountTsRef.current = performance.now()
          const [ax, ay] = clientToUm(drag.startX, drag.startY)
          const [bx, by] = clientToUm(endX, endY)
          const { count, missingChunks } = cellPackStore.countCellsInRectDetailed(
            Math.min(ax, bx),
            Math.min(ay, by),
            Math.max(ax, bx),
            Math.max(ay, by),
            { nodeIdLayers: cellHoverLayers.nodeIdSets, kindMask: cellKindMask, enclose: isEnclose, maxCount: MAX_MULTI_SELECT_CELLS + 1 },
          )
          const capped = count > MAX_MULTI_SELECT_CELLS
          const displayCount = capped ? `${MAX_MULTI_SELECT_CELLS.toLocaleString()}+` : count.toLocaleString()
          if (missingChunks.length > 0 && !capped) {
            cellPackStore.ensureVisibleChunks(missingChunks, scheduleCellPackRev)
            box.dataset.label = `${isEnclose ? '포함' : '걸침'} ${displayCount}+ cells (로딩 중)`
          } else {
            box.dataset.label = `${isEnclose ? '포함' : '걸침'} ${displayCount} cells`
          }
        }
        const now = performance.now()
        const elapsed = now - marqueeCountTsRef.current
        if (elapsed >= 48) {
          if (marqueeCountTimerRef.current !== null) {
            window.clearTimeout(marqueeCountTimerRef.current)
            marqueeCountTimerRef.current = null
          }
          runCount(e.clientX, e.clientY, enclose)
        } else {
          if (marqueeCountTimerRef.current !== null) window.clearTimeout(marqueeCountTimerRef.current)
          const curX = e.clientX
          const curY = e.clientY
          const curEnclose = enclose
          marqueeCountTimerRef.current = window.setTimeout(() => {
            marqueeCountTimerRef.current = null
            if (dragRef.current !== drag) return
            runCount(curX, curY, curEnclose)
          }, Math.max(12, 48 - elapsed))
        }
      } else {
        box.dataset.mode = enclose ? 'enclose' : 'touch'
        delete box.dataset.label
        delete box.dataset.labelPos
      }
      return
    }
    // Macro drag is handled exclusively by the window mousemove listener so crossing floating HUDs/edges never drops grab
    if (drag.kind === 'macro') return
  }

  function stopDrag(clientX?: number, clientY?: number, altKey = false, shiftKey = false, button?: number) {
    const drag = dragRef.current
    if (drag?.kind === 'zoom-box' && button !== undefined && button !== 2) return
    if (drag?.kind === 'macro' && button !== undefined && button !== 0) return
    const narrow = narrowRef.current
    setCanvasDrag(null)
    narrowRef.current = null
    histRef.current.inDrag = false
    if (narrow && clientX !== undefined && clientY !== undefined && Math.hypot(clientX - narrow.x, clientY - narrow.y) <= 3) {
      setSelectedSet(new Set([narrow.name]))
      onSelectInst(narrow.name)
    }
    if (guides.length) setGuides([])
    if (!drag) return
    if (drag.kind === 'macro') {
      const session = macroDragSessionRef.current?.drag === drag ? macroDragSessionRef.current : null
      if (session && clientX !== undefined && clientY !== undefined) {
        applyMacroDragFrame(drag, clientX, clientY, altKey)
      }
      clearLiveMacroDragDom()
      macroDragSessionRef.current = null
      const willCommit = Boolean(session && session.moved && session.lastNextPos.size > 0)
      flylineOverlayRef?.current?.redrawLiveDrag(null, willCommit ? { skipDraw: true } : undefined)
      if (willCommit && session) {
        const next = new Map(overrides)
        for (const [name, orig] of drag.origins.entries()) {
          const pos = session.lastNextPos.get(name)
          if (!pos) continue
          const prevOv = next.get(name)
          let stillUnplaced = Boolean(prevOv?.unplaced)
          if (stillUnplaced) {
            const sz = session.sizeMap.get(name)
            if (sz) {
              const [mow, moh] = orientedSize(sz[0], sz[1], orig.orient)
              const mcx = pos.llx + mow * 0.5
              const mcy = pos.lly + moh * 0.5
              if (mcx >= x0 && mcx <= x1 && mcy >= y0 && mcy <= y1) {
                stillUnplaced = false
              }
            }
          }
          next.set(name, {
            inst_name: name,
            llx: pos.llx,
            lly: pos.lly,
            orient: orig.orient,
            halo_um: prevOv?.halo_um ?? orig.halo_um,
            locked: false,
            ...(stillUnplaced ? { unplaced: true } : {}),
          })
        }
        onOverridesChange(next)
      }
      flushLiveCamera?.()
      return
    }
    if (drag.kind === 'zoom-box') {
      hideMarquee()
      suppressContextMenuUntilRef.current = performance.now() + 300
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        finishZoomBox(drag, clientX, clientY)
      } else if (!drag.moved && clientX !== undefined && clientY !== undefined) {
        if (drag.contextMacroInst) {
          const curSel = currentSelection()
          if (!curSel.has(drag.contextMacroInst)) {
            setSelectedSet(new Set([drag.contextMacroInst]))
          }
          onSelectInst(drag.contextMacroInst)
          onStageContextMenu?.({ clientX, clientY, macroInst: drag.contextMacroInst })
        } else {
          onStageContextMenu?.({ clientX, clientY })
        }
      }
      return
    }
    if (drag.kind === 'capture-box') {
      hideMarquee()
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        finishCaptureBox(drag, clientX, clientY)
      }
      return
    }
    if (drag.kind === 'bound-draw') {
      const [bx0, by0, bx1, by1] = [
        Math.min(drag.startUmX, drag.curUmX),
        Math.min(drag.startUmY, drag.curUmY),
        Math.max(drag.startUmX, drag.curUmX),
        Math.max(drag.startUmY, drag.curUmY),
      ]
      setBoundDrawDraft(null)
      if (drag.moved && bx1 - bx0 >= 1 && by1 - by0 >= 1) {
        onFinishDrawBound?.([
          Number(bx0.toFixed(2)),
          Number(by0.toFixed(2)),
          Number(bx1.toFixed(2)),
          Number(by1.toFixed(2)),
        ])
      }
      return
    }
    if (drag.kind === 'bound-move' || drag.kind === 'bound-resize') {
      const draft = boundTransformDraftRef.current
      setBoundTransformDraft(null)
      if (drag.moved && draft && draft.boundId === drag.boundId) {
        onUpdateUserBoundGeometry?.(draft.boundId, draft.points, draft.extra_polygons)
      }
      return
    }
    if (drag.kind === 'util-rect-draw') {
      cancelPendingUtilDrag()
      if (clientX !== undefined && clientY !== undefined) {
        computeUtilDragFrame(drag, clientX, clientY, altKey)
      }
      const [bx0, by0, bx1, by1] = [
        Math.min(drag.startUmX, drag.curUmX),
        Math.min(drag.startUmY, drag.curUmY),
        Math.max(drag.startUmX, drag.curUmX),
        Math.max(drag.startUmY, drag.curUmY),
      ]
      utilDraftStore.setRectDraft(null)
      if (drag.moved && bx1 - bx0 >= 0.5 && by1 - by0 >= 0.5) {
        onAddUtilProbe?.(
          'rect',
          rectToPolygon(
            Number(bx0.toFixed(2)),
            Number(by0.toFixed(2)),
            Number(bx1.toFixed(2)),
            Number(by1.toFixed(2)),
          ),
        )
      }
      return
    }
    if (
      drag.kind === 'util-move'
      || drag.kind === 'util-resize'
      || drag.kind === 'util-poly-edge'
      || drag.kind === 'util-poly-vertex'
    ) {
      cancelPendingUtilDrag()
      const flushed = clientX !== undefined && clientY !== undefined
        ? computeUtilDragFrame(drag, clientX, clientY, altKey).transformDraft
        : undefined
      const draft = flushed ?? utilDraftStore.getSnapshot().transformDraft
      utilDraftStore.setTransformDraft(null)
      if (drag.moved && draft && draft.probeId === drag.probeId) {
        onUpdateUtilProbePoints?.(draft.probeId, draft.points)
      }
      return
    }
    if (drag.kind === 'blockage-draw') {
      const [bx0, by0, bx1, by1] = [
        Math.min(drag.startUmX, drag.curUmX),
        Math.min(drag.startUmY, drag.curUmY),
        Math.max(drag.startUmX, drag.curUmX),
        Math.max(drag.startUmY, drag.curUmY),
      ]
      setBlockageDrawDraft(null)
      if (drag.moved && bx1 - bx0 >= 2 && by1 - by0 >= 2 && onUserBlockagesChange) {
        const created = createNewBlockage(effectiveBlockagesRes.active, drag.blockageKind, bx0, by0, bx1, by1)
        onUserBlockagesChange(upsertUserBlockage(userBlockages || [], created))
        setSelectedBlockageId(created.id)
        setBlockageDrawKind(null)
      }
      return
    }
    if (drag.kind === 'blockage-move' || drag.kind === 'blockage-resize') {
      const draft = blockageTransformDraftRef.current
      setBlockageTransformDraft(null)
      if (drag.moved && draft && draft.blockageId === drag.blockageId && onUserBlockagesChange) {
        const cur = effectiveBlockagesRes.active.find(b => b.id === drag.blockageId)
        if (cur) {
          onUserBlockagesChange(upsertUserBlockage(userBlockages || [], { ...cur, points: draft.points }))
        }
      }
      return
    }
    if (drag.kind === 'halo-resize') {
      const draft = haloResizeDraftRef.current
      setHaloResizeDraft(null)
      if (drag.moved && draft && draft.instName === drag.instName) {
        const cur = sandbox.effectiveMacros.find(m => m.inst_name === drag.instName)
        if (cur) {
          const next = new Map(overrides)
          next.set(cur.inst_name, {
            inst_name: cur.inst_name,
            llx: cur.llx,
            lly: cur.lly,
            orient: cur.orient,
            halo_um: draft.halo_um,
            locked: cur.locked,
          })
          onOverridesChange(next)
        }
      }
      return
    }
    if (drag.kind === 'ruler-draw') {
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, shiftKey, altKey)
        const dist = res.manhattan
          ? Math.abs(res.x - drag.x1) + Math.abs(res.y - drag.y1)
          : Math.hypot(res.x - drag.x1, res.y - drag.y1)
        if (dist >= 0.2) {
          commitRulers(prev => [...prev, {
            id: makeRulerId(),
            x1: drag.x1,
            y1: drag.y1,
            x2: res.x,
            y2: res.y,
            manhattan: res.manhattan,
            autoChop: rulerAutoChop,
            channelsOnly: rulerChannelsOnly,
          }])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
      } else {
        setRulerDraft(prev => prev ? { ...prev, clickMode: true } : null)
      }
      return
    }
    if (drag.kind === 'ruler-chop') {
      setChopBox(null)
      if (clientX === undefined || clientY === undefined) return
      const [ux, uy] = clientToUm(clientX, clientY)
      if (drag.moved) {
        const { next, affected } = chopRulersByBox(rulers, drag.startUmX, drag.startUmY, ux, uy, makeRulerId)
        if (affected > 0) commitRulers(() => next)
      } else {
        const hit = findClosestRulerHit(ux, uy, rulers, Math.max(10 * k, 0.5))
        if (hit) {
          const pieces = splitRulerAtParam(hit.ruler, hit.t, rulerObstaclesFor(hit.ruler), rulerSnapOn ? 10 * k : 0, makeRulerId, hit.legIndex)
          if (pieces.length >= 2) {
            commitRulers(prev => prev.flatMap(r => r.id === hit.ruler.id ? pieces : [r]))
          }
        }
      }
      return
    }
    if (drag.kind === 'marquee') {
      hideMarquee()
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        mouseDownCellRef.current = null
        finishMarquee(drag, clientX, clientY)
      } else if (
        (drag.target === 'cells' || (drag.target === 'auto' && cellHoverZoomReady))
        && cellPackStore
        && cellHoverLayers.nodeIdSets.length > 0
        && clientX !== undefined
        && clientY !== undefined
      ) {
        const downCell = mouseDownCellRef.current
        mouseDownCellRef.current = null
        let hit = downCell?.hit ?? null
        let resolvedName = downCell?.resolvedName ?? null
        if (!hit) {
          const [ux, uy] = clientToUm(clientX, clientY)
          const found = cellPackStore.findCellAt(ux, uy, {
            nodeIdLayers: cellHoverLayers.nodeIdSets,
            kindMask: cellKindMask,
            padUm: Math.min(k * 1.5, cellPackStore.avgCellHeightUm * 0.45),
          })
          if (found) {
            hit = found.hit
            resolvedName = null
          }
        }
        if (hit) {
          clearSelection()
          selectSingleOrToggleCell(hit, resolvedName, true)
        } else if (!drag.additive) {
          clearCellSelection(true)
          clearSelection()
        }
      } else if (!drag.additive) {
        mouseDownCellRef.current = null
        clearSelection()
        if (!ctsActive && layers.halo && !boundDrawMode && !blockageDrawKind && !cellSelectMode && clientX !== undefined && clientY !== undefined) {
          const [ux, uy] = clientToUm(clientX, clientY)
          const hitBlk = findBlockageAtPoint(effectiveBlockagesRes.active, ux, uy)
          if (hitBlk) {
            setSelectedBlockageId(hitBlk.id)
          }
        }
      } else {
        mouseDownCellRef.current = null
      }
    } else if (drag.kind === 'pan' && drag.moved) {
      const flushed = flushPendingPan()
      mouseDownCellRef.current = null
      emitViewStateNow(flushed ? { ...currentViewStateRef.current, panX: flushed.panX, panY: flushed.panY } : currentViewStateRef.current)
      if (clientX !== undefined && clientY !== undefined) {
        pointerRef.current = { x: clientX, y: clientY }
      }
      markCameraMoving(220)
      if (pointerInsideRef.current) scheduleCellHoverSettleProbe(220, true)
    } else if (drag.kind === 'pan' && !drag.moved && drag.clearOnClick) {
      if (ctsPackStore && ctsView?.enabled && onCtsViewChange && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        if (ctsView.showSinks) {
          const hitSink = ctsPackStore.findNearestSink(ux, uy, Math.max(8, 13 * k), ctsView, ctsSubtreeNodeIds)
          if (hitSink !== null) {
            onCtsViewChange({ ...ctsView, selectedSinkIdx: ctsView.selectedSinkIdx === hitSink ? null : hitSink })
            if (ctsView.selectedSinkIdx !== hitSink) onOpenCtsDockTab?.('sinks')
            return
          }
        }
        if (ctsView.showClockCells) {
          const hitRadius = Math.max(8, 12 * k)
          let bestId: number | null = null
          let bestDist = hitRadius
          const nd = ctsPackStore.nodes
          const activeClockIds = ctsPackStore.resolveActiveClockIds(ctsView)
          for (let i = 0; i < nd.count; i++) {
            if (activeClockIds !== null && !activeClockIds.has(nd.clockId[i])) continue
            const d = Math.hypot(nd.xUm[i] - ux, nd.yUm[i] - uy)
            if (d < bestDist) {
              bestDist = d
              bestId = nd.nodeId[i]
            }
          }
          if (bestId !== null) {
            onCtsViewChange({ ...ctsView, selectedNodeId: ctsView.selectedNodeId === bestId ? null : bestId })
            return
          }
        }
        if (ctsView.selectedSinkIdx !== null) {
          onCtsViewChange({ ...ctsView, selectedSinkIdx: null })
        }
      } else if (ctsLongestSinksActive && ctsPackStore && ctsView && onCtsViewChange && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        const hitSink = ctsPackStore.findNearestSinkForClockMap(ux, uy, Math.max(7, 11 * k), ctsLongestPathSinkClockMap)
        if (hitSink !== null) {
          onCtsViewChange({ ...ctsView, selectedSinkIdx: ctsView.selectedSinkIdx === hitSink ? null : hitSink })
          return
        }
        if (ctsView.selectedSinkIdx !== null) {
          onCtsViewChange({ ...ctsView, selectedSinkIdx: null })
        }
      } else if (
        cellPackStore
        && cellHoverZoomReady
        && cellHoverLayers.nodeIdSets.length > 0
        && clientX !== undefined
        && clientY !== undefined
      ) {
        const downCell = mouseDownCellRef.current
        mouseDownCellRef.current = null
        let hit = downCell?.hit ?? null
        let resolvedName = downCell?.resolvedName ?? null
        if (!hit) {
          const [ux, uy] = clientToUm(clientX, clientY)
          const found = cellPackStore.findCellAt(ux, uy, {
            nodeIdLayers: cellHoverLayers.nodeIdSets,
            kindMask: cellKindMask,
            padUm: Math.min(k * 1.5, cellPackStore.avgCellHeightUm * 0.45),
          })
          if (found) {
            hit = found.hit
            resolvedName = null
          }
        }
        if (hit) {
          clearSelection()
          selectSingleOrToggleCell(hit, resolvedName, Boolean(drag.toggleCell))
          return
        }
        if (!drag.toggleCell) {
          clearCellSelection(true)
          clearSelection()
          if (!ctsActive && layers.halo && !boundDrawMode && !blockageDrawKind && !cellSelectMode) {
            const [ux, uy] = clientToUm(clientX, clientY)
            const hitBlk = findBlockageAtPoint(effectiveBlockagesRes.active, ux, uy)
            if (hitBlk) {
              setSelectedBlockageId(hitBlk.id)
              return
            }
          }
        }
        return
      } else if (!drag.toggleCell && (selectedCellsRef.current.size > 0 || highlightedCell)) {
        mouseDownCellRef.current = null
        clearCellSelection(true)
      }
      mouseDownCellRef.current = null
      if (!drag.toggleCell) clearSelection()
      if (!drag.toggleCell && !ctsActive && layers.halo && !boundDrawMode && !blockageDrawKind && !cellSelectMode && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        const hitBlk = findBlockageAtPoint(effectiveBlockagesRes.active, ux, uy)
        if (hitBlk) {
          setSelectedBlockageId(hitBlk.id)
        }
      }
    }
  }
  return {
    resolveLiveRulerEnd,
    hideMarquee,
    stopDrag,
    updateMacroDrag,
    updateZoomBox,
    updateCaptureBox,
    updateBoundDrag,
    updateUtilDrag,
    updateBlockageOrHaloDrag,
    rulerObstacles,
    rulerObstaclesFor,
    onCanvasMouseDown,
    onCanvasDoubleClick,
    onMouseMove,
    onMacroMouseDown,
    computedRulers,
    draftComputed,
    hasAutoChoppedRuler,
  }
}
