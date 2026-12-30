import { useCallback, useEffect, useRef } from 'react'
import { type CanvasHandle, type CanvasViewState } from '../FloorplanCanvas'
import { type InspectorTab } from '../FloorplanInspector'
import { type CtsPanelTab } from '../CtsAnalyzerDock'
import { extractGroupRulesFromLayers } from '../checklistReuse'
import { type ModuleLayer } from '../moduleContours'
import { type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from '../mermaidDataPath'
import { type CellPackStore } from '../cellPack'
import { type CtsViewState } from '../ctsPack'
import { BIST_CHECKLIST_ITEM_ID, CMU_CHECKLIST_ITEM_ID, normalizeOffsetMap, type CapturedCanvasSnapshot, type ChecklistTemplateItem, type ChecklistViewConfig, type ColorBy, type FloorplanVersionDetail } from '../floorplanApi'
import { createInitialWindowTab, type ViewerTabRecord } from './pageHelpers'
import { type OffscreenCaptureHostHandle } from './OffscreenCaptureHost'
import { buildDefaultHardMacroView } from './checklistViewDefaults'
import { captureAllChecklistViewsOffscreen } from './checklistCapture'
import { useTranslation } from 'react-i18next'

export interface UseChecklistViewsControllerParams {
  flushActiveTabSnapshot: (tabs: ViewerTabRecord[], activeId: string, opts?: { skipWindowSnapshot?: boolean; }) => { tabs: ViewerTabRecord[]; checklistViews: Record<string, ChecklistViewConfig[]>; customViews: ChecklistViewConfig[]; }
  viewerTabsRef: import("react").RefObject<ViewerTabRecord[]>
  activeViewerTabIdRef: import("react").RefObject<string>
  resolvedChecklistViews: Record<string, ChecklistViewConfig[]>
  buildDefaultViewForItem: (itemId: string, itemTitle: string, viewId?: string) => ChecklistViewConfig
  setChecklistViews: import("react").Dispatch<import("react").SetStateAction<Record<string, ChecklistViewConfig[]>>>
  pendingCellPackDefaultRef: import("react").RefObject<{ itemId: string; viewId: string; itemTitle: string; } | null>
  cellPackStore: CellPackStore | null
  detail: FloorplanVersionDetail | null
  commitViewerTabs: (nextTabs: ViewerTabRecord[], nextActiveId: string) => void
  setActiveCustomViewId: import("react").Dispatch<import("react").SetStateAction<string | null>>
  setActiveChecklistView: import("react").Dispatch<import("react").SetStateAction<{ itemId: string; viewId: string; itemNumber: number; itemTitle: string; } | null>>
  setInspectorTab: import("react").Dispatch<import("react").SetStateAction<InspectorTab>>
  setInspectorWidthOverride: import("react").Dispatch<import("react").SetStateAction<"auto" | "narrow" | "wide">>
  activeChecklistItems: ChecklistTemplateItem[]
  setWizardStep: import("react").Dispatch<import("react").SetStateAction<number | "summary">>
  applyViewConfigToViewer: (cfg: ChecklistViewConfig) => void
  setCtsPanelTab: import("react").Dispatch<import("react").SetStateAction<CtsPanelTab>>
  buildCurrentViewConfig: (newId: string, caption: string, fallbackLayers?: ChecklistViewConfig["layers"]) => ChecklistViewConfig
  ctsPanelTab: CtsPanelTab
  setNotice: import("react").Dispatch<import("react").SetStateAction<string>>
  activeChecklistView: { itemId: string; viewId: string; itemNumber: number; itemTitle: string; } | null
  customViews: ChecklistViewConfig[]
  suggestCustomViewCaption: (nextIdx: number) => string
  setCustomViews: import("react").Dispatch<import("react").SetStateAction<ChecklistViewConfig[]>>
  activeCustomViewId: string | null
  activateWindowTab: (targetWin: ViewerTabRecord, opts?: { overrideInspectorTab?: InspectorTab; overrideCtsEnabled?: boolean; overrideCtsPanelTab?: CtsPanelTab; }) => void
  activateViewerTabRecord: (targetTab: ViewerTabRecord, allTabs: ViewerTabRecord[], chkViewsMap: Record<string, ChecklistViewConfig[]>, customViewsList: ChecklistViewConfig[]) => void
  checklistViews: Record<string, ChecklistViewConfig[]>
  suppressViewSyncRef: import("react").RefObject<boolean>
  moduleLayers: ModuleLayer[]
  mermaidSource: string
  flowEdges: DataFlowEdge[]
  flowView: FlowView | null
  flowStepMode: FlowStepMode
  flowStepUnit: FlowStepUnit
  flowStep: number
  withCtsNames: (view: CtsViewState) => CtsViewState
  ctsView: CtsViewState
  colorBy: ColorBy
  highlightAhbOnCanvas: boolean
  selectedModule: string
  selectedInst: string
  selectedBistGroup: string
  publishOpen: boolean
  offscreenCaptureGenRef: import("react").RefObject<number>
  offscreenHostRef: import("react").RefObject<OffscreenCaptureHostHandle | null>
  canvasHandleRef: import("react").RefObject<CanvasHandle | null>
  activeChecklistTpl: ChecklistTemplateItem[]
}

export function useChecklistViewsController({
  flushActiveTabSnapshot,
  viewerTabsRef,
  activeViewerTabIdRef,
  resolvedChecklistViews,
  buildDefaultViewForItem,
  setChecklistViews,
  pendingCellPackDefaultRef,
  cellPackStore,
  detail,
  commitViewerTabs,
  setActiveCustomViewId,
  setActiveChecklistView,
  setInspectorTab,
  setInspectorWidthOverride,
  activeChecklistItems,
  setWizardStep,
  applyViewConfigToViewer,
  setCtsPanelTab,
  buildCurrentViewConfig,
  ctsPanelTab,
  setNotice,
  activeChecklistView,
  customViews,
  suggestCustomViewCaption,
  setCustomViews,
  activeCustomViewId,
  activateWindowTab,
  activateViewerTabRecord,
  checklistViews,
  suppressViewSyncRef,
  moduleLayers,
  mermaidSource,
  flowEdges,
  flowView,
  flowStepMode,
  flowStepUnit,
  flowStep,
  withCtsNames,
  ctsView,
  colorBy,
  highlightAhbOnCanvas,
  selectedModule,
  selectedInst,
  selectedBistGroup,
  publishOpen,
  offscreenCaptureGenRef,
  offscreenHostRef,
  canvasHandleRef,
  activeChecklistTpl,
}: UseChecklistViewsControllerParams) {
  const { t } = useTranslation()
  function handleSelectChecklistView(
    itemId: string,
    viewId: string,
    itemNumber: number,
    itemTitle: string,
    opts?: { skipHardMacroSnapshot?: boolean; matchAnyItemTab?: boolean },
  ) {
    const { tabs: flushedTabs, checklistViews: flushedChk } = flushActiveTabSnapshot(
      viewerTabsRef.current,
      activeViewerTabIdRef.current,
      { skipWindowSnapshot: Boolean(opts?.skipHardMacroSnapshot) },
    )
    const hadSavedView = Boolean(flushedChk[itemId]?.length)
    const list = hadSavedView
      ? flushedChk[itemId]
      : (resolvedChecklistViews[itemId] || [buildDefaultViewForItem(itemId, itemTitle)])
    if (!hadSavedView) {
      setChecklistViews(prev => ({ ...prev, [itemId]: list }))
    }

    let existingTab = flushedTabs.find(t => t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === viewId)
    if (!existingTab && opts?.matchAnyItemTab) {
      existingTab = flushedTabs.find(t => t.kind === 'checklist' && t.checklistItemId === itemId)
    }
    const targetViewId = existingTab?.checklistViewId || viewId
    const target = list.find(v => v.id === targetViewId) || list[0]

    pendingCellPackDefaultRef.current = !hadSavedView && !cellPackStore && Boolean(detail?.cell_pack) && itemId === CMU_CHECKLIST_ITEM_ID
      ? { itemId, viewId: target.id, itemTitle }
      : null

    let nextTabs = flushedTabs
    let targetTabId: string
    if (existingTab) {
      targetTabId = existingTab.id
      if (existingTab.checklistViewId !== target.id) {
        nextTabs = flushedTabs.map(t => (t.id === existingTab!.id ? { ...t, checklistViewId: target.id } : t))
      }
    } else {
      targetTabId = `chk:${itemId}:${target.id}`
      const newTab: ViewerTabRecord = {
        id: targetTabId,
        kind: 'checklist',
        title: target.caption || itemTitle,
        checklistItemId: itemId,
        checklistViewId: target.id,
        inspectorTab: 'review',
        ctsPanelTab: 'overview',
      }
      let insertIdx = -1
      for (let i = flushedTabs.length - 1; i >= 0; i--) {
        if (flushedTabs[i].kind === 'checklist' && flushedTabs[i].checklistItemId === itemId) {
          insertIdx = i + 1
          break
        }
      }
      nextTabs = insertIdx >= 0
        ? [...flushedTabs.slice(0, insertIdx), newTab, ...flushedTabs.slice(insertIdx)]
        : [...flushedTabs, newTab]
    }

    commitViewerTabs(nextTabs, targetTabId)
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId: target.id, itemNumber, itemTitle })
    setInspectorTab('review')
    setInspectorWidthOverride('auto')
    const itemIdx = activeChecklistItems.findIndex(i => i.id === itemId)
    if (itemIdx >= 0) setWizardStep(itemIdx)
    applyViewConfigToViewer(target)
    const tabObj = nextTabs.find(t => t.id === targetTabId)
    setCtsPanelTab(tabObj?.ctsPanelTab || 'overview')
  }

  function handleAddChecklistView(
    itemId: string,
    itemNumber: number,
    itemTitle: string,
    explicitCaption?: string,
  ): ChecklistViewConfig | null {
    if (itemId === BIST_CHECKLIST_ITEM_ID) return null
    const { tabs: flushedTabs, checklistViews: flushedChk } = flushActiveTabSnapshot(
      viewerTabsRef.current,
      activeViewerTabIdRef.current,
    )
    const existing = flushedChk[itemId]?.length
      ? flushedChk[itemId]
      : (resolvedChecklistViews[itemId] || [buildDefaultViewForItem(itemId, itemTitle)])
    const baseCaption = existing[0]?.caption?.replace(/\s*#\d+$/, '') || itemTitle
    const newId = `v-${Date.now().toString(36)}`
    const caption = (explicitCaption || '').trim() || `${baseCaption} #${existing.length + 1}`
    const newView = buildCurrentViewConfig(newId, caption, existing[existing.length - 1]?.layers)
    const nextList = [...existing, newView]
    setChecklistViews(prev => ({ ...prev, [itemId]: nextList }))

    const newTabId = `chk:${itemId}:${newId}`
    const newTab: ViewerTabRecord = {
      id: newTabId,
      kind: 'checklist',
      title: newView.caption,
      checklistItemId: itemId,
      checklistViewId: newId,
      inspectorTab: 'review',
      ctsPanelTab,
    }
    let insertIdx = -1
    for (let i = flushedTabs.length - 1; i >= 0; i--) {
      if (flushedTabs[i].kind === 'checklist' && flushedTabs[i].checklistItemId === itemId) {
        insertIdx = i + 1
        break
      }
    }
    const nextTabs = insertIdx >= 0
      ? [...flushedTabs.slice(0, insertIdx), newTab, ...flushedTabs.slice(insertIdx)]
      : [...flushedTabs, newTab]

    commitViewerTabs(nextTabs, newTabId)
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId: newId, itemNumber, itemTitle })
    setInspectorTab('review')
    const itemIdx = activeChecklistItems.findIndex(i => i.id === itemId)
    if (itemIdx >= 0) setWizardStep(itemIdx)
    setNotice(t('\'{{itemTitle}}\' 항목에 Cell 뷰어 뷰 \'{{caption}}\'을 추가했습니다. 도면을 원하는 위치로 맞추면 자동 저장됩니다.', { itemTitle, caption: newView.caption }))
    return newView
  }

  function handleRemoveChecklistView(itemId: string, viewId: string) {
    const existing = resolvedChecklistViews[itemId] || []
    if (existing.length <= 1) return
    const nextList = existing.filter(v => v.id !== viewId)
    setChecklistViews(prev => ({ ...prev, [itemId]: nextList }))

    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const removedIdx = curTabs.findIndex(t => t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === viewId)
    const wasActiveRemoved = removedIdx >= 0 && curTabs[removedIdx].id === curActiveId
    const remaining = curTabs.filter(t => !(t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === viewId))

    if (activeChecklistView?.itemId === itemId && activeChecklistView.viewId === viewId) {
      const fallback = nextList[0]
      const existingFallbackTab = remaining.find(t => t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === fallback.id)
      let nextTabs = remaining
      let nextActiveId: string
      if (existingFallbackTab) {
        nextActiveId = existingFallbackTab.id
      } else {
        nextActiveId = `chk:${itemId}:${fallback.id}`
        const fbTab: ViewerTabRecord = {
          id: nextActiveId,
          kind: 'checklist',
          title: fallback.caption || activeChecklistView.itemTitle,
          checklistItemId: itemId,
          checklistViewId: fallback.id,
          inspectorTab: 'review',
          ctsPanelTab: 'overview',
        }
        nextTabs = removedIdx >= 0
          ? [...remaining.slice(0, removedIdx), fbTab, ...remaining.slice(removedIdx)]
          : [...remaining, fbTab]
      }
      commitViewerTabs(nextTabs, nextActiveId)
      setActiveChecklistView(prev => prev ? { ...prev, viewId: fallback.id } : null)
      applyViewConfigToViewer(fallback)
    } else if (removedIdx >= 0 && !wasActiveRemoved) {
      commitViewerTabs(remaining, curActiveId)
    }
  }

  function handleUpdateChecklistViewCaption(itemId: string, viewId: string, caption: string) {
    const existing = resolvedChecklistViews[itemId] || []
    setChecklistViews(prev => ({
      ...prev,
      [itemId]: existing.map(v => v.id === viewId ? { ...v, caption } : v),
    }))
  }

  function handleResetChecklistView(itemId: string, viewId: string, itemNumber: number, itemTitle: string) {
    const existing = resolvedChecklistViews[itemId] || []
    const def = buildDefaultViewForItem(itemId, itemTitle, viewId)
    const nextList = existing.map(v => v.id === viewId ? def : v)
    setChecklistViews(prev => ({ ...prev, [itemId]: nextList }))
    const curTabs = viewerTabsRef.current
    const existingTab = curTabs.find(t => t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === viewId)
    if (existingTab) {
      commitViewerTabs(curTabs, existingTab.id)
    } else {
      const tabId = `chk:${itemId}:${viewId}`
      commitViewerTabs([...curTabs, {
        id: tabId,
        kind: 'checklist',
        title: def.caption || itemTitle,
        checklistItemId: itemId,
        checklistViewId: viewId,
        inspectorTab: 'review',
        ctsPanelTab: 'overview',
      }], tabId)
    }
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId, itemNumber, itemTitle })
    setInspectorTab('review')
    const itemIdx = activeChecklistItems.findIndex(i => i.id === itemId)
    if (itemIdx >= 0) setWizardStep(itemIdx)
    applyViewConfigToViewer(def)
  }

  function handleAddCustomView(explicitCaption?: string): ChecklistViewConfig | null {
    if (customViews.length >= 16) return null
    const { tabs: flushedTabs, customViews: flushedCustom } = flushActiveTabSnapshot(
      viewerTabsRef.current,
      activeViewerTabIdRef.current,
    )
    const newId = `cv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    const caption = (explicitCaption || '').trim() || suggestCustomViewCaption(flushedCustom.length + 1)
    const newView = buildCurrentViewConfig(newId, caption)
    setCustomViews([...flushedCustom, newView])
    const newTabId = `custom:${newId}`
    const newTab: ViewerTabRecord = {
      id: newTabId,
      kind: 'custom',
      title: caption,
      customViewId: newId,
      inspectorTab: 'review',
      ctsPanelTab,
    }
    commitViewerTabs([...flushedTabs, newTab], newTabId)
    setActiveChecklistView(null)
    setActiveCustomViewId(newId)
    setInspectorTab('review')
    setInspectorWidthOverride('auto')
    setWizardStep('summary')
    setNotice(t('Confluence Floorplan 추가 뷰 \'{{caption}}\'을 추가했습니다. 도면 변경은 자동 반영됩니다.', { caption }))
    return newView
  }

  function handleSelectCustomView(viewId: string) {
    const { tabs: flushedTabs, customViews: flushedCustom } = flushActiveTabSnapshot(
      viewerTabsRef.current,
      activeViewerTabIdRef.current,
    )
    const target = flushedCustom.find(v => v.id === viewId)
    if (!target) return
    const existingTab = flushedTabs.find(t => t.kind === 'custom' && t.customViewId === viewId)
    let nextTabs = flushedTabs
    let targetTabId: string
    if (existingTab) {
      targetTabId = existingTab.id
    } else {
      targetTabId = `custom:${target.id}`
      nextTabs = [...flushedTabs, {
        id: targetTabId,
        kind: 'custom',
        title: target.caption,
        customViewId: target.id,
        inspectorTab: 'review',
        ctsPanelTab: 'overview',
      }]
    }
    commitViewerTabs(nextTabs, targetTabId)
    setActiveChecklistView(null)
    setActiveCustomViewId(target.id)
    setInspectorTab('review')
    setInspectorWidthOverride('auto')
    setWizardStep('summary')
    applyViewConfigToViewer(target)
    const tabObj = nextTabs.find(t => t.id === targetTabId)
    setCtsPanelTab(tabObj?.ctsPanelTab || 'overview')
  }

  function handleRemoveCustomView(viewId: string) {
    const nextCustoms = customViews.filter(v => v.id !== viewId)
    setCustomViews(nextCustoms)
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const removedIdx = curTabs.findIndex(t => t.kind === 'custom' && t.customViewId === viewId)
    const remaining = curTabs.filter(t => !(t.kind === 'custom' && t.customViewId === viewId))
    if (activeCustomViewId === viewId || (removedIdx >= 0 && curTabs[removedIdx].id === curActiveId)) {
      setActiveCustomViewId(null)
      if (remaining.length === 0) {
        const freshWin: ViewerTabRecord = {
          ...createInitialWindowTab('layout'),
          viewState: buildDefaultHardMacroView(),
        }
        commitViewerTabs([freshWin], freshWin.id)
        activateWindowTab(freshWin)
      } else {
        const neighbor = remaining[Math.max(0, (removedIdx >= 0 ? removedIdx : 1) - 1)]
        commitViewerTabs(remaining, neighbor.id)
        activateViewerTabRecord(neighbor, remaining, checklistViews, nextCustoms)
      }
    } else if (removedIdx >= 0) {
      commitViewerTabs(remaining, curActiveId)
    }
  }

  function handleUpdateCustomViewCaption(viewId: string, caption: string) {
    setCustomViews(prev => prev.map(v => v.id === viewId ? { ...v, caption } : v))
  }

  function handleRestoreChecklistViewsState(
    prevChecklistViews: Record<string, ChecklistViewConfig[]>,
    prevCustomViews: ChecklistViewConfig[],
  ) {
    setChecklistViews(prevChecklistViews)
    setCustomViews(prevCustomViews)
    const validCustomIds = new Set(prevCustomViews.map(v => v.id))
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const keptTabs = curTabs.filter(t => {
      if (t.kind === 'custom' && t.customViewId) return validCustomIds.has(t.customViewId)
      if (t.kind === 'checklist' && t.checklistItemId && t.checklistViewId) {
        const saved = prevChecklistViews[t.checklistItemId]
        if (!saved?.length) return t.checklistViewId === 'v1'
        return saved.some(v => v.id === t.checklistViewId)
      }
      return true
    })
    if (keptTabs.length !== curTabs.length) {
      const nextTabs = keptTabs.length ? keptTabs : [createInitialWindowTab('layout')]
      const nextActive = nextTabs.some(t => t.id === curActiveId) ? curActiveId : nextTabs[0].id
      commitViewerTabs(nextTabs, nextActive)
      const nextTabObj = nextTabs.find(t => t.id === nextActive)
      if (nextTabObj && nextActive !== curActiveId) {
        activateViewerTabRecord(nextTabObj, nextTabs, prevChecklistViews, prevCustomViews)
      }
    }
  }

  const checklistActionsRef = useRef({
    selectChecklistView: handleSelectChecklistView,
    addChecklistView: handleAddChecklistView,
    removeChecklistView: handleRemoveChecklistView,
    updateChecklistViewCaption: handleUpdateChecklistViewCaption,
    resetChecklistView: handleResetChecklistView,
    addCustomView: handleAddCustomView,
    selectCustomView: handleSelectCustomView,
    removeCustomView: handleRemoveCustomView,
    updateCustomViewCaption: handleUpdateCustomViewCaption,
    restoreChecklistViewsState: handleRestoreChecklistViewsState,
  })
  checklistActionsRef.current = {
    selectChecklistView: handleSelectChecklistView,
    addChecklistView: handleAddChecklistView,
    removeChecklistView: handleRemoveChecklistView,
    updateChecklistViewCaption: handleUpdateChecklistViewCaption,
    resetChecklistView: handleResetChecklistView,
    addCustomView: handleAddCustomView,
    selectCustomView: handleSelectCustomView,
    removeCustomView: handleRemoveCustomView,
    updateCustomViewCaption: handleUpdateCustomViewCaption,
    restoreChecklistViewsState: handleRestoreChecklistViewsState,
  }

  // Live two-way sync: page-level Cell Viewer edits automatically update active checklist view or custom view
  useEffect(() => {
    if (suppressViewSyncRef.current) return
    const nextRules = extractGroupRulesFromLayers(moduleLayers, true)
    const nextCts = withCtsNames(ctsView)
    if (activeChecklistView) {
      const { itemId, viewId, itemTitle } = activeChecklistView
      setChecklistViews(prev => {
        const baseList = prev[itemId]?.length ? prev[itemId] : [buildDefaultViewForItem(itemId, itemTitle)]
        let changed = false
        const nextList = baseList.map(v => {
          if (v.id !== viewId) return v
          changed = true
          return {
            ...v,
            colorBy,
            highlightAhb: highlightAhbOnCanvas,
            moduleLayers: moduleLayers.map(l => ({ ...l })),
            groupRules: nextRules.length ? nextRules : (v.moduleLayers.length === 0 ? v.groupRules : undefined),
            ...(mermaidSource.trim() ? { mermaidSource } : { mermaidSource: undefined }),
            ...(flowEdges.length > 0 ? { flowEdges } : { flowEdges: undefined }),
            flowView: flowView ?? undefined,
            ...(flowEdges.length > 0 ? { flowStepMode, flowStepUnit, flowStep } : { flowStepMode: undefined, flowStepUnit: undefined, flowStep: undefined }),
            selectedModule,
            selectedInst,
            selectedBistGroup,
            cts: nextCts,
          }
        })
        return changed ? { ...prev, [itemId]: nextList } : prev
      })
    } else if (activeCustomViewId) {
      setCustomViews(prev => prev.map(v => v.id === activeCustomViewId ? {
        ...v,
        colorBy,
        highlightAhb: highlightAhbOnCanvas,
        moduleLayers: moduleLayers.map(l => ({ ...l })),
        groupRules: nextRules.length ? nextRules : v.groupRules,
        ...(mermaidSource.trim() ? { mermaidSource } : { mermaidSource: undefined }),
        ...(flowEdges.length > 0 ? { flowEdges } : { flowEdges: undefined }),
        flowView: flowView ?? undefined,
        ...(flowEdges.length > 0 ? { flowStepMode, flowStepUnit, flowStep } : { flowStepMode: undefined, flowStepUnit: undefined, flowStep: undefined }),
        selectedModule,
        selectedInst,
        selectedBistGroup,
        cts: nextCts,
      } : v))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sync live viewer edits into active view only
  }, [colorBy, highlightAhbOnCanvas, moduleLayers, mermaidSource, flowEdges, flowView, flowStepMode, flowStepUnit, flowStep, selectedModule, selectedInst, selectedBistGroup, ctsView])

  const handleCanvasViewStateChange = useCallback((st: CanvasViewState) => {
    if (suppressViewSyncRef.current) return
    if (activeChecklistView) {
      const { itemId, viewId, itemTitle } = activeChecklistView
      setChecklistViews(prev => {
        const baseList = prev[itemId]?.length ? prev[itemId] : [buildDefaultViewForItem(itemId, itemTitle)]
        return {
          ...prev,
          [itemId]: baseList.map(v => v.id === viewId ? {
            ...v,
            layers: { ...st.layers },
            densityMap: st.densityMap ?? 'off',
            zoom: st.zoom,
            panX: st.panX,
            panY: st.panY,
            cellOpacity: 1.0,
            cellBlurStrength: 1.0,
            cellLabelMode: st.cellLabelMode,
            groupPillOffsets: normalizeOffsetMap(st.groupPillOffsets),
            groupFlowArcOffsets: normalizeOffsetMap(st.groupFlowArcOffsets),
          } : v),
        }
      })
    } else if (activeCustomViewId) {
      setCustomViews(prev => prev.map(v => v.id === activeCustomViewId ? {
        ...v,
        layers: { ...st.layers },
        densityMap: st.densityMap ?? 'off',
        zoom: st.zoom,
        panX: st.panX,
        panY: st.panY,
        cellOpacity: 1.0,
        cellBlurStrength: 1.0,
        cellLabelMode: st.cellLabelMode,
        groupPillOffsets: normalizeOffsetMap(st.groupPillOffsets),
        groupFlowArcOffsets: normalizeOffsetMap(st.groupFlowArcOffsets),
      } : v))
    }
  }, [activeChecklistView, activeCustomViewId, buildDefaultViewForItem])

  useEffect(() => {
    if (!publishOpen) {
      offscreenCaptureGenRef.current += 1
      offscreenHostRef.current?.setJob(null)
    }
  }, [publishOpen])

  useEffect(() => () => {
    offscreenCaptureGenRef.current += 1
    offscreenHostRef.current?.setJob(null)
  }, [detail?.scene])

  // Quietly auto-capture every custom Floorplan view + included checklist view on an isolated offscreen canvas
  const handleCaptureAllChecklistViews = useCallback(async (
    includedItemIds: Set<string>,
    onProgress?: (done: number, total: number, label: string) => void,
    customViewsOverride?: ChecklistViewConfig[],
    isCancelled?: () => boolean,
  ): Promise<CapturedCanvasSnapshot[]> => captureAllChecklistViewsOffscreen({
    canvasHandleRef,
    offscreenHostRef,
    offscreenCaptureGenRef,
    colorBy,
    highlightAhbOnCanvas,
    moduleLayers,
    flowEdges,
    flowView,
    flowStepMode,
    flowStepUnit,
    flowStep,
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
  }), [
    activeChecklistTpl,
    activeChecklistView,
    activeCustomViewId,
    buildDefaultViewForItem,
    cellPackStore,
    colorBy,
    ctsView,
    customViews,
    highlightAhbOnCanvas,
    moduleLayers,
    flowEdges,
    flowView,
    flowStepMode,
    flowStepUnit,
    flowStep,
    resolvedChecklistViews,
    selectedBistGroup,
    selectedInst,
    selectedModule,
  ])

  // Prune any open checklist tabs whose item was deactivated from the checklist template
  useEffect(() => {
    if (!activeChecklistItems.length) return
    const validIds = new Set(activeChecklistItems.map(i => i.id))
    const curTabs = viewerTabsRef.current
    if (!curTabs.some(t => t.kind === 'checklist' && t.checklistItemId && !validIds.has(t.checklistItemId))) return
    const remaining = curTabs.filter(t => t.kind !== 'checklist' || !t.checklistItemId || validIds.has(t.checklistItemId))
    const curActiveId = activeViewerTabIdRef.current
    if (remaining.some(t => t.id === curActiveId)) {
      commitViewerTabs(remaining, curActiveId)
      return
    }
    if (remaining.length === 0) {
      const freshWin: ViewerTabRecord = {
        ...createInitialWindowTab('layout'),
        viewState: buildDefaultHardMacroView(),
      }
      commitViewerTabs([freshWin], freshWin.id)
      activateWindowTab(freshWin)
    } else {
      const fallback = remaining[0]
      commitViewerTabs(remaining, fallback.id)
      activateViewerTabRecord(fallback, remaining, checklistViews, customViews)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only reconcile when active template items change
  }, [activeChecklistItems])
  return {
    checklistActionsRef,
    handleCanvasViewStateChange,
    handleAddChecklistView,
    handleAddCustomView,
    handleSelectChecklistView,
    handleRemoveChecklistView,
    handleUpdateChecklistViewCaption,
    handleResetChecklistView,
    handleSelectCustomView,
    handleRemoveCustomView,
    handleUpdateCustomViewCaption,
    handleCaptureAllChecklistViews,
  }
}
