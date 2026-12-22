import { useEffect, useMemo, useRef } from 'react'
import type { EffectiveMacroBox, MacroBox } from '../floorplanApi'
import { buildLiveMacroTransformMap } from '../flylinePack'
import type { SchematicPhysicalOverlayState } from '../schematicTraceApi'
import { clipPolylineToRect } from '../topCanvasHelpers'

export interface SchematicTraceOverlayProps {
  overlay: SchematicPhysicalOverlayState | null
  origMacros: readonly MacroBox[] | undefined
  effectiveMacros: readonly EffectiveMacroBox[]
  width: number
  height: number
  vbX: number
  vbY: number
  k: number
  isDarkTheme: boolean
}

function drawChevron(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  size: number,
  ratio = 0.58,
) {
  const dx = x1 - x0
  const dy = y1 - y0
  const len = Math.hypot(dx, dy)
  if (len < size * 2.2) return
  const ux = dx / len
  const uy = dy / len
  const ax = x0 + dx * ratio
  const ay = y0 + dy * ratio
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

export function SchematicTraceOverlay({
  overlay,
  origMacros,
  effectiveMacros,
  width,
  height,
  vbX,
  vbY,
  k,
  isDarkTheme,
}: SchematicTraceOverlayProps) {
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

    if (!overlay || !overlay.enabled || overlay.nodes.length === 0 || k <= 0) return

    const invK = 1 / k
    const toSx = (xUm: number) => (xUm - vbX) * invK
    const toSy = (yUm: number) => (-yUm - vbY) * invK

    const nodeXY = new Map<string, [number, number]>()
    const nodeById = new Map(overlay.nodes.map(n => [n.id, n]))
    for (const nd of overlay.nodes) {
      const tr = macroTransforms.get(nd.name)
      if (tr) {
        nodeXY.set(nd.id, [tr.cx, tr.cy])
      } else if (typeof nd.x_um === 'number' && typeof nd.y_um === 'number') {
        nodeXY.set(nd.id, [nd.x_um, nd.y_um])
      }
    }

    const baseWire = isDarkTheme ? 'rgba(148, 163, 184, 0.62)' : 'rgba(71, 85, 105, 0.56)'
    const baseArrow = isDarkTheme ? 'rgba(148, 163, 184, 0.85)' : 'rgba(51, 65, 85, 0.78)'
    const selNetColor = isDarkTheme ? '#38bdf8' : '#0284c7'
    const hovColor = isDarkTheme ? '#fbbf24' : '#d97706'
    const focusColor = isDarkTheme ? '#a78bfa' : '#7c3aed'
    const selNodeColor = isDarkTheme ? '#f8fafc' : '#0f172a'
    const chainColor = isDarkTheme ? '#22d3ee' : '#0891b2'
    const haloBg = isDarkTheme ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.92)'

    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    // 1. Draw collapsed BUF_CHAIN physical repeater polylines (screen-clipped so deep zoom never dashes off-screen megapixel spans)
    const screenClip = { x0: -32, y0: -32, x1: cw + 32, y1: ch + 32 }
    for (const nd of overlay.nodes) {
      if (nd.logic_kind !== 'BUF_CHAIN' || !nd.collapsed_members?.length) continue
      const pts: [number, number][] = []
      for (const m of nd.collapsed_members) {
        if (typeof m.x_um === 'number' && typeof m.y_um === 'number') {
          pts.push([toSx(m.x_um), toSy(m.y_um)])
        }
      }
      if (pts.length >= 2) {
        const clippedSegs = clipPolylineToRect(pts, false, screenClip)
        const isSel = overlay.selectedNodeId === nd.id
        const isHov = overlay.hoveredNodeId === nd.id
        if (clippedSegs.length > 0) {
          ctx.save()
          ctx.strokeStyle = isSel ? selNetColor : isHov ? hovColor : chainColor
          ctx.lineWidth = isSel || isHov ? 3 : 2
          ctx.setLineDash([5, 4])
          for (const seg of clippedSegs) {
            ctx.lineDashOffset = -(seg.offsetDist % 9)
            ctx.beginPath()
            ctx.moveTo(seg.x1, seg.y1)
            ctx.lineTo(seg.x2, seg.y2)
            ctx.stroke()
          }
          ctx.setLineDash([])
          ctx.lineDashOffset = 0
          ctx.restore()
        }
        ctx.fillStyle = isSel ? selNetColor : isHov ? hovColor : chainColor
        for (const [px, py] of pts) {
          if (px < -16 || px > cw + 16 || py < -16 || py > ch + 16) continue
          ctx.beginPath()
          ctx.arc(px, py, isSel || isHov ? 3.5 : 2.5, 0, Math.PI * 2)
          ctx.fill()
        }
      }
    }

    // 2. Draw directed trace edges (base edges first, then selected/hovered on top)
    const drawEdgePass = (highlightPass: boolean) => {
      for (const e of overlay.edges) {
        const isSelNet = Boolean(overlay.selectedNetName && e.net === overlay.selectedNetName)
        const isHov = Boolean(overlay.hoveredEdgeId && e.id === overlay.hoveredEdgeId)
        const isSpecial = isSelNet || isHov
        if (highlightPass !== isSpecial) continue
        const p0 = nodeXY.get(e.source)
        const p1 = nodeXY.get(e.target)
        if (!p0 || !p1) continue
        const x0 = toSx(p0[0])
        const y0 = toSy(p0[1])
        const x1 = toSx(p1[0])
        const y1 = toSy(p1[1])

        if (isSpecial) {
          ctx.strokeStyle = haloBg
          ctx.lineWidth = 5.5
          ctx.beginPath()
          ctx.moveTo(x0, y0)
          ctx.lineTo(x1, y1)
          ctx.stroke()
        }

        const color = isSelNet ? selNetColor : isHov ? hovColor : baseWire
        ctx.strokeStyle = color
        ctx.lineWidth = isSpecial ? 2.8 : 1.5
        ctx.beginPath()
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y1)
        ctx.stroke()

        ctx.fillStyle = isSpecial ? color : baseArrow
        drawChevron(ctx, x0, y0, x1, y1, isSpecial ? 8 : 5.5)

        if (isSpecial) {
          const distUm = Math.hypot(p1[0] - p0[0], p1[1] - p0[1])
          if (distUm >= 1) {
            const mx = (x0 + x1) * 0.5
            const my = (y0 + y1) * 0.5
            const txt = `${distUm.toFixed(0)}µm`
            ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace'
            const tw = ctx.measureText(txt).width + 8
            ctx.fillStyle = haloBg
            ctx.strokeStyle = color
            ctx.lineWidth = 1.2
            ctx.beginPath()
            ctx.roundRect(mx - tw / 2, my - 9, tw, 17, 4)
            ctx.fill()
            ctx.stroke()
            ctx.fillStyle = color
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillText(txt, mx, my - 0.5)
          }
        }
      }
    }
    drawEdgePass(false)
    drawEdgePass(true)

    // 3. Draw traced node markers + prominent ring/label for selected / hovered / focus nodes
    for (const nd of overlay.nodes) {
      const p = nodeXY.get(nd.id)
      if (!p) continue
      const sx = toSx(p[0])
      const sy = toSy(p[1])
      const isSel = overlay.selectedNodeId === nd.id
      const isHov = overlay.hoveredNodeId === nd.id
      const isFocus = nd.is_focus
      const isMacro = nd.logic_kind === 'MACRO'
      const isSeq = nd.logic_kind === 'FF' || nd.logic_kind === 'LATCH'
      const isPort = nd.logic_kind.startsWith('PORT_')

      const fill = isHov
        ? hovColor
        : isSel
          ? selNetColor
          : isFocus
            ? focusColor
            : isMacro
              ? '#ec4899'
              : isSeq
                ? '#8b5cf6'
                : isPort
                  ? '#10b981'
                  : (isDarkTheme ? '#94a3b8' : '#475569')
      const r = isSel || isHov ? 6.5 : isFocus ? 5.5 : isMacro || isSeq ? 4.2 : 3.2

      if (isSel || isHov) {
        ctx.strokeStyle = isHov ? hovColor : selNetColor
        ctx.lineWidth = 2.2
        ctx.beginPath()
        ctx.arc(sx, sy, r + 6, 0, Math.PI * 2)
        ctx.stroke()
      }

      ctx.fillStyle = fill
      ctx.strokeStyle = isSel ? selNodeColor : haloBg
      ctx.lineWidth = isSel ? 2 : 1.4
      ctx.beginPath()
      if (isMacro) {
        ctx.rect(sx - r, sy - r, r * 2, r * 2)
      } else if (isSeq) {
        ctx.moveTo(sx, sy - r * 1.2)
        ctx.lineTo(sx + r * 1.2, sy)
        ctx.lineTo(sx, sy + r * 1.2)
        ctx.lineTo(sx - r * 1.2, sy)
        ctx.closePath()
      } else {
        ctx.arc(sx, sy, r, 0, Math.PI * 2)
      }
      ctx.fill()
      ctx.stroke()

      if (isSel || isHov) {
        const label = `${nd.logic_kind} · ${nd.short_name.length > 26 ? `${nd.short_name.slice(0, 25)}…` : nd.short_name}`
        ctx.font = '600 10.5px system-ui, -apple-system, sans-serif'
        const tw = ctx.measureText(label).width + 12
        const lx = Math.max(8, Math.min(cw - tw - 8, sx - tw / 2))
        const ly = Math.max(8, sy - r - 28)
        ctx.fillStyle = haloBg
        ctx.strokeStyle = isHov ? hovColor : selNetColor
        ctx.lineWidth = 1.4
        ctx.beginPath()
        ctx.roundRect(lx, ly, tw, 20, 5)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = isDarkTheme ? '#f8fafc' : '#0f172a'
        ctx.textAlign = 'left'
        ctx.textBaseline = 'middle'
        ctx.fillText(label, lx + 6, ly + 10)
      }
    }

    // Ensure selected net endpoints from nodeById remain cleanly referenced (keeps TS strict)
    void nodeById
  }, [overlay, macroTransforms, width, height, vbX, vbY, k, isDarkTheme])

  if (!overlay || !overlay.enabled || overlay.nodes.length === 0) return null

  return (
    <canvas
      ref={canvasRef}
      className="fp-detail-canvas fp-schematic-trace-canvas"
      aria-hidden="true"
    />
  )
}
