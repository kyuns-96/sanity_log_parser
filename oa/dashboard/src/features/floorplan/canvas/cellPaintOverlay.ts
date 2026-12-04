import type { CellPackCellHit, CellPackCellKind } from '../cellPack'
import type { ResolvedCellNameEntry } from '../cellNamePack'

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
}

/**
 * Renders custom painted cells and currently selected cells on a dedicated DPR-aware 2D canvas.
 * Fills each cell's exact physical rectangle cleanly (no origin dot or crosshair) and stays fast
 * even when thousands of cells are marquee-selected or painted.
 */
export function drawCellSelectionAndPaintCanvas(
  canvas: HTMLCanvasElement,
  params: DrawCellOverlayParams,
): boolean {
  const { width, height, vbX, vbY, k, isDarkTheme, paintedCells, selectedCells, extraSelectedCell } = params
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

  // Pass 1: Custom painted cells (grouped by color to minimize canvas state transitions)
  if (paintedCells.size > 0) {
    const byColor = new Map<string, PaintedCellItem[]>()
    for (const item of paintedCells.values()) {
      const list = byColor.get(item.color)
      if (list) list.push(item)
      else byColor.set(item.color, [item])
    }

    for (const [color, items] of byColor) {
      const borderColor = darkenHex(color, isDarkTheme ? 0.68 : 0.56)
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
          const dw = Math.max(2.5, rawSw)
          const dh = Math.max(2.5, rawSh)
          const dx = rawSx + (rawSw - dw) * 0.5
          const dy = rawSy + (rawSh - dh) * 0.5
          ctx.globalAlpha = 0.94
          ctx.fillStyle = color
          ctx.fillRect(dx, dy, dw, dh)
        } else {
          ctx.globalAlpha = 1
          ctx.fillStyle = dieBack
          ctx.fillRect(rawSx, rawSy, rawSw, rawSh)
          ctx.globalAlpha = 0.88
          ctx.fillStyle = color
          ctx.fillRect(rawSx, rawSy, rawSw, rawSh)
          if (rawSw >= 3.5 && rawSh >= 3.5) {
            ctx.globalAlpha = 0.92
            ctx.strokeStyle = borderColor
            ctx.lineWidth = 1
            ctx.strokeRect(rawSx + 0.5, rawSy + 0.5, Math.max(0.5, rawSw - 1), Math.max(0.5, rawSh - 1))
          }
        }
      }
    }
  }

  // Pass 2: Selected cells (clean solid cell fill if unpainted; crisp high-contrast selection frame if already painted)
  const selFill = isDarkTheme ? '#38bdf8' : '#2563eb'
  const selEdge = isDarkTheme ? '#e0f2fe' : '#1e40af'
  const selOuterContrast = isDarkTheme ? '#ffffff' : '#0f172a'
  const selInnerContrast = isDarkTheme ? '#0f172a' : '#ffffff'

  const drawSelected = (c: SelectedCellItem) => {
    const rawSx = (c.llx - vbX) * invK
    const rawSy = (-(c.lly + c.height) - vbY) * invK
    const rawSw = c.width * invK
    const rawSh = c.height * invK
    if (rawSx + rawSw < -cullPad || rawSx > width + cullPad || rawSy + rawSh < -cullPad || rawSy > height + cullPad) {
      return
    }
    const isPainted = paintedCells.has(c.key)
    const minPx = 3
    const dw = Math.max(minPx, rawSw)
    const dh = Math.max(minPx, rawSh)
    const dx = rawSw < minPx ? rawSx + (rawSw - dw) * 0.5 : rawSx
    const dy = rawSh < minPx ? rawSy + (rawSh - dh) * 0.5 : rawSy

    if (!isPainted) {
      // Fill the exact cell rectangle cleanly — no origin dot, no crosshair.
      ctx.globalAlpha = 1
      ctx.fillStyle = dieBack
      ctx.fillRect(dx, dy, dw, dh)
      ctx.globalAlpha = isDarkTheme ? 0.82 : 0.78
      ctx.fillStyle = selFill
      ctx.fillRect(dx, dy, dw, dh)
      if (dw >= 4 && dh >= 4) {
        ctx.globalAlpha = 0.96
        ctx.strokeStyle = selEdge
        ctx.lineWidth = 1.4
        ctx.strokeRect(dx + 0.7, dy + 0.7, Math.max(0.5, dw - 1.4), Math.max(0.5, dh - 1.4))
      }
    } else {
      // Preserve the painted interior color while outlining the selected cell clearly.
      ctx.globalAlpha = 0.96
      ctx.strokeStyle = selOuterContrast
      if (dw < 6 || dh < 6) {
        ctx.lineWidth = 1.4
        ctx.strokeRect(dx - 1, dy - 1, dw + 2, dh + 2)
      } else {
        ctx.lineWidth = 2
        ctx.strokeRect(dx + 0.5, dy + 0.5, Math.max(1, dw - 1), Math.max(1, dh - 1))
        if (dw >= 7 && dh >= 7) {
          ctx.globalAlpha = 0.88
          ctx.strokeStyle = selInnerContrast
          ctx.lineWidth = 1
          ctx.strokeRect(dx + 2, dy + 2, Math.max(0.5, dw - 4), Math.max(0.5, dh - 4))
        }
      }
    }
  }

  for (const c of selectedCells.values()) {
    drawSelected(c)
  }
  if (hasExtra && extraSelectedCell) {
    drawSelected(extraSelectedCell)
  }

  ctx.globalAlpha = 1
  return true
}
