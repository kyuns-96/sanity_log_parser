import { memo, useEffect, useImperativeHandle, useMemo, useRef, type RefObject } from 'react'
import type {
  EffectiveMacroBox,
  FlylineQueryResponse,
  FlylineTargetNode,
  MacroBox,
} from '../floorplanApi'
import { buildLiveMacroTransformMap, resolveFlylinePointUm } from '../flylinePack'
import { useTranslation } from 'react-i18next'

export interface LiveMacroDragOffset {
  dxUm: number
  dyUm: number
}

export interface FlylineOverlayHandle {
  /** Redraw Data Flylines immediately during 60–144fps macro drag without React re-render. */
  redrawLiveDrag: (offsets: ReadonlyMap<string, LiveMacroDragOffset> | null, opts?: { skipDraw?: boolean }) => void
}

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
  overlayRef?: RefObject<FlylineOverlayHandle | null>
}

const KIND_MACRO = 0
const KIND_SEQ = 1 // ff | lat
const KIND_PORT = 2
const KIND_STD = 3

function encodeKind(kind: string): number {
  if (kind === 'macro') return KIND_MACRO
  if (kind === 'ff' || kind === 'lat') return KIND_SEQ
  if (kind === 'port') return KIND_PORT
  return KIND_STD
}

/** Append a chevron arrowhead sub-path without starting/filling its own path (enables single batched ctx.fill()). */
function appendArrowHeadPath(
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
  const invLen = 1 / len
  const ux = dx * invLen
  const uy = dy * invLen
  // Place chevron arrow at 62% along the line so dense endpoints stay uncluttered
  const ax = x0 + dx * 0.62
  const ay = y0 + dy * 0.62
  const bx = ax - ux * size
  const by = ay - uy * size
  const px = -uy * (size * 0.55)
  const py = ux * (size * 0.55)
  ctx.moveTo(ax, ay)
  ctx.lineTo(bx + px, by + py)
  ctx.lineTo(bx - px, by - py)
  ctx.closePath()
}

/** Append an endpoint marker sub-path without starting/filling its own path (enables single batched ctx.fill()). */
function appendMarkerPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  kindCode: number,
  radius: number,
  fastRect = false,
) {
  if (fastRect) {
    ctx.rect(x - radius, y - radius, radius * 2, radius * 2)
    return
  }
  if (kindCode === KIND_MACRO) {
    ctx.rect(x - radius, y - radius, radius * 2, radius * 2)
  } else if (kindCode === KIND_SEQ) {
    const r = radius * 1.15
    ctx.moveTo(x, y - r)
    ctx.lineTo(x + r, y)
    ctx.lineTo(x, y + r)
    ctx.lineTo(x - r, y)
    ctx.closePath()
  } else if (kindCode === KIND_PORT) {
    ctx.moveTo(x, y - radius * 1.2)
    ctx.lineTo(x + radius * 1.1, y + radius * 0.9)
    ctx.lineTo(x - radius * 1.1, y + radius * 0.9)
    ctx.closePath()
  } else {
    const r = Math.max(1.8, radius * 0.75)
    ctx.moveTo(x + r, y)
    ctx.arc(x, y, r, 0, Math.PI * 2)
  }
}

function drawStandaloneMarker(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  kindCode: number,
  color: string,
  radius: number,
  haloColor?: string,
) {
  ctx.fillStyle = color
  ctx.beginPath()
  appendMarkerPath(ctx, x, y, kindCode, radius)
  if (haloColor) {
    ctx.strokeStyle = haloColor
    ctx.lineWidth = 2
    ctx.stroke()
  }
  ctx.fill()
}

interface PreparedLines {
  count: number
  /** Flat [sx0, sy0, dx0, dy0] per line in µm (already incorporating committed effectiveMacros). */
  coords: Float64Array
  /** 0 = fanin, 1 = fanout */
  dirs: Uint8Array
  /** Remote endpoint kind code for fast batched marker drawing */
  remoteKinds: Uint8Array
  /** Source / destination kind codes for hover marker */
  srcKinds: Uint8Array
  dstKinds: Uint8Array
  /** Non-null only when that endpoint is a macro (enables O(1) live drag offset lookup). */
  srcMacroNames: Array<string | null>
  dstMacroNames: Array<string | null>
}

interface PreparedBundle {
  isIn: boolean
  sx0: number
  sy0: number
  dx0: number
  dy0: number
  count: number
  targetName: string
  groupName: string
  width: number
}

