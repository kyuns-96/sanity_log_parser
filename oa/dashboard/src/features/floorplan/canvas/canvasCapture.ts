import { drawFlowchart, type FlowchartDrawing } from './flowchartDrawing'
import { downloadBlob } from '@/lib/download'
import { clamp } from '@/lib/math'
import {
  macroWorldPolygon,
  type CapturedCanvasSnapshot,
  type ColorBy,
  type EffectiveMacroBox,
  type FloorplanScene,
} from '../floorplanApi'
import { moduleLayerFocusKey, type ModuleLayer } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import type { CellHighlightLayer } from '../cellGl'
import {
  type CtsPackStore,
  type CtsViewState,
  branchColorHex,
  clockColorHex,
  depthColorHex,
} from '../ctsPack'
import {
  DENSITY_MAP_META,
  DRIVE_FOCUS_META,
  VT_DETAIL_CLASS_MAP,
  buildVtLegendSpec,
  computeDensityMap,
  formatVtPct,
  isVtLvtFocus,
} from '../densityMap'
import type { RenderedRoutingHeatmap } from '../routingPack'
import {
  USER_BOUND_PALETTE,
  USER_BOUND_TYPE_LABELS,
  allBoundPolygons,
  boundBbox,
  userBoundToolLabel,
  type BoundContainmentSummary,
  type UserFloorplanBound,
} from '../boundCommands'
import type {
  BistVisualGroup,
  CanvasCaptureFn,
  CaptureStageRect,
  LayerKey,
} from './types'
import type { CellLabelLayoutResult, GroupFlowOverlayResult } from './flowLabelLayout'
import { buildOffsetPolylinePath, type CtsClockLongestPath } from './ctsLongestPath'
import {
  allocateRouteSafePillOffset,
  computePillLeaderEndpoint,
  type PlacedLabelBox,
  type RouteScreenSegment,
} from './CtsLongestPathOverlay'

export type CanvasDensityMapResult = ReturnType<typeof computeDensityMap>
export type CanvasRoutingHeatmapResult = RenderedRoutingHeatmap

export interface CaptureCanvasContext {
  svg: SVGSVGElement | null
  stage: HTMLDivElement | null
  cellGlCanvas: HTMLCanvasElement | null
  cellPaintCanvas?: HTMLCanvasElement | null
  hasCellPaintOverlay?: boolean
  pmkCanvas?: HTMLCanvasElement | null
  hasPmkOverlay?: boolean
  pinGlCanvas?: HTMLCanvasElement | null
  hasPinGlOverlay?: boolean
  detailCanvas: HTMLCanvasElement | null
  routingCanvas?: HTMLCanvasElement | null
  hasRoutingCanvasOverlay?: boolean
  ctsGlCanvas: HTMLCanvasElement | null
  netRouteGlCanvas?: HTMLCanvasElement | null
  hasNetRouteGlOverlay?: boolean
  flylineCanvas?: HTMLCanvasElement | null
  hasFlylineOverlay?: boolean
  /** Synchronously re-renders WebGL canvases before drawImage when preserveDrawingBuffer is false. */
  onBeforeGlComposite?: () => void
  stageSize: { w: number; h: number }
  ctsPackStore?: CtsPackStore | null
  ctsView?: CtsViewState | null
  ctsLongestPaths?: CtsClockLongestPath[]
  showLongestPathGenPoints?: boolean
  showLongestPathSinks?: boolean
  densityMapResult: CanvasDensityMapResult | null
  vtLegendSpec: ReturnType<typeof buildVtLegendSpec> | null
  routingHeatmapResult: CanvasRoutingHeatmapResult | null
  colorBy: ColorBy
  bistVisualGroups: BistVisualGroup[]
  moduleLayers: ModuleLayer[]
  cellLabelLayout: CellLabelLayoutResult
  groupFlowOverlay: GroupFlowOverlayResult
  /** Drawn under the stage: the drawing alone no longer carries every arrow. */
  flowchart: FlowchartDrawing | null
  groupOrderByKey: Map<string, number>
  isDarkTheme: boolean
  view: { zoom: number; panX: number; panY: number }
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  scene: FloorplanScene
  effectiveMacros: EffectiveMacroBox[]
  allLegacyShapes: readonly unknown[]
  cellPackStore?: CellPackStore | null
  layers: Record<LayerKey, boolean>
  cellHighlightLayers: CellHighlightLayer[]
  userBounds: UserFloorplanBound[]
  boundAnalyses: Map<string, BoundContainmentSummary>
  showUserBoundViolations: boolean
}

