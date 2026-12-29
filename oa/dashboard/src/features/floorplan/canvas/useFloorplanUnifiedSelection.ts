import { useEffect, useLayoutEffect, useMemo, useRef, type Dispatch, type MouseEvent, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import { downloadText } from '@/lib/download'
import { clamp } from '@/lib/math'
import type { CellKindFilter, CellNamePackStore, ResolvedCellNameEntry } from '../cellNamePack'
import type { CellPackStore } from '../cellPack'
import type { DriveHoverDetail } from '../densityMap'
import { generateClientTcl, orientedSize, type EditableBlockage, type EffectiveMacroBox, type FloorplanScene, type MacroOverride, type ModuleRegionSummary } from '../floorplanApi'
import { MODULE_PALETTE, moduleLayerFocusKey, type ColorFillStyle, type ModuleLayer } from '../moduleContours'
import {
  clearModuleLayersByColor,
  clickModuleWithAutoColor,
  paintModulePaths,
  selectModulePathsByColor,
  selectModulesDistinctAutoColor,
  setModulePathsFillStyle,
  unpaintModulePaths,
  type ClickModuleOptions,
} from '../paintHelpers'
import type { PinPackStore, ResolvedInstancePins } from '../pinPack'
import type { ResolvedPtTimingPath } from '../ptTiming'
import type { CellPaintOverlayRenderer, PaintedCellItem, SelectedCellItem } from './cellPaintOverlay'
import { KIND_ORDER, MIN_ZOOM, type CanvasTool, type DragState, type LayerKey, type VisiblePinEntry } from './types'
import { useFloorplanCellSelection, type UseFloorplanCellSelectionParams } from './useFloorplanCellSelection'
import type { HoveredNetRouteInfo } from './useFloorplanNetRouteHover'

export interface UseFloorplanUnifiedSelectionParams {
  scene: FloorplanScene
  effectiveMacros: EffectiveMacroBox[]
  regionByPath: Map<string, ModuleRegionSummary>
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  pinPackStore: PinPackStore | null
  cellKindFilter: CellKindFilter
  selectedSet: Set<string>
  selectedInst: string
  setSelectedSet: (next: Set<string>) => void
  onSelectInst: (inst: string) => void
  selectedModule: string
  selectedModules: string[]
  onSelectedModulesChange?: (next: string[]) => void
  moduleLayers: ModuleLayer[]
  onModuleLayersChange?: (next: ModuleLayer[]) => void
  onToggleModuleLayer: (path: string) => void
  onFocusModule: (path: string) => void
  selectedCells: Map<string, SelectedCellItem>
  selectedCellsRef: MutableRefObject<Map<string, SelectedCellItem>>
  setSelectedCells: Dispatch<SetStateAction<Map<string, SelectedCellItem>>>
  setSelectionTruncated: Dispatch<SetStateAction<boolean>>
  paintedCellsRef: MutableRefObject<Map<string, PaintedCellItem>>
  setPaintedCells: Dispatch<SetStateAction<Map<string, PaintedCellItem>>>
  highlightedCell: ResolvedCellNameEntry | null
  onSelectCell?: (cell: ResolvedCellNameEntry | null) => void
  lastCanvasEmittedCellRef: MutableRefObject<string | null>
  marqueeSelectReqRef: MutableRefObject<number>
  previewPaintColorRef: MutableRefObject<string | null>
  paintPreviewRafRef: MutableRefObject<number | null>
  cellPaintCanvasRef: RefObject<HTMLCanvasElement | null>
  cellPaintRendererRef: MutableRefObject<CellPaintOverlayRenderer | null>
  cellPaintDrawArgsRef: UseFloorplanCellSelectionParams['cellPaintDrawArgsRef']
  dw: number
  dh: number
  baseW: number
  baseH: number
  centerX: number
  centerY: number
  effectiveMaxZoom: number
  stopArrowPan: () => void
  setView: Dispatch<SetStateAction<{ zoom: number; panX: number; panY: number }>>
  canWrite: boolean
  overrides: Map<string, MacroOverride>
  onOverridesChange: (next: Map<string, MacroOverride>) => void
  layers: Record<LayerKey, boolean>
  setLayers: Dispatch<SetStateAction<Record<LayerKey, boolean>>>
  onlyChangedTcl: boolean
  cleanSlateTcl: boolean
  proposalTitle: string
  userBlockages?: EditableBlockage[]
  ahbHighlightInsts?: Set<string>
  tool: CanvasTool
  pointerRef: MutableRefObject<{ x: number; y: number }>
  dragRef: MutableRefObject<DragState | null>
  flowDragRef: MutableRefObject<{ kind: 'pill' | 'arc'; id: string } | null>
  legendInteractingRef: MutableRefObject<boolean>
  setLegendInteracting: Dispatch<SetStateAction<boolean>>
  hoveredName: string
  setHoveredName: Dispatch<SetStateAction<string>>
  hoveredPinId: number | null
  setHoveredPinId: Dispatch<SetStateAction<number | null>>
  hoveredPtPathId: string
  setHoveredPtPathId: Dispatch<SetStateAction<string>>
  hoveredPtOnCanvas: boolean
  setHoveredPtOnCanvas: Dispatch<SetStateAction<boolean>>
  hoveredDrive: DriveHoverDetail | null
  setHoveredDrive: Dispatch<SetStateAction<DriveHoverDetail | null>>
  hoveredDriveBinRef: MutableRefObject<number>
  hoveredNetRoute: HoveredNetRouteInfo | null
  visiblePins: VisiblePinEntry[]
  visiblePtPaths: ResolvedPtTimingPath[]
  clearHoveredCell: () => void
  clearHoveredNetRoute: () => void
  placePopover: () => void
}

export function useFloorplanUnifiedSelection({
  scene,
  effectiveMacros,
  regionByPath,
  cellPackStore,
  cellNamePackStore,
  pinPackStore,
  cellKindFilter,
  selectedSet,
  selectedInst,
  setSelectedSet,
  onSelectInst,
  selectedModule,
  selectedModules,
  onSelectedModulesChange,
  moduleLayers,
  onModuleLayersChange,
  onToggleModuleLayer,
  onFocusModule,
  selectedCells,
  selectedCellsRef,
  setSelectedCells,
  setSelectionTruncated,
  paintedCellsRef,
  setPaintedCells,
  highlightedCell,
  onSelectCell,
  lastCanvasEmittedCellRef,
  marqueeSelectReqRef,
  previewPaintColorRef,
  paintPreviewRafRef,
  cellPaintCanvasRef,
  cellPaintRendererRef,
  cellPaintDrawArgsRef,
  dw,
  dh,
  baseW,
  baseH,
  centerX,
  centerY,
  effectiveMaxZoom,
  stopArrowPan,
  setView,
  canWrite,
  overrides,
  onOverridesChange,
  layers,
  setLayers,
  onlyChangedTcl,
  cleanSlateTcl,
  proposalTitle,
  userBlockages,
  ahbHighlightInsts,
  tool,
  pointerRef,
  dragRef,
  flowDragRef,
  legendInteractingRef,
  setLegendInteracting,
  hoveredName,
  setHoveredName,
  hoveredPinId,
  setHoveredPinId,
  hoveredPtPathId,
  setHoveredPtPathId,
  hoveredPtOnCanvas,
  setHoveredPtOnCanvas,
  hoveredDrive,
  setHoveredDrive,
  hoveredDriveBinRef,
  hoveredNetRoute,
  visiblePins,
  visiblePtPaths,
  clearHoveredCell,
  clearHoveredNetRoute,
  placePopover,
}: UseFloorplanUnifiedSelectionParams) {
  const cellPickReqRef = useRef(0)
  const selectedModulesRef = useRef<string[]>(selectedModules)
  selectedModulesRef.current = selectedModules

  const {
    clearSelection,
    clearCellSelection,
    currentSelection,
    selectSingleOrToggleCell,
    paintSelectedCells,
    unpaintSelectedCells,
    focusSelectedCells,
    focusCellsList,
    selectPaintedColorGroup,
    clearPaintedColorGroup,
    clearAllPaintedCells,
    previewPaintSelectedCells,
  } = useFloorplanCellSelection({
    selectedSet,
    selectedInst,
    setSelectedSet,
    onSelectInst,
    cellPickReqRef,
    setSelectedCells,
    setSelectionTruncated,
    highlightedCell,
    onSelectCell,
    lastCanvasEmittedCellRef,
    selectedCellsRef,
    paintedCellsRef,
    cellNamePackStore,
    moduleLayers,
    cellKindFilter,
    previewPaintColorRef,
    paintPreviewRafRef,
    cellPaintCanvasRef,
    cellPaintRendererRef,
    cellPaintDrawArgsRef,
    marqueeSelectReqRef,
    setPaintedCells,
    effectiveMaxZoom,
    baseW,
    baseH,
    stopArrowPan,
    setView,
    centerX,
    centerY,
  })

  const activeTargets = useMemo(() => {
    const names = selectedSet.size ? [...selectedSet] : (selectedInst ? [selectedInst] : [])
    return names
      .map(n => effectiveMacros.find(m => m.inst_name === n))
      .filter((m): m is EffectiveMacroBox => Boolean(m))
  }, [selectedSet, selectedInst, effectiveMacros])

  const kindsPresent = useMemo(
    () => KIND_ORDER.filter(kind => scene.macros.some(m => m.kind === kind)),
    [scene.macros],
  )
  const hasSram = kindsPresent.includes('sram')
  const hasNonSram = scene.macros.some(m => m.kind !== 'sram')
  const primaryTarget = activeTargets[0]
  const anySelectedUnlocked = activeTargets.some(m => !m.locked)
  const allSelectedLocked = activeTargets.length > 0 && activeTargets.every(m => m.locked)

  const selectedMacrosList = useMemo(() => {
    if (selectedSet.size > 0) return Array.from(selectedSet)
    return selectedInst ? [selectedInst] : []
  }, [selectedSet, selectedInst])

  useEffect(() => {
    if (selectedCells.size > 0 && selectedModulesRef.current.length > 0) {
      onSelectedModulesChange?.([])
    }
  }, [selectedCells.size, onSelectedModulesChange])

  useEffect(() => {
    if ((selectedInst || selectedSet.size > 0) && selectedModulesRef.current.length > 0) {
      onSelectedModulesChange?.([])
    }
  }, [selectedInst, selectedSet.size, onSelectedModulesChange])

  const prevSelectedModulesLenRef = useRef(selectedModules.length)
  useEffect(() => {
    const prevLen = prevSelectedModulesLenRef.current
    prevSelectedModulesLenRef.current = selectedModules.length
    if (selectedModules.length > 0 && (prevLen === 0 || selectedModules.length !== prevLen)) {
      if (selectedCellsRef.current.size > 0 || highlightedCell) clearCellSelection(true)
      if (selectedInst || selectedSet.size > 0) clearSelection()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional sync when module selection grows/changes
  }, [selectedModules.length])

  function focusModulePathsList(paths: readonly string[]) {
    if (!paths.length) return
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const includeBbox = (b: [number, number, number, number]) => {
      if (b[0] < minX) minX = b[0]
      if (b[1] < minY) minY = b[1]
      if (b[2] > maxX) maxX = b[2]
      if (b[3] > maxY) maxY = b[3]
    }
    for (const p of paths) {
      const anchor = cellPackStore?.anchorForPath(p)
      if (anchor?.bbox) {
        includeBbox(anchor.bbox)
        continue
      }
      const ht = cellNamePackStore?.hierTree
      if (ht) {
        const hid = ht.findIdByPath(p)
        if (hid >= 0) {
          includeBbox(ht.getBboxUm(hid))
          continue
        }
      }
      const deep = cellNamePackStore?.getDeepModuleCells(p)
      if (deep && deep.count > 0) {
        includeBbox(deep.bboxUm)
        continue
      }
      const mr = regionByPath.get(p)
      if (mr) {
        includeBbox([mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y])
        continue
      }
      const mac = effectiveMacros.find(m => m.inst_name === p)
      if (mac) {
        const [ow, oh] = orientedSize(mac.width, mac.height, mac.orient)
        includeBbox([mac.llx, mac.lly, mac.llx + ow, mac.lly + oh])
      }
    }
    if (!(minX < maxX && minY < maxY)) return
    const spanX = Math.max(maxX - minX, Math.min(dw, dh) * 0.06)
    const spanY = Math.max(maxY - minY, Math.min(dw, dh) * 0.06)
    const padX = Math.max(12, spanX * 0.22)
    const padY = Math.max(12, spanY * 0.22)
    const nextZoom = clamp(Math.min(baseW / (spanX + padX * 2), baseH / (spanY + padY * 2)), MIN_ZOOM, effectiveMaxZoom)
    stopArrowPan()
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: (minX + maxX) * 0.5 - centerX,
      panY: -((minY + maxY) * 0.5) - centerY,
    })
  }

  function handleSelectModulesUnified(next: string[]) {
    if (next.length > 0) {
      if (selectedCellsRef.current.size > 0 || highlightedCell) clearCellSelection(true)
      if (selectedInst || selectedSet.size > 0) clearSelection()
    }
    onSelectedModulesChange?.(next)
  }

  function handleClickModuleUnified(path: string, options: boolean | ClickModuleOptions = false) {
    if (!onModuleLayersChange) {
      onToggleModuleLayer(path)
      return
    }
    const { nextLayers, nextSelected } = clickModuleWithAutoColor(moduleLayers, path, options)
    if (nextSelected.length > 0) {
      if (selectedCellsRef.current.size > 0 || highlightedCell) clearCellSelection(true)
      if (selectedInst || selectedSet.size > 0) clearSelection()
    }
    onModuleLayersChange(nextLayers)
    onSelectedModulesChange?.(nextSelected)
  }

  function handleSelectModulesDistinctUnified(paths: string[]) {
    if (!onModuleLayersChange) {
      handleSelectModulesUnified(paths)
      return
    }
    const { nextLayers, nextSelected } = selectModulesDistinctAutoColor(moduleLayers, paths)
    if (nextSelected.length > 0) {
      if (selectedCellsRef.current.size > 0 || highlightedCell) clearCellSelection(true)
      if (selectedInst || selectedSet.size > 0) clearSelection()
    }
    onModuleLayersChange(nextLayers)
    onSelectedModulesChange?.(nextSelected)
  }

  function handleUnifiedPaintSelected(color: string) {
    if (selectedCellsRef.current.size > 0) {
      paintSelectedCells(color)
      return
    }
    if (selectedModulesRef.current.length > 0 && onModuleLayersChange) {
      onModuleLayersChange(paintModulePaths(moduleLayers, selectedModulesRef.current, color))
      return
    }
    if (selectedMacrosList.length > 0 && onModuleLayersChange) {
      onModuleLayersChange(paintModulePaths(moduleLayers, selectedMacrosList, color, { isMacro: true }))
    }
  }

  function handleUnifiedPaintSelectedDistinct() {
    if (!onModuleLayersChange) return
    if (selectedModulesRef.current.length >= 2) {
      onModuleLayersChange(
        paintModulePaths(moduleLayers, selectedModulesRef.current, MODULE_PALETTE[0], { distinctColors: true }),
      )
      return
    }
    if (selectedMacrosList.length >= 2) {
      onModuleLayersChange(
        paintModulePaths(moduleLayers, selectedMacrosList, MODULE_PALETTE[0], { distinctColors: true, isMacro: true }),
      )
    }
  }

  function handleUnifiedSetFillStyle(style: ColorFillStyle) {
    if (!onModuleLayersChange) return
    if (selectedModulesRef.current.length > 0) {
      onModuleLayersChange(setModulePathsFillStyle(moduleLayers, selectedModulesRef.current, style))
      return
    }
    if (selectedMacrosList.length > 0) {
      onModuleLayersChange(setModulePathsFillStyle(moduleLayers, selectedMacrosList, style))
    }
  }

  function handleUnifiedUnpaintSelected() {
    if (selectedCellsRef.current.size > 0) {
      unpaintSelectedCells()
      return
    }
    if (selectedModulesRef.current.length > 0 && onModuleLayersChange) {
      onModuleLayersChange(unpaintModulePaths(moduleLayers, selectedModulesRef.current))
      onSelectedModulesChange?.([])
      return
    }
    if (selectedMacrosList.length > 0 && onModuleLayersChange) {
      onModuleLayersChange(unpaintModulePaths(moduleLayers, selectedMacrosList))
    }
  }

  function handleUnifiedFocusSelected() {
    if (selectedCellsRef.current.size > 0) {
      focusSelectedCells()
      return
    }
    if (selectedModulesRef.current.length > 0) {
      focusModulePathsList(selectedModulesRef.current)
      return
    }
    if (selectedMacrosList.length > 0) {
      focusModulePathsList(selectedMacrosList)
    }
  }

  function handleUnifiedClearSelection() {
    clearCellSelection(true)
    clearSelection()
    if (selectedModulesRef.current.length > 0) onSelectedModulesChange?.([])
  }

  function handleUnifiedSelectPaintedColor(color: string, focus = false) {
    const { modules, macros } = selectModulePathsByColor(moduleLayers, color)
    if (modules.length > 0) {
      handleSelectModulesUnified(modules)
      if (focus) focusModulePathsList(modules)
      return
    }
    if (macros.length > 0) {
      clearCellSelection(true)
      if (selectedModulesRef.current.length > 0) onSelectedModulesChange?.([])
      setSelectedSet(new Set(macros))
      onSelectInst(macros[0])
      if (focus) focusModulePathsList(macros)
      return
    }
    selectPaintedColorGroup(color, focus)
  }

  function handleUnifiedClearPaintedColor(color: string) {
    if (onModuleLayersChange && moduleLayers.length > 0) {
      const next = clearModuleLayersByColor(moduleLayers, color)
      if (next.length !== moduleLayers.length) {
        onModuleLayersChange(next)
        if (selectedModule && !next.some(l => moduleLayerFocusKey(l) === selectedModule || l.path === selectedModule)) {
          onFocusModule('')
        }
      }
    }
    clearPaintedColorGroup(color)
  }

  function handleUnifiedClearAllPainted() {
    if (onModuleLayersChange && moduleLayers.length > 0) {
      onModuleLayersChange([])
      onFocusModule('')
    }
    clearAllPaintedCells()
  }

  function applyUniformHaloToSelected(marginUm: number) {
    if (!activeTargets.length || !canWrite) return
    const v = clamp(Number(marginUm.toFixed(2)), 0, 500)
    const nextHalo: [number, number, number, number] = [v, v, v, v]
    const next = new Map(overrides)
    for (const cur of activeTargets) {
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: nextHalo,
        locked: cur.locked,
      })
    }
    onOverridesChange(next)
    if (v > 0 && !layers.halo) setLayers(prev => ({ ...prev, halo: true }))
  }

  function downloadClientExport(format: 'innovus' | 'icc2' | 'csv', overrideOnlyChanged?: boolean, overrideCleanSlate?: boolean) {
    const useOnlyChanged = overrideOnlyChanged !== undefined ? overrideOnlyChanged : onlyChangedTcl
    const useCleanSlate = overrideCleanSlate !== undefined ? overrideCleanSlate : cleanSlateTcl
    const content = generateClientTcl(scene, overrides, format, proposalTitle || 'Designer_Draft', useOnlyChanged, userBlockages, useCleanSlate)
    const ext = format === 'csv' ? 'csv' : 'tcl'
    const suffix = useCleanSlate ? '_clean_slate' : useOnlyChanged ? '_delta' : ''
    downloadText(content, `${scene.design_name}_${scene.fp_ver}_${format}${suffix}.${ext}`)
  }

  function handleLegendInteracting(active: boolean) {
    legendInteractingRef.current = active
    setLegendInteracting(active)
    if (active) {
      setHoveredName('')
      clearHoveredCell()
      clearHoveredNetRoute()
      hoveredDriveBinRef.current = -1
      setHoveredDrive(null)
    }
  }

  function onMacroHover(e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    clearHoveredCell()
    clearHoveredNetRoute()
    if (hoveredDriveBinRef.current !== -1) {
      hoveredDriveBinRef.current = -1
      setHoveredDrive(null)
    }
    if (dragRef.current || flowDragRef.current || legendInteractingRef.current || tool === 'ruler' || tool === 'util' || tool === 'capture') {
      if (hoveredName) setHoveredName('')
      return
    }
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (hoveredName !== macro.inst_name) setHoveredName(macro.inst_name)
    else placePopover()
  }

  function onPinHover(e: MouseEvent<SVGGElement>, pinEntry: VisiblePinEntry) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    clearHoveredCell()
    clearHoveredNetRoute()
    if (hoveredDriveBinRef.current !== -1) {
      hoveredDriveBinRef.current = -1
      setHoveredDrive(null)
    }
    if (dragRef.current || flowDragRef.current || tool === 'ruler' || tool === 'util' || tool === 'capture') {
      if (hoveredPinId !== null) setHoveredPinId(null)
      return
    }
    if (hoveredName) setHoveredName('')
    if (hoveredPinId !== pinEntry.id) setHoveredPinId(pinEntry.id)
    else placePopover()
  }

  function onPtPathHover(e: MouseEvent<SVGElement>, pathId: string) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    clearHoveredCell()
    clearHoveredNetRoute()
    if (hoveredDriveBinRef.current !== -1) {
      hoveredDriveBinRef.current = -1
      setHoveredDrive(null)
    }
    if (dragRef.current || flowDragRef.current || legendInteractingRef.current || tool === 'ruler' || tool === 'util' || tool === 'capture') {
      if (hoveredPtPathId) setHoveredPtPathId('')
      if (hoveredPtOnCanvas) setHoveredPtOnCanvas(false)
      return
    }
    if (hoveredName) setHoveredName('')
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (!hoveredPtOnCanvas) setHoveredPtOnCanvas(true)
    if (hoveredPtPathId !== pathId) setHoveredPtPathId(pathId)
    else placePopover()
  }

  const hoveredPin = hoveredPinId !== null ? visiblePins.find(item => item.id === hoveredPinId) : undefined
  const hoveredPtPath = hoveredPtOnCanvas && hoveredPtPathId ? visiblePtPaths.find(item => item.path.id === hoveredPtPathId) : undefined

  useLayoutEffect(() => {
    if (hoveredName || hoveredPin || hoveredPtPath || hoveredDrive || hoveredNetRoute) placePopover()
  }, [hoveredName, hoveredPin, hoveredPtPath, hoveredDrive, hoveredNetRoute, placePopover])

  const matchedAhbCount = useMemo(() => {
    if (!ahbHighlightInsts || ahbHighlightInsts.size === 0) return 0
    let count = 0
    for (const m of effectiveMacros) {
      const sn = m.inst_name.split('/').pop() || m.inst_name
      if (ahbHighlightInsts.has(m.inst_name) || ahbHighlightInsts.has(sn)) count++
    }
    return count
  }, [ahbHighlightInsts, effectiveMacros])

  const hoveredIndex = hoveredName ? effectiveMacros.findIndex(m => m.inst_name === hoveredName) : -1
  const hovered = hoveredIndex >= 0 ? effectiveMacros[hoveredIndex] : undefined
  const hoveredMacroPins = useMemo<ResolvedInstancePins | null>(() => {
    if (!hovered || hoveredIndex < 0 || !pinPackStore) return null
    return pinPackStore.getMacroPinInfo(hoveredIndex, hovered)
  }, [hovered, hoveredIndex, pinPackStore])
  const hoveredIsAhb = Boolean(
    hovered && ahbHighlightInsts && ahbHighlightInsts.size > 0 &&
    (ahbHighlightInsts.has(hovered.inst_name) || ahbHighlightInsts.has(hovered.inst_name.split('/').pop() || hovered.inst_name)),
  )

  return {
    clearSelection,
    clearCellSelection,
    currentSelection,
    selectSingleOrToggleCell,
    paintSelectedCells,
    unpaintSelectedCells,
    focusSelectedCells,
    focusCellsList,
    selectPaintedColorGroup,
    clearPaintedColorGroup,
    clearAllPaintedCells,
    previewPaintSelectedCells,
    activeTargets,
    kindsPresent,
    hasSram,
    hasNonSram,
    primaryTarget,
    anySelectedUnlocked,
    allSelectedLocked,
    selectedMacrosList,
    handleSelectModulesUnified,
    handleClickModuleUnified,
    handleSelectModulesDistinctUnified,
    handleUnifiedPaintSelected,
    handleUnifiedPaintSelectedDistinct,
    handleUnifiedSetFillStyle,
    handleUnifiedUnpaintSelected,
    handleUnifiedFocusSelected,
    handleUnifiedClearSelection,
    handleUnifiedSelectPaintedColor,
    handleUnifiedClearPaintedColor,
    handleUnifiedClearAllPainted,
    applyUniformHaloToSelected,
    downloadClientExport,
    handleLegendInteracting,
    onMacroHover,
    onPinHover,
    onPtPathHover,
    hoveredPin,
    hoveredPtPath,
    matchedAhbCount,
    hovered,
    hoveredMacroPins,
    hoveredIsAhb,
  }
}
