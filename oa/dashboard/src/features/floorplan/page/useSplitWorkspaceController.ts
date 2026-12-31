import { useCallback, useEffect, useMemo, useRef } from 'react'
import { type CanvasCameraSnapshot, type CanvasHandle, type StageContextMenuTarget } from '../FloorplanCanvas'
import { type FloorplanContextMenuState } from '../FloorplanContextMenu'
import { type PaneDbSource, type PaneInitialViewConfig, type PrimaryCtsLink, type SecondaryPaneController, type SplitPaneInspectorBinding, type SplitPaneViewMode } from '../FloorplanSplitPane'
import { MAX_SPLIT_PANES, PRIMARY_PANE_ID, allocateNextPaneId, countPanes, createSinglePaneTree, listPaneIds, removeLeaf, replaceLeafId, splitLeaf, swapLeafIds, updateBranchRatio, type SplitAxis, type SplitNode } from '../splitLayout'
import { type CtsTreeGraphMode } from '../CtsAnalyzerDock'
import { type DensityMapMode } from '../densityMap'
import { resolveVersionStage, type DesignStep } from '../designSteps'
import { type RoutingPackStore } from '../routingPack'
import { type CtsPackStore, type CtsViewState } from '../ctsPack'
import { type ColorBy, type FloorplanVersionDetail, type FloorplanWorkspaceData, type MacroOverride, orientedSize } from '../floorplanApi'
import { type ResolvedCellNameEntry } from '../cellNamePack'
import { type FloorplanExternalSelectionSignal, type PrimarySchematicLink, type SchematicPhysicalOverlayState } from '../schematicTraceApi'
import { applyPaneInitialViewToCanvas, type ViewerTabRecord } from './pageHelpers'
import { runAfterUnsavedCheck } from '@/lib/unsavedWork'
import i18n from '@/lib/i18n'

interface CompareLayout {
  layout: 'row' | 'col' | 'grid'
  cameraSync: boolean
  panes: PaneDbSource[]
}

export interface UseSplitWorkspaceControllerParams {
  secondaryControllersRef: import("react").RefObject<Map<string, SecondaryPaneController>>
  setFocusedSecondaryBinding: import("react").Dispatch<import("react").SetStateAction<SplitPaneInspectorBinding | null>>
  focusedPaneIdRef: import("react").RefObject<string>
  setFocusedPaneId: import("react").Dispatch<import("react").SetStateAction<string>>
  splitRootRef: import("react").RefObject<SplitNode>
  canvasHandleRef: import("react").RefObject<CanvasHandle | null>
  detail: FloorplanVersionDetail | null
  cameraSyncRef: import("react").RefObject<boolean>
  setCameraSync: import("react").Dispatch<import("react").SetStateAction<boolean>>
  projectId: string
  selectedBlockId: string
  selectedFpId: string
  secondaryPaneConfigs: Record<string, PaneDbSource>
  setSecondaryPaneConfigs: import("react").Dispatch<import("react").SetStateAction<Record<string, PaneDbSource>>>
  setSplitRoot: import("react").Dispatch<import("react").SetStateAction<SplitNode>>
  setPrimaryPaneMode: import("react").Dispatch<import("react").SetStateAction<SplitPaneViewMode>>
  ctsPackStore: CtsPackStore | null
  setCtsView: import("react").Dispatch<import("react").SetStateAction<CtsViewState>>
  pendingPrimaryViewRef: import("react").RefObject<{ fpId: string; view: PaneInitialViewConfig; } | null>
  routingPackStore: RoutingPackStore | null
  setRoutingPackRequested: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setColorBy: import("react").Dispatch<import("react").SetStateAction<ColorBy>>
  setActiveDensityMap: import("react").Dispatch<import("react").SetStateAction<DensityMapMode>>
  handleCtsViewChange: (next: CtsViewState) => void
  ctsView: CtsViewState
  densityDeltaOn: boolean
  setDensityDeltaOn: import("react").Dispatch<import("react").SetStateAction<boolean>>
  detailLoadSeq: number
  primaryViewApplyTick: number
  compareApplyNonceRef: import("react").RefObject<number>
  promotedPrimaryFpIdRef: import("react").RefObject<string>
  openScope: (projectId: string, blockId?: string) => void
  setSelectedFpId: import("react").Dispatch<import("react").SetStateAction<string>>
  setCompareFpId: import("react").Dispatch<import("react").SetStateAction<string>>
  setSelectedUploadId: import("react").Dispatch<import("react").SetStateAction<string>>
  initialScopeVersionRef: import("react").RefObject<string>
  workspace: FloorplanWorkspaceData | null
  selectSnapshot: (nextId: string, nextStep: DesignStep | null, nativeVerId?: string | null) => void
  setPrimaryViewApplyTick: import("react").Dispatch<import("react").SetStateAction<number>>
  paneOrderById: Map<string, number>
  primaryContextText: string
  isSplit: boolean
  viewerTabsRef: import("react").RefObject<ViewerTabRecord[]>
  activeViewerTabIdRef: import("react").RefObject<string>
  setContextMenu: import("react").Dispatch<import("react").SetStateAction<FloorplanContextMenuState | null>>
  splitLayout: { leaves: import("../splitLayout").SplitLeafRect[]; dividers: import("../splitLayout").SplitDividerRect[]; }
  primaryPaneMode: SplitPaneViewMode
  ctsHoveredNodeId: number | null
  setCtsHoveredNodeId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  ctsHoveredSinkIdx: number | null
  setCtsHoveredSinkIdx: import("react").Dispatch<import("react").SetStateAction<number | null>>
  openCtsPanelSubTab: (target: "sinks" | "tree", opts?: { toggleToOverview?: boolean; }) => void
  selectedInst: string
  setSelectedInst: import("react").Dispatch<import("react").SetStateAction<string>>
  setSelectedSet: import("react").Dispatch<import("react").SetStateAction<Set<string>>>
  highlightedCell: ResolvedCellNameEntry | null
  setHighlightedCell: import("react").Dispatch<import("react").SetStateAction<ResolvedCellNameEntry | null>>
  overrides: Map<string, MacroOverride>
  schematicSyncOriginRef: import("react").RefObject<{ names: Set<string>; ts: number } | null>
  schematicExternalSelection: FloorplanExternalSelectionSignal | null
  setSchematicTraceOverlay: import("react").Dispatch<import("react").SetStateAction<SchematicPhysicalOverlayState | null>>
}