export async function captureFloorplanCanvasSnapshot(
  params: CaptureCanvasContext,
  opts?: Parameters<CanvasCaptureFn>[0],
): Promise<CapturedCanvasSnapshot | null> {
  const {
    svg,
    stage,
    cellGlCanvas,
    cellPaintCanvas,
    hasCellPaintOverlay,
    pmkCanvas,
    hasPmkOverlay,
    pinGlCanvas,
    hasPinGlOverlay,
    detailCanvas,
    routingCanvas,
    hasRoutingCanvasOverlay,
    ctsGlCanvas,
    netRouteGlCanvas,
    hasNetRouteGlOverlay,
    flylineCanvas,
    hasFlylineOverlay,
    onBeforeGlComposite,
    stageSize,
    ctsPackStore,
    ctsView,
    ctsLongestPaths,
    showLongestPathGenPoints = true,
    showLongestPathSinks = true,
    densityMapResult,
    vtLegendSpec,
    routingHeatmapResult,
    colorBy,
    bistVisualGroups,
    moduleLayers,
    cellLabelLayout,
    groupFlowOverlay,
    flowchart,
    groupOrderByKey,
    isDarkTheme,
    view,
    vbX,
    vbY,
    vbW,
    vbH,
    scene,
    effectiveMacros,
    allLegacyShapes,
    cellPackStore,
    layers,
    cellHighlightLayers,
    userBounds,
    boundAnalyses,
    showUserBoundViolations,
  } = params
  const sandbox = { effectiveMacros }
  const cellGlCanvasRef = { current: cellGlCanvas }
  const detailCanvasRef = { current: detailCanvas }
  const ctsGlCanvasRef = { current: ctsGlCanvas }
  if (!svg || !stage) return null
    const srcW = Math.max(1, stageSize.w)
    const srcH = Math.max(1, stageSize.h)

    let resolvedCrop: CaptureStageRect | null = null
    if (opts?.cropStageRect) {
      const r = opts.cropStageRect
      const rx0 = clamp(Math.min(r.x, r.x + r.w), 0, srcW)
      const ry0 = clamp(Math.min(r.y, r.y + r.h), 0, srcH)
      const rx1 = clamp(Math.max(r.x, r.x + r.w), 0, srcW)
      const ry1 = clamp(Math.max(r.y, r.y + r.h), 0, srcH)
      if (rx1 - rx0 < 2 || ry1 - ry0 < 2) return null
      resolvedCrop = { x: rx0, y: ry0, w: rx1 - rx0, h: ry1 - ry0 }
    } else if (opts?.cropBboxUm) {
      const [bx0, by0, bx1, by1] = opts.cropBboxUm
      const minX = Math.min(bx0, bx1)
      const maxX = Math.max(bx0, bx1)
      const minY = Math.min(by0, by1)
      const maxY = Math.max(by0, by1)
      const rawSx0 = ((minX - vbX) / vbW) * srcW
      const rawSx1 = ((maxX - vbX) / vbW) * srcW
      const rawSy0 = ((-maxY - vbY) / vbH) * srcH
      const rawSy1 = ((-minY - vbY) / vbH) * srcH
      const rx0 = clamp(Math.min(rawSx0, rawSx1), 0, srcW)
      const ry0 = clamp(Math.min(rawSy0, rawSy1), 0, srcH)
      const rx1 = clamp(Math.max(rawSx0, rawSx1), 0, srcW)
      const ry1 = clamp(Math.max(rawSy0, rawSy1), 0, srcH)
      if (rx1 - rx0 < 2 || ry1 - ry0 < 2) return null
      resolvedCrop = { x: rx0, y: ry0, w: rx1 - rx0, h: ry1 - ry0 }
    }

    const isCropped = Boolean(resolvedCrop)
    const cropX = resolvedCrop ? resolvedCrop.x : 0
    const cropY = resolvedCrop ? resolvedCrop.y : 0
    const cropW = resolvedCrop ? resolvedCrop.w : srcW
    const cropH = resolvedCrop ? resolvedCrop.h : srcH
    const u0 = cropX / srcW
    const v0 = cropY / srcH
    const uSpan = cropW / srcW
    const vSpan = cropH / srcH
    const cropVbX = vbX + u0 * vbW
    const cropVbY = vbY + v0 * vbH
    const cropVbW = uSpan * vbW
    const cropVbH = vSpan * vbH

    const scale = isCropped
      ? Math.min(2, 2400 / Math.max(cropW, cropH))
      : Math.min(2, 1400 / srcW)
    const outW = Math.max(1, Math.round(cropW * scale))
    const includeFooter = opts?.includeLegend !== undefined ? opts.includeLegend : !isCropped
    const hasCtsFooter = Boolean(ctsPackStore && ctsView?.enabled)
    const hasDensityFooter = Boolean(densityMapResult || routingHeatmapResult)
    const hasBistFooter = !hasCtsFooter && moduleLayers.length === 0 && colorBy === 'bist' && bistVisualGroups.length > 0
    const legendRows = !includeFooter
      ? 0
      : moduleLayers.length > 0
        ? Math.min(2, Math.ceil(moduleLayers.length / 6))
        : hasBistFooter
          ? Math.min(2, Math.ceil(bistVisualGroups.length / 6))
          : (hasCtsFooter || hasDensityFooter ? 1 : 0)
    const chartFit = !isCropped && flowchart ? Math.min(1, (cropW - 12) / flowchart.layout.width) : 0
    const chartH = flowchart ? flowchart.layout.height * chartFit : 0
    // The chart names every block with its colour, so it replaces the legend.
    const footerH = Math.round((chartH || (legendRows > 0 ? legendRows * 22 + 12 : 0)) * scale)
    const outH = Math.max(1, Math.round(cropH * scale)) + footerH

    const cs = getComputedStyle(stage)
    const cssVarNames = [
      '--fp-paper', '--fp-die', '--fp-die-line', '--fp-grid-minor', '--fp-grid-major',
      '--fp-halo', '--fp-ghost', '--fp-region', '--fp-danger', '--fp-warn', '--fp-locked',
      '--fp-changed', '--fp-select', '--fp-sram-fill', '--fp-sram-line',
      '--fp-macro-fill', '--fp-macro-line', '--fp-subblock-fill',
      '--fp-subblock-line', '--fp-pin-io', '--fp-pin-in', '--fp-pin-out',
      '--fp-cts-macro-fill', '--fp-cts-macro-line', '--fp-cts-trace-ink',
      '--fp-cts-trace-halo', '--fp-cts-stage-ink', '--fp-cts-stage-fill',
      '--ink', '--text-secondary', '--text-muted', '--success', '--surface', '--line',
    ]
    const varDecls = cssVarNames
      .map(v => `${v}:${cs.getPropertyValue(v).trim() || '#64748b'};`)
      .join('')
    const inlineSvgCss = `:root{${varDecls}}
      .fp-die-fill{fill:var(--fp-die);} .fp-die-line{fill:none;stroke:var(--fp-die-line);}
      .fp-grid-minor{fill:none;stroke:var(--fp-grid-minor);} .fp-grid-major{fill:none;stroke:var(--fp-grid-major);}
      .fp-density{fill:#2563eb;fill-opacity:.14;} .fp-hatch-danger{stroke:var(--fp-danger);stroke-opacity:.55;}
      .fp-hatch-warn{stroke:var(--fp-warn);stroke-opacity:.5;}
      .fp-hatch-partial{fill:#7c3aed;fill-opacity:.42;}
      .fp-die-title{font-family:sans-serif;font-size:13px;font-weight:700;fill:var(--ink);}
      .fp-die-sub{font-family:monospace;font-weight:500;fill:var(--text-muted);}
      .fp-coord{font-family:monospace;font-size:11px;fill:var(--text-muted);}
      .fp-halo{fill:none;stroke:var(--fp-halo);} .fp-ghost{fill:none;stroke:var(--fp-ghost);}
      .fp-region{fill:var(--fp-region);fill-opacity:.06;stroke:var(--fp-region);}
      .fp-blockage{stroke:var(--fp-danger);} .fp-soft-blockage{stroke:var(--fp-warn);} .fp-partial-blockage{stroke:#7c3aed;}
      .fp-region-label,.fp-pin-label,.fp-waypoint-label{font-family:monospace;font-size:11px;font-weight:600;paint-order:stroke;stroke:var(--fp-die);stroke-width:3px;stroke-linejoin:round;}
      .fp-region-label{fill:var(--fp-region);} .fp-region-label.is-danger{fill:var(--fp-danger);} .fp-region-label.is-warn{fill:var(--fp-warn);}
      .fp-macro-name{font-family:monospace;font-size:11.5px;font-weight:600;fill:var(--ink);}
      .fp-macro-master{font-family:monospace;font-size:10.5px;fill:var(--text-muted);}
      .fp-cts-trace-lbl{font-family:monospace;font-size:11px;font-weight:700;fill:var(--fp-cts-trace-ink);paint-order:stroke;stroke:var(--fp-cts-trace-halo);stroke-width:3.5px;stroke-linejoin:round;}
      .fp-cts-stage-lbl{font-family:monospace;font-size:9.5px;font-weight:600;fill:var(--fp-cts-stage-ink);paint-order:stroke;stroke:var(--fp-cts-trace-halo);stroke-width:3px;stroke-linejoin:round;}
      .fp-io-pin{color:var(--fp-pin-io);} .fp-io-pin.dir-input{color:var(--fp-pin-in);} .fp-io-pin.dir-output{color:var(--fp-pin-out);}
      .fp-io-pin .fp-pin-hit{fill:transparent;stroke:none;}
      .fp-io-pin .fp-pin-box{fill:var(--fp-die);stroke:currentColor;stroke-width:1.3;}
      .fp-io-pin .fp-pin-glyph{fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round;}
      .fp-io-pin.dir-inout .fp-pin-glyph{stroke-width:1.15;}
      .fp-pin-label,.fp-waypoint-label{fill:var(--text-secondary);}
      .fp-waypoint{fill:var(--fp-die);stroke-width:1.75;}
      .fp-review-pin path{stroke:var(--fp-die);stroke-width:1.5;} .fp-review-pin text{font-family:sans-serif;font-size:11px;font-weight:700;fill:var(--fp-die);}
      .fp-review-pin.sev-action path{fill:var(--fp-danger);} .fp-review-pin.sev-warn path{fill:var(--fp-warn);} .fp-review-pin.sev-ok path{fill:var(--success);} .fp-review-pin.sev-resolved path{fill:var(--fp-ghost);}
      .fp-mod-marker circle{fill:currentColor;stroke:var(--fp-die);stroke-width:1.5;}
      .fp-mod-marker text{font-family:monospace;font-size:11.5px;font-weight:600;fill:currentColor;paint-order:stroke;stroke:var(--fp-die);stroke-width:3px;stroke-linejoin:round;}
      .fp-selection>rect,.fp-selection>polygon{fill:none;stroke:var(--fp-select);} .fp-handle{fill:var(--fp-die);stroke:var(--fp-select);stroke-width:1.25;}
      .fp-ahb-unified-label>rect:first-child{fill:var(--fp-die);stroke:#7c3aed;stroke-width:1.5;} .fp-ahb-unified-label .fp-ahb-swatch{fill:#7c3aed22;stroke:#7c3aed;stroke-width:2;} .fp-ahb-unified-label text{font-family:monospace;font-size:11px;font-weight:700;fill:#5b21b6;}
      .fp-lock-badge>rect:first-child{fill:var(--fp-locked);} .fp-lock-badge path{fill:none;stroke:var(--fp-die);stroke-width:1.4;} .fp-lock-badge .fp-lock-body{fill:var(--fp-die);}
      .fp-ruler-line-channel{stroke:#d97706;stroke-linecap:butt;} .fp-ruler-line-macro{stroke:#6366f1;stroke-linecap:butt;} .fp-ruler-line-blockage{stroke:#dc2626;stroke-linecap:butt;}
      .fp-ruler-tick{stroke:#b45309;} .fp-ruler-cut-tick{stroke:#dc2626;}
      .fp-ruler-elbow{fill:none;stroke:#b45309;} .fp-ruler-elbow-dot{fill:#d97706;}
      .fp-ruler-pill>rect{fill:#fffbeb;stroke:#d97706;stroke-width:1.25;} .fp-ruler-pill>text{font-family:monospace;font-size:10.5px;font-weight:700;fill:#92400e;}
      .fp-ruler-pill.is-macro>rect{fill:#eef2ff;stroke:#6366f1;} .fp-ruler-pill.is-macro>text{fill:#3730a3;}
      .fp-ruler-pill.is-blockage>rect{fill:#fef2f2;stroke:#dc2626;} .fp-ruler-pill.is-blockage>text{fill:#991b1b;}
      .fp-ruler-pill.is-total>rect{fill:#0f172a;stroke:#0f172a;} .fp-ruler-pill.is-total>text{fill:#ffffff;}
      .fp-ruler-del,.fp-ruler-interactive-only{display:none;}`

    const stageOutH = outH - footerH
    const clone = svg.cloneNode(true) as SVGSVGElement
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    if (isCropped) {
      clone.setAttribute('viewBox', `${cropVbX} ${cropVbY} ${cropVbW} ${cropVbH}`)
      clone.setAttribute('preserveAspectRatio', 'none')
    }
    clone.setAttribute('width', String(outW))
    clone.setAttribute('height', String(stageOutH))
    const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style')
    styleEl.textContent = inlineSvgCss
    clone.insertBefore(styleEl, clone.firstChild)

    const svgXml = new XMLSerializer().serializeToString(clone)
    // Use data: URI instead of blob: URI so strict OA CSP (img-src 'self' data:) never blocks SVG rasterization
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgXml)}`
    const rasterizeSvgDataUrl = (url: string) => new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Failed to rasterize floorplan SVG'))
      el.src = url
    })
    const img = await rasterizeSvgDataUrl(svgDataUrl)
    const out = document.createElement('canvas')
    out.width = outW
    out.height = outH
    const ctx = out.getContext('2d')
    if (!ctx) return null

    const drawLayerCanvas = (layerCanvas: HTMLCanvasElement | null | undefined) => {
      if (!layerCanvas || layerCanvas.width <= 0 || layerCanvas.height <= 0) return
      if (isCropped) {
        const sx = u0 * layerCanvas.width
        const sy = v0 * layerCanvas.height
        const sw = uSpan * layerCanvas.width
        const sh = vSpan * layerCanvas.height
        if (sw < 0.5 || sh < 0.5) return
        ctx.drawImage(layerCanvas, sx, sy, sw, sh, 0, 0, outW, stageOutH)
      } else {
        ctx.drawImage(layerCanvas, 0, 0, outW, stageOutH)
      }
    }

      const paper = cs.getPropertyValue('--fp-paper').trim() || '#f8fafc'
      ctx.fillStyle = paper
      ctx.fillRect(0, 0, outW, outH)
      ctx.drawImage(img, 0, 0, outW, stageOutH)
      onBeforeGlComposite?.()

      const cellCanvas = cellPackStore ? cellGlCanvasRef.current : detailCanvasRef.current
      const hasCellDraw = (
        cellHighlightLayers.length > 0
        || moduleLayers.length > 0
        || allLegacyShapes.length > 0
        || (Boolean(cellPackStore) && layers.cellOutline && !hasCtsFooter)
        || (Boolean(cellPackStore) && (
          densityMapResult?.mode === 'cell_fc'
          || (Boolean(cellPackStore?.hasCellAttrs) && (densityMapResult?.mode === 'vt_ratio' || densityMapResult?.mode === 'drive_strength'))
        ) && !hasCtsFooter)
      )
      if (hasRoutingCanvasOverlay && !hasCtsFooter) {
        drawLayerCanvas(routingCanvas)
      }
      if (hasCellDraw) {
        drawLayerCanvas(cellCanvas)
      }
      if (hasCellPaintOverlay) {
        drawLayerCanvas(cellPaintCanvas)
      }
      if (hasPmkOverlay) {
        drawLayerCanvas(pmkCanvas)
      }
      if (hasPinGlOverlay) {
        drawLayerCanvas(pinGlCanvas)
      }
      const hasCtsGlDraw = Boolean(
        ctsPackStore
        && (ctsView?.enabled || (Boolean(ctsLongestPaths?.length) && showLongestPathSinks)),
      )
      if (hasCtsGlDraw) {
        drawLayerCanvas(ctsGlCanvasRef.current)
      }
      if (hasNetRouteGlOverlay) {
        drawLayerCanvas(netRouteGlCanvas)
      }
      if (hasFlylineOverlay) {
        const flyCanvas = flylineCanvas ?? stage.querySelector<HTMLCanvasElement>('.fp-flyline-canvas')
        drawLayerCanvas(flyCanvas)
      }

      const utilSvg = stage.querySelector<SVGSVGElement>('.fp-util-overlay-svg')
      if (utilSvg && utilSvg.childElementCount > 0) {
        try {
          const utilClone = utilSvg.cloneNode(true) as SVGSVGElement
          utilClone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
          if (isCropped) {
            utilClone.setAttribute('viewBox', `${cropVbX} ${cropVbY} ${cropVbW} ${cropVbH}`)
            utilClone.setAttribute('preserveAspectRatio', 'none')
          }
          utilClone.setAttribute('width', String(outW))
          utilClone.setAttribute('height', String(stageOutH))
          const utilStyleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style')
          utilStyleEl.textContent = `.fp-util-badge-txt{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;font-weight:700;} .fp-ubound-interactive-only{display:none;}`
          utilClone.insertBefore(utilStyleEl, utilClone.firstChild)
          const utilXml = new XMLSerializer().serializeToString(utilClone)
          const utilImg = await rasterizeSvgDataUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(utilXml)}`)
          ctx.drawImage(utilImg, 0, 0, outW, stageOutH)
        } catch {
          // Ignore non-critical overlay rasterization failure
        }
      }

      // Draw visible user command bounds & out-of-bound warning zones on top of std-cell canvas for crisp Confluence captures
      const showUserBoundsInCapture = (layers.bounds || Boolean(ctsView?.enabled && ctsView.showBounds)) && Boolean(userBounds?.length)
      if (showUserBoundsInCapture && userBounds) {
        const sxOf = (ux: number) => ((ux - vbX) / vbW) * stageSize.w
        const syOf = (uy: number) => ((-uy - vbY) / vbH) * stageSize.h
        const macroByName = new Map(sandbox.effectiveMacros.map(m => [m.inst_name, m]))
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, outW, stageOutH)
        ctx.clip()
        ctx.scale(scale, scale)
        if (isCropped) ctx.translate(-cropX, -cropY)

        for (let bi = 0; bi < userBounds.length; bi++) {
          const ub = userBounds[bi]
          if (ub.visible === false) continue
          const color = ub.color || USER_BOUND_PALETTE[bi % USER_BOUND_PALETTE.length]
          const analysis = boundAnalyses?.get(ub.id)
          const polys = allBoundPolygons(ub)

          // Out-of-bound zones & macros first (under bound border)
          if (showUserBoundViolations && analysis) {
            if (analysis.outsideZones.length > 0) {
              for (const z of analysis.outsideZones) {
                const zx = sxOf(z.x0)
                const zy = syOf(z.y1)
                const zw = Math.max(2, sxOf(z.x1) - zx)
                const zh = Math.max(2, syOf(z.y0) - zy)
                ctx.fillStyle = `rgba(239, 68, 68, ${(0.18 + 0.24 * z.intensity).toFixed(2)})`
                ctx.fillRect(zx, zy, zw, zh)
                ctx.strokeStyle = 'rgba(220, 38, 38, 0.72)'
                ctx.lineWidth = 1
                ctx.strokeRect(zx, zy, zw, zh)
              }
            }
            for (const mName of analysis.outsideMacros) {
              const m = macroByName.get(mName)
              if (!m) continue
              const mPoly = macroWorldPolygon(m)
              if (mPoly.length < 3) continue
              ctx.save()
              ctx.beginPath()
              mPoly.forEach(([pxu, pyu], kIdx) => {
                const pxS = sxOf(pxu)
                const pyS = syOf(pyu)
                if (kIdx === 0) ctx.moveTo(pxS, pyS)
                else ctx.lineTo(pxS, pyS)
              })
              ctx.closePath()
              ctx.fillStyle = 'rgba(239, 68, 68, 0.20)'
              ctx.fill()
              ctx.strokeStyle = '#dc2626'
              ctx.lineWidth = 2.2
              ctx.setLineDash([4, 3])
              ctx.stroke()
              ctx.restore()
            }
          }

          // Bound polygons
          for (const poly of polys) {
            if (poly.length < 3) continue
            ctx.save()
            ctx.beginPath()
            poly.forEach(([pxu, pyu], kIdx) => {
              const pxS = sxOf(pxu)
              const pyS = syOf(pyu)
              if (kIdx === 0) ctx.moveTo(pxS, pyS)
              else ctx.lineTo(pxS, pyS)
            })
            ctx.closePath()
            ctx.fillStyle = color
            ctx.globalAlpha = isDarkTheme ? 0.14 : 0.10
            ctx.fill()
            ctx.globalAlpha = 0.96
            ctx.strokeStyle = color
            ctx.lineWidth = ub.bound_type === 'fence' || ub.bound_type === 'exclusive' ? 2.4 : 2.0
            if (ub.bound_type === 'guide' || ub.bound_type === 'region') ctx.setLineDash([7, 4])
            else if (ub.bound_type === 'soft') ctx.setLineDash([3, 3])
            else ctx.setLineDash([6, 3.5])
            ctx.stroke()
            ctx.restore()
          }

          // Crisp label badge at top-left of bound
          const [bx0, , bx1, by1] = boundBbox(ub)
          const boxPxW = Math.abs(sxOf(bx1) - sxOf(bx0))
          if (boxPxW >= 42) {
            const pctPart = analysis && analysis.insidePct !== null
              ? ` · ${analysis.insidePct.toFixed(1)}%${analysis.outsideMacros.length > 0 ? ` (M-${analysis.outsideMacros.length})` : ''}`
              : ''
            const ffTag = ub.ff_only ? '·FF' : ''
            const label = `${ub.name} [${userBoundToolLabel(ub.source_tool)}·${USER_BOUND_TYPE_LABELS[ub.bound_type]}${ffTag}]${pctPart}`
            ctx.save()
            ctx.font = '700 10.5px ui-monospace, SFMono-Regular, Menlo, monospace'
            const tw = ctx.measureText(label).width
            const lx = Math.max(4, Math.min(stageSize.w - tw - 16, sxOf(bx0)))
            const rawTopY = syOf(by1) - 22
            const ly = rawTopY >= 4 ? rawTopY : Math.min(stageSize.h - 22, syOf(by1) + 4)
            const pillW = tw + 12
            const pillH = 18
            ctx.fillStyle = isDarkTheme ? 'rgba(15, 23, 42, 0.90)' : 'rgba(255, 255, 255, 0.94)'
            ctx.strokeStyle = analysis?.status === 'fail' ? '#dc2626' : color
            ctx.lineWidth = 1.4
            ctx.beginPath()
            ctx.roundRect(lx, ly, pillW, pillH, 4)
            ctx.fill()
            ctx.stroke()
            ctx.fillStyle = analysis?.status === 'fail' ? (isDarkTheme ? '#fca5a5' : '#b91c1c') : (isDarkTheme ? '#f8fafc' : '#0f172a')
            ctx.textBaseline = 'middle'
            ctx.fillText(label, lx + 6, ly + pillH * 0.5 + 0.5)
            ctx.restore()
          }
        }
        ctx.restore()
      }

      // Draw CTS Target Clock Longest Paths (routing shapes + Generated Points) on top of std-cell/CTS canvases
      if (ctsLongestPaths && ctsLongestPaths.length > 0) {
        const sxOf = (ux: number) => ((ux - vbX) / vbW) * stageSize.w
        const syOf = (uy: number) => ((-uy - vbY) / vbH) * stageSize.h
        const kUmPerPx = vbW / Math.max(1, stageSize.w)
        const laneGapUm = ctsLongestPaths.length > 1 ? 4.0 * kUmPerPx : 0
        const haloColor = isDarkTheme ? '#090f1d' : '#ffffff'
        const rimColor = isDarkTheme ? 'rgba(2, 6, 23, 0.65)' : 'rgba(15, 23, 42, 0.18)'
        const genFill = isDarkTheme ? '#fbbf24' : '#f59e0b'
        const genInk = '#0f172a'
        const pillBg = isDarkTheme ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.95)'
        const pillText = isDarkTheme ? '#f8fafc' : '#0f172a'

        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, outW, stageOutH)
        ctx.clip()
        ctx.scale(scale, scale)
        if (isCropped) ctx.translate(-cropX, -cropY)

        const capRouteSegments: RouteScreenSegment[] = []
        const capMarkerBoxes: PlacedLabelBox[] = []
        const capPlacedLabels: PlacedLabelBox[] = []
        const capViewportBox: PlacedLabelBox = { x0: 0, y0: 0, x1: stageSize.w, y1: stageSize.h }
        const capPolys = ctsLongestPaths.map((p, idx) => {
          const laneShift = ctsLongestPaths.length > 1
            ? (idx - (ctsLongestPaths.length - 1) * 0.5) * laneGapUm
            : 0
          const poly = buildOffsetPolylinePath(p.routedPolyline, laneShift)
          for (let i = 1; i < poly.length; i++) {
            capRouteSegments.push({
              x0: sxOf(poly[i - 1].x),
              y0: syOf(poly[i - 1].y),
              x1: sxOf(poly[i].x),
              y1: syOf(poly[i].y),
            })
          }
          const rx = sxOf(p.rootPoint.xUm)
          const ry = syOf(p.rootPoint.yUm)
          capMarkerBoxes.push({ x0: rx - 9, y0: ry - 9, x1: rx + 9, y1: ry + 9 })
          if (showLongestPathGenPoints) {
            for (const gp of p.generatedPoints) {
              const gx = sxOf(gp.xUm)
              const gy = syOf(gp.yUm)
              capMarkerBoxes.push({ x0: gx - 11, y0: gy - 11, x1: gx + 11, y1: gy + 11 })
            }
          }
          const ex = sxOf(p.endPoint.xUm)
          const ey = syOf(p.endPoint.yUm)
          capMarkerBoxes.push({ x0: ex - 11, y0: ey - 11, x1: ex + 11, y1: ey + 11 })
          return { p, poly }
        })

        // 1. Draw all route wires first so markers & route-safe labels sit cleanly on top
        for (const { p, poly } of capPolys) {
          if (poly.length >= 2) {
            ctx.save()
            ctx.lineCap = 'round'
            ctx.lineJoin = 'round'
            ctx.beginPath()
            poly.forEach((pt, pi) => {
              const pxS = sxOf(pt.x)
              const pyS = syOf(pt.y)
              if (pi === 0) ctx.moveTo(pxS, pyS)
              else ctx.lineTo(pxS, pyS)
            })
            ctx.strokeStyle = rimColor
            ctx.lineWidth = 5.2
            ctx.stroke()
            ctx.strokeStyle = haloColor
            ctx.lineWidth = 4.3
            ctx.stroke()
            ctx.strokeStyle = p.color
            ctx.lineWidth = 2.6
            ctx.stroke()
            ctx.restore()
          }
        }

        // 2. Draw Root, Generated Points, and Endpoint markers with route-avoiding pills
        for (const { p } of capPolys) {
          // Root square
          const rx = sxOf(p.rootPoint.xUm)
          const ry = syOf(p.rootPoint.yUm)
          ctx.fillStyle = haloColor
          ctx.strokeStyle = p.color
          ctx.lineWidth = 2
          ctx.fillRect(rx - 5.5, ry - 5.5, 11, 11)
          ctx.strokeRect(rx - 5.5, ry - 5.5, 11, 11)
          ctx.fillStyle = p.color
          ctx.fillRect(rx - 2.5, ry - 2.5, 5, 5)

          // Generated Point diamonds + route-safe labels
          if (showLongestPathGenPoints) {
            for (const gp of p.generatedPoints) {
              const gx = sxOf(gp.xUm)
              const gy = syOf(gp.yUm)
              const sz = gp.isTargetClock ? 8 : 6.5
              ctx.save()
              const lbl = `GEN · ${gp.clockName}${gp.genRule ? ` (${gp.genRule})` : ''}`
              ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace'
              const pw = Math.min(180, ctx.measureText(lbl).width + 12)
              const ph = 16
              const [ox, oy] = allocateRouteSafePillOffset({
                anchorSx: gx,
                anchorSy: gy,
                pillW: pw,
                pillH: ph,
                placedLabels: capPlacedLabels,
                routeSegments: capRouteSegments,
                markerBoxes: capMarkerBoxes,
                viewportBox: capViewportBox,
              })
              const [ldx, ldy] = computePillLeaderEndpoint(ox, oy, pw, ph)
              ctx.save()
              ctx.strokeStyle = genFill
              ctx.lineWidth = 1.1
              ctx.setLineDash([2.5, 2])
              ctx.beginPath()
              ctx.moveTo(gx, gy)
              ctx.lineTo(gx + ldx, gy + ldy)
              ctx.stroke()
              ctx.restore()

              ctx.beginPath()
              ctx.moveTo(gx, gy - sz)
              ctx.lineTo(gx + sz, gy)
              ctx.lineTo(gx, gy + sz)
              ctx.lineTo(gx - sz, gy)
              ctx.closePath()
              ctx.fillStyle = genFill
              ctx.fill()
              ctx.strokeStyle = p.color
              ctx.lineWidth = 1.6
              ctx.stroke()
              ctx.fillStyle = genInk
              ctx.font = '800 8.5px ui-monospace, SFMono-Regular, Menlo, monospace'
              ctx.textAlign = 'center'
              ctx.textBaseline = 'middle'
              ctx.fillText('G', gx, gy + 0.5)
              const lx = gx + ox
              const ly = gy + oy
              ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace'
              ctx.fillStyle = pillBg
              ctx.strokeStyle = genFill
              ctx.lineWidth = 1.2
              ctx.beginPath()
              ctx.roundRect(lx, ly, pw, ph, 3)
              ctx.fill()
              ctx.stroke()
              ctx.fillStyle = pillText
              ctx.textAlign = 'left'
              ctx.fillText(lbl, lx + 6, ly + 8.5)
              ctx.restore()
            }
          }

          // Longest Sink crosshair + route-safe badge
          const ex = sxOf(p.endPoint.xUm)
          const ey = syOf(p.endPoint.yUm)
          ctx.save()
          const metricTxt = p.arrivalPs !== null ? `${p.arrivalPs.toFixed(0)}ps` : `${Math.round(p.totalManhattanUm)}µm`
          const eLbl = `${p.clockName} · ${metricTxt}`
          ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace'
          const ew = Math.min(190, ctx.measureText(eLbl).width + 12)
          const eh = 17
          const [eox, eoy] = allocateRouteSafePillOffset({
            anchorSx: ex,
            anchorSy: ey,
            pillW: ew,
            pillH: eh,
            placedLabels: capPlacedLabels,
            routeSegments: capRouteSegments,
            markerBoxes: capMarkerBoxes,
            viewportBox: capViewportBox,
          })
          const [eldx, eldy] = computePillLeaderEndpoint(eox, eoy, ew, eh)
          if (Math.hypot(eldx, eldy) > 7) {
            ctx.save()
            ctx.strokeStyle = p.color
            ctx.lineWidth = 1.2
            ctx.setLineDash([2.5, 2])
            ctx.beginPath()
            ctx.moveTo(ex, ey)
            ctx.lineTo(ex + eldx, ey + eldy)
            ctx.stroke()
            ctx.restore()
          }
          ctx.fillStyle = haloColor
          ctx.strokeStyle = p.color
          ctx.lineWidth = 2
          ctx.fillRect(ex - 7, ey - 5.5, 14, 11)
          ctx.strokeRect(ex - 7, ey - 5.5, 14, 11)
          const elx = ex + eox
          const ely = ey + eoy
          ctx.fillStyle = p.color
          ctx.beginPath()
          ctx.roundRect(elx, ely, ew, eh, 3)
          ctx.fill()
          ctx.fillStyle = '#ffffff'
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.fillText(eLbl, elx + 6, ely + 8.8)
          ctx.restore()
        }

        ctx.restore()
      }

      // Draw crisp direct-on-core Instance / Group labels on top of captured cell view
      if (cellLabelLayout.items.length > 0) {
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, outW, stageOutH)
        ctx.clip()
        ctx.scale(scale, scale)
        if (isCropped) ctx.translate(-cropX, -cropY)
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.textBaseline = 'middle'
        for (const it of cellLabelLayout.items) {
          const grpOrder = groupFlowOverlay.segments.length > 0 || it.isNumOnly ? groupOrderByKey.get(it.key) : undefined
          ctx.save()
          ctx.globalAlpha = it.dimmed ? 0.25 : 1
          if (it.hasManualOffset && Math.hypot(it.px + it.pillW * 0.5 - it.rawAx, it.py + it.pillH * 0.5 - it.rawAy) > 12) {
            ctx.save()
            ctx.strokeStyle = it.layer.color
            ctx.globalAlpha *= 0.45
            ctx.lineWidth = 1.2
            ctx.setLineDash([3, 3])
            ctx.beginPath()
            ctx.moveTo(it.rawAx, it.rawAy)
            ctx.lineTo(it.px + it.pillW * 0.5, it.py + it.pillH * 0.5)
            ctx.stroke()
            ctx.setLineDash([])
            ctx.beginPath()
            ctx.arc(it.rawAx, it.rawAy, 3, 0, Math.PI * 2)
            ctx.fillStyle = it.layer.color
            ctx.fill()
            ctx.restore()
          }
          if (it.isNumOnly && grpOrder) {
            const cx = it.px + it.pillW / 2
            const cy = it.py + it.pillH / 2
            const rad = Math.max(7.5, it.pillH / 2 - 0.5)
            if (it.isStepTrail) ctx.globalAlpha = 0.58
            ctx.beginPath()
            ctx.arc(cx, cy, rad, 0, Math.PI * 2)
            ctx.fillStyle = it.layer.color
            ctx.fill()
            ctx.lineWidth = it.focused ? 2.4 : (it.isStepTrail ? 1.4 : 1.8)
            ctx.strokeStyle = '#ffffff'
            ctx.stroke()
            ctx.fillStyle = '#ffffff'
            ctx.font = it.isStepTrail
              ? '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace'
              : '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
            ctx.textAlign = 'center'
            ctx.fillText(String(grpOrder), cx, cy + 0.5)
            ctx.textAlign = 'left'
            ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
            ctx.restore()
            continue
          }
          const pillH = it.pillH
          const textW = ctx.measureText(it.label).width
          const leftPad = grpOrder ? 23 : 16
          const pillW = Math.min(it.focused ? 260 : 176, Math.max(46, textW + leftPad + 10))
          if (it.compact) {
            ctx.beginPath()
            ctx.arc(it.rawAx, it.rawAy, 3.5, 0, Math.PI * 2)
            ctx.fillStyle = it.layer.color
            ctx.fill()
            ctx.lineWidth = 1.5
            ctx.strokeStyle = '#ffffff'
            ctx.stroke()
          }
          ctx.fillStyle = 'rgba(255,255,255,0.94)'
          ctx.strokeStyle = it.focused ? it.layer.color : '#cbd5e1'
          ctx.lineWidth = it.focused ? 1.5 : 1
          ctx.beginPath()
          if (typeof ctx.roundRect === 'function') ctx.roundRect(it.px, it.py, pillW, pillH, 4)
          else ctx.rect(it.px, it.py, pillW, pillH)
          ctx.fill()
          ctx.stroke()
          ctx.fillStyle = it.layer.color
          ctx.fillRect(it.px, it.py, 3, pillH)
          if (grpOrder) {
            ctx.beginPath()
            ctx.arc(it.px + 12, it.py + pillH / 2, 6.5, 0, Math.PI * 2)
            ctx.fill()
            ctx.fillStyle = '#ffffff'
            ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace'
            ctx.textAlign = 'center'
            ctx.fillText(String(grpOrder), it.px + 12, it.py + pillH / 2 + 0.5)
            ctx.textAlign = 'left'
            ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
          } else {
            ctx.beginPath()
            ctx.arc(it.px + 9, it.py + pillH / 2, 3, 0, Math.PI * 2)
            ctx.fill()
          }
          ctx.fillStyle = '#0f172a'
          ctx.fillText(it.label, it.px + leftPad, it.py + pillH / 2 + 0.5, pillW - leftPad - 6)
          ctx.restore()
        }
        ctx.restore()
      }

      // Draw ordered colored group Data Path curved arrows cleanly between pill boundaries
      if (groupFlowOverlay.segments.length > 0) {
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, outW, stageOutH)
        ctx.clip()
        ctx.scale(scale, scale)
        if (isCropped) ctx.translate(-cropX, -cropY)
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        for (const seg of groupFlowOverlay.segments) {
          const isThick = seg.style === 'thick'
          const isDashed = seg.style === 'dashed'
          if (seg.isTrail) {
            ctx.save()
            ctx.globalAlpha = 0.28
            ctx.strokeStyle = isDarkTheme ? '#94a3b8' : '#475569'
            ctx.lineWidth = 1.6
            if (isDashed) ctx.setLineDash([5, 4])
            ctx.beginPath()
            ctx.moveTo(seg.x1, seg.y1)
            ctx.quadraticCurveTo(seg.qx, seg.qy, seg.x2, seg.y2)
            ctx.stroke()
            ctx.setLineDash([])
            ctx.translate(seg.mx, seg.my)
            ctx.rotate((seg.angleDeg * Math.PI) / 180)
            ctx.fillStyle = isDarkTheme ? '#94a3b8' : '#475569'
            ctx.beginPath()
            ctx.moveTo(-6, -4)
            ctx.lineTo(4, 0)
            ctx.lineTo(-6, 4)
            ctx.lineTo(-3.6, 0)
            ctx.closePath()
            ctx.fill()
            ctx.restore()
            continue
          }
          const lineStroke = seg.isDetour ? '#d97706' : (isDashed ? '#475569' : '#0f172a')
          const lineW = seg.denseBg ? 1.7 : (isThick ? 3.5 : (isDashed ? 1.8 : 2.4))
          const haloW = isThick ? 6.8 : (isDashed ? 4.4 : 5.5)

          ctx.save()
          ctx.globalAlpha = seg.dimmed ? 0.18 : seg.denseBg ? 0.45 : 1
          if (!seg.denseBg) {
            ctx.strokeStyle = 'rgba(255,255,255,0.92)'
            ctx.lineWidth = haloW
            if (isDashed) ctx.setLineDash([6, 4])
            ctx.beginPath()
            ctx.moveTo(seg.x1, seg.y1)
            ctx.quadraticCurveTo(seg.qx, seg.qy, seg.x2, seg.y2)
            ctx.stroke()
          }

          ctx.strokeStyle = lineStroke
          ctx.lineWidth = lineW
          if (isDashed) ctx.setLineDash([6, 4])
          ctx.beginPath()
          ctx.moveTo(seg.x1, seg.y1)
          ctx.quadraticCurveTo(seg.qx, seg.qy, seg.x2, seg.y2)
          ctx.stroke()
          ctx.setLineDash([])

          ctx.save()
          ctx.translate(seg.mx, seg.my)
          ctx.rotate((seg.angleDeg * Math.PI) / 180)
          ctx.strokeStyle = 'rgba(255,255,255,0.95)'
          ctx.lineWidth = 2.2
          ctx.fillStyle = lineStroke
          if (seg.bidirectional) {
            for (const dir of [1, -1]) {
              ctx.beginPath()
              ctx.moveTo(dir * 1, -4.8)
              ctx.lineTo(dir * 9.5, 0)
              ctx.lineTo(dir * 1, 4.8)
              ctx.lineTo(dir * 3.2, 0)
              ctx.closePath()
              ctx.stroke()
              ctx.fill()
            }
          } else {
            ctx.beginPath()
            if (isThick) {
              ctx.moveTo(-9, -6.2)
              ctx.lineTo(6.5, 0)
              ctx.lineTo(-9, 6.2)
              ctx.lineTo(-5.5, 0)
            } else {
              ctx.moveTo(-8, -5.5)
              ctx.lineTo(5, 0)
              ctx.lineTo(-8, 5.5)
              ctx.lineTo(-5, 0)
            }
            ctx.closePath()
            ctx.stroke()
            ctx.fill()
          }
          ctx.restore()

          if (seg.showLabel && seg.label) {
            ctx.save()
            ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace'
            const tw = ctx.measureText(seg.label).width
            const bw = Math.min(140, Math.max(30, tw + 12))
            const isSteep = Math.abs(seg.uy) > 0.72
            const lx = isSteep ? seg.mx + 11 : seg.mx - bw * 0.5
            const ly = isSteep ? seg.my - 8 : seg.my - 23
            ctx.fillStyle = 'rgba(255,255,255,0.94)'
            ctx.strokeStyle = seg.isDetour ? '#d97706' : '#cbd5e1'
            ctx.lineWidth = 1
            ctx.beginPath()
            if (typeof ctx.roundRect === 'function') ctx.roundRect(lx, ly, bw, 16, 8)
            else ctx.rect(lx, ly, bw, 16)
            ctx.fill()
            ctx.stroke()
            ctx.fillStyle = seg.isDetour ? '#b45309' : '#0f172a'
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillText(seg.label, lx + bw * 0.5, ly + 8.5, bw - 8)
            ctx.restore()
          }
          ctx.restore()
        }
        for (const nd of groupFlowOverlay.nodes) {
          if (nd.hasPill) continue
          ctx.save()
          ctx.globalAlpha = nd.dimmed ? 0.25 : 1
          ctx.beginPath()
          ctx.arc(nd.sx, nd.sy, 4.2, 0, Math.PI * 2)
          ctx.fillStyle = nd.color
          ctx.fill()
          ctx.lineWidth = 1.8
          ctx.strokeStyle = '#ffffff'
          ctx.stroke()
          ctx.restore()
        }
        // Subtle step caption badge at top-left when capturing a specific Data-path step
        if (groupFlowOverlay.stepMode !== 'all' && groupFlowOverlay.activeStepIndex > 0 && groupFlowOverlay.stepCount > 0) {
          const capText = `Step ${groupFlowOverlay.activeStepIndex}/${groupFlowOverlay.stepCount}${groupFlowOverlay.currentStepTitle ? ` · ${groupFlowOverlay.currentStepTitle}` : ''}`
          ctx.save()
          ctx.setTransform(scale, 0, 0, scale, 0, 0)
          ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif'
          const tw = Math.min(cropW - 44, ctx.measureText(capText).width)
          const bw = tw + 20
          const bx = 12
          const by = 12
          ctx.fillStyle = isDarkTheme ? 'rgba(15,23,42,0.88)' : 'rgba(255,255,255,0.92)'
          ctx.strokeStyle = isDarkTheme ? '#334155' : '#cbd5e1'
          ctx.lineWidth = 1
          ctx.beginPath()
          if (typeof ctx.roundRect === 'function') ctx.roundRect(bx, by, bw, 24, 6)
          else ctx.rect(bx, by, bw, 24)
          ctx.fill()
          ctx.stroke()
          ctx.fillStyle = isDarkTheme ? '#f8fafc' : '#0f172a'
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.fillText(capText, bx + 10, by + 12.5, bw - 16)
          ctx.restore()
        }
        ctx.restore()
      }

      // Draw clean color legend strip at bottom when Instance coloring or CTS overlay is active
      if (footerH > 0) {
        ctx.save()
        const footerBg = cs.getPropertyValue('--surface').trim() || (isDarkTheme ? '#172437' : '#ffffff')
        const footerLine = cs.getPropertyValue('--line').trim() || (isDarkTheme ? '#334861' : '#e2e8f0')
        const footerInk = cs.getPropertyValue('--ink').trim() || (isDarkTheme ? '#e7effb' : '#0f172a')
        const footerText = cs.getPropertyValue('--text-secondary').trim() || (isDarkTheme ? '#bdcce2' : '#334155')
        const footerMuted = cs.getPropertyValue('--text-muted').trim() || (isDarkTheme ? '#a3b6d0' : '#64748b')
        ctx.fillStyle = footerBg
        ctx.fillRect(0, stageOutH, outW, footerH)
        ctx.fillStyle = footerLine
        ctx.fillRect(0, stageOutH, outW, 1)
        ctx.scale(scale, scale)
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.textBaseline = 'middle'
        let cx = 12
        let cy = cropH + 16
        if (flowchart && chartH) {
          ctx.translate((cropW - flowchart.layout.width * chartFit) / 2, cropH)
          ctx.scale(chartFit, chartFit)
          drawFlowchart(ctx, flowchart, isDarkTheme)
        } else if (moduleLayers.length > 0) {
          const footerEntries: { label: string; color: string }[] = []
          const seenKeys = new Set<string>()
          for (const l of moduleLayers) {
            const fk = moduleLayerFocusKey(l)
            if (seenKeys.has(fk)) continue
            seenKeys.add(fk)
            const ord = groupFlowOverlay.segments.length > 0 ? groupFlowOverlay.orderByKey.get(fk) : undefined
            const rawLabel = l.groupId && l.groupName ? `${ord ? `${ord}. ` : ''}${l.groupName}` : l.path
            const label = rawLabel.length > 26 ? `…${rawLabel.slice(-24)}` : rawLabel
            footerEntries.push({ label, color: l.color })
          }
          const maxPerRow = Math.min(footerEntries.length, 12)
          for (let i = 0; i < maxPerRow; i++) {
            const { label, color } = footerEntries[i]
            const itemW = ctx.measureText(label).width + 24
            if (cx + itemW > cropW - 12) {
              cx = 12
              cy += 22
              if (cy > cropH + footerH / scale - 6) break
            }
            ctx.fillStyle = color
            ctx.fillRect(cx, cy - 4, 8, 8)
            ctx.fillStyle = footerText
            ctx.fillText(label, cx + 12, cy)
            cx += itemW + 8
          }
        } else if (hasBistFooter) {
          const maxPerRow = Math.min(bistVisualGroups.length, 12)
          for (let i = 0; i < maxPerRow; i++) {
            const bg = bistVisualGroups[i]
            const rawLabel = bg.bist.bist_group
            const label = rawLabel.length > 26 ? `${rawLabel.slice(0, 24)}…` : rawLabel
            const itemW = ctx.measureText(label).width + 24
            if (cx + itemW > cropW - 12) {
              cx = 12
              cy += 22
              if (cy > cropH + footerH / scale - 6) break
            }
            ctx.fillStyle = bg.color
            ctx.fillRect(cx, cy - 4, 8, 8)
            ctx.fillStyle = footerText
            ctx.fillText(label, cx + 12, cy)
            cx += itemW + 8
          }
        } else if (ctsPackStore && ctsView?.enabled) {
          const dScale = ctsPackStore.resolveDepthScale(ctsView)
          const sinkDepthRange = { min: dScale.scaleMin, max: dScale.scaleMax }
          const timing = ctsPackStore.resolveTimingScale(ctsView)
          const modeLabel = ctsView.colorBy === 'depth' ? `CTS Depth (L${dScale.scaleMin}~L${dScale.scaleMax}):`
            : ctsView.colorBy === 'subtree' ? 'CTS Branch (Subtree):'
            : ctsView.colorBy === 'icg' ? 'CTS ICG Domain:'
            : ctsView.colorBy === 'latency' ? `CTS Latency (${Math.round(timing.minLat)}~${Math.round(timing.maxLat)}ps):`
            : ctsView.colorBy === 'skew' ? `CTS Skew (±${Math.round(timing.maxAbsSkew)}ps):`
            : ctsView.colorBy === 'bound' ? 'CTS Bound:'
            : ctsView.colorBy === 'clock' ? 'CTS Clock:'
            : `CTS Slew (${Math.round(timing.minSlew)}~${Math.round(timing.maxSlew)}ps):`
          ctx.fillStyle = footerInk
          ctx.fillText(modeLabel, cx, cy)
          cx += ctx.measureText(modeLabel).width + 10
          if (ctsView.colorBy === 'depth') {
            for (const d of dScale.chipDepths.slice(0, 10)) {
              ctx.fillStyle = depthColorHex(d, isDarkTheme, sinkDepthRange)
              ctx.fillRect(cx, cy - 4, 9, 9)
              ctx.fillStyle = footerText
              const t = `L${d}`
              ctx.fillText(t, cx + 12, cy)
              cx += ctx.measureText(t).width + 20
            }
          } else if (ctsView.colorBy === 'subtree' || ctsView.colorBy === 'icg') {
            const grp = ctsView.colorBy === 'subtree'
              ? ctsPackStore.resolveSubtreeColoring(ctsView)
              : ctsPackStore.resolveIcgColoring(ctsView)
            for (const g of grp.groups.slice(0, 6)) {
              ctx.fillStyle = branchColorHex(g.groupIdx, isDarkTheme)
              ctx.fillRect(cx, cy - 4, 9, 9)
              ctx.fillStyle = footerText
              ctx.fillText(g.label, cx + 12, cy)
              cx += ctx.measureText(g.label).width + 20
            }
          } else if (ctsView.colorBy === 'bound') {
            ctx.fillStyle = isDarkTheme ? '#60a5fa' : '#2563eb'; ctx.fillRect(cx, cy - 4, 9, 9); ctx.fillStyle = footerText; ctx.fillText('Bound 정상', cx + 12, cy); cx += 88
            ctx.fillStyle = isDarkTheme ? '#f87171' : '#dc2626'; ctx.fillRect(cx, cy - 4, 9, 9); ctx.fillStyle = footerText; ctx.fillText('Bound 이탈', cx + 12, cy); cx += 88
          } else if (ctsView.colorBy === 'clock') {
            for (const ck of ctsPackStore.index.clocks.slice(0, 6)) {
              ctx.fillStyle = clockColorHex(ck.id, isDarkTheme); ctx.fillRect(cx, cy - 4, 9, 9); ctx.fillStyle = footerText; ctx.fillText(ck.name, cx + 12, cy)
              cx += ctx.measureText(ck.name).width + 22
            }
          } else {
            const grad = ctx.createLinearGradient(cx, 0, cx + 130, 0)
            grad.addColorStop(0, isDarkTheme ? '#60a5fa' : '#1d4ed8')
            grad.addColorStop(0.5, isDarkTheme ? '#4ade80' : '#16a34a')
            grad.addColorStop(1, isDarkTheme ? '#f87171' : '#dc2626')
            ctx.fillStyle = grad
            ctx.fillRect(cx, cy - 4, 130, 8)
            cx += 140
          }
          if (ctsView.showTrunkRoutes || ctsView.showLeafRoutes) {
            ctx.fillStyle = footerMuted
            ctx.fillText(`| Route: ${ctsView.routeColorBy === 'metal' ? ctsPackStore.index.metal_layers.join('/') : ctsView.routeColorBy}`, cx + 4, cy)
          }
        } else if (routingHeatmapResult) {
          const lay = routingHeatmapResult.layer
          const labelText = `Routing Density [${lay.name}] (${routingHeatmapResult.cols}×${routingHeatmapResult.rows} · ${routingHeatmapResult.binUmW.toFixed(1)}×${routingHeatmapResult.binUmH.toFixed(1)}µm):`
          ctx.fillStyle = footerInk
          ctx.fillText(labelText, cx, cy)
          cx += ctx.measureText(labelText).width + 10
          const grad = ctx.createLinearGradient(cx, 0, cx + 140, 0)
          grad.addColorStop(0, '#1d4ed8')
          grad.addColorStop(0.25, '#06b6d4')
          grad.addColorStop(0.5, '#10b981')
          grad.addColorStop(0.72, '#facc15')
          grad.addColorStop(0.88, '#f97316')
          grad.addColorStop(0.96, '#dc2626')
          grad.addColorStop(1, '#c026d3')
          ctx.fillStyle = grad
          ctx.fillRect(cx, cy - 4, 140, 8)
          cx += 148
          ctx.fillStyle = footerMuted
          ctx.fillText(`최대 ${lay.peak_pct}% · 평균 ${lay.mean_pct}% · P95 ${lay.p95_pct}%`, cx + 4, cy)
        } else if (densityMapResult) {
          const meta = DENSITY_MAP_META[densityMapResult.mode]
          const drv = densityMapResult.driveBreakdown
          const drvMeta = drv ? DRIVE_FOCUS_META[drv.focusBucket] : null
          const srcTag = densityMapResult.source === 'csv_hierarchy' ? ' · CSV 계층' : ''
          const vt = densityMapResult.vtBreakdown
          const basisTag = vt
            ? (vt.splitLlp ? (vt.focusClass !== 'all' ? ` · ${VT_DETAIL_CLASS_MAP[vt.focusClass].label} · Std-cell` : ' · LLP 구분 · Std-cell') : ' · Std-cell 기준')
            : drv
              ? ' · Std-cell 기준'
              : ''
          const titleShort = drvMeta ? drvMeta.shortLabel : meta.shortLabel
          const labelText = `${titleShort} (${Math.round(densityMapResult.binUmW)}×${Math.round(densityMapResult.binUmH)}µm${basisTag}${srcTag}):`
          ctx.fillStyle = footerInk
          ctx.fillText(labelText, cx, cy)
          cx += ctx.measureText(labelText).width + 10
          const grad = ctx.createLinearGradient(cx, 0, cx + 140, 0)
          const gradStops = vtLegendSpec ? vtLegendSpec.stops : (drvMeta ? drvMeta.stops : meta.stops)
          for (const [stop, r, gCol, b] of gradStops) {
            grad.addColorStop(stop, `rgb(${r},${gCol},${b})`)
          }
          ctx.fillStyle = grad
          ctx.fillRect(cx, cy - 4, 140, 8)
          cx += 148
          ctx.fillStyle = footerMuted
          const summaryText = vt
            ? (vt.splitLlp && vt.focusClass !== 'all' && !isVtLvtFocus(vt.focusClass)
                ? `${VT_DETAIL_CLASS_MAP[vt.focusClass].label} 최대 ${vt.focusPeakPct}% · 평균 ${vt.focusMeanPct}%`
                : vt.splitLlp
                  ? `목표 ${formatVtPct(vt.targetLvtPct)}% · 초과 ${vt.overBins} · 근접 ${vt.nearBins} · L ${vt.meanLvtRegPct}+${vt.meanLvtLlpPct}% · R ${vt.meanRvtRegPct}+${vt.meanRvtLlpPct}% · H ${vt.meanHvtRegPct}+${vt.meanHvtLlpPct}%`
                  : `목표 ${formatVtPct(vt.targetLvtPct)}% · 초과 ${vt.overBins} · 근접 ${vt.nearBins} · LVT 최대 ${densityMapResult.peakPct}% · 평균 L${vt.meanLvtPct}%/R${vt.meanRvtPct}%/H${vt.meanHvtPct}%`)
            : drv && drvMeta
              ? (drv.focusBucket === 'all'
                  ? `D4+ 밀도 최대 ${drv.peakD4AreaDensityPct}% · D4+ ${drv.meanD4PlusPct}%${drv.meanD8PlusPct !== null ? ` (D8+ ${drv.meanD8PlusPct}%)` : ''} · 평균 ${drv.meanDriveX.toFixed(1)}x${drv.hasClockSplit && drv.meanLogicD4PlusPct !== null ? ` · Logic ${drv.meanLogicD4PlusPct}%` : ''}${drv.totalPowerMw !== null ? ` · Power ${drv.totalPowerMw}mW` : ''}`
                  : drv.focusBucket === 'mean'
                  ? `평균 ${drv.meanDriveX.toFixed(1)}x · 최대 ${drv.peakDriveX.toFixed(1)}x · D4+ ${drv.meanD4PlusPct}%${drv.meanD8PlusPct !== null ? ` · D8+ ${drv.meanD8PlusPct}%` : ''}`
                  : drv.focusBucket === 'lvt_x_drive'
                    ? `이중병목 ${drv.crossCounts.bottleneck} · 버퍼/클럭 ${drv.crossCounts.bufferClock} · LVT≥${drv.lvtCrossCutPct ?? 25}% × D4+≥${drv.driveCrossCutPct}%`
                    : drv.focusBucket === 'delta'
                      ? `최대 증가 +${drv.maxIncDeltaD4Pct ?? 0}%p · 최대 감소 ${drv.maxDecDeltaD4Pct ?? 0}%p · 평균 Δ ${(drv.meanDeltaD4Pct ?? 0) >= 0 ? '+' : ''}${drv.meanDeltaD4Pct ?? 0}%p`
                      : `${drvMeta.peakLabel} ${densityMapResult.peakPct}% · 평균 ${drv.meanDriveX.toFixed(1)}x · D4+ ${drv.meanD4PlusPct}%${drv.meanD8PlusPct !== null ? ` / D8+ ${drv.meanD8PlusPct}%` : ''}`)
              : `최대 ${densityMapResult.peakPct}% · 평균 ${densityMapResult.meanPct}%`
          ctx.fillText(summaryText, cx + 4, cy)
        }
        ctx.restore()
      }

      let finalW = out.width
      let finalH = out.height
      let dataUrl = out.toDataURL('image/png')
      let b64 = dataUrl.split(',', 2)[1] || ''
      let byteLength = Math.floor((b64.length * 3) / 4)
      if (byteLength > 4 * 1024 * 1024) {
        const shrink = document.createElement('canvas')
        shrink.width = Math.max(1, Math.round(out.width * 0.72))
        shrink.height = Math.max(1, Math.round(out.height * 0.72))
        const sctx = shrink.getContext('2d')
        if (sctx) {
          sctx.drawImage(out, 0, 0, shrink.width, shrink.height)
          dataUrl = shrink.toDataURL('image/png')
          b64 = dataUrl.split(',', 2)[1] || ''
          byteLength = Math.floor((b64.length * 3) / 4)
          finalW = shrink.width
          finalH = shrink.height
        }
      }
      const modeDesc = moduleLayers.length > 0
        ? `셀 뷰 · Instance ${moduleLayers.length}개 색칠 (${Math.round(view.zoom * 100)}%)`
        : densityMapResult
          ? `${densityMapResult.driveBreakdown ? DRIVE_FOCUS_META[densityMapResult.driveBreakdown.focusBucket].shortLabel : DENSITY_MAP_META[densityMapResult.mode].shortLabel} (${Math.round(view.zoom * 100)}%)`
          : `${colorBy === 'bist' ? 'BIST' : '기본 배치'} (${Math.round(view.zoom * 100)}%)`
      return {
        id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        filename: opts?.filename || `fp_${isCropped ? 'region' : 'live_view'}_${Date.now().toString(36)}.png`,
        caption: opts?.caption || `${scene.design_name} ${scene.fp_ver} — ${modeDesc}`,
        mime_type: 'image/png',
        content_base64: b64,
        data_url: dataUrl,
        byte_length: byteLength,
        width_px: finalW,
        height_px: finalH,
        checklist_item_id: opts?.checklistItemId ?? null,
        captured_at: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
      }
}

