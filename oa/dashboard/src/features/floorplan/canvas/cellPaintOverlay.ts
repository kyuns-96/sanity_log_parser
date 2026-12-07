import type { CellPackCellHit, CellPackCellKind } from '../cellPack'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import type { ColorFillStyle } from '../moduleContours'

export interface SelectedCellItem {
  /** Stable key inside CellPackStore (`chunkKey#cellIndex`) or synthetic `name:<fullPath>` fallback. */
  key: string
  nodeId: number
  nodePath: string
  llx: number
  lly: number
  width: number
  height: number
  areaUm2: number
  kind: CellPackCellKind
  hasCellKinds: boolean
  resolvedName: ResolvedCellNameEntry | null
}

export interface PaintedCellItem extends SelectedCellItem {
  color: string
  /** Optional explicit fill style; STD-cells default to `'fill'` (full cell fill). */
  fillStyle?: ColorFillStyle
}

export interface CellPaintColorPreset {
  hex: string
  label: string
}

/** High-contrast EDA highlight palette distinguishable on both light and dark canvases. */
export const CELL_PAINT_PALETTE: readonly CellPaintColorPreset[] = [
  { hex: '#ef4444', label: '빨강' },
  { hex: '#f97316', label: '주황' },
  { hex: '#eab308', label: '노랑' },
  { hex: '#22c55e', label: '초록' },
  { hex: '#06b6d4', label: '청록' },
  { hex: '#2563eb', label: '파랑' },
  { hex: '#8b5cf6', label: '보라' },
  { hex: '#ec4899', label: '분홍' },
] as const

export function cellHitToSelectedCell(
  hit: CellPackCellHit,
  resolvedName: ResolvedCellNameEntry | null = null,
): SelectedCellItem {
  return {
    key: hit.key,
    nodeId: hit.nodeId,
    nodePath: hit.nodePath,
    llx: hit.llx,
    lly: hit.lly,
    width: hit.width,
    height: hit.height,
    areaUm2: hit.areaUm2,
    kind: hit.kind,
    hasCellKinds: hit.hasCellKinds,
    resolvedName,
  }
}

export function highlightedEntryToFallbackCell(
  entry: ResolvedCellNameEntry,
  avgCellHeightUm: number,
): SelectedCellItem {
  const ch = Math.max(0.4, avgCellHeightUm || 1.8)
  const cw = Number((ch * 1.4).toFixed(4))
  return {
    key: `name:${entry.fullPath}`,
    nodeId: -1,
    nodePath: entry.parentPath || '(top)',
    llx: entry.x,
    lly: entry.y,
    width: cw,
    height: Number(ch.toFixed(4)),
    areaUm2: Number((cw * ch).toFixed(4)),
    kind: entry.kind,
    hasCellKinds: true,
    resolvedName: entry,
  }
}

const darkenedHexCache = new Map<string, string>()
const MAX_DARKENED_HEX_CACHE = 256

function darkenHex(hex: string, factor = 0.58): string {
  const cacheKey = `${hex}:${factor}`
  const cached = darkenedHexCache.get(cacheKey)
  if (cached) return cached
  const clean = hex.replace('#', '')
  let r = 37
  let g = 99
  let b = 235
  if (clean.length === 3) {
    r = parseInt(clean[0] + clean[0], 16)
    g = parseInt(clean[1] + clean[1], 16)
    b = parseInt(clean[2] + clean[2], 16)
  } else if (clean.length >= 6) {
    r = parseInt(clean.slice(0, 2), 16)
    g = parseInt(clean.slice(2, 4), 16)
    b = parseInt(clean.slice(4, 6), 16)
  }
  const dr = Math.max(0, Math.min(255, Math.round(r * factor)))
  const dg = Math.max(0, Math.min(255, Math.round(g * factor)))
  const db = Math.max(0, Math.min(255, Math.round(b * factor)))
  const res = `rgb(${dr}, ${dg}, ${db})`
  if (darkenedHexCache.size >= MAX_DARKENED_HEX_CACHE) {
    darkenedHexCache.clear()
  }
  darkenedHexCache.set(cacheKey, res)
  return res
}