export function useSplitWorkspaceController({
  secondaryControllersRef,
  setFocusedSecondaryBinding,
  focusedPaneIdRef,
  setFocusedPaneId,
  splitRootRef,
  canvasHandleRef,
  detail,
  cameraSyncRef,
  setCameraSync,
  projectId,
  selectedBlockId,
  selectedFpId,
  secondaryPaneConfigs,
  setSecondaryPaneConfigs,
  setSplitRoot,
  setPrimaryPaneMode,
  ctsPackStore,
  setCtsView,
  pendingPrimaryViewRef,
  routingPackStore,
  setRoutingPackRequested,
  setColorBy,
  setActiveDensityMap,
  handleCtsViewChange,
  ctsView,
  densityDeltaOn,
  setDensityDeltaOn,
  detailLoadSeq,
  primaryViewApplyTick,
  compareApplyNonceRef,
  promotedPrimaryFpIdRef,
  openScope,
  setSelectedFpId,
  setCompareFpId,
  setSelectedUploadId,
  initialScopeVersionRef,
  workspace,
  selectSnapshot,
  setPrimaryViewApplyTick,
  paneOrderById,
  primaryContextText,
  isSplit,
  viewerTabsRef,
  activeViewerTabIdRef,
  setContextMenu,
  splitLayout,
  primaryPaneMode,
  ctsHoveredNodeId,
  setCtsHoveredNodeId,
  ctsHoveredSinkIdx,
  setCtsHoveredSinkIdx,
  openCtsPanelSubTab,
  selectedInst,
  setSelectedInst,
  setSelectedSet,
  highlightedCell,
  setHighlightedCell,
  overrides,
  schematicSyncOriginRef,
  schematicExternalSelection,
  setSchematicTraceOverlay,
}: UseSplitWorkspaceControllerParams) {
  const handleRegisterSecondaryController = useCallback((paneId: string, ctrl: SecondaryPaneController | null) => {
    if (ctrl) secondaryControllersRef.current.set(paneId, ctrl)
    else secondaryControllersRef.current.delete(paneId)
  }, [])

  const handleSecondaryInspectorBinding = useCallback((paneId: string, binding: SplitPaneInspectorBinding | null) => {
    if (!binding) {
      setFocusedSecondaryBinding(prev => (prev?.paneId === paneId ? null : prev))
      return
    }
    if (focusedPaneIdRef.current === paneId) {
      setFocusedSecondaryBinding(binding)
    }
  }, [])

  const focusPane = useCallback((paneId: string) => {
    setFocusedPaneId(prev => {
      if (prev === paneId) return prev
      if (paneId === PRIMARY_PANE_ID) setFocusedSecondaryBinding(null)
      return paneId
    })
  }, [])

  const broadcastCameraFromPane = useCallback((sourcePaneId: string, cam: CanvasCameraSnapshot) => {
    const allIds = listPaneIds(splitRootRef.current)
    for (const otherId of allIds) {
      if (otherId === sourcePaneId) continue
      if (otherId === PRIMARY_PANE_ID) {
        const handle = canvasHandleRef.current
        const sc = detail?.scene
        if (!handle || !sc) continue
        const [x0, y0, x1, y1] = sc.die_bbox
        const dw = Math.max(x1 - x0, 10)
        const dh = Math.max(y1 - y0, 10)
        const sameDie = Math.abs(cam.dieW - dw) / Math.max(1, cam.dieW) <= 0.05
          && Math.abs(cam.dieH - dh) / Math.max(1, cam.dieH) <= 0.05
        handle.setCamera({
          zoom: cam.zoom,
          panX: sameDie ? cam.panX : (cam.panX / Math.max(1, cam.dieW)) * dw,
          panY: sameDie ? cam.panY : (cam.panY / Math.max(1, cam.dieH)) * dh,
        })
      } else {
        const ctrl = secondaryControllersRef.current.get(otherId)
        const handle = ctrl?.getCanvasHandle()
        if (!ctrl || !handle) continue
        const { dieW, dieH } = ctrl.getSummary()
        const sameDie = Math.abs(cam.dieW - dieW) / Math.max(1, cam.dieW) <= 0.05
          && Math.abs(cam.dieH - dieH) / Math.max(1, cam.dieH) <= 0.05
        handle.setCamera({
          zoom: cam.zoom,
          panX: sameDie ? cam.panX : (cam.panX / Math.max(1, cam.dieW)) * dieW,
          panY: sameDie ? cam.panY : (cam.panY / Math.max(1, cam.dieH)) * dieH,
        })
      }
    }
  }, [detail?.scene])

  const handlePaneCameraChange = useCallback((sourcePaneId: string, cam: CanvasCameraSnapshot) => {
    if (!cameraSyncRef.current) return
    broadcastCameraFromPane(sourcePaneId, cam)
  }, [broadcastCameraFromPane])

  const handleToggleCameraSync = useCallback(() => {
    setCameraSync(prev => {
      const next = !prev
      if (next) {
        const srcId = focusedPaneIdRef.current
        if (srcId === PRIMARY_PANE_ID) {
          const vs = canvasHandleRef.current?.getViewState()
          const sc = detail?.scene
          if (vs && sc) {
            const [x0, y0, x1, y1] = sc.die_bbox
            broadcastCameraFromPane(srcId, {
              zoom: vs.zoom,
              panX: vs.panX,
              panY: vs.panY,
              dieW: Math.max(x1 - x0, 10),
              dieH: Math.max(y1 - y0, 10),
            })
          }
        } else {
          const ctrl = secondaryControllersRef.current.get(srcId)
          const vs = ctrl?.getCanvasHandle()?.getViewState()
          if (ctrl && vs) {
            const { dieW, dieH } = ctrl.getSummary()
            broadcastCameraFromPane(srcId, {
              zoom: vs.zoom,
              panX: vs.panX,
              panY: vs.panY,
              dieW,
              dieH,
            })
          }
        }
      }
      return next
    })
  }, [broadcastCameraFromPane, detail?.scene])

  const handleFitPane = useCallback((paneId: string) => {
    if (paneId === PRIMARY_PANE_ID) {
      canvasHandleRef.current?.setCamera({ zoom: 1, panX: 0, panY: 0 })
    } else {
      secondaryControllersRef.current.get(paneId)?.getCanvasHandle()?.setCamera({ zoom: 1, panX: 0, panY: 0 })
    }
  }, [])

  const handleFitAllPanes = useCallback(() => {
    canvasHandleRef.current?.setCamera({ zoom: 1, panX: 0, panY: 0 })
    for (const ctrl of secondaryControllersRef.current.values()) {
      ctrl.getCanvasHandle()?.setCamera({ zoom: 1, panX: 0, panY: 0 })
    }
  }, [])

  const handleSplitPane = useCallback((sourcePaneId: string, axis: SplitAxis, targetFpId?: string) => {
    const curRoot = splitRootRef.current
    if (countPanes(curRoot) >= MAX_SPLIT_PANES) return
    const fallbackSrc: PaneDbSource = {
      projectId,
      blockId: selectedBlockId,
      fpId: selectedFpId,
    }
    const baseDb: PaneDbSource = sourcePaneId === PRIMARY_PANE_ID
      ? fallbackSrc
      : (secondaryControllersRef.current.get(sourcePaneId)?.getSource() || secondaryPaneConfigs[sourcePaneId] || fallbackSrc)
    const sourceDb: PaneDbSource = targetFpId ? { ...baseDb, fpId: targetFpId } : baseDb
    const newPaneId = allocateNextPaneId(curRoot)
    setSecondaryPaneConfigs(prev => ({ ...prev, [newPaneId]: sourceDb }))
    setSplitRoot(prev => splitLeaf(prev, sourcePaneId, newPaneId, axis))
    setFocusedPaneId(newPaneId)
  }, [projectId, selectedBlockId, selectedFpId, secondaryPaneConfigs])

  const handleOpenCtsTreeSplit = useCallback((
    sourcePaneId: string,
    axis: SplitAxis,
    graphMode: CtsTreeGraphMode = 'latency',
  ) => {
    const curRoot = splitRootRef.current
    if (countPanes(curRoot) >= MAX_SPLIT_PANES) {
      if (sourcePaneId === PRIMARY_PANE_ID) {
        setPrimaryPaneMode('cts_tree')
      } else {
        secondaryControllersRef.current.get(sourcePaneId)?.setViewMode('cts_tree')
      }
      return
    }
    const fallbackSrc: PaneDbSource = {
      projectId,
      blockId: selectedBlockId,
      fpId: selectedFpId,
    }
    const baseDb: PaneDbSource = sourcePaneId === PRIMARY_PANE_ID
      ? fallbackSrc
      : (secondaryControllersRef.current.get(sourcePaneId)?.getSource() || secondaryPaneConfigs[sourcePaneId] || fallbackSrc)
    const newPaneId = allocateNextPaneId(curRoot)
    if (sourcePaneId === PRIMARY_PANE_ID && ctsPackStore) {
      setCtsView(prev => (prev.enabled ? prev : { ...prev, enabled: true }))
    }
    setSecondaryPaneConfigs(prev => ({
      ...prev,
      [newPaneId]: {
        ...baseDb,
        initialViewMode: 'cts_tree',
        initialCtsGraphMode: graphMode,
      },
    }))
    setSplitRoot(prev => splitLeaf(prev, sourcePaneId, newPaneId, axis))
    setFocusedPaneId(newPaneId)
  }, [projectId, selectedBlockId, selectedFpId, secondaryPaneConfigs, ctsPackStore])

  const handleOpenSchematicSplit = useCallback((
    sourcePaneId: string,
    axis: SplitAxis = 'row',
    opts?: { target?: string; direction?: 'fanin' | 'fanout' | 'both'; depth?: number },
  ) => {
    const curRoot = splitRootRef.current
    const fallbackTarget = (opts?.target || highlightedCell?.fullPath || selectedInst || '').trim()
    const fallbackSrc: PaneDbSource = {
      projectId,
      blockId: selectedBlockId,
      fpId: selectedFpId,
    }
    const baseDb: PaneDbSource = sourcePaneId === PRIMARY_PANE_ID
      ? fallbackSrc
      : (secondaryControllersRef.current.get(sourcePaneId)?.getSource() || secondaryPaneConfigs[sourcePaneId] || fallbackSrc)

    // Reuse an already-open schematic pane on the same fpId instead of duplicating panes
    for (const [pid, ctrl] of secondaryControllersRef.current.entries()) {
      if (ctrl.getViewMode() === 'schematic' && ctrl.getSource().fpId === baseDb.fpId) {
        setFocusedPaneId(pid)
        if (fallbackTarget || opts?.direction || opts?.depth !== undefined) {
          void ctrl.getSchematicHandle()?.applyCommand({
            ...(fallbackTarget ? { target: fallbackTarget } : {}),
            ...(opts?.direction ? { direction: opts.direction } : {}),
            ...(opts?.depth !== undefined ? { depth: opts.depth } : {}),
          })
        }
        return
      }
    }

    if (countPanes(curRoot) >= MAX_SPLIT_PANES) {
      if (sourcePaneId === PRIMARY_PANE_ID) {
        setPrimaryPaneMode('schematic')
      } else {
        secondaryControllersRef.current.get(sourcePaneId)?.setViewMode('schematic')
      }
      return
    }
    const newPaneId = allocateNextPaneId(curRoot)
    setSecondaryPaneConfigs(prev => ({
      ...prev,
      [newPaneId]: {
        ...baseDb,
        initialViewMode: 'schematic',
        initialSchematicTarget: fallbackTarget || undefined,
        initialSchematicDirection: opts?.direction || 'both',
        initialSchematicDepth: opts?.depth ?? 0,
      },
    }))
    setSplitRoot(prev => splitLeaf(prev, sourcePaneId, newPaneId, axis))
    setFocusedPaneId(newPaneId)
  }, [projectId, selectedBlockId, selectedFpId, secondaryPaneConfigs, highlightedCell?.fullPath, selectedInst])

  const autoTopBusPaneIdRef = useRef<string | null>(null)

  const handleTogglePaneViewMode = useCallback((paneId: string, nextMode: SplitPaneViewMode) => {
    if (paneId === autoTopBusPaneIdRef.current && nextMode !== 'top_bus') {
      autoTopBusPaneIdRef.current = null
    }
    if (paneId === PRIMARY_PANE_ID) {
      setPrimaryPaneMode(nextMode)
    } else {
      secondaryControllersRef.current.get(paneId)?.setViewMode(nextMode)
    }
  }, [])

  const handleOpenTopBusSplit = useCallback((opts?: {
    targetBlockName?: string
    targetDesignName?: string
    autoManaged?: boolean
  }) => {
    const curRoot = splitRootRef.current
    for (const ctrl of secondaryControllersRef.current.values()) {
      if (ctrl.getViewMode() === 'top_bus') {
        setFocusedPaneId(PRIMARY_PANE_ID)
        setFocusedSecondaryBinding(null)
        return
      }
    }
    for (const pid of listPaneIds(curRoot)) {
      if (pid !== PRIMARY_PANE_ID && secondaryPaneConfigs[pid]?.initialViewMode === 'top_bus') {
        setFocusedPaneId(PRIMARY_PANE_ID)
        setFocusedSecondaryBinding(null)
        return
      }
    }
    if (countPanes(curRoot) >= MAX_SPLIT_PANES) return
    const newPaneId = allocateNextPaneId(curRoot)
    const sourceDb: PaneDbSource = {
      projectId,
      blockId: selectedBlockId,
      fpId: selectedFpId,
      initialViewMode: 'top_bus',
      targetBlockName: opts?.targetBlockName,
      targetDesignName: opts?.targetDesignName,
    }
    if (opts?.autoManaged) {
      autoTopBusPaneIdRef.current = newPaneId
    }
    setSecondaryPaneConfigs(prev => ({ ...prev, [newPaneId]: sourceDb }))
    setSplitRoot(prev => splitLeaf(prev, PRIMARY_PANE_ID, newPaneId, 'row', 0.5, 'before'))
    setFocusedPaneId(PRIMARY_PANE_ID)
    setFocusedSecondaryBinding(null)
  }, [projectId, selectedBlockId, selectedFpId, secondaryPaneConfigs])

  // Apply queued initial view (densityMap / CTS / colorBy) on Primary pane right after DB detail loads
  useEffect(() => {
    const pending = pendingPrimaryViewRef.current
    if (!pending || !detail) return
    const applied = applyPaneInitialViewToCanvas({
      view: pending.view,
      detail,
      expectedFpId: pending.fpId,
      canvasHandle: canvasHandleRef.current,
      routingPackStore,
      ctsPackStore,
      setRoutingPackRequested,
      setColorBy,
      setActiveDensityMap,
      onEnableCts: ctsColorBy =>
        handleCtsViewChange({
          ...ctsView,
          enabled: true,
          ...(ctsColorBy ? { colorBy: ctsColorBy } : {}),
        }),
      onDisableOverlaysForDensity: () => {
        if (densityDeltaOn) setDensityDeltaOn(false)
        if (ctsView.enabled) handleCtsViewChange({ ...ctsView, enabled: false })
      },
    })
    if (applied) pendingPrimaryViewRef.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.fp_version?.id, detail?.scene, detail?.routing_pack, detail?.cts_pack, routingPackStore, ctsPackStore, detailLoadSeq, primaryViewApplyTick])

  const applyCompareLayout = useCallback((cfg: CompareLayout) => {
    const specs = cfg.panes.slice(0, MAX_SPLIT_PANES)
    const nonce = ++compareApplyNonceRef.current
    const primarySpec = specs[0]

    // Configure Primary pane DB + pending view
    if (primarySpec.initialView) {
      pendingPrimaryViewRef.current = { fpId: primarySpec.fpId || '', view: primarySpec.initialView }
    }
    const switchingProjOrBlock =
      (primarySpec.projectId && primarySpec.projectId !== projectId) ||
      (primarySpec.blockId && primarySpec.blockId !== selectedBlockId)
    if (switchingProjOrBlock) {
      if (primarySpec.fpId) promotedPrimaryFpIdRef.current = primarySpec.fpId
      openScope(primarySpec.projectId || projectId, primarySpec.blockId)
      if (primarySpec.fpId) setSelectedFpId(primarySpec.fpId)
      setCompareFpId('')
      setSelectedUploadId('')
      initialScopeVersionRef.current = ''
    } else if (primarySpec.fpId && primarySpec.fpId !== selectedFpId) {
      const row = (workspace?.versions || []).find(v => v.id === primarySpec.fpId)
      selectSnapshot(primarySpec.fpId, resolveVersionStage(row), row?.native_version_id || null)
    } else if (primarySpec.initialView) {
      setPrimaryViewApplyTick(t => t + 1)
    }

    // Build clean 2, 3, or 4-pane split tree
    const nextConfigs: Record<string, PaneDbSource> = {}
    let nextRoot: SplitNode
    if (specs.length === 2) {
      const axis: SplitAxis = cfg.layout === 'col' ? 'col' : 'row'
      nextRoot = splitLeaf(createSinglePaneTree(), PRIMARY_PANE_ID, 'pane-2', axis, 0.5)
      nextConfigs['pane-2'] = { ...specs[1], applyNonce: nonce }
    } else if (specs.length === 3) {
      const axis: SplitAxis = cfg.layout === 'col' ? 'col' : 'row'
      let root = splitLeaf(createSinglePaneTree(), PRIMARY_PANE_ID, 'pane-2', axis, 0.333)
      root = splitLeaf(root, 'pane-2', 'pane-3', axis, 0.5)
      nextRoot = root
      nextConfigs['pane-2'] = { ...specs[1], applyNonce: nonce }
      nextConfigs['pane-3'] = { ...specs[2], applyNonce: nonce }
    } else {
      // 4 panes -> 2x2 grid (top: pane-1 | pane-2, bottom: pane-3 | pane-4)
      let root = splitLeaf(createSinglePaneTree(), PRIMARY_PANE_ID, 'pane-3', 'col', 0.5)
      root = splitLeaf(root, PRIMARY_PANE_ID, 'pane-2', 'row', 0.5)
      root = splitLeaf(root, 'pane-3', 'pane-4', 'row', 0.5)
      nextRoot = root
      nextConfigs['pane-2'] = { ...specs[1], applyNonce: nonce }
      nextConfigs['pane-3'] = { ...specs[2], applyNonce: nonce }
      nextConfigs['pane-4'] = { ...specs[3], applyNonce: nonce }
    }

    autoTopBusPaneIdRef.current = null
    setSecondaryPaneConfigs(nextConfigs)
    setSplitRoot(nextRoot)
    setFocusedPaneId(PRIMARY_PANE_ID)
    setFocusedSecondaryBinding(null)
    setCameraSync(cfg.cameraSync)
  }, [openScope, projectId, selectedBlockId, selectedFpId, workspace?.versions, selectSnapshot])

  // Only the main pane holds the review being edited, so only replacing its version needs the check.
  const replacesPrimary = (next: Partial<PaneDbSource>) =>
    Boolean((next.projectId && next.projectId !== projectId)
      || (next.blockId && next.blockId !== selectedBlockId)
      || (next.fpId && next.fpId !== selectedFpId))
  const handleApplyCompareLayout = (cfg: CompareLayout) =>
    cfg.panes.length < 2 || runAfterUnsavedCheck(() => applyCompareLayout(cfg), replacesPrimary(cfg.panes[0]) ? undefined : [])

  const closeSplitPane = useCallback((targetPaneId: string) => {
    if (targetPaneId === autoTopBusPaneIdRef.current) {
      autoTopBusPaneIdRef.current = null
    }
    const curRoot = splitRootRef.current
    const res = removeLeaf(curRoot, targetPaneId)
    if (!res) return
    if (targetPaneId !== PRIMARY_PANE_ID) {
      setSplitRoot(res.nextRoot)
      setSecondaryPaneConfigs(prev => {
        const next = { ...prev }
        delete next[targetPaneId]
        return next
      })
      if (focusedPaneIdRef.current === targetPaneId) {
        setFocusedPaneId(res.fallbackFocusId)
        if (res.fallbackFocusId === PRIMARY_PANE_ID) setFocusedSecondaryBinding(null)
      }
      if (countPanes(res.nextRoot) <= 1) {
        setCameraSync(false)
        setPrimaryPaneMode('layout')
      }
      return
    }
    // Closing the primary pane: promote the surviving neighbor pane's DB into primary cleanly
    const promotedId = res.fallbackFocusId
    const promotedSrc = secondaryControllersRef.current.get(promotedId)?.getSource() || secondaryPaneConfigs[promotedId]
    const nextRoot = replaceLeafId(res.nextRoot, promotedId, PRIMARY_PANE_ID)
    setSplitRoot(nextRoot)
    setSecondaryPaneConfigs(prev => {
      const next = { ...prev }
      delete next[promotedId]
      return next
    })
    setFocusedPaneId(PRIMARY_PANE_ID)
    setFocusedSecondaryBinding(null)
    if (countPanes(nextRoot) <= 1) {
      setCameraSync(false)
      setPrimaryPaneMode('layout')
    }
    if (promotedSrc) {
      promotedPrimaryFpIdRef.current = promotedSrc.fpId
      if (promotedSrc.projectId !== projectId || promotedSrc.blockId !== selectedBlockId) openScope(promotedSrc.projectId, promotedSrc.blockId)
      setSelectedFpId(promotedSrc.fpId)
      setCompareFpId('')
      setSelectedUploadId('')
      initialScopeVersionRef.current = ''
    }
  }, [openScope, projectId, secondaryPaneConfigs, selectedBlockId])
  const handleCloseSplitPane = (targetPaneId: string) => {
    const promotedId = targetPaneId === PRIMARY_PANE_ID ? removeLeaf(splitRootRef.current, targetPaneId)?.fallbackFocusId : undefined
    const promoted = promotedId && (secondaryControllersRef.current.get(promotedId)?.getSource() || secondaryPaneConfigs[promotedId])
    return runAfterUnsavedCheck(() => closeSplitPane(targetPaneId), promoted && replacesPrimary(promoted) ? undefined : [])
  }

  const handleCloseAutoTopBusSplit = useCallback(() => {
    const paneId = autoTopBusPaneIdRef.current
    if (!paneId) return
    autoTopBusPaneIdRef.current = null
    const ctrl = secondaryControllersRef.current.get(paneId)
    if (ctrl && ctrl.getViewMode() !== 'top_bus') return
    if (!listPaneIds(splitRootRef.current).includes(paneId)) return
    handleCloseSplitPane(paneId)
  }, [handleCloseSplitPane])

  const handleUnsplitAll = useCallback(() => {
    autoTopBusPaneIdRef.current = null
    setSplitRoot(createSinglePaneTree())
    setPrimaryPaneMode('layout')
    setSecondaryPaneConfigs({})
    setFocusedPaneId(PRIMARY_PANE_ID)
    setFocusedSecondaryBinding(null)
    setCameraSync(false)
  }, [])

  const handleSwapTwoPanes = useCallback(() => {
    const ids = listPaneIds(splitRootRef.current)
    if (ids.length !== 2) return
    setSplitRoot(prev => swapLeafIds(prev, ids[0], ids[1]))
  }, [])

  const handleSplitRatioChange = useCallback((branchId: string, nextRatio: number) => {
    setSplitRoot(prev => updateBranchRatio(prev, branchId, nextRatio))
  }, [])

  const openPaneContextMenu = useCallback((
    paneId: string,
    pos: StageContextMenuTarget,
    source: 'canvas' | 'tab' | 'header',
  ) => {
    focusPane(paneId)
    const paneNum = paneOrderById.get(paneId) || 1
    let paneLabel = i18n.t('창 {{focusedPaneNumber}}', { focusedPaneNumber: paneNum })
    let summary = primaryContextText
    if (!isSplit && paneId === PRIMARY_PANE_ID) {
      const activeTab = viewerTabsRef.current.find(t => t.id === activeViewerTabIdRef.current)
      paneLabel = activeTab?.title || 'Window 1'
    } else if (paneId !== PRIMARY_PANE_ID) {
      const s = secondaryControllersRef.current.get(paneId)?.getSummary()
      paneLabel = s?.label || i18n.t('창 {{focusedPaneNumber}}', { focusedPaneNumber: paneNum })
      summary = s?.contextText || ''
    }
    setContextMenu({
      paneId,
      paneLabel,
      contextSummary: summary,
      clientX: pos.clientX,
      clientY: pos.clientY,
      source,
      macroInst: pos.macroInst,
    })
  }, [focusPane, isSplit, paneOrderById, primaryContextText])

  const primaryRect = splitLayout.leaves.find(l => l.paneId === PRIMARY_PANE_ID) || splitLayout.leaves[0]
  const secondaryLeaves = useMemo(
    () => splitLayout.leaves.filter(l => l.paneId !== PRIMARY_PANE_ID),
    [splitLayout.leaves],
  )
  const primaryPaneNumber = paneOrderById.get(PRIMARY_PANE_ID) || 1
  const primaryCtsLink = useMemo<PrimaryCtsLink | null>(() => {
    if (!isSplit || !selectedFpId) return null
    return {
      fpId: selectedFpId,
      paneNumber: primaryPaneNumber,
      paneMode: primaryPaneMode,
      ctsPackStore,
      ctsView,
      onCtsViewChange: handleCtsViewChange,
      hoveredNodeId: ctsHoveredNodeId,
      onHoverNode: setCtsHoveredNodeId,
      hoveredSinkIdx: ctsHoveredSinkIdx,
      onHoverSink: setCtsHoveredSinkIdx,
      onFocusPoint: (xUm, yUm) => canvasHandleRef.current?.focusPoint(xUm, yUm, 1.8),
      onOpenSinksPanel: () => {
        focusPane(PRIMARY_PANE_ID)
        openCtsPanelSubTab('sinks')
      },
    }
  }, [
    isSplit,
    selectedFpId,
    primaryPaneNumber,
    primaryPaneMode,
    ctsPackStore,
    ctsView,
    handleCtsViewChange,
    ctsHoveredNodeId,
    ctsHoveredSinkIdx,
    focusPane,
    openCtsPanelSubTab,
  ])
  const primarySchematicLink = useMemo<PrimarySchematicLink | null>(() => {
    if (!isSplit || !selectedFpId) return null
    return {
      fpId: selectedFpId,
      paneNumber: primaryPaneNumber,
      paneMode: primaryPaneMode,
      hasConnectivityPack: Boolean(detail?.connectivity_pack),
      hasNetRoutePack: Boolean(detail?.net_route_pack),
      externalSelection: schematicExternalSelection,
      onFocusPointInFloorplan: (xUm, yUm, minZoom = 2.8) => {
        canvasHandleRef.current?.focusPoint(xUm, yUm, minZoom)
      },
      onUpdatePhysicalOverlay: overlay => {
        setSchematicTraceOverlay(overlay)
      },
      onSelectNodeInFloorplan: (node, { autoZoom }) => {
        schematicSyncOriginRef.current = { names: new Set([node.name]), ts: Date.now() }
        const h = canvasHandleRef.current
        const sc = detail?.scene
        const macroHit = sc?.macros.find(m => m.inst_name === node.name)
        if (macroHit) {
          h?.controlCellsSelection({ mode: 'clear' })
          setSelectedInst(macroHit.inst_name)
          setSelectedSet(new Set([macroHit.inst_name]))
          if (autoZoom && h) {
            const ov = overrides.get(macroHit.inst_name)
            const llx = ov?.llx ?? macroHit.llx
            const lly = ov?.lly ?? macroHit.lly
            const ori = ov?.orient ?? macroHit.orient
            const [ow, oh] = orientedSize(macroHit.width, macroHit.height, ori)
            h.focusBbox([llx, lly, llx + ow, lly + oh], 0.45)
          }
          return
        }

        if (node.logic_kind === 'BUF_CHAIN' && node.collapsed_members?.length) {
          setSelectedInst('')
          setSelectedSet(new Set())
          const entries: ResolvedCellNameEntry[] = []
          for (const m of node.collapsed_members) {
            if (typeof m.x_um === 'number' && typeof m.y_um === 'number') {
              const slash = m.name.lastIndexOf('/')
              entries.push({
                fullPath: m.name,
                parentPath: slash > 0 ? m.name.slice(0, slash) : '',
                leafName: slash >= 0 ? m.name.slice(slash + 1) : m.name,
                x: m.x_um,
                y: m.y_um,
                kind: 'std',
                anchor: 'center',
              })
            }
          }
          if (entries.length > 0) {
            schematicSyncOriginRef.current = { names: new Set(entries.map(e => e.fullPath)), ts: Date.now() }
            h?.controlCellsSelection({ mode: 'replace', entries, focus: autoZoom })
          }
          return
        }

        if (node.logic_kind.startsWith('PORT_')) {
          setSelectedInst('')
          setSelectedSet(new Set())
          h?.controlCellsSelection({ mode: 'clear' })
          if (autoZoom && h) {
            if (typeof node.x_um === 'number' && typeof node.y_um === 'number') {
              h.focusPoint(node.x_um, node.y_um, 3.2)
            } else {
              const pinHit = sc?.pins?.find(p => p.name === node.name)
              if (pinHit) h.focusPoint(pinHit.x, pinHit.y, 3.2)
            }
          }
          return
        }

        if (typeof node.x_um === 'number' && typeof node.y_um === 'number') {
          setSelectedInst('')
          setSelectedSet(new Set())
          const slash = node.name.lastIndexOf('/')
          const entry: ResolvedCellNameEntry = {
            fullPath: node.name,
            parentPath: slash > 0 ? node.name.slice(0, slash) : '',
            leafName: slash >= 0 ? node.name.slice(slash + 1) : node.name,
            x: node.x_um,
            y: node.y_um,
            kind: node.logic_kind === 'FF' ? 'ff' : node.logic_kind === 'LATCH' ? 'lat' : 'std',
            anchor: 'center',
          }
          schematicSyncOriginRef.current = { names: new Set([entry.fullPath]), ts: Date.now() }
          h?.controlCellsSelection({ mode: 'replace', entries: [entry], focus: autoZoom })
          setHighlightedCell(entry)
        }
      },
      onSelectNetInFloorplan: (netName, _edge, cone, { autoZoom, loadRoutes }) => {
        const h = canvasHandleRef.current
        if (!h) return
        const wantRoutes = Boolean(loadRoutes && detail?.net_route_pack)
        const touchedRoles = new Map<string, { driver: boolean; load: boolean }>()
        const markTouched = (nodeId: string, isDriver: boolean) => {
          const cur = touchedRoles.get(nodeId)
          if (cur) {
            if (isDriver) cur.driver = true
            else cur.load = true
          } else {
            touchedRoles.set(nodeId, { driver: isDriver, load: !isDriver })
          }
        }
        for (const e of cone?.edges ?? []) {
          if (e.net === netName) {
            markTouched(e.source, true)
            markTouched(e.target, false)
          }
        }
        for (const nd of cone?.nodes ?? []) {
          for (const p of nd.pins) {
            if (p.net !== netName) continue
            const isDriver = nd.logic_kind.startsWith('PORT_')
              ? nd.logic_kind === 'PORT_IN'
              : p.direction === 'OUTPUT'
            markTouched(nd.id, isDriver)
          }
        }

        const pts: [number, number][] = []
        const cellEntries: ResolvedCellNameEntry[] = []
        const seenCellPaths = new Set<string>()
        const pushCellEntry = (name: string, x: number, y: number, logicKind: string) => {
          if (seenCellPaths.has(name)) return
          seenCellPaths.add(name)
          const slash = name.lastIndexOf('/')
          cellEntries.push({
            fullPath: name,
            parentPath: slash > 0 ? name.slice(0, slash) : '',
            leafName: slash >= 0 ? name.slice(slash + 1) : name,
            x,
            y,
            kind: logicKind === 'FF' ? 'ff' : logicKind === 'LATCH' ? 'lat' : 'std',
            anchor: 'center',
          })
        }

        const macroSet = new Set<string>()
        const macroByName = new Map((detail?.scene?.macros || []).map(m => [m.inst_name, m]))
        for (const nd of cone?.nodes ?? []) {
          const role = touchedRoles.get(nd.id)
          if (!role) continue
          if (nd.logic_kind === 'BUF_CHAIN' && nd.collapsed_members?.length) {
            // Collapsed chains carry synthetic centroid coords; select the real head/tail physical buffer(s).
            const members = nd.collapsed_members
            const endpoints = [
              ...(role.load ? [members[0]] : []),
              ...(role.driver ? [members[members.length - 1]] : []),
            ]
            for (const m of endpoints) {
              if (typeof m.x_um === 'number' && typeof m.y_um === 'number') {
                pushCellEntry(m.name, m.x_um, m.y_um, m.logic_kind)
                pts.push([m.x_um, m.y_um])
              }
            }
            continue
          }
          if (macroByName.has(nd.name)) {
            macroSet.add(nd.name)
          } else if (!nd.logic_kind.startsWith('PORT_') && typeof nd.x_um === 'number' && typeof nd.y_um === 'number') {
            pushCellEntry(nd.name, nd.x_um, nd.y_um, nd.logic_kind)
          }
          if (typeof nd.x_um === 'number' && typeof nd.y_um === 'number') {
            pts.push([nd.x_um, nd.y_um])
          }
        }

        const syncNames = new Set<string>([netName, ...macroSet, ...seenCellPaths])
        schematicSyncOriginRef.current = { names: syncNames, ts: Date.now() }
        if (macroSet.size > 0) {
          const first = [...macroSet][0]
          setSelectedInst(first)
          setSelectedSet(macroSet)
        } else {
          setSelectedInst('')
          setSelectedSet(new Set())
        }
        if (cellEntries.length > 0) {
          h.controlCellsSelection({ mode: 'replace', entries: cellEntries, focus: false })
        } else {
          h.controlCellsSelection({ mode: 'clear' })
        }
        let bbox: [number, number, number, number] | null = null
        for (const [x, y] of pts) {
          if (!bbox) bbox = [x, y, x, y]
          else bbox = [Math.min(bbox[0], x), Math.min(bbox[1], y), Math.max(bbox[2], x), Math.max(bbox[3], y)]
        }
        if (wantRoutes && h.searchNetRoutes(netName, 'exact', true, autoZoom ? { fallbackBbox: bbox } : undefined).ok) return
        if (autoZoom && bbox) {
          if (bbox[2] - bbox[0] < 4 && bbox[3] - bbox[1] < 4) h.focusPoint(bbox[0], bbox[1], 3.2)
          else h.focusBbox(bbox, 0.35)
        }
      },
    }
  }, [
    isSplit,
    selectedFpId,
    primaryPaneNumber,
    primaryPaneMode,
    detail?.connectivity_pack,
    detail?.net_route_pack,
    detail?.scene,
    schematicExternalSelection,
    overrides,
    setSelectedInst,
    setSelectedSet,
    setHighlightedCell,
    setSchematicTraceOverlay,
  ])

  return {
    handleOpenCtsTreeSplit,
    handleOpenSchematicSplit,
    handleOpenTopBusSplit,
    handleCloseAutoTopBusSplit,
    handleTogglePaneViewMode,
    handleSplitPane,
    handleApplyCompareLayout,
    focusPane,
    handleCloseSplitPane,
    handleUnsplitAll,
    handleSwapTwoPanes,
    handleToggleCameraSync,
    handleFitAllPanes,
    primaryRect,
    primaryPaneNumber,
    openPaneContextMenu,
    handlePaneCameraChange,
    secondaryLeaves,
    handleRegisterSecondaryController,
    handleSecondaryInspectorBinding,
    primaryCtsLink,
    primarySchematicLink,
    handleSplitRatioChange,
    handleFitPane,
  }
}
