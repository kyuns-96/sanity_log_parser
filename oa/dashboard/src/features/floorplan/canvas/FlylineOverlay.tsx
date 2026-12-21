import { useEffect, useMemo, useRef } from 'react'
import type {
  EffectiveMacroBox,
  FlylineQueryResponse,
  MacroBox,
} from '../floorplanApi'
import { buildLiveMacroTransformMap, resolveFlylinePointUm } from '../flylinePack'

export interface FlylineOverlayProps {
  enabled: boolean
  data: FlylineQueryResponse | null
  bundleByModule: boolean
  hoverIndex: number | null
  origMacros: readonly MacroBox[] | undefined
  effectiveMacros: readonly EffectiveMacroBox[]
  width: number
  height: number
  vbX: number
  vbY: number
  k: number
  isDarkTheme: boolean
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  size: number,
) {
  const dx = x1 - x0
  const dy = y1 - y0
  const len = Math.hypot(dx, dy)
  if (len < size * 2.2) return
  const ux = dx / len
  const uy = dy / len
  // Place chevron arrow at 62% along the line so dense endpoints stay uncluttered
  const ax = x0 + dx * 0.62
  const ay = y0 + dy * 0.62
  const bx = ax - ux * size
  const by = ay - uy * size
  const px = -uy * (size * 0.55)
  const py = ux * (size * 0.55)
  ctx.beginPath()
  ctx.moveTo(ax, ay)
  ctx.lineTo(bx + px, by + py)
  ctx.lineTo(bx - px, by - py)
  ctx.closePath()
  ctx.fill()
}

function drawEndpointMarker(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  kind: string,
  color: string,
  radius: number,
  haloColor?: string,
) {
  ctx.fillStyle = color
  ctx.beginPath()
  if (kind === 'macro') {
    ctx.rect(x - radius, y - radius, radius * 2, radius * 2)
  } else if (kind === 'ff' || kind === 'lat') {
    ctx.moveTo(x, y - radius * 1.15)
    ctx.lineTo(x + radius * 1.15, y)
    ctx.lineTo(x, y + radius * 1.15)
    ctx.lineTo(x - radius * 1.15, y)
    ctx.closePath()
  } else if (kind === 'port') {
    ctx.moveTo(x, y - radius * 1.2)
    ctx.lineTo(x + radius * 1.1, y + radius * 0.9)
    ctx.lineTo(x - radius * 1.1, y + radius * 0.9)
    ctx.closePath()
  } else {
    ctx.arc(x, y, Math.max(1.8, radius * 0.75), 0, Math.PI * 2)
  }
  if (haloColor) {
    ctx.strokeStyle = haloColor
    ctx.lineWidth = 2
    ctx.stroke()
  }
  ctx.fill()
}