export interface DrawCellOverlayParams {
  width: number
  height: number
  vbX: number
  vbY: number
  k: number
  isDarkTheme: boolean
  paintedCells: ReadonlyMap<string, PaintedCellItem>
  selectedCells: ReadonlyMap<string, SelectedCellItem>
  /** Optional fallback cell for an externally searched `highlightedCell` not in `selectedCells`. */
  extraSelectedCell?: SelectedCellItem | null
  /** Optional live color-picker preview color applied to `selectedCells` without mutating React state. */
  previewPaintColor?: string | null
}

/**
 * Renders custom painted cells and currently selected cells on a dedicated DPR-aware 2D canvas.
 * Uses batched Canvas2D path/state passes so even 20,000+ cells or 60Hz live color-picker drags
 * render in sub-millisecond time without React re-renders.
 */
export function drawCellSelectionAndPaintCanvas(
  canvas: HTMLCanvasElement,
  params: DrawCellOverlayParams,
): boolean {
  const {
    width,
    height,
    vbX,
    vbY,
    k,
    isDarkTheme,
    paintedCells,
    selectedCells,
    extraSelectedCell,
    previewPaintColor = null,
  } = params
  const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
  const fbW = Math.max(1, Math.round(width * dpr))
  const fbH = Math.max(1, Math.round(height * dpr))
  if (canvas.width !== fbW || canvas.height !== fbH) {
    canvas.width = fbW
    canvas.height = fbH
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return false
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  const hasExtra = Boolean(extraSelectedCell && !selectedCells.has(extraSelectedCell.key))
  if (!(k > 0) || (paintedCells.size === 0 && selectedCells.size === 0 && !hasExtra)) {
    return false
  }

  const invK = 1 / k
  const cullPad = 4
  const dieBack = isDarkTheme ? 'rgba(11, 18, 32, 0.36)' : 'rgba(255, 255, 255, 0.38)'
  const hasPreview = Boolean(previewPaintColor && selectedCells.size > 0)

  const drawPaintedGroup = (color: string, items: readonly SelectedCellItem[], outlineOnly = false) => {
    const smallX: number[] = []
    const smallY: number[] = []
    const smallW: number[] = []
    const smallH: number[] = []
    const largeX: number[] = []
    const largeY: number[] = []
    const largeW: number[] = []
    const largeH: number[] = []

    for (let i = 0; i < items.length; i++) {
      const c = items[i]
      const rawSx = (c.llx - vbX) * invK
      const rawSy = (-(c.lly + c.height) - vbY) * invK
      const rawSw = c.width * invK
      const rawSh = c.height * invK
      if (rawSx + rawSw < -cullPad || rawSx > width + cullPad || rawSy + rawSh < -cullPad || rawSy > height + cullPad) {
        continue
      }
      if (rawSw < 2.5 || rawSh < 2.5) {
        const dw = Math.max(outlineOnly ? 3 : 2.5, rawSw)
        const dh = Math.max(outlineOnly ? 3 : 2.5, rawSh)
        smallX.push(rawSx + (rawSw - dw) * 0.5)
        smallY.push(rawSy + (rawSh - dh) * 0.5)
        smallW.push(dw)
        smallH.push(dh)
      } else {
        largeX.push(rawSx)
        largeY.push(rawSy)
        largeW.push(rawSw)
        largeH.push(rawSh)
      }
    }

    if (outlineOnly) {
      if (smallX.length > 0) {
        ctx.globalAlpha = 0.96
        ctx.strokeStyle = color
        ctx.lineWidth = 1.25
        ctx.beginPath()
        for (let i = 0; i < smallX.length; i++) {
          ctx.rect(smallX[i] + 0.5, smallY[i] + 0.5, Math.max(1.5, smallW[i] - 1), Math.max(1.5, smallH[i] - 1))
        }
        ctx.stroke()
      }
      if (largeX.length > 0) {
        ctx.globalAlpha = 0.96
        ctx.strokeStyle = color
        ctx.lineWidth = 1.5
        ctx.beginPath()
        for (let i = 0; i < largeX.length; i++) {
          ctx.rect(largeX[i] + 0.75, largeY[i] + 0.75, Math.max(1, largeW[i] - 1.5), Math.max(1, largeH[i] - 1.5))
        }
        ctx.stroke()
      }
      return
    }

    if (smallX.length > 0) {
      ctx.globalAlpha = 0.94
      ctx.fillStyle = color
      ctx.beginPath()
      for (let i = 0; i < smallX.length; i++) {
        ctx.rect(smallX[i], smallY[i], smallW[i], smallH[i])
      }
      ctx.fill()
    }

    if (largeX.length > 0) {
      ctx.globalAlpha = 1
      ctx.fillStyle = dieBack
      ctx.beginPath()
      for (let i = 0; i < largeX.length; i++) {
        ctx.rect(largeX[i], largeY[i], largeW[i], largeH[i])
      }
      ctx.fill()

      ctx.globalAlpha = 0.88
      ctx.fillStyle = color
      ctx.fill()

      let hasBorder = false
      ctx.beginPath()
      for (let i = 0; i < largeX.length; i++) {
        const sw = largeW[i]
        const sh = largeH[i]
        if (sw >= 3.5 && sh >= 3.5) {
          ctx.rect(largeX[i] + 0.5, largeY[i] + 0.5, Math.max(0.5, sw - 1), Math.max(0.5, sh - 1))
          hasBorder = true
        }
      }
      if (hasBorder) {
        ctx.globalAlpha = 0.92
        ctx.strokeStyle = darkenHex(color, isDarkTheme ? 0.68 : 0.56)
        ctx.lineWidth = 1
        ctx.stroke()
      }
    }
  }

  // Pass 1: Custom painted cells (grouped by color + style; skip selected cells if a live preview color overrides them)
  if (paintedCells.size > 0) {
    const byFill = new Map<string, PaintedCellItem[]>()
    const byOutline = new Map<string, PaintedCellItem[]>()
    for (const item of paintedCells.values()) {
      if (hasPreview && selectedCells.has(item.key)) continue
      const targetMap = item.fillStyle === 'outline' ? byOutline : byFill
      const list = targetMap.get(item.color)
      if (list) list.push(item)
      else targetMap.set(item.color, [item])
    }
    for (const [color, items] of byFill) {
      drawPaintedGroup(color, items, false)
    }
    for (const [color, items] of byOutline) {
      drawPaintedGroup(color, items, true)
    }
  }

  // Pass 1b: Live preview color for selected cells (zero React state churn during color-picker drag)
  if (hasPreview && previewPaintColor) {
    drawPaintedGroup(previewPaintColor, Array.from(selectedCells.values()))
  }

  // Pass 2: Selected cells (batched paths for unpainted solid fills & painted high-contrast frames)
  const selFill = isDarkTheme ? '#38bdf8' : '#2563eb'
  const selEdge = isDarkTheme ? '#e0f2fe' : '#1e40af'
  const selOuterContrast = isDarkTheme ? '#ffffff' : '#0f172a'
  const selInnerContrast = isDarkTheme ? '#0f172a' : '#ffffff'

  const unpaintedX: number[] = []
  const unpaintedY: number[] = []
  const unpaintedW: number[] = []
  const unpaintedH: number[] = []

  const paintedSmallX: number[] = []
  const paintedSmallY: number[] = []
  const paintedSmallW: number[] = []
  const paintedSmallH: number[] = []

  const paintedLargeX: number[] = []
  const paintedLargeY: number[] = []
  const paintedLargeW: number[] = []
  const paintedLargeH: number[] = []

  const collectSelected = (c: SelectedCellItem) => {
    const rawSx = (c.llx - vbX) * invK
    const rawSy = (-(c.lly + c.height) - vbY) * invK
    const rawSw = c.width * invK
    const rawSh = c.height * invK
    if (rawSx + rawSw < -cullPad || rawSx > width + cullPad || rawSy + rawSh < -cullPad || rawSy > height + cullPad) {
      return
    }
    const isPainted = hasPreview || paintedCells.has(c.key)
    const minPx = 3
    const dw = Math.max(minPx, rawSw)
    const dh = Math.max(minPx, rawSh)
    const dx = rawSw < minPx ? rawSx + (rawSw - dw) * 0.5 : rawSx
    const dy = rawSh < minPx ? rawSy + (rawSh - dh) * 0.5 : rawSy

    if (!isPainted) {
      unpaintedX.push(dx)
      unpaintedY.push(dy)
      unpaintedW.push(dw)
      unpaintedH.push(dh)
    } else if (dw < 6 || dh < 6) {
      paintedSmallX.push(dx - 1)
      paintedSmallY.push(dy - 1)
      paintedSmallW.push(dw + 2)
      paintedSmallH.push(dh + 2)
    } else {
      paintedLargeX.push(dx)
      paintedLargeY.push(dy)
      paintedLargeW.push(dw)
      paintedLargeH.push(dh)
    }
  }

  for (const c of selectedCells.values()) {
    collectSelected(c)
  }
  if (hasExtra && extraSelectedCell) {
    collectSelected(extraSelectedCell)
  }

  if (unpaintedX.length > 0) {
    ctx.globalAlpha = 1
    ctx.fillStyle = dieBack
    ctx.beginPath()
    for (let i = 0; i < unpaintedX.length; i++) {
      ctx.rect(unpaintedX[i], unpaintedY[i], unpaintedW[i], unpaintedH[i])
    }
    ctx.fill()

    ctx.globalAlpha = isDarkTheme ? 0.82 : 0.78
    ctx.fillStyle = selFill
    ctx.fill()

    let hasEdge = false
    ctx.beginPath()
    for (let i = 0; i < unpaintedX.length; i++) {
      const dw = unpaintedW[i]
      const dh = unpaintedH[i]
      if (dw >= 4 && dh >= 4) {
        ctx.rect(unpaintedX[i] + 0.7, unpaintedY[i] + 0.7, Math.max(0.5, dw - 1.4), Math.max(0.5, dh - 1.4))
        hasEdge = true
      }
    }
    if (hasEdge) {
      ctx.globalAlpha = 0.96
      ctx.strokeStyle = selEdge
      ctx.lineWidth = 1.4
      ctx.stroke()
    }
  }

  if (paintedSmallX.length > 0) {
    ctx.globalAlpha = 0.96
    ctx.strokeStyle = selOuterContrast
    ctx.lineWidth = 1.4
    ctx.beginPath()
    for (let i = 0; i < paintedSmallX.length; i++) {
      ctx.rect(paintedSmallX[i], paintedSmallY[i], paintedSmallW[i], paintedSmallH[i])
    }
    ctx.stroke()
  }

  if (paintedLargeX.length > 0) {
    ctx.globalAlpha = 0.96
    ctx.strokeStyle = selOuterContrast
    ctx.lineWidth = 2
    ctx.beginPath()
    for (let i = 0; i < paintedLargeX.length; i++) {
      ctx.rect(paintedLargeX[i] + 0.5, paintedLargeY[i] + 0.5, Math.max(1, paintedLargeW[i] - 1), Math.max(1, paintedLargeH[i] - 1))
    }
    ctx.stroke()

    let hasInner = false
    ctx.beginPath()
    for (let i = 0; i < paintedLargeX.length; i++) {
      const dw = paintedLargeW[i]
      const dh = paintedLargeH[i]
      if (dw >= 7 && dh >= 7) {
        ctx.rect(paintedLargeX[i] + 2, paintedLargeY[i] + 2, Math.max(0.5, dw - 4), Math.max(0.5, dh - 4))
        hasInner = true
      }
    }
    if (hasInner) {
      ctx.globalAlpha = 0.88
      ctx.strokeStyle = selInnerContrast
      ctx.lineWidth = 1
      ctx.stroke()
    }
  }

  ctx.globalAlpha = 1
  return true
}
