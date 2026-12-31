import type { CellPackCellHit, CellPackCellKind } from '../cellPack'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import type { ColorFillStyle } from '../moduleContours'
import { clearGlOr2dCanvas, hexToRgbTuple, linkProgram, loseGlContextSafely } from '../glUtils'
import i18n from '@/lib/i18n'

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
  { hex: '#ef4444', get label() { return i18n.t('빨강') } },
  { hex: '#f97316', get label() { return i18n.t('주황') } },
  { hex: '#eab308', get label() { return i18n.t('노랑') } },
  { hex: '#22c55e', get label() { return i18n.t('초록') } },
  { hex: '#06b6d4', get label() { return i18n.t('청록') } },
  { hex: '#2563eb', get label() { return i18n.t('파랑') } },
  { hex: '#8b5cf6', get label() { return i18n.t('보라') } },
  { hex: '#ec4899', get label() { return i18n.t('분홍') } },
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
  const ch = Math.max(0.05, avgCellHeightUm > 0 ? avgCellHeightUm : 1.2)
  const cw = Number((ch * 1.4).toFixed(4))
  const centered = entry.anchor === 'center'
  return {
    key: `name:${entry.fullPath}`,
    nodeId: -1,
    nodePath: entry.parentPath || '(top)',
    llx: centered ? entry.x - cw * 0.5 : entry.x,
    lly: centered ? entry.y - ch * 0.5 : entry.y,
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
      if (rawSh < 2.2) {
        const dw = Math.max(outlineOnly ? 3 : 2.5, rawSw)
        const dh = Math.max(outlineOnly ? 3 : 2.5, rawSh)
        smallX.push(rawSx + (rawSw - dw) * 0.5)
        smallY.push(rawSy + (rawSh - dh) * 0.5)
        smallW.push(dw)
        smallH.push(dh)
      } else {
        largeX.push(rawSx)
        largeY.push(rawSy)
        largeW.push(Math.max(1, rawSw))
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

      ctx.globalAlpha = 0.86
      ctx.fillStyle = color
      ctx.fill()

      let hasBorder = false
      let maxSh = 0
      ctx.beginPath()
      for (let i = 0; i < largeX.length; i++) {
        const sw = largeW[i]
        const sh = largeH[i]
        if (sh >= 4.0 && sw >= 3.2) {
          ctx.rect(largeX[i] + 0.5, largeY[i] + 0.5, Math.max(0.5, sw - 1), Math.max(0.5, sh - 1))
          hasBorder = true
          if (sh > maxSh) maxSh = sh
        }
      }
      if (hasBorder) {
        const borderFade = Math.max(0, Math.min(1, (maxSh - 4.0) / 5.0))
        ctx.globalAlpha = (isDarkTheme ? 0.48 : 0.40) * borderFade
        ctx.strokeStyle = darkenHex(color, isDarkTheme ? 0.44 : 0.62)
        ctx.lineWidth = 0.85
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
    const zoomedOut = rawSh < 2.2
    const minPx = zoomedOut ? 3 : 1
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
    let maxSelH = 0
    ctx.beginPath()
    for (let i = 0; i < unpaintedX.length; i++) {
      const dw = unpaintedW[i]
      const dh = unpaintedH[i]
      if (dh >= 3.6 && dw >= 3.0) {
        ctx.rect(unpaintedX[i] + 0.5, unpaintedY[i] + 0.5, Math.max(0.5, dw - 1), Math.max(0.5, dh - 1))
        hasEdge = true
        if (dh > maxSelH) maxSelH = dh
      }
    }
    if (hasEdge) {
      const fade = Math.max(0, Math.min(1, (maxSelH - 3.6) / 4.8))
      ctx.globalAlpha = 0.64 * fade
      ctx.strokeStyle = selEdge
      ctx.lineWidth = 1.0
      ctx.stroke()
    }
  }

  if (paintedSmallX.length > 0) {
    ctx.globalAlpha = 0.84
    ctx.strokeStyle = selOuterContrast
    ctx.lineWidth = 1.1
    ctx.beginPath()
    for (let i = 0; i < paintedSmallX.length; i++) {
      ctx.rect(paintedSmallX[i], paintedSmallY[i], paintedSmallW[i], paintedSmallH[i])
    }
    ctx.stroke()
  }

  if (paintedLargeX.length > 0) {
    ctx.globalAlpha = 0.86
    ctx.strokeStyle = selOuterContrast
    ctx.lineWidth = 1.25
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
      if (dw >= 12 && dh >= 12) {
        ctx.rect(paintedLargeX[i] + 1.75, paintedLargeY[i] + 1.75, Math.max(0.5, dw - 3.5), Math.max(0.5, dh - 3.5))
        hasInner = true
      }
    }
    if (hasInner) {
      ctx.globalAlpha = 0.58
      ctx.strokeStyle = selInnerContrast
      ctx.lineWidth = 0.75
      ctx.stroke()
    }
  }

  ctx.globalAlpha = 1
  return true
}

