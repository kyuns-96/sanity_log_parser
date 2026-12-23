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
import { type ViewerTabRecord } from './pageHelpers'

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
  setProjectId: import("react").Dispatch<import("react").SetStateAction<string>>
  setSelectedBlockId: import("react").Dispatch<import("react").SetStateAction<string>>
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
  schematicSyncOriginRef: import("react").RefObject<{ name: string; ts: number } | null>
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
  setProjectId,
  setSelectedBlockId,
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
    if (!pending || !detail?.scene || !canvasHandleRef.current) return
    if (pending.fpId && detail.fp_version.id !== pending.fpId) return
    const v = pending.view
    if (v.densityMap === 'routing_density' && detail.routing_pack && !routingPackStore) {
      setRoutingPackRequested(true)
      return
    }
    if (v.ctsEnabled && detail.cts_pack && !ctsPackStore) return

    pendingPrimaryViewRef.current = null
    if (v.colorBy) setColorBy(v.colorBy)
    if (v.ctsEnabled && ctsPackStore) {
      setActiveDensityMap('off')
      canvasHandleRef.current.applyViewState({ densityMap: 'off' })
      handleCtsViewChange({
        ...ctsView,
        enabled: true,
        ...(v.ctsColorBy ? { colorBy: v.ctsColorBy } : {}),
      })
    } else if (v.densityMap !== undefined) {
      const dm = v.densityMap
      if (dm !== 'off') {
        if (densityDeltaOn) setDensityDeltaOn(false)
        if (ctsView.enabled) handleCtsViewChange({ ...ctsView, enabled: false })
      }
      setActiveDensityMap(dm)
      canvasHandleRef.current.applyViewState({ densityMap: dm })
      let rLayerId: number | undefined
      if (dm === 'routing_density' && routingPackStore && v.routingLayer !== undefined) {
        if (typeof v.routingLayer === 'number') {
          rLayerId = v.routingLayer
        } else {
          const s = v.routingLayer.trim().toLowerCase()
          const hit = routingPackStore.index.layers.find(l => l.name.toLowerCase() === s || l.kind === s)
            || routingPackStore.index.layers.find(l => l.name.toLowerCase().includes(s))
          if (hit) rLayerId = hit.id
        }
      }
      canvasHandleRef.current.setHeatmapOptions({
        ...(v.vtMinLvtPct !== undefined ? { vtMinLvtPct: v.vtMinLvtPct } : {}),
        ...(rLayerId !== undefined ? { routingLayerId: rLayerId } : {}),
        ...(v.routingMinPct !== undefined ? { routingMinPct: v.routingMinPct } : {}),
      })
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.fp_version?.id, detail?.scene, detail?.routing_pack, detail?.cts_pack, routingPackStore, ctsPackStore, detailLoadSeq, primaryViewApplyTick])

  const handleApplyCompareLayout = useCallback((cfg: {
    layout: 'row' | 'col' | 'grid'
    cameraSync: boolean
    panes: PaneDbSource[]
  }) => {
    const specs = cfg.panes.slice(0, MAX_SPLIT_PANES)
    if (specs.length < 2) return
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
      if (primarySpec.projectId) setProjectId(primarySpec.projectId)
      if (primarySpec.blockId) setSelectedBlockId(primarySpec.blockId)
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
  }, [projectId, selectedBlockId, selectedFpId, workspace?.versions, selectSnapshot])

  const handleCloseSplitPane = useCallback((targetPaneId: string) => {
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
      setProjectId(promotedSrc.projectId)
      setSelectedBlockId(promotedSrc.blockId)
      setSelectedFpId(promotedSrc.fpId)
      setCompareFpId('')
      setSelectedUploadId('')
      initialScopeVersionRef.current = ''
    }
  }, [secondaryPaneConfigs])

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
    let paneLabel = `창 ${paneNum}`
    let summary = primaryContextText
    if (!isSplit && paneId === PRIMARY_PANE_ID) {
      const activeTab = viewerTabsRef.current.find(t => t.id === activeViewerTabIdRef.current)
      paneLabel = activeTab?.title || 'Window 1'
    } else if (paneId !== PRIMARY_PANE_ID) {
      const s = secondaryControllersRef.current.get(paneId)?.getSummary()
      paneLabel = s?.label || `창 ${paneNum}`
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
        schematicSyncOriginRef.current = { name: node.name, ts: Date.now() }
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
            schematicSyncOriginRef.current = { name: entries[0].fullPath, ts: Date.now() }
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
          schematicSyncOriginRef.current = { name: entry.fullPath, ts: Date.now() }
          h?.controlCellsSelection({ mode: 'replace', entries: [entry], focus: autoZoom })
          setHighlightedCell(entry)
        }
      },
      onSelectNetInFloorplan: (netName, _edge, cone, { autoZoom, loadRoutes }) => {
        schematicSyncOriginRef.current = { name: netName, ts: Date.now() }
        const h = canvasHandleRef.current
        if (!h) return
        const wantRoutes = Boolean(loadRoutes && detail?.net_route_pack)
        const touchedIds = new Set<string>()
        for (const e of cone?.edges ?? []) {
          if (e.net === netName) {
            touchedIds.add(e.source)
            touchedIds.add(e.target)
          }
        }
        const pts: [number, number][] = []
        const cellEntries: ResolvedCellNameEntry[] = []
        const macroSet = new Set<string>()
        const macroByName = new Map((detail?.scene?.macros || []).map(m => [m.inst_name, m]))
        for (const nd of cone?.nodes ?? []) {
          if (!touchedIds.has(nd.id)) continue
          if (macroByName.has(nd.name)) {
            macroSet.add(nd.name)
          } else if (!nd.logic_kind.startsWith('PORT_') && typeof nd.x_um === 'number' && typeof nd.y_um === 'number') {
            const slash = nd.name.lastIndexOf('/')
            cellEntries.push({
              fullPath: nd.name,
              parentPath: slash > 0 ? nd.name.slice(0, slash) : '',
              leafName: slash >= 0 ? nd.name.slice(slash + 1) : nd.name,
              x: nd.x_um,
              y: nd.y_um,
              kind: nd.logic_kind === 'FF' ? 'ff' : nd.logic_kind === 'LATCH' ? 'lat' : 'std',
              anchor: 'center',
            })
          }
          if (typeof nd.x_um === 'number' && typeof nd.y_um === 'number') {
            pts.push([nd.x_um, nd.y_um])
          }
        }
        if (macroSet.size > 0) {
          const first = [...macroSet][0]
          schematicSyncOriginRef.current = { name: first, ts: Date.now() }
          setSelectedInst(first)
          setSelectedSet(macroSet)
        }
        if (cellEntries.length > 0) {
          schematicSyncOriginRef.current = { name: cellEntries[0].fullPath, ts: Date.now() }
          h.controlCellsSelection({ mode: 'replace', entries: cellEntries, focus: false })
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
