import { shortcutKey } from '@/lib/shortcuts'
import { changedEdits, describeEdits } from './editHistory'
import { useEffect, useRef } from 'react'
import { orientBoxInPlace, orientedSize, rotateOrient90, rotateOrientCw90, type BlockageKind, type EditableBlockage, type EffectiveMacroBox, type FloorplanScene, type MacroOverride } from '../floorplanApi'
import { computeSmartMacroAutoPlacement, computeUnplaceStaging } from '../command/macroPlacementSolver'
import type { PinPackStore } from '../pinPack'
import type { RoutingPackStore } from '../routingPack'
import { type CtsViewState } from '../ctsPack'
import { type RulerDragGuide, type RulerItem, type RulerSnapResult } from '../rulerGeometry'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import { ARROW_KEYS, MIN_ZOOM, type AlignEdge, type ArrowKey, type CanvasTool, type DragState } from './types'
import { macroBox, round2 } from './helpers'
import { type BlockageTransformDraft, type HaloResizeDraft } from './BlockageAndHaloOverlay'
import { deleteUserBlockage } from './blockageModel'
import { type SelectedCellItem } from './cellPaintOverlay'
import { useTranslation } from 'react-i18next'

export interface UseFloorplanSandboxTransformsParams {
  histRef: import("react").RefObject<import("./editHistory").CanvasEditHistory>
  canWrite: boolean
  overrides: Map<string, MacroOverride>
  onOverridesChange: (next: Map<string, MacroOverride>) => void
  setHistTick: import("react").Dispatch<import("react").SetStateAction<number>>
  activeTargets: EffectiveMacroBox[]
  tool: CanvasTool
  rulerSubMode: "measure" | "chop"
  rulerLastPtrRef: import("react").RefObject<{ clientX: number; clientY: number; } | null>
  dragRef: import("react").RefObject<DragState | null>
  clientToUm: (clientX: number, clientY: number) => [number, number]
  resolveLiveRulerEnd: (x1: number, y1: number, ux: number, uy: number, shiftKey: boolean, altKey: boolean) => import("../rulerGeometry").ResolvedRulerEnd
  setRulerDraft: import("react").Dispatch<import("react").SetStateAction<{ x1: number; y1: number; x2: number; y2: number; manhattan?: "hv" | "vh"; clickMode: boolean; } | null>>
  setRulerSnapPreview: import("react").Dispatch<import("react").SetStateAction<RulerSnapResult | null>>
  rulerDraft: { x1: number; y1: number; x2: number; y2: number; manhattan?: "hv" | "vh"; clickMode: boolean; } | null
  spaceRef: import("react").RefObject<boolean>
  svgRef: import("react").RefObject<SVGSVGElement | null>
  stopArrowPan: () => void
  arrowPanRef: import("react").RefObject<{ keys: Set<ArrowKey>; shift: boolean; rafId: number | null; holdSince: number; lastFrame: number; }>
  markCameraMoving: (cooldownMs?: number) => void
  pointerInsideRef: import("react").RefObject<boolean>
  scheduleCellHoverSettleProbe: (delayMs?: number, afterPaint?: boolean) => void
  panelRef: import("react").RefObject<HTMLDivElement | null>
  isPaneActive: boolean
  hideMarquee: () => void
  setCanvasDrag: (next: DragState | null) => void
  rulerGuideRef: import("react").RefObject<RulerDragGuide>
  chopBox: { x1: number; y1: number; x2: number; y2: number; } | null
  setChopBox: import("react").Dispatch<import("react").SetStateAction<{ x1: number; y1: number; x2: number; y2: number; } | null>>
  setRulerSubMode: import("react").Dispatch<import("react").SetStateAction<"measure" | "chop">>
  onToolChange: (tool: CanvasTool) => void
  selectedInst: string
  selectedSet: Set<string>
  clearSelection: () => void
  selectedCellsRef: import("react").RefObject<Map<string, SelectedCellItem>>
  highlightedCell: ResolvedCellNameEntry | null
  clearCellSelection: (syncExternal?: boolean) => void
  cellSelectMode: boolean
  setCellSelectMode: import("react").Dispatch<import("react").SetStateAction<boolean>>
  selectedModule: string
  selectedModules?: string[]
  onSelectedModulesChange?: (next: string[]) => void
  onFocusModule: (path: string) => void
  hoveredModule: string
  setHoveredModule: import("react").Dispatch<import("react").SetStateAction<string>>
  selectedBistGroup: string
  onSelectBistGroup: ((group: string) => void) | undefined
  selectedPtPathId: string
  setSelectedPtPathId: import("react").Dispatch<import("react").SetStateAction<string>>
  boundDrawMode: boolean
  setBoundDrawDraft: import("react").Dispatch<import("react").SetStateAction<[number, number, number, number] | null>>
  onCancelBoundDrawMode: (() => void) | undefined
  selectedUserBoundId: string | null
  onSelectUserBound: ((id: string | null) => void) | undefined
  blockageDrawKind: BlockageKind | null
  setBlockageDrawDraft: import("react").Dispatch<import("react").SetStateAction<[number, number, number, number] | null>>
  setBlockageDrawKind: (kind: BlockageKind | null) => void
  selectedBlockageId: string | null
  setSelectedBlockageId: (id: string | null) => void
  focusedLongestClockId: number | null
  setFocusedLongestClockId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  ctsView: CtsViewState | undefined
  onCtsViewChange: ((next: CtsViewState) => void) | undefined
  isFullscreen: boolean
  onToggleFullscreen: (() => void) | undefined
  undoRulers: () => void
  rulers: RulerItem[]
  commitRulers: (updater: (prev: RulerItem[]) => RulerItem[]) => void
  setView: import("react").Dispatch<import("react").SetStateAction<{ zoom: number; panX: number; panY: number; }>>
  selectedBlockage: EditableBlockage | null
  onUserBlockagesChange: ((next: EditableBlockage[]) => void) | undefined
  userBlockages: EditableBlockage[] | undefined
  snapUm: number
  stageSize: { w: number; h: number; }
  k: number
  startArrowPanLoop: () => void
  stopDrag: (clientX?: number, clientY?: number, altKey?: boolean, shiftKey?: boolean, button?: number) => void
  updateMacroDrag: (drag: Extract<DragState, { kind: "macro"; }>, clientX: number, clientY: number, altKey: boolean) => void
  updateZoomBox: (drag: Extract<DragState, { kind: "zoom-box"; }>, clientX: number, clientY: number) => void
  updateCaptureBox: (drag: Extract<DragState, { kind: "capture-box"; }>, clientX: number, clientY: number) => void
  onCaptureFullViewport?: () => void
  updateBoundDrag: (drag: Extract<DragState, { kind: "bound-draw" | "bound-move" | "bound-resize"; }>, clientX: number, clientY: number, altKey: boolean) => void
  updateUtilDrag: (drag: Extract<DragState, { kind: "util-rect-draw" | "util-move" | "util-resize" | "util-poly-edge" | "util-poly-vertex"; }>, clientX: number, clientY: number, altKey: boolean) => void
  updateBlockageOrHaloDrag: (drag: Extract<DragState, { kind: "blockage-draw" | "blockage-move" | "blockage-resize" | "halo-resize"; }>, clientX: number, clientY: number, altKey: boolean, shiftKey: boolean) => void
  utilDraftStore: import("./UtilProbeOverlay").UtilDraftStore
  onClearUtilProbes?: () => void
  selectedUtilProbeId?: string | null
  onSelectUtilProbe?: (id: string | null) => void
  onDeleteUtilProbe?: (id: string) => void
  isOffscreenCapture: boolean
  suppressContextMenuUntilRef: import("react").RefObject<number>
  setBoundTransformDraft: import("react").Dispatch<import("react").SetStateAction<{ boundId: string; points: [number, number][]; extra_polygons?: [number, number][][]; } | null>>
  setBlockageTransformDraft: import("react").Dispatch<import("react").SetStateAction<BlockageTransformDraft | null>>
  setHaloResizeDraft: import("react").Dispatch<import("react").SetStateAction<HaloResizeDraft | null>>
  allSelectedLocked: boolean
  channelGapUm: string
  scene: FloorplanScene
  pinPackStore?: PinPackStore | null
  routingPackStore?: RoutingPackStore | null
  baseW: number
  baseH: number
  centerX: number
  centerY: number
  sandbox: { effectiveMacros: EffectiveMacroBox[]; outOfBounds: Set<string>; overlapping: Set<string>; unplaced?: Set<string>; liveBist: import("../floorplanApi").BistGroupSummary[]; changedCount: number; lockedCount: number; unplacedCount?: number; }
  setSelectedSet: (next: Set<string>) => void
  onSelectInst: (inst: string) => void
  onSandboxNotice?: (msg: string | null) => void
  onHistoryNotice?: (msg: string) => void
  onUserBoundsChange?: (next: import('../boundCommands').UserFloorplanBound[]) => void
}