// ── High-Speed WebGL2 Instanced Selection & Paint Renderer (Canvas2D fallback) ──

const PAINTED_CELL_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 a_rect;     // rx, ry, rw, rh in CAD µm relative to anchor
layout(location = 1) in vec4 a_colStyle; // r, g, b, flags (bit0=outline, bit1=isSelected)

uniform vec2 u_anchorOffset;
uniform vec2 u_camScale;
uniform vec2 u_viewportPx;
uniform vec2 u_invViewport2;
uniform float u_dpr;
uniform int u_hasPreview;

out vec3 v_rgb;
out vec2 v_localPx;
out vec2 v_sizePx;
out float v_mode; // 0=small fill, 1=large fill, 2=small outline, 3=large outline

void main() {
  if (u_hasPreview != 0 && a_colStyle.a >= 1.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_rgb = vec3(0.0); v_localPx = vec2(0.0); v_sizePx = vec2(0.0); v_mode = 0.0;
    return;
  }
  float sx0 = (a_rect.x + u_anchorOffset.x) * u_camScale.x;
  float rawW = a_rect.z * u_camScale.x;
  float syBot = -(a_rect.y + u_anchorOffset.y) * u_camScale.y;
  float rawH = a_rect.w * u_camScale.y;
  float syTop = syBot - rawH;
  float cullPad = 4.0 * u_dpr;
  if (sx0 + rawW < -cullPad || sx0 > u_viewportPx.x + cullPad || syTop + rawH < -cullPad || syTop > u_viewportPx.y + cullPad) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_rgb = vec3(0.0); v_localPx = vec2(0.0); v_sizePx = vec2(0.0); v_mode = 0.0;
    return;
  }

  bool outlineOnly = mod(floor(a_colStyle.a + 0.5), 2.0) >= 0.5;
  bool isSmall = rawH < 2.2 * u_dpr;
  float minSide = (outlineOnly ? 3.0 : 2.5) * u_dpr;
  float drawW = isSmall ? max(minSide, rawW) : max(1.0 * u_dpr, rawW);
  float drawH = isSmall ? max(minSide, rawH) : rawH;
  float x0 = isSmall ? sx0 + (rawW - drawW) * 0.5 : sx0;
  float y0 = isSmall ? syTop + (rawH - drawH) * 0.5 : syTop;

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  float px = x0 + corner.x * drawW;
  float py = y0 + corner.y * drawH;
  v_rgb = a_colStyle.rgb;
  v_localPx = corner * vec2(drawW, drawH);
  v_sizePx = vec2(drawW, drawH);
  v_mode = outlineOnly ? (isSmall ? 2.0 : 3.0) : (isSmall ? 0.0 : 1.0);
  vec2 ndc = vec2(px * u_invViewport2.x - 1.0, 1.0 - py * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`

const PAINTED_CELL_FS = `#version 300 es
precision highp float;
precision highp int;
uniform float u_dpr;
uniform int u_isDark;
in vec3 v_rgb;
in vec2 v_localPx;
in vec2 v_sizePx;
in float v_mode;
out vec4 o_color;

void main() {
  float dx = min(v_localPx.x, v_sizePx.x - v_localPx.x);
  float dy = min(v_localPx.y, v_sizePx.y - v_localPx.y);
  float edge = min(dx, dy);

  if (v_mode >= 1.5) {
    float strokePx = min((v_mode < 2.5 ? 1.0 : 1.15) * u_dpr, max(0.65, min(v_sizePx.x, v_sizePx.y) * 0.42));
    float cov = clamp(strokePx + 0.5 - edge, 0.0, 1.0);
    if (cov <= 0.004) discard;
    float a = 0.92 * cov;
    o_color = vec4(v_rgb * a, a);
    return;
  }

  if (v_mode < 0.5) {
    float a = 0.88;
    o_color = vec4(v_rgb * a, a);
    return;
  }

  vec3 backRgb = u_isDark != 0 ? vec3(0.043, 0.071, 0.125) : vec3(1.0);
  float backA = u_isDark != 0 ? 0.28 : 0.30;
  float fillA = 0.86 + backA * 0.14;
  vec3 fillPremul = v_rgb * 0.86 + backRgb * (backA * 0.14);

  // Progressive size-gated subpixel-AA hairline (matches cellGl.ts CELL_DIRECT_FS)
  float minY = 3.6 * u_dpr;
  float minX = 3.2 * u_dpr;
  float showY = smoothstep(minY, minY * 2.4, v_sizePx.y);
  float showX = smoothstep(minX, minX * 2.35, v_sizePx.x);
  if (showY > 0.001 || showX > 0.001) {
    float bY = min(0.55 * u_dpr, v_sizePx.y * 0.25);
    float bX = min(0.55 * u_dpr, v_sizePx.x * 0.25);
    float edgeCov = max(clamp(bY + 0.5 - dy, 0.0, 1.0) * showY, clamp(bX + 0.5 - dx, 0.0, 1.0) * showX);
    if (edgeCov > 0.002) {
      vec3 bRgb = u_isDark != 0 ? (v_rgb * 0.30 + vec3(0.015, 0.025, 0.044)) : (v_rgb * 0.58);
      float bA = (u_isDark != 0 ? 0.56 : 0.50) * edgeCov;
      float outA = bA + fillA * (1.0 - bA);
      vec3 outPremul = bRgb * bA + fillPremul * (1.0 - bA);
      o_color = vec4(outPremul, outA);
      return;
    }
  }
  o_color = vec4(fillPremul, fillA);
}
`

const SELECTED_CELL_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 a_rect;    // rx, ry, rw, rh in CAD µm relative to anchor
layout(location = 1) in float a_painted; // 1.0 if painted else 0.0

uniform vec2 u_anchorOffset;
uniform vec2 u_camScale;
uniform vec2 u_viewportPx;
uniform vec2 u_invViewport2;
uniform float u_dpr;
uniform int u_hasPreview;

out vec2 v_localPx;
out vec2 v_sizePx;
out float v_kind; // 0=unpainted, 1=painted small, 2=painted large

void main() {
  float sx0 = (a_rect.x + u_anchorOffset.x) * u_camScale.x;
  float rawW = a_rect.z * u_camScale.x;
  float syBot = -(a_rect.y + u_anchorOffset.y) * u_camScale.y;
  float rawH = a_rect.w * u_camScale.y;
  float syTop = syBot - rawH;
  float cullPad = 4.0 * u_dpr;
  if (sx0 + rawW < -cullPad || sx0 > u_viewportPx.x + cullPad || syTop + rawH < -cullPad || syTop > u_viewportPx.y + cullPad) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_localPx = vec2(0.0); v_sizePx = vec2(0.0); v_kind = 0.0;
    return;
  }

  float minPx = rawH < 2.2 * u_dpr ? 3.0 * u_dpr : 1.0 * u_dpr;
  float dw = max(minPx, rawW);
  float dh = max(minPx, rawH);
  float x0 = rawW < minPx ? sx0 + (rawW - dw) * 0.5 : sx0;
  float y0 = rawH < minPx ? syTop + (rawH - dh) * 0.5 : syTop;
  bool isPainted = u_hasPreview != 0 || a_painted >= 0.5;
  float kind = 0.0;
  if (isPainted) {
    if (dw < 6.0 * u_dpr || dh < 6.0 * u_dpr) {
      x0 -= u_dpr;
      y0 -= u_dpr;
      dw += 2.0 * u_dpr;
      dh += 2.0 * u_dpr;
      kind = 1.0;
    } else {
      kind = 2.0;
    }
  }

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  float px = x0 + corner.x * dw;
  float py = y0 + corner.y * dh;
  v_localPx = corner * vec2(dw, dh);
  v_sizePx = vec2(dw, dh);
  v_kind = kind;
  vec2 ndc = vec2(px * u_invViewport2.x - 1.0, 1.0 - py * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`

const SELECTED_CELL_FS = `#version 300 es
precision highp float;
precision highp int;
uniform float u_dpr;
uniform int u_isDark;
uniform int u_hasPreview;
uniform vec3 u_previewRgb;
in vec2 v_localPx;
in vec2 v_sizePx;
in float v_kind;
out vec4 o_color;

void main() {
  float dx = min(v_localPx.x, v_sizePx.x - v_localPx.x);
  float dy = min(v_localPx.y, v_sizePx.y - v_localPx.y);
  float edge = min(dx, dy);

  vec3 backRgb = u_isDark != 0 ? vec3(0.043, 0.071, 0.125) : vec3(1.0);
  float backA = u_isDark != 0 ? 0.36 : 0.38;

  if (v_kind < 0.5) {
    vec3 selFill = u_isDark != 0 ? vec3(0.220, 0.741, 0.973) : vec3(0.145, 0.388, 0.922);
    vec3 selEdge = u_isDark != 0 ? vec3(0.878, 0.949, 0.996) : vec3(0.118, 0.251, 0.686);
    float sA = u_isDark != 0 ? 0.80 : 0.76;
    float fillA = sA + backA * (1.0 - sA);
    vec3 fillPremul = selFill * sA + backRgb * (backA * (1.0 - sA));
    float minY = 3.4 * u_dpr;
    float minX = 3.0 * u_dpr;
    float showY = smoothstep(minY, minY * 2.3, v_sizePx.y);
    float showX = smoothstep(minX, minX * 2.25, v_sizePx.x);
    if (showY > 0.001 || showX > 0.001) {
      float bY = min(0.65 * u_dpr, v_sizePx.y * 0.25);
      float bX = min(0.65 * u_dpr, v_sizePx.x * 0.25);
      float edgeCov = max(clamp(bY + 0.5 - dy, 0.0, 1.0) * showY, clamp(bX + 0.5 - dx, 0.0, 1.0) * showX);
      if (edgeCov > 0.002) {
        float eA = 0.62 * edgeCov;
        float outA = eA + fillA * (1.0 - eA);
        vec3 outPremul = selEdge * eA + fillPremul * (1.0 - eA);
        o_color = vec4(outPremul, outA);
        return;
      }
    }
    o_color = vec4(fillPremul, fillA);
    return;
  }

  vec3 basePremul = vec3(0.0);
  float baseA = 0.0;
  if (u_hasPreview != 0) {
    if (v_kind < 1.5) {
      baseA = 0.88;
      basePremul = u_previewRgb * baseA;
    } else {
      baseA = 0.86 + backA * 0.14;
      basePremul = u_previewRgb * 0.86 + backRgb * (backA * 0.14);
    }
  }

  vec3 outerCol = u_isDark != 0 ? vec3(1.0) : vec3(0.059, 0.090, 0.165);
  vec3 innerCol = u_isDark != 0 ? vec3(0.059, 0.090, 0.165) : vec3(1.0);

  if (v_kind < 1.5) {
    float outerCov = clamp(1.0 * u_dpr + 0.5 - edge, 0.0, 1.0);
    if (outerCov > 0.002) {
      float rA = 0.84 * outerCov;
      float outA = rA + baseA * (1.0 - rA);
      o_color = vec4(outerCol * rA + basePremul * (1.0 - rA), outA);
      return;
    }
    if (baseA <= 0.004) discard;
    o_color = vec4(basePremul, baseA);
    return;
  }

  float outerW = 1.15 * u_dpr;
  float outerCov = clamp(outerW + 0.5 - edge, 0.0, 1.0);
  float innerCov = 0.0;
  if (v_sizePx.x >= 12.0 * u_dpr && v_sizePx.y >= 12.0 * u_dpr) {
    float innerW = outerW + 0.75 * u_dpr;
    innerCov = clamp(innerW + 0.5 - edge, 0.0, 1.0) * (1.0 - outerCov);
  }
  if (outerCov > 0.002 || innerCov > 0.002) {
    float iA = 0.58 * innerCov;
    vec3 curPremul = innerCol * iA + basePremul * (1.0 - iA);
    float curA = iA + baseA * (1.0 - iA);
    float rA = 0.86 * outerCov;
    float outA = rA + curA * (1.0 - rA);
    o_color = vec4(outerCol * rA + curPremul * (1.0 - rA), outA);
    return;
  }
  if (baseA <= 0.004) discard;
  o_color = vec4(basePremul, baseA);
}
`

/**
 * Retained origin-anchored WebGL2 instanced renderer for custom-painted and multi-selected cells
 * (with automatic Canvas2D fallback). Uploads VBOs ONLY when selection/paint maps change so
 * panning, zooming, and 60Hz color-picker drags across 250,000+ cells execute in < 1ms with
 * zero CPU cell loops.
 */
export class CellPaintOverlayRenderer {
  readonly canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext | null = null
  private use2d = false
  private contextLost = false

  private progPainted: WebGLProgram | null = null
  private progSelected: WebGLProgram | null = null
  private paintedVao: WebGLVertexArrayObject | null = null
  private paintedBuf: WebGLBuffer | null = null
  private selectedVao: WebGLVertexArrayObject | null = null
  private selectedBuf: WebGLBuffer | null = null

  private uPainted: Record<string, WebGLUniformLocation | null> = {}
  private uSelected: Record<string, WebGLUniformLocation | null> = {}

  private paintedRef: ReadonlyMap<string, PaintedCellItem> | null = null
  private selectedRef: ReadonlyMap<string, SelectedCellItem> | null = null
  private extraRef: SelectedCellItem | null | undefined = undefined

  private paintedAnchorX = 0
  private paintedAnchorY = 0
  private paintedCount = 0
  private selectedAnchorX = 0
  private selectedAnchorY = 0
  private selectedCount = 0

  private paintedStaging = new Float32Array(1024 * 8)
  private selectedStaging = new Float32Array(1024 * 5)
  private lastParams: DrawCellOverlayParams | null = null

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    let hadWebGlBinding = false
    try {
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      })
      if (!gl) {
        this.use2d = true
        return
      }
      hadWebGlBinding = true
      if (gl.isContextLost()) {
        // Fallback cleanly to Canvas2D if this canvas's WebGL context was lost
        this.gl = null
        this.use2d = true
        return
      }
      this.gl = gl
      this.initGl(gl)
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) {
        console.error('[CellPaintOverlayRenderer] WebGL2 init failed:', err)
      }
      this.use2d = !hadWebGlBinding
      if (hadWebGlBinding) this.contextLost = true
      this.gl = null
    }
  }

  private initGl(gl: WebGL2RenderingContext): void {
    this.progPainted = linkProgram(gl, PAINTED_CELL_VS, PAINTED_CELL_FS)
    this.progSelected = linkProgram(gl, SELECTED_CELL_VS, SELECTED_CELL_FS)

    this.paintedVao = gl.createVertexArray()
    this.paintedBuf = gl.createBuffer()
    gl.bindVertexArray(this.paintedVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.paintedBuf)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0)
    gl.vertexAttribDivisor(0, 1)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16)
    gl.vertexAttribDivisor(1, 1)

    this.selectedVao = gl.createVertexArray()
    this.selectedBuf = gl.createBuffer()
    gl.bindVertexArray(this.selectedVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.selectedBuf)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 20, 0)
    gl.vertexAttribDivisor(0, 1)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 20, 16)
    gl.vertexAttribDivisor(1, 1)

    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)

    this.uPainted = {
      anchorOffset: gl.getUniformLocation(this.progPainted, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(this.progPainted, 'u_camScale'),
      viewportPx: gl.getUniformLocation(this.progPainted, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(this.progPainted, 'u_invViewport2'),
      dpr: gl.getUniformLocation(this.progPainted, 'u_dpr'),
      isDark: gl.getUniformLocation(this.progPainted, 'u_isDark'),
      hasPreview: gl.getUniformLocation(this.progPainted, 'u_hasPreview'),
    }
    this.uSelected = {
      anchorOffset: gl.getUniformLocation(this.progSelected, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(this.progSelected, 'u_camScale'),
      viewportPx: gl.getUniformLocation(this.progSelected, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(this.progSelected, 'u_invViewport2'),
      dpr: gl.getUniformLocation(this.progSelected, 'u_dpr'),
      isDark: gl.getUniformLocation(this.progSelected, 'u_isDark'),
      hasPreview: gl.getUniformLocation(this.progSelected, 'u_hasPreview'),
      previewRgb: gl.getUniformLocation(this.progSelected, 'u_previewRgb'),
    }
  }

  /** Clear painted/selected output without tearing down or losing the WebGL2 context. */
  clear(): void {
    this.paintedRef = null
    this.selectedRef = null
    this.extraRef = undefined
    this.paintedCount = 0
    this.selectedCount = 0
    this.lastParams = null
    if (this.gl && !this.gl.isContextLost()) {
      clearGlOr2dCanvas(this.canvas, this.gl)
    } else if (this.use2d) {
      clearGlOr2dCanvas(this.canvas, null)
    }
  }

  dispose(): void {
    const gl = this.gl
    if (gl) {
      if (this.paintedVao) gl.deleteVertexArray(this.paintedVao)
      if (this.paintedBuf) gl.deleteBuffer(this.paintedBuf)
      if (this.selectedVao) gl.deleteVertexArray(this.selectedVao)
      if (this.selectedBuf) gl.deleteBuffer(this.selectedBuf)
      if (this.progPainted) gl.deleteProgram(this.progPainted)
      if (this.progSelected) gl.deleteProgram(this.progSelected)
      loseGlContextSafely(gl)
    }
    try {
      this.canvas.width = 0
      this.canvas.height = 0
    } catch { /* ignore */ }
    this.gl = null
    this.contextLost = true
    this.paintedRef = null
    this.selectedRef = null
    this.extraRef = undefined
    this.lastParams = null
  }

  redrawLast(): void {
    if (this.lastParams) {
      this.render(this.lastParams)
    }
  }

  /** Direct GPU-only camera redraw bypassing React during active wheel-zoom / pan motion. */
  redrawWithCamera(vbX: number, vbY: number, k: number): boolean {
    if (!this.lastParams) return false
    return this.render({
      ...this.lastParams,
      vbX,
      vbY,
      k,
    })
  }

  private syncBuffers(
    gl: WebGL2RenderingContext,
    paintedCells: ReadonlyMap<string, PaintedCellItem>,
    selectedCells: ReadonlyMap<string, SelectedCellItem>,
    extraSelectedCell: SelectedCellItem | null | undefined,
  ): void {
    const dataChanged =
      paintedCells !== this.paintedRef
      || selectedCells !== this.selectedRef
      || extraSelectedCell !== this.extraRef
    if (!dataChanged) return

    this.paintedRef = paintedCells
    this.selectedRef = selectedCells
    this.extraRef = extraSelectedCell

    // Upload painted cells VBO (8 floats/instance)
    const pCount = paintedCells.size
    this.paintedCount = pCount
    if (pCount > 0 && this.paintedBuf) {
      const needed = pCount * 8
      if (this.paintedStaging.length < needed) {
        let cap = Math.max(this.paintedStaging.length, 1024 * 8)
        while (cap < needed) cap *= 2
        this.paintedStaging = new Float32Array(cap)
      }
      const rgbCache = new Map<string, [number, number, number]>()
      let anchorX = 0
      let anchorY = 0
      let first = true
      let off = 0
      const buf = this.paintedStaging
      for (const item of paintedCells.values()) {
        if (first) {
          anchorX = item.llx
          anchorY = item.lly
          first = false
        }
        let rgb = rgbCache.get(item.color)
        if (!rgb) {
          rgb = hexToRgbTuple(item.color, [0.94, 0.27, 0.27])
          rgbCache.set(item.color, rgb)
        }
        const styleFlag = (item.fillStyle === 'outline' ? 1 : 0) + (selectedCells.has(item.key) ? 2 : 0)
        buf[off] = item.llx - anchorX
        buf[off + 1] = item.lly - anchorY
        buf[off + 2] = item.width
        buf[off + 3] = item.height
        buf[off + 4] = rgb[0]
        buf[off + 5] = rgb[1]
        buf[off + 6] = rgb[2]
        buf[off + 7] = styleFlag
        off += 8
      }
      this.paintedAnchorX = anchorX
      this.paintedAnchorY = anchorY
      gl.bindBuffer(gl.ARRAY_BUFFER, this.paintedBuf)
      gl.bufferData(gl.ARRAY_BUFFER, buf.subarray(0, off), gl.STATIC_DRAW)
    }

    // Upload selected cells VBO (5 floats/instance)
    const hasExtra = Boolean(extraSelectedCell && !selectedCells.has(extraSelectedCell.key))
    const sCount = selectedCells.size + (hasExtra ? 1 : 0)
    this.selectedCount = sCount
    if (sCount > 0 && this.selectedBuf) {
      const needed = sCount * 5
      if (this.selectedStaging.length < needed) {
        let cap = Math.max(this.selectedStaging.length, 1024 * 5)
        while (cap < needed) cap *= 2
        this.selectedStaging = new Float32Array(cap)
      }
      let anchorX = 0
      let anchorY = 0
      let first = true
      let off = 0
      const buf = this.selectedStaging
      const writeSel = (c: SelectedCellItem) => {
        if (first) {
          anchorX = c.llx
          anchorY = c.lly
          first = false
        }
        buf[off] = c.llx - anchorX
        buf[off + 1] = c.lly - anchorY
        buf[off + 2] = c.width
        buf[off + 3] = c.height
        buf[off + 4] = paintedCells.has(c.key) ? 1.0 : 0.0
        off += 5
      }
      for (const c of selectedCells.values()) writeSel(c)
      if (hasExtra && extraSelectedCell) writeSel(extraSelectedCell)
      this.selectedAnchorX = anchorX
      this.selectedAnchorY = anchorY
      gl.bindBuffer(gl.ARRAY_BUFFER, this.selectedBuf)
      gl.bufferData(gl.ARRAY_BUFFER, buf.subarray(0, off), gl.STATIC_DRAW)
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
  }

  render(params: DrawCellOverlayParams): boolean {
    this.lastParams = params
    if (this.contextLost || (this.gl && this.gl.isContextLost())) {
      this.contextLost = true
      return false
    }
    if (this.use2d || !this.gl) {
      return drawCellSelectionAndPaintCanvas(this.canvas, params)
    }
    const gl = this.gl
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
    if (this.canvas.width !== fbW || this.canvas.height !== fbH) {
      this.canvas.width = fbW
      this.canvas.height = fbH
    }

    const hasExtra = Boolean(extraSelectedCell && !selectedCells.has(extraSelectedCell.key))
    if (!(k > 0) || (paintedCells.size === 0 && selectedCells.size === 0 && !hasExtra)) {
      clearGlOr2dCanvas(this.canvas, gl)
      return false
    }

    this.syncBuffers(gl, paintedCells, selectedCells, extraSelectedCell)

    const camScale = dpr / k
    const invFbW2 = 2.0 / fbW
    const invFbH2 = 2.0 / fbH
    const hasPreview = Boolean(previewPaintColor && selectedCells.size > 0)

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, fbW, fbH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    if (this.paintedCount > 0 && this.progPainted && this.paintedVao) {
      gl.useProgram(this.progPainted)
      gl.uniform2f(this.uPainted.anchorOffset, this.paintedAnchorX - vbX, this.paintedAnchorY + vbY)
      gl.uniform2f(this.uPainted.camScale, camScale, camScale)
      gl.uniform2f(this.uPainted.viewportPx, fbW, fbH)
      gl.uniform2f(this.uPainted.invViewport2, invFbW2, invFbH2)
      gl.uniform1f(this.uPainted.dpr, dpr)
      gl.uniform1i(this.uPainted.isDark, isDarkTheme ? 1 : 0)
      gl.uniform1i(this.uPainted.hasPreview, hasPreview ? 1 : 0)
      gl.bindVertexArray(this.paintedVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.paintedCount)
    }

    if (this.selectedCount > 0 && this.progSelected && this.selectedVao) {
      const [pr, pg, pb] = hasPreview && previewPaintColor
        ? hexToRgbTuple(previewPaintColor, [0.94, 0.27, 0.27])
        : [0, 0, 0]
      gl.useProgram(this.progSelected)
      gl.uniform2f(this.uSelected.anchorOffset, this.selectedAnchorX - vbX, this.selectedAnchorY + vbY)
      gl.uniform2f(this.uSelected.camScale, camScale, camScale)
      gl.uniform2f(this.uSelected.viewportPx, fbW, fbH)
      gl.uniform2f(this.uSelected.invViewport2, invFbW2, invFbH2)
      gl.uniform1f(this.uSelected.dpr, dpr)
      gl.uniform1i(this.uSelected.isDark, isDarkTheme ? 1 : 0)
      gl.uniform1i(this.uSelected.hasPreview, hasPreview ? 1 : 0)
      gl.uniform3f(this.uSelected.previewRgb, pr, pg, pb)
      gl.bindVertexArray(this.selectedVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.selectedCount)
    }

    gl.bindVertexArray(null)
    return true
  }
}
