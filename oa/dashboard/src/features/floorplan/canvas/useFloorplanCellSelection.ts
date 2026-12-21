import { type ModuleLayer } from '../moduleContours'
import type { CellKindFilter, CellNamePackStore, ResolvedCellNameEntry } from '../cellNamePack'
import { cellHitToSelectedCell, CellPaintOverlayRenderer, drawCellSelectionAndPaintCanvas, type PaintedCellItem, type SelectedCellItem } from './cellPaintOverlay'

export interface UseFloorplanCellSelectionParams {
  selectedSet: Set<string>
  selectedInst: string
  setSelectedSet: (next: Set<string>) => void
  onSelectInst: (inst: string) => void
  cellPickReqRef: import("react").RefObject<number>
  setSelectedCells: import("react").Dispatch<import("react").SetStateAction<Map<string, SelectedCellItem>>>
  setSelectionTruncated: import("react").Dispatch<import("react").SetStateAction<boolean>>
  highlightedCell: ResolvedCellNameEntry | null
  onSelectCell: ((cell: ResolvedCellNameEntry | null) => void) | undefined
  lastCanvasEmittedCellRef: import("react").RefObject<string | null>
  selectedCellsRef: import("react").RefObject<Map<string, SelectedCellItem>>
  paintedCellsRef: import("react").RefObject<Map<string, PaintedCellItem>>
  cellNamePackStore: CellNamePackStore | null
  moduleLayers: ModuleLayer[]
  cellKindFilter: CellKindFilter
  previewPaintColorRef: import("react").RefObject<string | null>
  paintPreviewRafRef: import("react").RefObject<number | null>
  cellPaintCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  cellPaintRendererRef: import("react").RefObject<CellPaintOverlayRenderer | null>
  cellPaintDrawArgsRef: import("react").RefObject<{ width: number; height: number; vbX: number; vbY: number; k: number; isDarkTheme: boolean; paintedCells: Map<string, PaintedCellItem>; selectedCells: Map<string, SelectedCellItem>; extraSelectedCell: SelectedCellItem | null; }>
  marqueeSelectReqRef: import("react").RefObject<number>
  setPaintedCells: import("react").Dispatch<import("react").SetStateAction<Map<string, PaintedCellItem>>>
  effectiveMaxZoom: number
  baseW: number
  baseH: number
  stopArrowPan: () => void
  setView: import("react").Dispatch<import("react").SetStateAction<{ zoom: number; panX: number; panY: number; }>>
  centerX: number
  centerY: number
}