export function FlylineOverlay({
  enabled,
  data,
  bundleByModule,
  hoverIndex,
  origMacros,
  effectiveMacros,
  width,
  height,
  vbX,
  vbY,
  k,
  isDarkTheme,
}: FlylineOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const macroTransforms = useMemo(
    () => buildLiveMacroTransformMap(origMacros, effectiveMacros),
    [origMacros, effectiveMacros],
  )

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.max(1, Math.round(width))
    const ch = Math.max(1, Math.round(height))
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr)
      canvas.height = Math.round(ch * dpr)
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cw, ch)

    if (!enabled || !data || k <= 0) return

    const invK = 1 / k
    const toSx = (xUm: number) => (xUm - vbX) * invK
    const toSy = (yUm: number) => (-yUm - vbY) * invK

    const faninStroke = isDarkTheme ? 'rgba(56, 189, 248, 0.74)' : 'rgba(2, 132, 199, 0.80)'
    const faninSolid = isDarkTheme ? '#38bdf8' : '#0284c7'
    const fanoutStroke = isDarkTheme ? 'rgba(251, 146, 60, 0.78)' : 'rgba(234, 88, 12, 0.82)'
    const fanoutSolid = isDarkTheme ? '#fb923c' : '#ea580c'
    const hoverStroke = isDarkTheme ? '#fde047' : '#d97706'
    const hoverHalo = isDarkTheme ? 'rgba(15, 23, 42, 0.84)' : 'rgba(255, 255, 255, 0.92)'

    ctx.lineCap = 'round'

    // 1. Module Bundle mode (thick weighted lines + count pill)
    if (bundleByModule && data.bundles.length > 0) {
      const maxCount = Math.max(1, ...data.bundles.map(b => b.count))
      for (let i = 0; i < data.bundles.length; i++) {
        const b = data.bundles[i]
        const isIn = b.direction === 'fanin'
        // Apply live macro translation to target side if macro was moved
        let sxUm = b.src_x_um
        let syUm = b.src_y_um
        let dxUm = b.dst_x_um
        let dyUm = b.dst_y_um
        const tr = macroTransforms.get(b.target_name)
        if (tr) {
          const tOrig = data.resolved_targets.find(t => t.name === b.target_name)
          if (tOrig) {
            const shiftX = tr.cx - tOrig.x_um
            const shiftY = tr.cy - tOrig.y_um
            if (isIn) {
              dxUm += shiftX
              dyUm += shiftY
            } else {
              sxUm += shiftX
              syUm += shiftY
            }
          }
        }
        const x0 = toSx(sxUm)
        const y0 = toSy(syUm)
        const x1 = toSx(dxUm)
        const y1 = toSy(dyUm)
        const w = 1.6 + Math.min(6.5, (Math.log2(b.count + 1) / Math.log2(maxCount + 1)) * 5.2)

        ctx.strokeStyle = isIn ? faninStroke : fanoutStroke
        ctx.lineWidth = w
        ctx.beginPath()
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y1)
        ctx.stroke()

        ctx.fillStyle = isIn ? faninSolid : fanoutSolid
        drawArrowHead(ctx, x0, y0, x1, y1, Math.max(6, w + 4))

        // Count badge at midpoint
        const mx = (x0 + x1) * 0.5
        const my = (y0 + y1) * 0.5
        const label = `${b.count}`
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace'
        const tw = ctx.measureText(label).width
        const pw = tw + 8
        const ph = 15
        ctx.fillStyle = isDarkTheme ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.92)'
        ctx.strokeStyle = isIn ? faninSolid : fanoutSolid
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.roundRect(mx - pw * 0.5, my - ph * 0.5, pw, ph, 4)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = isDarkTheme ? '#f8fafc' : '#0f172a'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(label, mx, my + 0.5)
      }
      return
    }

    // 2. Individual FC-style Data Flylines
    const lines = data.lines
    const lineCount = lines.length
    if (lineCount === 0) return

    const baseAlpha = isDarkTheme
      ? (lineCount > 400 ? 0.45 : lineCount > 150 ? 0.62 : 0.82)
      : (lineCount > 400 ? 0.52 : lineCount > 150 ? 0.68 : 0.86)
    const baseWidth = lineCount > 400 ? 0.9 : lineCount > 150 ? 1.15 : 1.5
    const drawArrows = lineCount <= 260

    const drawPass = (wantDir: 'fanin' | 'fanout') => {
      const strokeRgb = wantDir === 'fanin'
        ? (isDarkTheme ? `rgba(56, 189, 248, ${baseAlpha})` : `rgba(2, 132, 199, ${baseAlpha})`)
        : (isDarkTheme ? `rgba(251, 146, 60, ${baseAlpha})` : `rgba(234, 88, 12, ${baseAlpha})`)
      const solid = wantDir === 'fanin' ? faninSolid : fanoutSolid

      ctx.strokeStyle = strokeRgb
      ctx.lineWidth = baseWidth
      ctx.beginPath()

      const pts: Array<[number, number, number, number, string, string]> = []
      for (let i = 0; i < lineCount; i++) {
        if (i === hoverIndex) continue
        const ln = lines[i]
        if (ln.direction !== wantDir) continue
        const [sxUm, syUm] = resolveFlylinePointUm(
          ln.src_name, ln.src_kind, ln.src_x_um, ln.src_y_um, ln.src_pin_dx_um, ln.src_pin_dy_um, macroTransforms,
        )
        const [dxUm, dyUm] = resolveFlylinePointUm(
          ln.dst_name, ln.dst_kind, ln.dst_x_um, ln.dst_y_um, ln.dst_pin_dx_um, ln.dst_pin_dy_um, macroTransforms,
        )
        const x0 = toSx(sxUm)
        const y0 = toSy(syUm)
        const x1 = toSx(dxUm)
        const y1 = toSy(dyUm)
        // Quick viewport cull
        if (
          Math.max(x0, x1) < -24 || Math.min(x0, x1) > cw + 24 ||
          Math.max(y0, y1) < -24 || Math.min(y0, y1) > ch + 24
        ) {
          continue
        }
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y1)
        pts.push([x0, y0, x1, y1, ln.src_kind, ln.dst_kind])
      }
      ctx.stroke()

      ctx.fillStyle = solid
      const dotR = lineCount > 300 ? 2.1 : 2.9
      for (let i = 0; i < pts.length; i++) {
        const [x0, y0, x1, y1, sk, dk] = pts[i]
        if (drawArrows) {
          drawArrowHead(ctx, x0, y0, x1, y1, 5.2)
        }
        // Highlight remote endpoint marker
        if (wantDir === 'fanin') {
          drawEndpointMarker(ctx, x0, y0, sk, solid, dotR)
        } else {
          drawEndpointMarker(ctx, x1, y1, dk, solid, dotR)
        }
      }
    }

    drawPass('fanin')
    drawPass('fanout')

    // 3. Highlighted hovered flyline on top
    if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < lineCount) {
      const ln = lines[hoverIndex]
      const [sxUm, syUm] = resolveFlylinePointUm(
        ln.src_name, ln.src_kind, ln.src_x_um, ln.src_y_um, ln.src_pin_dx_um, ln.src_pin_dy_um, macroTransforms,
      )
      const [dxUm, dyUm] = resolveFlylinePointUm(
        ln.dst_name, ln.dst_kind, ln.dst_x_um, ln.dst_y_um, ln.dst_pin_dx_um, ln.dst_pin_dy_um, macroTransforms,
      )
      const x0 = toSx(sxUm)
      const y0 = toSy(syUm)
      const x1 = toSx(dxUm)
      const y1 = toSy(dyUm)

      ctx.strokeStyle = hoverHalo
      ctx.lineWidth = 5.5
      ctx.beginPath()
      ctx.moveTo(x0, y0)
      ctx.lineTo(x1, y1)
      ctx.stroke()
      ctx.strokeStyle = hoverStroke
      ctx.lineWidth = 3
      ctx.beginPath()
      ctx.moveTo(x0, y0)
      ctx.lineTo(x1, y1)
      ctx.stroke()
      ctx.fillStyle = hoverStroke
      drawArrowHead(ctx, x0, y0, x1, y1, 8)
      drawEndpointMarker(ctx, x0, y0, ln.src_kind, hoverStroke, 4.5, hoverHalo)
      drawEndpointMarker(ctx, x1, y1, ln.dst_kind, hoverStroke, 4.5, hoverHalo)
    }
  }, [enabled, data, bundleByModule, hoverIndex, macroTransforms, width, height, vbX, vbY, k, isDarkTheme])

  if (!enabled) return null
  return (
    <canvas
      ref={canvasRef}
      className="fp-detail-canvas fp-flyline-canvas"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 14 }}
      aria-hidden="true"
    />
  )
}