export function useFloorplanSandboxTransforms({
  histRef,
  canWrite,
  overrides,
  onOverridesChange,
  setHistTick,
  activeTargets,
  tool,
  rulerSubMode,
  rulerLastPtrRef,
  dragRef,
  clientToUm,
  resolveLiveRulerEnd,
  setRulerDraft,
  setRulerSnapPreview,
  rulerDraft,
  spaceRef,
  svgRef,
  stopArrowPan,
  arrowPanRef,
  markCameraMoving,
  pointerInsideRef,
  scheduleCellHoverSettleProbe,
  panelRef,
  isPaneActive,
  hideMarquee,
  setCanvasDrag,
  rulerGuideRef,
  chopBox,
  setChopBox,
  setRulerSubMode,
  onToolChange,
  selectedInst,
  selectedSet,
  clearSelection,
  selectedCellsRef,
  highlightedCell,
  clearCellSelection,
  cellSelectMode,
  setCellSelectMode,
  selectedModule,
  selectedModules = [],
  onSelectedModulesChange,
  onFocusModule,
  hoveredModule,
  setHoveredModule,
  selectedBistGroup,
  onSelectBistGroup,
  selectedPtPathId,
  setSelectedPtPathId,
  boundDrawMode,
  setBoundDrawDraft,
  onCancelBoundDrawMode,
  selectedUserBoundId,
  onSelectUserBound,
  blockageDrawKind,
  setBlockageDrawDraft,
  setBlockageDrawKind,
  selectedBlockageId,
  setSelectedBlockageId,
  focusedLongestClockId,
  setFocusedLongestClockId,
  ctsView,
  onCtsViewChange,
  isFullscreen,
  onToggleFullscreen,
  undoRulers,
  rulers,
  commitRulers,
  setView,
  selectedBlockage,
  onUserBlockagesChange,
  userBlockages,
  snapUm,
  stageSize,
  k,
  startArrowPanLoop,
  stopDrag,
  updateMacroDrag,
  updateZoomBox,
  updateCaptureBox,
  onCaptureFullViewport,
  updateBoundDrag,
  updateUtilDrag,
  updateBlockageOrHaloDrag,
  utilDraftStore,
  onClearUtilProbes,
  selectedUtilProbeId,
  onSelectUtilProbe,
  onDeleteUtilProbe,
  isOffscreenCapture,
  suppressContextMenuUntilRef,
  setBoundTransformDraft,
  setBlockageTransformDraft,
  setHaloResizeDraft,
  allSelectedLocked,
  channelGapUm,
  scene,
  pinPackStore,
  routingPackStore,
  baseW,
  baseH,
  centerX,
  centerY,
  sandbox,
  setSelectedSet,
  onSelectInst,
  onSandboxNotice,
  onHistoryNotice,
  onUserBoundsChange,
}: UseFloorplanSandboxTransformsParams) {
  const { t } = useTranslation()
  /** Steps back or forward through every edit on the drawing and names what changed; '' when there is no step. */
  function stepHistory(direction: 'undo' | 'redo'): string {
    const h = histRef.current
    const [from, to] = direction === 'undo' ? [h.undo, h.redo] : [h.redo, h.undo]
    if (!canWrite || !from.length) return ''
    const target = from.pop()!
    const changed = changedEdits(h.prev, target)
    to.push(h.prev)
    h.applying = true
    if (changed.overrides) onOverridesChange(target.overrides)
    if (changed.blockages) onUserBlockagesChange?.(target.blockages ?? [])
    if (changed.bounds) onUserBoundsChange?.(target.bounds ?? [])
    setHistTick(t => t + 1)
    const what = describeEdits(changed)
    onHistoryNotice?.(`${what} ${direction === 'undo' ? t('실행 취소') : t('다시 실행')}`)
    return what
  }

  const undo = () => stepHistory('undo')
  const redo = () => stepHistory('redo')

  function nudge(dxUm: number, dyUm: number) {
    const movable = activeTargets.filter(m => !m.locked)
    if (!movable.length) return
    const next = new Map(overrides)
    for (const m of movable) {
      const prevOv = next.get(m.inst_name)
      next.set(m.inst_name, { inst_name: m.inst_name, llx: round2(m.llx + dxUm), lly: round2(m.lly + dyUm), orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
    }
    onOverridesChange(next)
  }

  const keyRef = useRef<(e: globalThis.KeyboardEvent, isDown: boolean) => void>(() => {})
  keyRef.current = (e, isDown) => {
    if ((e.key === 'Shift' || e.key === 'Alt') && tool === 'ruler' && rulerSubMode === 'measure' && rulerLastPtrRef.current) {
      const drag = dragRef.current
      if (drag?.kind === 'ruler-draw') {
        const [ux, uy] = clientToUm(rulerLastPtrRef.current.clientX, rulerLastPtrRef.current.clientY)
        const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, e.shiftKey, e.altKey)
        setRulerDraft({ x1: drag.x1, y1: drag.y1, x2: res.x, y2: res.y, manhattan: res.manhattan, clickMode: false })
        setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      } else if (rulerDraft?.clickMode) {
        const [ux, uy] = clientToUm(rulerLastPtrRef.current.clientX, rulerLastPtrRef.current.clientY)
        const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
        setRulerDraft(prev => prev ? { ...prev, x2: res.x, y2: res.y, manhattan: res.manhattan } : null)
        setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      }
    }
    if (!isDown) {
      if (e.key === ' ') {
        spaceRef.current = false
        svgRef.current?.classList.remove('is-space')
        if (tool === 'sandbox' && canWrite && activeTargets.length > 0) stopArrowPan()
        return
      }
      if (e.key === 'Shift') {
        arrowPanRef.current.shift = false
        return
      }
      if (ARROW_KEYS.has(e.key)) {
        const ap = arrowPanRef.current
        ap.keys.delete(e.key as ArrowKey)
        if (ap.keys.size === 0) {
          stopArrowPan()
          markCameraMoving(160)
          if (pointerInsideRef.current) scheduleCellHoverSettleProbe(160, true)
        }
      }
      return
    }
    if (e.key === 'Shift' && arrowPanRef.current.keys.size > 0) {
      arrowPanRef.current.shift = true
    }
    const target = e.target as HTMLElement | null
    if (target?.closest('input:not([type="range"]), textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]')) return
    const activeEl = document.activeElement as HTMLElement | null
    const inBottomDock = Boolean(activeEl?.closest('.fp-cts-dock'))
    const inPanel = Boolean(panelRef.current && activeEl && panelRef.current.contains(activeEl) && !inBottomDock)
    if (e.key === 'Escape') {
      if (e.defaultPrevented || target?.closest('[role="menu"], [role="menubar"], [role="listbox"], [data-radix-popper-content-wrapper]')) return
      if (!isPaneActive && !pointerInsideRef.current && !inPanel) return
      if (dragRef.current?.kind === 'macro') {
        stopDragRef.current()
      } else if (dragRef.current?.kind === 'zoom-box' || dragRef.current?.kind === 'capture-box') {
        hideMarquee()
        setCanvasDrag(null)
        return
      }
      if (rulerDraft) {
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
        setCanvasDrag(null)
        return
      }
      if (chopBox) {
        setChopBox(null)
        setCanvasDrag(null)
        return
      }
      if (
        dragRef.current?.kind === 'util-rect-draw'
        || dragRef.current?.kind === 'util-move'
        || dragRef.current?.kind === 'util-resize'
        || dragRef.current?.kind === 'util-poly-edge'
        || dragRef.current?.kind === 'util-poly-vertex'
      ) {
        setCanvasDrag(null)
        utilDraftStore.clearLiveDrafts()
        return
      }
      if (boundDrawMode) {
        setBoundDrawDraft(null)
        setCanvasDrag(null)
        onCancelBoundDrawMode?.()
        if (tool !== 'inspect') onToolChange('inspect')
        return
      }
      if (blockageDrawKind) {
        setBlockageDrawDraft(null)
        setCanvasDrag(null)
        setBlockageDrawKind(null)
        if (tool !== 'inspect') onToolChange('inspect')
        return
      }
      if (tool !== 'inspect') {
        if (tool === 'ruler' && rulerSubMode === 'chop') {
          setRulerSubMode('measure')
        }
        onToolChange('inspect')
        return
      }
      let didCancel = false
      if (selectedInst || selectedSet.size > 0) {
        clearSelection()
        didCancel = true
      }
      if (selectedCellsRef.current.size > 0 || highlightedCell) {
        clearCellSelection(true)
        didCancel = true
      } else if (cellSelectMode) {
        setCellSelectMode(false)
        didCancel = true
      }
      if (selectedBistGroup) {
        onSelectBistGroup?.('')
        didCancel = true
      }
      if (selectedPtPathId) {
        setSelectedPtPathId('')
        didCancel = true
      }
      if (selectedUserBoundId) {
        onSelectUserBound?.(null)
        didCancel = true
      }
      if (selectedBlockageId) {
        setSelectedBlockageId(null)
        didCancel = true
      }
      if (selectedUtilProbeId) {
        onSelectUtilProbe?.(null)
        didCancel = true
      }
      if (focusedLongestClockId !== null) {
        setFocusedLongestClockId(null)
        didCancel = true
      }
      if (ctsView?.enabled && onCtsViewChange && (
        ctsView.selectedNodeId !== null ||
        ctsView.selectedSinkIdx !== null ||
        ctsView.selectedDepth !== null ||
        ctsView.selectedBoundId !== null ||
        ctsView.latencyRangePs !== null ||
        ctsView.skewRangePs !== null
      )) {
        onCtsViewChange({
          ...ctsView,
          selectedNodeId: null,
          selectedSinkIdx: null,
          selectedDepth: null,
          selectedBoundId: null,
          latencyRangePs: null,
          skewRangePs: null,
        })
        didCancel = true
      }
      // The module focus colors the whole drawing: it goes last, with its own Esc.
      if (!didCancel) {
        if (selectedModules.length > 0) {
          onSelectedModulesChange?.([])
          didCancel = true
        }
        if (selectedModule) {
          onFocusModule('')
          didCancel = true
        }
        if (hoveredModule) {
          setHoveredModule('')
          didCancel = true
        }
      }
      if (
        !didCancel &&
        !e.defaultPrevented &&
        isFullscreen &&
        onToggleFullscreen &&
        (!target || target.isConnected) &&
        !target?.closest('[role="menu"], [role="menubar"], [role="listbox"], [data-radix-popper-content-wrapper], [aria-expanded="true"]') &&
        !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]')
      ) {
        onToggleFullscreen()
      }
      return
    }
    const mod = e.ctrlKey || e.metaKey
    const key = shortcutKey(e)
    // The last edit may have been made from the side panel, so undo does not wait for the pointer to be on the drawing.
    if (mod && !e.altKey && (key === 'z' || key === 'y') && (pointerInsideRef.current || inPanel || isPaneActive)) {
      e.preventDefault()
      if (key === 'y' || e.shiftKey) redo()
      else if (tool === 'ruler') undoRulers()
      else undo()
      return
    }
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="menubar"], [role="listbox"], [role="combobox"], [role="slider"], [role="tablist"], [role="tab"], [role="tree"], [role="grid"], [aria-expanded="true"]')) return
    if (!pointerInsideRef.current && !inPanel) return
    if (e.key === ' ') {
      e.preventDefault()
      spaceRef.current = true
      svgRef.current?.classList.add('is-space')
    } else if (mod && key === 'a') {
      e.preventDefault()
      selectByFilter('all')
    } else if (!mod && key === 'k') {
      e.preventDefault()
      if (e.shiftKey) {
        if (rulers.length) commitRulers(() => [])
        setRulerDraft(null)
      } else {
        onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')
      }
    } else if (!mod && key === 'c' && tool === 'ruler') {
      e.preventDefault()
      setRulerSubMode(m => (m === 'chop' ? 'measure' : 'chop'))
      setRulerDraft(null)
    } else if (!mod && !e.altKey && key === 's') {
      e.preventDefault()
      if (e.shiftKey) {
        onCaptureFullViewport?.()
      } else {
        onToolChange(tool === 'capture' ? 'inspect' : 'capture')
      }
    } else if (!mod && key === 'u') {
      e.preventDefault()
      if (e.shiftKey) {
        utilDraftStore.clearLiveDrafts()
        onClearUtilProbes?.()
      } else {
        utilDraftStore.clearLiveDrafts()
        onToolChange(tool === 'util' ? 'inspect' : 'util')
      }
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedUtilProbeId) {
      e.preventDefault()
      onDeleteUtilProbe?.(selectedUtilProbeId)
      onSelectUtilProbe?.(null)
    } else if (!mod && key === 'f') {
      stopArrowPan()
      setView({ zoom: 1, panX: 0, panY: 0 })
    } else if (!mod && !e.altKey && key === 'r' && tool === 'sandbox' && canWrite && activeTargets.length > 0) {
      e.preventDefault()
      transformSelected(m => ({ orient: e.shiftKey ? rotateOrient90(m.orient) : rotateOrientCw90(m.orient) }))
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedBlockage && canWrite && onUserBlockagesChange) {
      e.preventDefault()
      onUserBlockagesChange(deleteUserBlockage(userBlockages || [], selectedBlockage))
      setSelectedBlockageId(null)
    } else if (!mod && !e.altKey && ARROW_KEYS.has(e.key)) {
      e.preventDefault()
      if (tool === 'sandbox' && canWrite && activeTargets.length > 0 && !spaceRef.current) {
        const step = (snapUm || 1) * (e.shiftKey ? 10 : 1)
        if (e.key === 'ArrowLeft') nudge(-step, 0)
        else if (e.key === 'ArrowRight') nudge(step, 0)
        else if (e.key === 'ArrowUp') nudge(0, step)
        else if (e.key === 'ArrowDown') nudge(0, -step)
      } else {
        const arrowKey = e.key as ArrowKey
        const ap = arrowPanRef.current
        ap.shift = e.shiftKey
        if (!ap.keys.has(arrowKey)) {
          markCameraMoving(220)
          const stepPx = Math.max(64, Math.min(stageSize.w, stageSize.h) * 0.1) * (e.shiftKey ? 3 : 1)
          const dx = (arrowKey === 'ArrowRight' ? 1 : arrowKey === 'ArrowLeft' ? -1 : 0) * stepPx * k
          const dy = (arrowKey === 'ArrowDown' ? 1 : arrowKey === 'ArrowUp' ? -1 : 0) * stepPx * k
          setView(prev => ({ ...prev, panX: prev.panX + dx, panY: prev.panY + dy }))
          if (ap.keys.size === 0) {
            const now = performance.now()
            ap.holdSince = now
            ap.lastFrame = now
          }
          ap.keys.add(arrowKey)
          startArrowPanLoop()
        }
      }
    }
  }
  const stopDragRef = useRef(stopDrag)
  stopDragRef.current = stopDrag
  const updateMacroDragRef = useRef(updateMacroDrag)
  updateMacroDragRef.current = updateMacroDrag
  const updateZoomBoxRef = useRef(updateZoomBox)
  updateZoomBoxRef.current = updateZoomBox
  const updateCaptureBoxRef = useRef(updateCaptureBox)
  updateCaptureBoxRef.current = updateCaptureBox
  const updateBoundDragRef = useRef(updateBoundDrag)
  updateBoundDragRef.current = updateBoundDrag
  const updateUtilDragRef = useRef(updateUtilDrag)
  updateUtilDragRef.current = updateUtilDrag
  const updateBlockageOrHaloDragRef = useRef(updateBlockageOrHaloDrag)
  updateBlockageOrHaloDragRef.current = updateBlockageOrHaloDrag
  useEffect(() => {
    if (isOffscreenCapture) return
    const down = (e: globalThis.KeyboardEvent) => keyRef.current(e, true)
    const up = (e: globalThis.KeyboardEvent) => keyRef.current(e, false)
    const onWindowMouseMove = (e: globalThis.MouseEvent) => {
      const drag = dragRef.current
      if (drag?.kind === 'macro') {
        if ((e.buttons & 1) === 0) {
          stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, 0)
        } else {
          updateMacroDragRef.current(drag, e.clientX, e.clientY, e.altKey)
        }
      } else if (drag?.kind === 'zoom-box' && !svgRef.current?.contains(e.target as Node | null)) {
        updateZoomBoxRef.current(drag, e.clientX, e.clientY)
      } else if (drag?.kind === 'capture-box' && !svgRef.current?.contains(e.target as Node | null)) {
        updateCaptureBoxRef.current(drag, e.clientX, e.clientY)
      } else if (drag && (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize')) {
        updateBoundDragRef.current(drag, e.clientX, e.clientY, e.altKey)
      } else if (
        drag && (
          drag.kind === 'util-rect-draw'
          || drag.kind === 'util-move'
          || drag.kind === 'util-resize'
          || drag.kind === 'util-poly-edge'
          || drag.kind === 'util-poly-vertex'
        )
      ) {
        updateUtilDragRef.current(drag, e.clientX, e.clientY, e.altKey)
      } else if (
        drag && (
          drag.kind === 'blockage-draw'
          || drag.kind === 'blockage-move'
          || drag.kind === 'blockage-resize'
          || drag.kind === 'halo-resize'
        )
      ) {
        updateBlockageOrHaloDragRef.current(drag, e.clientX, e.clientY, e.altKey, e.shiftKey)
      }
    }
    const onWindowMouseUp = (e: globalThis.MouseEvent) => {
      const drag = dragRef.current
      if (drag?.kind === 'macro') {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (drag?.kind === 'ruler-draw') {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (drag?.kind === 'zoom-box' && e.button === 2) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (drag?.kind === 'capture-box') {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (drag && (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize')) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (
        drag && (
          drag.kind === 'util-rect-draw'
          || drag.kind === 'util-move'
          || drag.kind === 'util-resize'
          || drag.kind === 'util-poly-edge'
          || drag.kind === 'util-poly-vertex'
        )
      ) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (
        drag && (
          drag.kind === 'blockage-draw'
          || drag.kind === 'blockage-move'
          || drag.kind === 'blockage-resize'
          || drag.kind === 'halo-resize'
        )
      ) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      }
    }
    const onWindowContextMenu = (e: globalThis.MouseEvent) => {
      if (dragRef.current?.kind === 'zoom-box' || performance.now() < suppressContextMenuUntilRef.current) {
        e.preventDefault()
      }
    }
    const blur = () => {
      spaceRef.current = false
      svgRef.current?.classList.remove('is-space')
      stopArrowPan()
      if (dragRef.current?.kind === 'macro') {
        stopDragRef.current()
      } else if (dragRef.current?.kind === 'zoom-box' || dragRef.current?.kind === 'capture-box') {
        hideMarquee()
        setCanvasDrag(null)
      } else if (dragRef.current?.kind === 'ruler-draw') {
        setCanvasDrag(null)
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
      } else if (
        dragRef.current?.kind === 'bound-draw'
        || dragRef.current?.kind === 'bound-move'
        || dragRef.current?.kind === 'bound-resize'
      ) {
        setCanvasDrag(null)
        setBoundDrawDraft(null)
        setBoundTransformDraft(null)
      } else if (
        dragRef.current?.kind === 'util-rect-draw'
        || dragRef.current?.kind === 'util-move'
        || dragRef.current?.kind === 'util-resize'
        || dragRef.current?.kind === 'util-poly-edge'
        || dragRef.current?.kind === 'util-poly-vertex'
      ) {
        setCanvasDrag(null)
        utilDraftStore.clearLiveDrafts()
      } else if (
        dragRef.current?.kind === 'blockage-draw'
        || dragRef.current?.kind === 'blockage-move'
        || dragRef.current?.kind === 'blockage-resize'
        || dragRef.current?.kind === 'halo-resize'
      ) {
        setCanvasDrag(null)
        setBlockageDrawDraft(null)
        setBlockageTransformDraft(null)
        setHaloResizeDraft(null)
      }
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('mousemove', onWindowMouseMove)
    window.addEventListener('mouseup', onWindowMouseUp)
    window.addEventListener('contextmenu', onWindowContextMenu)
    window.addEventListener('blur', blur)
    return () => {
      stopArrowPan()
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('mousemove', onWindowMouseMove)
      window.removeEventListener('mouseup', onWindowMouseUp)
      window.removeEventListener('contextmenu', onWindowContextMenu)
      window.removeEventListener('blur', blur)
    }
  }, [isOffscreenCapture])

  function transformSelected(fn: (m: EffectiveMacroBox) => Partial<MacroOverride>) {
    if (!activeTargets.length) return
    const next = new Map(overrides)
    for (const cur of activeTargets) {
      if (cur.locked) continue
      const prevOv = next.get(cur.inst_name)
      const patch = fn(cur)
      const nextOrient = patch.orient ?? cur.orient
      const oriented = patch.orient !== undefined && patch.llx === undefined && patch.lly === undefined
        ? orientBoxInPlace(cur.llx, cur.lly, cur.width, cur.height, cur.orient, nextOrient)
        : { llx: patch.llx ?? cur.llx, lly: patch.lly ?? cur.lly, orient: nextOrient }
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: cur.locked,
        ...patch,
        llx: oriented.llx,
        lly: oriented.lly,
        orient: oriented.orient,
      })
    }
    onOverridesChange(next)
  }

  function toggleLockSelected() {
    if (!activeTargets.length) return
    const targetLocked = !allSelectedLocked
    const next = new Map(overrides)
    for (const cur of activeTargets) {
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: targetLocked,
      })
    }
    onOverridesChange(next)
  }

  function alignEdges(edge: AlignEdge) {
    if (activeTargets.length < 2) return
    const horizontal = edge === 'left' || edge === 'right' || edge === 'hcenter'
    const keyOf = (m: EffectiveMacroBox) => {
      const b = macroBox(m)
      switch (edge) {
        case 'left': return b.x0
        case 'right': return b.x1
        case 'hcenter': return (b.x0 + b.x1) / 2
        case 'bottom': return b.y0
        case 'top': return b.y1
        default: return (b.y0 + b.y1) / 2
      }
    }
    const lockedAnchor = activeTargets.find(m => m.locked)
    const values = activeTargets.map(keyOf)
    const refVal = lockedAnchor
      ? keyOf(lockedAnchor)
      : edge === 'left' || edge === 'bottom'
        ? Math.min(...values)
        : edge === 'right' || edge === 'top'
          ? Math.max(...values)
          : values.reduce((a, b) => a + b, 0) / values.length
    const next = new Map(overrides)
    for (const m of activeTargets) {
      if (m.locked) continue
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const size = horizontal ? ow : oh
      const start = edge === 'right' || edge === 'top' ? refVal - size : edge === 'hcenter' || edge === 'vcenter' ? refVal - size / 2 : refVal
      const prevOv = next.get(m.inst_name)
      next.set(m.inst_name, {
        inst_name: m.inst_name,
        llx: horizontal ? round2(start) : m.llx,
        lly: horizontal ? m.lly : round2(start),
        orient: m.orient,
        halo_um: prevOv?.halo_um ?? m.halo_um,
        locked: false,
      })
    }
    onOverridesChange(next)
  }

  function stackSelected(axis: 'x' | 'y') {
    if (activeTargets.length < 2) return
    const gap = Math.max(0, Number(channelGapUm) || 0)
    const sorted = [...activeTargets].sort((a, b) => axis === 'x' ? a.llx - b.llx : a.lly - b.lly)
    const anchor = sorted.find(m => m.locked) || sorted[0]
    let cursor = axis === 'x' ? anchor.llx : anchor.lly
    const next = new Map(overrides)
    for (const m of sorted) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const prevOv = next.get(m.inst_name)
      if (!m.locked) {
        if (axis === 'x') {
          next.set(m.inst_name, { inst_name: m.inst_name, llx: Number(cursor.toFixed(2)), lly: anchor.lly, orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
        } else {
          next.set(m.inst_name, { inst_name: m.inst_name, llx: anchor.llx, lly: Number(cursor.toFixed(2)), orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
        }
      } else {
        cursor = axis === 'x' ? m.llx : m.lly
      }
      cursor += (axis === 'x' ? ow : oh) + gap
    }
    onOverridesChange(next)
  }

  function selectByFilter(filter: 'all' | 'sram' | 'non_sram' | 'master' | 'bist') {
    const primary = activeTargets[0]
    const matched = sandbox.effectiveMacros.filter(m => {
      if (filter === 'sram') return m.kind === 'sram'
      if (filter === 'non_sram') return m.kind !== 'sram'
      if (filter === 'master') return Boolean(primary) && m.master === primary.master
      if (filter === 'bist') return Boolean(primary?.bist_group) && m.bist_group === primary.bist_group
      return true
    })
    setSelectedSet(new Set(matched.map(m => m.inst_name)))
    const focus = (filter === 'master' || filter === 'bist') && primary ? primary : matched[0]
    if (focus) onSelectInst(focus.inst_name)
  }
  function focusRegionBbox(bbox: [number, number, number, number], padRatio = 0.08) {
    const [bx0, by0, bx1, by1] = bbox
    const spanX = Math.max(10, Math.abs(bx1 - bx0))
    const spanY = Math.max(10, Math.abs(by1 - by0))
    const targetW = spanX * (1 + padRatio * 2)
    const targetH = spanY * (1 + padRatio * 2)
    const nextZoom = Math.max(MIN_ZOOM, Math.min(8, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (bx0 + bx1) * 0.5
    const midY = (by0 + by1) * 0.5
    stopArrowPan()
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }

  function unplaceSelected() {
    if (!canWrite) return
    const pool = activeTargets.length > 0 ? activeTargets : sandbox.effectiveMacros
    const movable = pool.filter(m => !m.locked)
    if (!movable.length) return
    const movableNames = new Set(movable.map(m => m.inst_name))
    const existingUnplaced = sandbox.effectiveMacros.filter(m => m.unplaced && !movableNames.has(m.inst_name))
    const staged = computeUnplaceStaging(movable, scene, {
      side: 'bottom',
      existingUnplaced,
    })
    const next = new Map(overrides)
    for (const p of staged.placements) {
      const prevOv = next.get(p.inst_name)
      next.set(p.inst_name, {
        inst_name: p.inst_name,
        llx: p.llx,
        lly: p.lly,
        orient: p.orient,
        halo_um: prevOv?.halo_um ?? p.halo_um,
        locked: false,
        unplaced: true,
      })
    }
    onOverridesChange(next)
    setSelectedSet(new Set(movable.map(m => m.inst_name)))
    onSelectInst(movable[0].inst_name)
    focusRegionBbox(staged.unionWithDieBbox, 0.08)
  }

  function autoPlaceMacros() {
    if (!canWrite) return
    const unplacedUnlocked = sandbox.effectiveMacros.filter(m => m.unplaced && !m.locked)
    const pool = unplacedUnlocked.length > 0
      ? unplacedUnlocked
      : activeTargets.length > 0
        ? activeTargets.filter(m => !m.locked)
        : sandbox.effectiveMacros.filter(m => !m.locked)
    if (!pool.length) return
    const movableNames = new Set(pool.map(m => m.inst_name))
    const fixedMacros = sandbox.effectiveMacros.filter(m => !movableNames.has(m.inst_name))
    const gapVal = Number(channelGapUm)
    const res = computeSmartMacroAutoPlacement(pool, scene, fixedMacros, {
      strategy: 'perimeter',
      ...(Number.isFinite(gapVal) && gapVal > 0 ? { channelGapUm: gapVal } : {}),
      respectHalo: true,
      respectBlockages: false,
      avoidCongestion: true,
      optimizeFor: 'balanced',
      candidates: 6,
      userBlockages,
      pinPackStore,
      routingPackStore,
      existingOverrides: overrides,
    })
    // Strict all-placed inside-die invariant: NEVER push macros outside the die outline or apply partial/illegal layouts.
    if (
      !res.allPlaced
      || res.overflowCount > 0
      || res.drcOutOfBounds > 0
      || res.drcOverlaps > 0
      || res.placedCount < pool.length
    ) {
      onSandboxNotice?.(
        t('모든 매크로({{count}}개)를 Die 윤곽선 안에 겹침 없이 배치할 공간이 부족해 기존 배치를 유지했습니다 (채널 간격·Halo 축소 또는 대상 범위 조정 필요).', { count: pool.length }),
      )
      return
    }
    const next = new Map(overrides)
    for (const p of res.placements) {
      const prevOv = next.get(p.inst_name)
      next.set(p.inst_name, {
        inst_name: p.inst_name,
        llx: p.llx,
        lly: p.lly,
        orient: p.orient,
        halo_um: prevOv?.halo_um ?? p.halo_um,
        locked: false,
        unplaced: false,
      })
    }
    onSandboxNotice?.(null)
    onOverridesChange(next)
    setSelectedSet(new Set(pool.map(m => m.inst_name)))
    onSelectInst(pool[0].inst_name)
    stopArrowPan()
    setView({ zoom: 1, panX: 0, panY: 0 })
  }

  return {
    undo,
    redo,
    selectByFilter,
    transformSelected,
    toggleLockSelected,
    alignEdges,
    stackSelected,
    unplaceSelected,
    autoPlaceMacros,
  }
}