export function useFloorplanCellSelection({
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
}: UseFloorplanCellSelectionParams) {
  function currentSelection(): Set<string> {
    return selectedSet.size ? selectedSet : new Set(selectedInst ? [selectedInst] : [])
  }

  function clearSelection() {
    setSelectedSet(new Set())
    onSelectInst('')
  }

  function clearCellSelection(syncExternal = true) {
    cellPickReqRef.current++
    marqueeSelectReqRef.current++
    setSelectedCells(prev => (prev.size ? new Map() : prev))
    setSelectionTruncated(false)
    if (syncExternal && highlightedCell && onSelectCell) {
      lastCanvasEmittedCellRef.current = '__clearing__'
      onSelectCell(null)
    }
  }

  function selectSingleOrToggleCell(
    hit: import('../cellPack').CellPackCellHit,
    resolvedName: ResolvedCellNameEntry | null,
    toggle: boolean,
  ) {
    cellPickReqRef.current++
    marqueeSelectReqRef.current++
    const existingSel = selectedCellsRef.current.get(hit.key)
    const existingPainted = paintedCellsRef.current.get(hit.key)
    const initialName = resolvedName ?? existingSel?.resolvedName ?? existingPainted?.resolvedName ?? null
    const item = cellHitToSelectedCell(hit, initialName)

    if (toggle) {
      const next = new Map(selectedCellsRef.current)
      if (next.has(hit.key)) next.delete(hit.key)
      else next.set(hit.key, item)
      setSelectedCells(next)
      setSelectionTruncated(false)
      if (next.size === 1) {
        const only = next.values().next().value as SelectedCellItem
        if (only.resolvedName && onSelectCell) {
          lastCanvasEmittedCellRef.current = only.resolvedName.fullPath
          onSelectCell(only.resolvedName)
        } else if (highlightedCell && onSelectCell) {
          lastCanvasEmittedCellRef.current = '__clearing__'
          onSelectCell(null)
        }
      } else if (highlightedCell && onSelectCell) {
        lastCanvasEmittedCellRef.current = '__clearing__'
        onSelectCell(null)
      }
      return
    }

    if (selectedCellsRef.current.size === 1 && selectedCellsRef.current.has(hit.key)) {
      clearCellSelection(true)
      return
    }

    setSelectedCells(new Map([[hit.key, item]]))
    setSelectionTruncated(false)
    if (initialName) {
      if (onSelectCell) {
        lastCanvasEmittedCellRef.current = initialName.fullPath
        onSelectCell(initialName)
      }
      return
    }
    if (cellNamePackStore) {
      const reqId = ++cellPickReqRef.current
      const [dx0, dy0, dx1, dy1] = cellNamePackStore.index.die_bbox_um
      const radiusUm = Math.max(
        0.35,
        (Math.hypot(dx1 - dx0, dy1 - dy0) / 65535) * 3.0,
        Math.min(hit.width, hit.height) * 0.6,
      )
      const prefPrefixes = hit.nodePath && hit.nodePath !== '(top)'
        ? [hit.nodePath]
        : moduleLayers.map(l => l.path)
      const kindHint = hit.hasCellKinds ? hit.kind : cellKindFilter
      void cellNamePackStore
        .findNearestCellAt(hit.llx, hit.lly, radiusUm, {
          preferredPrefixes: prefPrefixes,
          kindFilter: kindHint,
        })
        .then(entry => {
          if (cellPickReqRef.current !== reqId) return
          if (entry) {
            setSelectedCells(prev => {
              const cur = prev.get(hit.key)
              if (!cur) return prev
              const next = new Map(prev)
              next.set(hit.key, { ...cur, resolvedName: entry })
              return next
            })
            if (onSelectCell) {
              lastCanvasEmittedCellRef.current = entry.fullPath
              onSelectCell(entry)
            }
          } else if (highlightedCell && onSelectCell) {
            lastCanvasEmittedCellRef.current = '__clearing__'
            onSelectCell(null)
          }
        })
        .catch(() => {
          if (cellPickReqRef.current !== reqId) return
          if (highlightedCell && onSelectCell) {
            lastCanvasEmittedCellRef.current = '__clearing__'
            onSelectCell(null)
          }
        })
    } else if (highlightedCell && onSelectCell) {
      lastCanvasEmittedCellRef.current = '__clearing__'
      onSelectCell(null)
    }
  }

  function previewPaintSelectedCells(color: string | null) {
    if (previewPaintColorRef.current === color) return
    previewPaintColorRef.current = color
    if (paintPreviewRafRef.current !== null) return
    paintPreviewRafRef.current = requestAnimationFrame(() => {
      paintPreviewRafRef.current = null
      const drawParams = {
        ...cellPaintDrawArgsRef.current,
        previewPaintColor: previewPaintColorRef.current,
      }
      if (cellPaintRendererRef.current) {
        cellPaintRendererRef.current.render(drawParams)
        return
      }
      const canvas = cellPaintCanvasRef.current
      if (!canvas) return
      drawCellSelectionAndPaintCanvas(canvas, drawParams)
    })
  }

  function paintSelectedCells(color: string, fillStyle?: 'outline' | 'fill') {
    if (paintPreviewRafRef.current !== null) {
      cancelAnimationFrame(paintPreviewRafRef.current)
      paintPreviewRafRef.current = null
    }
    previewPaintColorRef.current = null
    const cur = selectedCellsRef.current
    if (cur.size === 0) return
    setPaintedCells(prev => {
      let changed = false
      for (const key of cur.keys()) {
        const existing = prev.get(key)
        if (existing?.color !== color || existing?.fillStyle !== fillStyle) {
          changed = true
          break
        }
      }
      if (!changed) return prev
      const next = new Map(prev)
      for (const [key, item] of cur) {
        next.set(key, { ...item, color, ...(fillStyle ? { fillStyle } : {}) })
      }
      return next
    })
  }

  function unpaintSelectedCells() {
    if (paintPreviewRafRef.current !== null) {
      cancelAnimationFrame(paintPreviewRafRef.current)
      paintPreviewRafRef.current = null
    }
    previewPaintColorRef.current = null
    const cur = selectedCellsRef.current
    if (cur.size === 0) return
    setPaintedCells(prev => {
      let changed = false
      const next = new Map(prev)
      for (const key of cur.keys()) {
        if (next.delete(key)) changed = true
      }
      return changed ? next : prev
    })
  }

  function focusCellsList(items: Iterable<SelectedCellItem>) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const item of items) {
      if (item.llx < minX) minX = item.llx
      if (item.lly < minY) minY = item.lly
      if (item.llx + item.width > maxX) maxX = item.llx + item.width
      if (item.lly + item.height > maxY) maxY = item.lly + item.height
    }
    if (!(minX < maxX && minY < maxY)) return
    const spanX = Math.max(maxX - minX, 24)
    const spanY = Math.max(maxY - minY, 24)
    const targetW = spanX * 2.1
    const targetH = spanY * 2.1
    const nextZoom = Math.min(effectiveMaxZoom, Math.max(6, Math.min(baseW / targetW, baseH / targetH)))
    stopArrowPan()
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: (minX + maxX) * 0.5 - centerX,
      panY: -((minY + maxY) * 0.5) - centerY,
    })
  }

  function focusSelectedCells() {
    focusCellsList(selectedCellsRef.current.values())
  }

  function selectPaintedColorGroup(color: string, focus = false) {
    const target = color.toLowerCase()
    const next = new Map<string, SelectedCellItem>()
    for (const [key, item] of paintedCellsRef.current) {
      if (item.color.toLowerCase() !== target) continue
      const { color: _c, ...selItem } = item
      void _c
      next.set(key, selItem)
    }
    if (next.size === 0) return
    marqueeSelectReqRef.current++
    clearSelection()
    setSelectedCells(next)
    setSelectionTruncated(false)
    if (highlightedCell && onSelectCell && next.size !== 1) {
      lastCanvasEmittedCellRef.current = '__clearing__'
      onSelectCell(null)
    }
    if (focus) {
      focusCellsList(next.values())
    }
  }

  function clearPaintedColorGroup(color: string) {
    const target = color.toLowerCase()
    setPaintedCells(prev => {
      let changed = false
      const next = new Map(prev)
      for (const [key, item] of prev) {
        if (item.color.toLowerCase() === target) {
          next.delete(key)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  function clearAllPaintedCells() {
    setPaintedCells(prev => (prev.size ? new Map() : prev))
  }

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
  }
}
