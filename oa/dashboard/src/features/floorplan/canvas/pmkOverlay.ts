import { useLayoutEffect, type RefObject } from 'react'
import {
  PMK_KIND_BY_CODE,
  PMK_KIND_META,
  PMK_KIND_TO_CODE,
  type PmkKind,
  type PmkPackStore,
  type PmkViewState,
} from '../pmkPack'

export interface DrawPmkOverlayParams {
  width: number
  height: number
  vbX: number
  vbY: number
  k: number
  isDarkTheme: boolean
  pmkPackStore: PmkPackStore | null
  pmkView: PmkViewState | undefined
}

export function drawPmkOverlayCanvas(
  canvas: HTMLCanvasElement,
  params: DrawPmkOverlayParams,
): boolean {
  const { width, height, vbX, vbY, k, isDarkTheme, pmkPackStore, pmkView } = params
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

  if (!pmkView?.enabled || !pmkPackStore || !(k > 0)) return false
  const cells = pmkPackStore.getLoadedCells()
  if (!cells || cells.count === 0) return false

  let typeMask = 0
  if (pmkView.types.length > 0) {
    for (const t of pmkView.types) {
      const c = PMK_KIND_TO_CODE[t]
      if (c) typeMask |= 1 << c
    }
  }

  const invK = 1 / k
  const cullPad = 6
  const opacity = Math.max(0.15, Math.min(1, pmkView.opacity ?? 0.9))

  // Group screen-space rectangles by PMK kind code (1..7) for batched fill/stroke calls
  const bucketCoords: number[][] = [[], [], [], [], [], [], [], []]
  const bucketLarge: number[][] = [[], [], [], [], [], [], [], []]
  let drawnAny = false

  for (let i = 0; i < cells.count; i++) {
    const kc = cells.kinds[i]
    if (kc < 1 || kc > 7) continue
    if (typeMask !== 0 && (typeMask & (1 << kc)) === 0) continue

    const x = cells.xs[i]
    const y = cells.ys[i]
    const w = cells.ws[i]
    const h = cells.hs[i]
    const rawSx = (x - vbX) * invK
    const rawSy = (-(y + h) - vbY) * invK
    const rawSw = w * invK
    const rawSh = h * invK
    if (rawSx + rawSw < -cullPad || rawSx > width + cullPad || rawSy + rawSh < -cullPad || rawSy > height + cullPad) {
      continue
    }
    drawnAny = true
    if (rawSw < 3 || rawSh < 3) {
      const dw = Math.max(3, rawSw)
      const dh = Math.max(3, rawSh)
      const b = bucketCoords[kc]
      b.push(rawSx + (rawSw - dw) * 0.5, rawSy + (rawSh - dh) * 0.5, dw, dh)
    } else {
      const b = bucketLarge[kc]
      b.push(rawSx, rawSy, rawSw, rawSh)
    }
  }

  if (!drawnAny) return false

  const strokeContrast = isDarkTheme ? 'rgba(255, 255, 255, 0.72)' : 'rgba(15, 23, 42, 0.7)'

  ctx.save()
  for (let kc = 1; kc <= 7; kc++) {
    const small = bucketCoords[kc]
    const large = bucketLarge[kc]
    if (small.length === 0 && large.length === 0) continue
    const kind = (PMK_KIND_BY_CODE[kc] || 'other') as PmkKind
    const color = PMK_KIND_META[kind].color

    if (small.length > 0) {
      ctx.globalAlpha = Math.min(1, opacity * 0.92)
      ctx.fillStyle = color
      ctx.beginPath()
      for (let i = 0; i < small.length; i += 4) {
        ctx.rect(small[i], small[i + 1], small[i + 2], small[i + 3])
      }
      ctx.fill()
    }

    if (large.length > 0) {
      ctx.globalAlpha = Math.min(0.75, opacity * 0.6)
      ctx.fillStyle = color
      ctx.beginPath()
      for (let i = 0; i < large.length; i += 4) {
        ctx.rect(large[i], large[i + 1], large[i + 2], large[i + 3])
      }
      ctx.fill()

      ctx.globalAlpha = opacity
      ctx.strokeStyle = strokeContrast
      ctx.lineWidth = 1.25
      ctx.beginPath()
      for (let i = 0; i < large.length; i += 4) {
        ctx.rect(large[i], large[i + 1], large[i + 2], large[i + 3])
      }
      ctx.stroke()
    }
  }
  ctx.restore()
  return true
}

export function useFloorplanPmkOverlay(params: {
  pmkCanvasRef: RefObject<HTMLCanvasElement | null>
  width: number
  height: number
  vbX: number
  vbY: number
  k: number
  isDarkTheme: boolean
  pmkPackStore: PmkPackStore | null
  pmkView?: PmkViewState
}) {
  const { pmkCanvasRef, width, height, vbX, vbY, k, isDarkTheme, pmkPackStore, pmkView } = params
  useLayoutEffect(() => {
    const canvas = pmkCanvasRef.current
    if (!canvas) return
    drawPmkOverlayCanvas(canvas, {
      width,
      height,
      vbX,
      vbY,
      k,
      isDarkTheme,
      pmkPackStore,
      pmkView,
    })
  }, [pmkCanvasRef, width, height, vbX, vbY, k, isDarkTheme, pmkPackStore, pmkView])
}
