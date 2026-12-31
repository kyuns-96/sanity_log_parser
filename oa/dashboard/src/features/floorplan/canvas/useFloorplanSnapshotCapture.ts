import type { FlowchartDrawing } from './flowchartDrawing'
import { useCallback, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import type { BoundContainmentSummary, UserFloorplanBound } from '../boundCommands'
import type { CellHighlightLayer, CellPlacementRenderer } from '../cellGl'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import type { CellPackStore } from '../cellPack'
import type { CtsOverlayRenderer } from '../ctsGl'
import type { CtsPackStore, CtsViewState } from '../ctsPack'
import type { buildVtLegendSpec, DensityMapMode } from '../densityMap'
import type { ColorBy, ConnectivityPackSummary, EffectiveMacroBox, FloorplanScene, NetRoutePackSummary } from '../floorplanApi'
import type { ModuleLayer } from '../moduleContours'
import type { NetRouteOverlayRenderer } from '../netRouteGl'
import type { PinOverlayRenderer } from '../pinGl'
import type { MatchedNetPinsSummary, PinPackStore } from '../pinPack'
import type { PmkPackStore, PmkViewState } from '../pmkPack'
import type { RoutingViewportRenderResult } from '../routingPack'
import {
  captureFloorplanCanvasSnapshot,
  copyCanvasCaptureToClipboard,
  type CanvasDensityMapResult,
  type CanvasRoutingHeatmapResult,
} from './canvasCapture'
import type { CellPaintOverlayRenderer, PaintedCellItem, SelectedCellItem } from './cellPaintOverlay'
import type { CtsClockLongestPath } from './ctsLongestPath'
import type { CaptureFeedbackToast } from './FloorplanStageOverlays'
import type { CellLabelLayoutResult, GroupFlowOverlayResult } from './flowLabelLayout'
import { formatLength } from './helpers'
import type { BistVisualGroup, CanvasCaptureFn, CanvasHandle, CanvasTool, CaptureStageRect, ClipboardCaptureResult, LayerKey } from './types'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export interface UseFloorplanSnapshotCaptureParams {
  wakeGlIfHibernated: () => Promise<void>
  svgRef: RefObject<SVGSVGElement | null>
  stageRef: RefObject<HTMLDivElement | null>
  cellGlCanvasRef: RefObject<HTMLCanvasElement | null>
  cellPaintCanvasRef: RefObject<HTMLCanvasElement | null>
  pmkCanvasRef: RefObject<HTMLCanvasElement | null>
  pinGlCanvasRef: RefObject<HTMLCanvasElement | null>
  detailCanvasRef: RefObject<HTMLCanvasElement | null>
  routingCanvasRef: RefObject<HTMLCanvasElement | null>
  ctsGlCanvasRef: RefObject<HTMLCanvasElement | null>
  netRouteGlCanvasRef: RefObject<HTMLCanvasElement | null>
  cellRendererRef: MutableRefObject<CellPlacementRenderer | null>
  cellPaintRendererRef: MutableRefObject<CellPaintOverlayRenderer | null>
  pinRendererRef: MutableRefObject<PinOverlayRenderer | null>
  ctsRendererRef: MutableRefObject<CtsOverlayRenderer | null>
  netRouteRendererRef: MutableRefObject<NetRouteOverlayRenderer | null>
  paintedCells: Map<string, PaintedCellItem>
  selectedCells: Map<string, SelectedCellItem>
  highlightedCell: ResolvedCellNameEntry | null
  pmkView?: PmkViewState
  pmkPackStore: PmkPackStore | null
  pinPackStore: PinPackStore | null
  showPhysicalPins: boolean
  netRouteEnabled: boolean
  matchedNetPinsSummary: MatchedNetPinsSummary | null
  routingRenderInfo: RoutingViewportRenderResult | null
  densityMap: DensityMapMode
  netRoutePackSummary: NetRoutePackSummary | null
  flylineEnabled: boolean
  connectivityPackSummary: ConnectivityPackSummary | null
  stageSize: { w: number; h: number }
  stageSizeRef: MutableRefObject<{ w: number; h: number }>
  ctsPackStore: CtsPackStore | null
  ctsView?: CtsViewState
  ctsLongestPaths: CtsClockLongestPath[]
  densityMapResult: CanvasDensityMapResult | null
  vtLegendSpec: ReturnType<typeof buildVtLegendSpec> | null
  routingHeatmapResult: CanvasRoutingHeatmapResult | null
  colorBy: ColorBy
  bistVisualGroups: BistVisualGroup[]
  moduleLayers: ModuleLayer[]
  cellLabelLayout: CellLabelLayoutResult
  groupFlowOverlay: GroupFlowOverlayResult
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
  cellPackStore: CellPackStore | null
  layers: Record<LayerKey, boolean>
  cellHighlightLayers: CellHighlightLayer[]
  userBounds?: UserFloorplanBound[]
  boundAnalyses?: Map<string, BoundContainmentSummary>
  showUserBoundViolations: boolean
  tool: CanvasTool
  onToolChange: (tool: CanvasTool) => void
  captureContinuous: boolean
  triggerCaptureFlash: (rect: CaptureStageRect) => void
  setCaptureToast: Dispatch<SetStateAction<CaptureFeedbackToast | null>>
  scheduleCaptureToastDismiss: (durationMs: number) => void
}

export function useFloorplanSnapshotCapture({
  wakeGlIfHibernated,
  svgRef,
  stageRef,
  cellGlCanvasRef,
  cellPaintCanvasRef,
  pmkCanvasRef,
  pinGlCanvasRef,
  detailCanvasRef,
  routingCanvasRef,
  ctsGlCanvasRef,
  netRouteGlCanvasRef,
  cellRendererRef,
  cellPaintRendererRef,
  pinRendererRef,
  ctsRendererRef,
  netRouteRendererRef,
  paintedCells,
  selectedCells,
  highlightedCell,
  pmkView,
  pmkPackStore,
  pinPackStore,
  showPhysicalPins,
  netRouteEnabled,
  matchedNetPinsSummary,
  routingRenderInfo,
  densityMap,
  netRoutePackSummary,
  flylineEnabled,
  connectivityPackSummary,
  stageSize,
  stageSizeRef,
  ctsPackStore,
  ctsView,
  ctsLongestPaths,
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
  tool,
  onToolChange,
  captureContinuous,
  triggerCaptureFlash,
  setCaptureToast,
  scheduleCaptureToastDismiss,
}: UseFloorplanSnapshotCaptureParams) {
  const { t } = useTranslation()
  const captureFnRef = useRef<CanvasCaptureFn>(async () => null)
  captureFnRef.current = async opts => {
    await wakeGlIfHibernated()
    return captureFloorplanCanvasSnapshot(
      {
        svg: svgRef.current,
        stage: stageRef.current,
        cellGlCanvas: cellGlCanvasRef.current,
        cellPaintCanvas: cellPaintCanvasRef.current,
        hasCellPaintOverlay: paintedCells.size > 0 || selectedCells.size > 0 || Boolean(highlightedCell),
        pmkCanvas: pmkCanvasRef.current,
        hasPmkOverlay: Boolean(pmkView?.enabled && pmkPackStore),
        pinGlCanvas: pinGlCanvasRef.current,
        hasPinGlOverlay: Boolean(pinPackStore && (showPhysicalPins || (netRouteEnabled && Boolean(matchedNetPinsSummary?.items.length)))),
        detailCanvas: detailCanvasRef.current,
        routingCanvas: routingCanvasRef.current,
        hasRoutingCanvasOverlay: Boolean(routingRenderInfo?.active && densityMap === 'routing_density'),
        ctsGlCanvas: ctsGlCanvasRef.current,
        netRouteGlCanvas: netRouteGlCanvasRef.current,
        hasNetRouteGlOverlay: Boolean(netRouteEnabled && netRoutePackSummary),
        hasFlylineOverlay: Boolean(flylineEnabled && connectivityPackSummary),
        onBeforeGlComposite: () => {
          cellRendererRef.current?.redrawLast()
          cellPaintRendererRef.current?.redrawLast()
          pinRendererRef.current?.redrawLast()
          ctsRendererRef.current?.redrawLast()
          netRouteRendererRef.current?.redrawLast()
        },
        stageSize,
        ctsPackStore,
        ctsView,
        ctsLongestPaths,
        showLongestPathGenPoints: ctsView?.showLongestPathGenPoints !== false,
        showLongestPathSinks: ctsView?.showLongestPathSinks !== false,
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
        userBounds: userBounds ?? [],
        boundAnalyses: boundAnalyses ?? new Map(),
        showUserBoundViolations: Boolean(showUserBoundViolations),
      },
      opts,
    )
  }

  const runClipboardCapture = useCallback((opts?: {
    cropStageRect?: CaptureStageRect
    cropBboxUm?: [number, number, number, number]
    physicalSizeUm?: { w: number; h: number }
    caption?: string
    includeLegend?: boolean
    exitToolAfter?: boolean
  }): Promise<ClipboardCaptureResult> => {
    if (opts?.cropStageRect) {
      triggerCaptureFlash(opts.cropStageRect)
    } else if (stageSizeRef.current.w > 0 && stageSizeRef.current.h > 0) {
      triggerCaptureFlash({ x: 0, y: 0, w: stageSizeRef.current.w, h: stageSizeRef.current.h })
    }
    if (opts?.exitToolAfter && !captureContinuous && tool === 'capture') {
      onToolChange('inspect')
    }
    const capturePromise = captureFnRef.current({
      caption: opts?.caption,
      cropStageRect: opts?.cropStageRect,
      cropBboxUm: opts?.cropBboxUm,
      includeLegend: opts?.includeLegend,
    })
    return copyCanvasCaptureToClipboard(capturePromise).then(res => {
      const toastId = `cap-toast-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`
      if (res.copied && res.snapshot) {
        const wPx = res.snapshot.width_px ?? 0
        const hPx = res.snapshot.height_px ?? 0
        const kb = Math.max(1, Math.round(res.snapshot.byte_length / 1024))
        const physLabel = opts?.physicalSizeUm
          ? ` · ${formatLength(opts.physicalSizeUm.w)} × ${formatLength(opts.physicalSizeUm.h)}`
          : opts?.cropBboxUm
            ? ` · ${formatLength(Math.abs(opts.cropBboxUm[2] - opts.cropBboxUm[0]))} × ${formatLength(Math.abs(opts.cropBboxUm[3] - opts.cropBboxUm[1]))}`
            : ` ${i18n.t('· 현재 화면 전체')}`
        const dimLabel = wPx > 0 && hPx > 0 ? `${wPx} × ${hPx} px · ` : ''
        const detailText = `${dimLabel}${kb} KB${physLabel}`
        setCaptureToast({
          id: toastId,
          status: 'copied',
          title: i18n.t('클립보드에 복사되었습니다'),
          detail: detailText,
          snapshot: res.snapshot,
        })
        scheduleCaptureToastDismiss(3800)
        return {
          ok: true,
          copied: true,
          snapshot: res.snapshot,
          widthPx: wPx || undefined,
          heightPx: hPx || undefined,
          detail: i18n.t('클립보드 복사 완료 ({{detailText}})', { detailText }),
        }
      }
      if (res.snapshot) {
        setCaptureToast({
          id: toastId,
          status: 'fallback',
          title: i18n.t('클립보드 복사 실패 — PNG 저장 가능'),
          detail: res.errorMessage || i18n.t('브라우저 권한 제한으로 클립보드 복사에 실패했습니다.'),
          snapshot: res.snapshot,
        })
        scheduleCaptureToastDismiss(7500)
        return {
          ok: true,
          copied: false,
          snapshot: res.snapshot,
          widthPx: res.snapshot.width_px,
          heightPx: res.snapshot.height_px,
          detail: res.errorMessage || i18n.t('클립보드 복사에 실패했습니다. PNG 저장을 이용해 주세요.'),
        }
      }
      setCaptureToast({
        id: toastId,
        status: 'error',
        title: i18n.t('캡처에 실패했습니다'),
        detail: res.errorMessage || i18n.t('선택한 영역이 현재 화면에 표시되지 않거나 너무 작습니다.'),
        snapshot: null,
      })
      scheduleCaptureToastDismiss(4500)
      return {
        ok: false,
        copied: false,
        snapshot: null,
        detail: res.errorMessage || i18n.t('선택 영역 캡처에 실패했습니다.'),
      }
    })
  }, [captureContinuous, onToolChange, scheduleCaptureToastDismiss, setCaptureToast, stageSizeRef, tool, triggerCaptureFlash])

  const copyCaptureToClipboardFnRef = useRef<CanvasHandle['copyCaptureToClipboard']>(
    async () => ({ ok: false, copied: false, snapshot: null, detail: t('캔버스 준비 중') }),
  )
  copyCaptureToClipboardFnRef.current = opts => runClipboardCapture({
    cropStageRect: opts?.cropStageRect,
    cropBboxUm: opts?.cropBboxUm,
    caption: opts?.caption,
    includeLegend: opts?.includeLegend,
    exitToolAfter: false,
  })

  const handleCaptureRegionRect = useCallback((rect: CaptureStageRect, physicalSizeUm: { w: number; h: number }) => {
    void runClipboardCapture({
      cropStageRect: rect,
      physicalSizeUm,
      includeLegend: false,
      exitToolAfter: true,
    })
  }, [runClipboardCapture])

  const handleCaptureFullViewport = useCallback(() => {
    void runClipboardCapture({
      includeLegend: false,
      exitToolAfter: true,
    })
  }, [runClipboardCapture])

  return {
    captureFnRef,
    copyCaptureToClipboardFnRef,
    handleCaptureRegionRect,
    handleCaptureFullViewport,
  }
}