/** Decode a PNG data: URL to a Blob synchronously without fetch() so strict CSP never blocks it. */
export function dataUrlToPngBlob(dataUrl: string): Blob {
  const b64 = dataUrl.includes(',') ? dataUrl.split(',', 2)[1] : dataUrl
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i)
  }
  return new Blob([bytes], { type: 'image/png' })
}

/**
 * Copy a captured floorplan PNG snapshot to the system clipboard.
 * Calls navigator.clipboard.write synchronously with a Promise-backed ClipboardItem
 * so browsers preserve user-gesture activation while SVG/WebGL compositing finishes.
 */
export async function copyCanvasCaptureToClipboard(
  captureTask: Promise<CapturedCanvasSnapshot | null>,
): Promise<{ snapshot: CapturedCanvasSnapshot | null; copied: boolean; errorMessage?: string }> {
  const canUseClipboard =
    typeof navigator !== 'undefined'
    && Boolean(navigator.clipboard)
    && typeof navigator.clipboard.write === 'function'
    && typeof ClipboardItem !== 'undefined'

  if (!canUseClipboard) {
    const snapshot = await captureTask
    return {
      snapshot,
      copied: false,
      errorMessage: typeof window !== 'undefined' && !window.isSecureContext
        ? 'HTTPS(보안 연결) 환경에서만 이미지 클립보드 복사가 허용됩니다.'
        : '현재 브라우저에서 이미지 클립보드 복사를 지원하지 않습니다.',
    }
  }

  const blobPromise = captureTask.then(shot => {
    if (!shot) throw new Error('캡처 이미지를 생성하지 못했습니다.')
    return dataUrlToPngBlob(shot.data_url)
  })
  // Prevent unhandled rejection if clipboard write finishes/fails differently from captureTask
  blobPromise.catch(() => {})

  let writeAttempt: Promise<void> | null = null
  try {
    const item = new ClipboardItem({ 'image/png': blobPromise })
    writeAttempt = navigator.clipboard.write([item])
  } catch {
    writeAttempt = null
  }

  const snapshot = await captureTask
  if (!snapshot) {
    if (writeAttempt) writeAttempt.catch(() => {})
    return { snapshot: null, copied: false, errorMessage: '캡처 이미지를 생성하지 못했습니다.' }
  }

  if (writeAttempt) {
    try {
      await writeAttempt
      return { snapshot, copied: true }
    } catch {
      // Fallback for browsers rejecting Promise-valued ClipboardItem
    }
  }

  try {
    const blob = dataUrlToPngBlob(snapshot.data_url)
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    return { snapshot, copied: true }
  } catch (err) {
    const msg = err instanceof Error && err.name === 'NotAllowedError'
      ? '클립보드 복사 권한이 거부되었습니다. 아래 저장 버튼으로 PNG를 내려받을 수 있습니다.'
      : '클립보드 복사에 실패했습니다. 아래 저장 버튼으로 PNG를 내려받을 수 있습니다.'
    return { snapshot, copied: false, errorMessage: msg }
  }
}

export function downloadCapturedSnapshot(snapshot: CapturedCanvasSnapshot): void {
  const blob = dataUrlToPngBlob(snapshot.data_url)
  downloadBlob(blob, snapshot.filename || `floorplan_capture_${Date.now().toString(36)}.png`)
}