export const FlylineOverlay = memo(function FlylineOverlay({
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
  overlayRef,
}: FlylineOverlayProps) {
  const { t } = useTranslation()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const liveDragOffsetsRef = useRef<ReadonlyMap<string, LiveMacroDragOffset> | null>(null)
  // Reusable screen-space scratch buffers so 60-144Hz drag frames allocate zero JS arrays/tuples
  const visCoordsRef = useRef<Float32Array>(new Float32Array(0))
  const visKindsRef = useRef<Uint8Array>(new Uint8Array(0))

  const macroTransforms = useMemo(
    () => buildLiveMacroTransformMap(origMacros, effectiveMacros),
    [origMacros, effectiveMacros],
  )

  const resolvedTargetsMap = useMemo(() => {
    const map = new Map<string, FlylineTargetNode>()
    if (!data?.resolved_targets.length) return map
    for (let i = 0; i < data.resolved_targets.length; i++) {
      const t = data.resolved_targets[i]
      map.set(t.name, t)
    }
    return map
  }, [data])

  const preparedLines = useMemo<PreparedLines | null>(() => {
    if (!data || data.lines.length === 0) return null
    const lines = data.lines
    const n = lines.length
    const coords = new Float64Array(n * 4)
    const dirs = new Uint8Array(n)
    const remoteKinds = new Uint8Array(n)
    const srcKinds = new Uint8Array(n)
    const dstKinds = new Uint8Array(n)
    const srcMacroNames = new Array<string | null>(n)
    const dstMacroNames = new Array<string | null>(n)

    for (let i = 0; i < n; i++) {
      const ln = lines[i]
      const [sxUm, syUm] = resolveFlylinePointUm(
        ln.src_name, ln.src_kind, ln.src_x_um, ln.src_y_um, ln.src_pin_dx_um, ln.src_pin_dy_um, macroTransforms,
      )
      const [dxUm, dyUm] = resolveFlylinePointUm(
        ln.dst_name, ln.dst_kind, ln.dst_x_um, ln.dst_y_um, ln.dst_pin_dx_um, ln.dst_pin_dy_um, macroTransforms,
      )
      const off = i * 4
      coords[off] = sxUm
      coords[off + 1] = syUm
      coords[off + 2] = dxUm
      coords[off + 3] = dyUm
      const isOut = ln.direction === 'fanout' ? 1 : 0
      dirs[i] = isOut
      const sk = encodeKind(ln.src_kind)
      const dk = encodeKind(ln.dst_kind)
      srcKinds[i] = sk
      dstKinds[i] = dk
      remoteKinds[i] = isOut ? dk : sk
      srcMacroNames[i] = sk === KIND_MACRO ? ln.src_name : null
      dstMacroNames[i] = dk === KIND_MACRO ? ln.dst_name : null
    }
    return { count: n, coords, dirs, remoteKinds, srcKinds, dstKinds, srcMacroNames, dstMacroNames }
  }, [data, macroTransforms])

  const preparedBundles = useMemo<PreparedBundle[]>(() => {
    if (!bundleByModule || !data || data.bundles.length === 0) return []
    const bundles = data.bundles
    let maxCount = 1
    for (let i = 0; i < bundles.length; i++) {
      if (bundles[i].count > maxCount) maxCount = bundles[i].count
    }
    const logMax = Math.log2(maxCount + 1)
    const out: PreparedBundle[] = new Array(bundles.length)
    for (let i = 0; i < bundles.length; i++) {
      const b = bundles[i]
      const isIn = b.direction === 'fanin'
      let sxUm = b.src_x_um
      let syUm = b.src_y_um
      let dxUm = b.dst_x_um
      let dyUm = b.dst_y_um
      const tr = macroTransforms.get(b.target_name)
      if (tr) {
        const tOrig = resolvedTargetsMap.get(b.target_name)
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
      out[i] = {
        isIn,
        sx0: sxUm,
        sy0: syUm,
        dx0: dxUm,
        dy0: dyUm,
        count: b.count,
        targetName: b.target_name,
        groupName: b.group_name,
        width: 1.6 + Math.min(6.5, (Math.log2(b.count + 1) / logMax) * 5.2),
      }
    }
    return out
  }, [bundleByModule, data, macroTransforms, resolvedTargetsMap])

  const drawRef = useRef<() => void>(() => {})
  drawRef.current = () => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.max(1, Math.round(width))
    const ch = Math.max(1, Math.round(height))
    const targetW = Math.round(cw * dpr)
    const targetH = Math.round(ch * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cw, ch)

    if (!enabled || !data || k <= 0) return

    const liveOffsets = liveDragOffsetsRef.current
    const hasLiveOffsets = Boolean(liveOffsets && liveOffsets.size > 0)
    const invK = 1 / k

    const faninStroke = isDarkTheme ? 'rgba(56, 189, 248, 0.74)' : 'rgba(2, 132, 199, 0.80)'
    const faninSolid = isDarkTheme ? '#38bdf8' : '#0284c7'
    const fanoutStroke = isDarkTheme ? 'rgba(251, 146, 60, 0.78)' : 'rgba(234, 88, 12, 0.82)'
    const fanoutSolid = isDarkTheme ? '#fb923c' : '#ea580c'
    const hoverStroke = isDarkTheme ? '#fde047' : '#d97706'
    const hoverHalo = isDarkTheme ? 'rgba(15, 23, 42, 0.84)' : 'rgba(255, 255, 255, 0.92)'

    ctx.lineCap = 'round'

    // 1. Module Bundle mode (thick weighted lines + count pill)
    if (bundleByModule && preparedBundles.length > 0) {
      ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const pillBg = isDarkTheme ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.92)'
      const pillInk = isDarkTheme ? '#f8fafc' : '#0f172a'

      for (let i = 0; i < preparedBundles.length; i++) {
        const b = preparedBundles[i]
        let sxUm = b.sx0
        let syUm = b.sy0
        let dxUm = b.dx0
        let dyUm = b.dy0
        if (hasLiveOffsets && liveOffsets) {
          const targetOff = liveOffsets.get(b.targetName)
          if (targetOff) {
            if (b.isIn) {
              dxUm += targetOff.dxUm
              dyUm += targetOff.dyUm
            } else {
              sxUm += targetOff.dxUm
              syUm += targetOff.dyUm
            }
          }
          if (b.groupName !== b.targetName) {
            const groupOff = liveOffsets.get(b.groupName)
            if (groupOff) {
              if (b.isIn) {
                sxUm += groupOff.dxUm
                syUm += groupOff.dyUm
              } else {
                dxUm += groupOff.dxUm
                dyUm += groupOff.dyUm
              }
            }
          }
        }
        const x0 = (sxUm - vbX) * invK
        const y0 = (-syUm - vbY) * invK
        const x1 = (dxUm - vbX) * invK
        const y1 = (-dyUm - vbY) * invK

        ctx.strokeStyle = b.isIn ? faninStroke : fanoutStroke
        ctx.lineWidth = b.width
        ctx.beginPath()
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y1)
        ctx.stroke()

        ctx.fillStyle = b.isIn ? faninSolid : fanoutSolid
        ctx.beginPath()
        appendArrowHeadPath(ctx, x0, y0, x1, y1, Math.max(6, b.width + 4))
        ctx.fill()

        const mx = (x0 + x1) * 0.5
        const my = (y0 + y1) * 0.5
        const label = `${b.count}`
        const tw = ctx.measureText(label).width
        const pw = tw + 8
        const ph = 15
        ctx.fillStyle = pillBg
        ctx.strokeStyle = b.isIn ? faninSolid : fanoutSolid
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.roundRect(mx - pw * 0.5, my - ph * 0.5, pw, ph, 4)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = pillInk
        ctx.fillText(label, mx, my + 0.5)
      }
      return
    }

    // 2. Individual FC-style Data Flylines (batched into 4 total draw calls: 2 stroke + 2 fill!)
    if (!preparedLines || preparedLines.count === 0) return
    const { count: lineCount, coords, dirs, remoteKinds, srcKinds, dstKinds, srcMacroNames, dstMacroNames } = preparedLines

    if (visCoordsRef.current.length < lineCount * 4) {
      visCoordsRef.current = new Float32Array(lineCount * 4)
      visKindsRef.current = new Uint8Array(lineCount)
    }
    const visCoords = visCoordsRef.current
    const visKinds = visKindsRef.current

    const baseAlpha = isDarkTheme
      ? (lineCount > 4000 ? 0.24 : lineCount > 1000 ? 0.36 : lineCount > 400 ? 0.45 : lineCount > 150 ? 0.62 : 0.82)
      : (lineCount > 4000 ? 0.28 : lineCount > 1000 ? 0.42 : lineCount > 400 ? 0.52 : lineCount > 150 ? 0.68 : 0.86)
    const baseWidth = lineCount > 4000 ? 0.7 : lineCount > 1000 ? 0.8 : lineCount > 400 ? 0.9 : lineCount > 150 ? 1.15 : 1.5
    const drawArrows = lineCount <= 260
    const fastMarkers = lineCount > 4000
    const dotR = lineCount > 4000 ? 1.6 : lineCount > 300 ? 2.1 : 2.9

    const drawPass = (wantDirCode: 0 | 1) => {
      const strokeRgb = wantDirCode === 0
        ? (isDarkTheme ? `rgba(56, 189, 248, ${baseAlpha})` : `rgba(2, 132, 199, ${baseAlpha})`)
        : (isDarkTheme ? `rgba(251, 146, 60, ${baseAlpha})` : `rgba(234, 88, 12, ${baseAlpha})`)
      const solid = wantDirCode === 0 ? faninSolid : fanoutSolid

      ctx.strokeStyle = strokeRgb
      ctx.lineWidth = baseWidth
      ctx.beginPath()

      let visCount = 0
      for (let i = 0; i < lineCount; i++) {
        if (i === hoverIndex || dirs[i] !== wantDirCode) continue
        const off = i * 4
        let sxUm = coords[off]
        let syUm = coords[off + 1]
        let dxUm = coords[off + 2]
        let dyUm = coords[off + 3]
        if (hasLiveOffsets && liveOffsets) {
          const sName = srcMacroNames[i]
          if (sName !== null) {
            const sOff = liveOffsets.get(sName)
            if (sOff) {
              sxUm += sOff.dxUm
              syUm += sOff.dyUm
            }
          }
          const dName = dstMacroNames[i]
          if (dName !== null) {
            const dOff = liveOffsets.get(dName)
            if (dOff) {
              dxUm += dOff.dxUm
              dyUm += dOff.dyUm
            }
          }
        }
        const x0 = (sxUm - vbX) * invK
        const y0 = (-syUm - vbY) * invK
        const x1 = (dxUm - vbX) * invK
        const y1 = (-dyUm - vbY) * invK
        if (
          Math.max(x0, x1) < -24 || Math.min(x0, x1) > cw + 24 ||
          Math.max(y0, y1) < -24 || Math.min(y0, y1) > ch + 24
        ) {
          continue
        }
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y1)
        const vOff = visCount * 4
        visCoords[vOff] = x0
        visCoords[vOff + 1] = y0
        visCoords[vOff + 2] = x1
        visCoords[vOff + 3] = y1
        visKinds[visCount] = remoteKinds[i]
        visCount++
      }
      ctx.stroke()

      if (visCount === 0) return
      ctx.fillStyle = solid
      ctx.beginPath()
      for (let i = 0; i < visCount; i++) {
        const vOff = i * 4
        const x0 = visCoords[vOff]
        const y0 = visCoords[vOff + 1]
        const x1 = visCoords[vOff + 2]
        const y1 = visCoords[vOff + 3]
        if (drawArrows) {
          appendArrowHeadPath(ctx, x0, y0, x1, y1, 5.2)
        }
        if (wantDirCode === 0) {
          appendMarkerPath(ctx, x0, y0, visKinds[i], dotR, fastMarkers)
        } else {
          appendMarkerPath(ctx, x1, y1, visKinds[i], dotR, fastMarkers)
        }
      }
      ctx.fill()
    }

    drawPass(0)
    drawPass(1)

    // 3. Highlighted hovered flyline on top
    if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < lineCount) {
      const off = hoverIndex * 4
      let sxUm = coords[off]
      let syUm = coords[off + 1]
      let dxUm = coords[off + 2]
      let dyUm = coords[off + 3]
      if (hasLiveOffsets && liveOffsets) {
        const sName = srcMacroNames[hoverIndex]
        if (sName !== null) {
          const sOff = liveOffsets.get(sName)
          if (sOff) {
            sxUm += sOff.dxUm
            syUm += sOff.dyUm
          }
        }
        const dName = dstMacroNames[hoverIndex]
        if (dName !== null) {
          const dOff = liveOffsets.get(dName)
          if (dOff) {
            dxUm += dOff.dxUm
            dyUm += dOff.dyUm
          }
        }
      }
      const x0 = (sxUm - vbX) * invK
      const y0 = (-syUm - vbY) * invK
      const x1 = (dxUm - vbX) * invK
      const y1 = (-dyUm - vbY) * invK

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
      ctx.beginPath()
      appendArrowHeadPath(ctx, x0, y0, x1, y1, 8)
      ctx.fill()
      drawStandaloneMarker(ctx, x0, y0, srcKinds[hoverIndex], hoverStroke, 4.5, hoverHalo)
      drawStandaloneMarker(ctx, x1, y1, dstKinds[hoverIndex], hoverStroke, 4.5, hoverHalo)
    }
  }

  useImperativeHandle(overlayRef, () => ({
    redrawLiveDrag(offsets, opts) {
      liveDragOffsetsRef.current = offsets
      if (!opts?.skipDraw) drawRef.current()
    },
  }), [])

  useEffect(() => {
    drawRef.current()
  }, [enabled, data, bundleByModule, hoverIndex, preparedLines, preparedBundles, width, height, vbX, vbY, k, isDarkTheme])

  if (!enabled) return null
  return (
    <canvas
      ref={canvasRef}
      className="fp-detail-canvas fp-flyline-canvas"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 14 }}
      aria-hidden="true"
    />
  )
})
