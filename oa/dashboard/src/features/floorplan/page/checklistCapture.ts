import type { MutableRefObject } from 'react'
import type { CanvasHandle, CanvasLayerKey } from '../FloorplanCanvas'
import { normalizeDensityMapMode } from '../densityMap'
import type { ModuleLayer } from '../moduleContours'
import { DEFAULT_FLOW_STEP_MODE, type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from '../mermaidDataPath'
import type { CellPackStore } from '../cellPack'
import { DEFAULT_CTS_VIEW_STATE, type CtsViewState } from '../ctsPack'
import {
  normalizeOffsetMap,
  type CapturedCanvasSnapshot,
  type ChecklistTemplateItem,
  type ChecklistViewConfig,
  type ColorBy,
} from '../floorplanApi'
import type { OffscreenCaptureHostHandle } from './OffscreenCaptureHost'

export interface CaptureAllChecklistViewsParams {
  canvasHandleRef: MutableRefObject<CanvasHandle | null>
  offscreenHostRef: MutableRefObject<OffscreenCaptureHostHandle | null>
  offscreenCaptureGenRef: MutableRefObject<number>
  colorBy: ColorBy
  highlightAhbOnCanvas: boolean
  moduleLayers: ModuleLayer[]
  flowEdges?: DataFlowEdge[]
  flowView?: FlowView | null
  flowStepMode?: FlowStepMode
  flowStepUnit?: FlowStepUnit
  flowStep?: number
  selectedModule: string
  selectedInst: string
  selectedBistGroup: string
  ctsView: CtsViewState
  customViews: ChecklistViewConfig[]
  activeCustomViewId: string | null
  activeChecklistTpl: ChecklistTemplateItem[]
  resolvedChecklistViews: Record<string, ChecklistViewConfig[]>
  activeChecklistView: { itemId: string; viewId: string } | null
  cellPackStore: CellPackStore | null
  buildDefaultViewForItem: (itemId: string, itemTitle: string, viewId?: string) => ChecklistViewConfig
  includedItemIds: Set<string>
  onProgress?: (done: number, total: number, label: string) => void
  customViewsOverride?: ChecklistViewConfig[]
  isCancelled?: () => boolean
}

export async function captureAllChecklistViewsOffscreen(
  params: CaptureAllChecklistViewsParams,
): Promise<CapturedCanvasSnapshot[]> {
  const {
    canvasHandleRef,
    offscreenHostRef,
    offscreenCaptureGenRef,
    colorBy,
    highlightAhbOnCanvas,
    moduleLayers,
    flowEdges = [],
    flowView = null,
    flowStepMode = DEFAULT_FLOW_STEP_MODE,
    flowStepUnit = 'stage',
    flowStep = 1,
    selectedModule,
    selectedInst,
    selectedBistGroup,
    ctsView,
    customViews,
    activeCustomViewId,
    activeChecklistTpl,
    resolvedChecklistViews,
    activeChecklistView,
    cellPackStore,
    buildDefaultViewForItem,
    includedItemIds,
    onProgress,
    customViewsOverride,
    isCancelled,
  } = params
    const liveHandle = canvasHandleRef.current
    const host = offscreenHostRef.current
    if (!liveHandle || !host) return []

    const waitFrames = (n: number) => new Promise<void>(resolve => {
      let left = n
      const step = () => {
        left -= 1
        if (left <= 0) resolve()
        else requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })

    // Read current live viewer state (read-only; never mutates the visible canvas or page state)
    const prevCanvas = liveHandle.getViewState()
    const rawStageSize = liveHandle.getStageSize()
    const captureStageSize = {
      w: Math.max(640, Math.round(rawStageSize.w || 1000)),
      h: Math.max(400, Math.round(rawStageSize.h || 640)),
    }
    const liveRulers = liveHandle.getRulers()
    const prevPage = {
      colorBy,
      highlightAhbOnCanvas,
      moduleLayers: moduleLayers.map(l => ({ ...l })),
      selectedModule,
      selectedInst,
      selectedBistGroup,
      ctsView: { ...ctsView },
    }

    // Flush any pending (debounced) live edits into the active view before building capture jobs
    const mergeLiveIntoView = (cfg: ChecklistViewConfig): ChecklistViewConfig => ({
      ...cfg,
      colorBy: prevPage.colorBy,
      highlightAhb: prevPage.highlightAhbOnCanvas,
      moduleLayers: prevPage.moduleLayers.map(l => ({ ...l })),
      ...(flowEdges.length > 0 ? { flowEdges } : {}),
      ...(flowView ? { flowView } : {}),
      ...(flowEdges.length > 0 ? { flowStepMode, flowStepUnit, flowStep } : {}),
      selectedModule: prevPage.selectedModule,
      selectedInst: prevPage.selectedInst,
      selectedBistGroup: prevPage.selectedBistGroup,
      cts: { ...prevPage.ctsView },
      layers: { ...prevCanvas.layers },
      densityMap: prevCanvas.densityMap ?? 'off',
      zoom: prevCanvas.zoom,
      panX: prevCanvas.panX,
      panY: prevCanvas.panY,
      cellOpacity: 1.0,
      cellBlurStrength: 1.0,
      cellLabelMode: prevCanvas.cellLabelMode,
      groupPillOffsets: normalizeOffsetMap(prevCanvas.groupPillOffsets),
      groupFlowArcOffsets: normalizeOffsetMap(prevCanvas.groupFlowArcOffsets),
    })

    const jobs: { itemId: string | null; viewIdx: number; cfg: ChecklistViewConfig }[] = []
    const activeCustoms = customViewsOverride ?? customViews
    activeCustoms.forEach((cfg, idx) => {
      const effectiveCfg = activeCustomViewId === cfg.id ? mergeLiveIntoView(cfg) : cfg
      if (jobs.length < 30) jobs.push({ itemId: null, viewIdx: idx, cfg: effectiveCfg })
    })
    for (const item of activeChecklistTpl) {
      if (!item.active || !includedItemIds.has(item.id)) continue
      const views = resolvedChecklistViews[item.id] || [buildDefaultViewForItem(item.id, item.title)]
      views.forEach((cfg, idx) => {
        const effectiveCfg = activeChecklistView?.itemId === item.id && activeChecklistView.viewId === cfg.id
          ? mergeLiveIntoView(cfg)
          : cfg
        if (jobs.length < 30) jobs.push({ itemId: item.id, viewIdx: idx, cfg: effectiveCfg })
      })
    }
    if (jobs.length === 0) return []

    const captured: CapturedCanvasSnapshot[] = []
    let firstCaptureError: Error | null = null
    const sessionGen = ++offscreenCaptureGenRef.current
    const aborted = () => offscreenCaptureGenRef.current !== sessionGen || Boolean(isCancelled?.())

    try {
      for (let i = 0; i < jobs.length; i++) {
        if (aborted()) break
        const { itemId, viewIdx, cfg } = jobs[i]
        onProgress?.(i, jobs.length, cfg.caption)
        host.setJob({
          stageSize: captureStageSize,
          rulers: liveRulers,
          colorBy: cfg.colorBy === 'bist' ? 'bist' : 'kind',
          highlightAhbOnCanvas: Boolean(cfg.highlightAhb),
          moduleLayers: cfg.moduleLayers || [],
          mermaidSource: cfg.mermaidSource,
          flowEdges: cfg.flowEdges,
          flowView: cfg.flowView,
          flowStepMode: cfg.flowStepMode ?? DEFAULT_FLOW_STEP_MODE,
          flowStepUnit: cfg.flowStepUnit ?? 'stage',
          flowStep: cfg.flowStep ?? 1,
          selectedModule: cfg.selectedModule || '',
          selectedInst: cfg.selectedInst || '',
          selectedBistGroup: cfg.selectedBistGroup || '',
          ctsView: cfg.cts ? { ...DEFAULT_CTS_VIEW_STATE, ...cfg.cts } : { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
          viewState: {
            layers: cfg.layers as Record<CanvasLayerKey, boolean>,
            densityMap: cfg.densityMap !== undefined ? normalizeDensityMapMode(cfg.densityMap) : (cfg.layers?.density ? 'cell_fc' : 'off'),
            zoom: cfg.zoom ?? 1,
            panX: cfg.panX ?? 0,
            panY: cfg.panY ?? 0,
            cellOpacity: 1.0,
            cellBlurStrength: 1.0,
            cellLabelMode: cfg.cellLabelMode ?? 'auto',
            groupPillOffsets: normalizeOffsetMap(cfg.groupPillOffsets),
            groupFlowArcOffsets: normalizeOffsetMap(cfg.groupFlowArcOffsets),
          },
        })

        // Wait for the offscreen canvas to mount & commit WebGL2 / SVG layers
        let mountTries = 0
        while (!host.getCanvasHandle() && mountTries++ < 12 && !aborted()) {
          await waitFrames(1)
        }
        if (aborted()) break
        await waitFrames(2)

        // If this view triggered cold remote cell-pack chunk/coverage fetches, wait briefly for them to decode
        if (cellPackStore?.hasPendingLoads) {
          const deadline = performance.now() + 1500
          while (cellPackStore.hasPendingLoads && performance.now() < deadline && !aborted()) {
            await waitFrames(1)
          }
          if (!aborted()) await waitFrames(2)
        }
        if (aborted()) break

        const offscreenHandle = host.getCanvasHandle()
        if (!offscreenHandle) continue

        const fname = itemId
          ? `fp_chk_${itemId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)}_${String(viewIdx + 1).padStart(2, '0')}.png`
          : `fp_view_${String(viewIdx + 1).padStart(2, '0')}.png`
        try {
          const snap = await offscreenHandle.capture({
            filename: fname,
            caption: cfg.caption,
            checklistItemId: itemId,
          })
          if (aborted()) break
          if (snap && snap.content_base64) captured.push(snap)
        } catch (err) {
          if (!firstCaptureError) {
            firstCaptureError = err instanceof Error ? err : new Error(String(err))
          }
        }
        onProgress?.(i + 1, jobs.length, cfg.caption)
      }
      if (!aborted() && jobs.length > 0 && captured.length === 0 && firstCaptureError) {
        throw firstCaptureError
      }
    } finally {
      if (offscreenCaptureGenRef.current === sessionGen) {
        host.setJob(null)
      }
    }
    return captured
}
