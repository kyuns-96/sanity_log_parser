/** Undo snapshot capture/restore & checklist/sandbox target resolution helpers. */
import { DEFAULT_FLOW_STEP_MODE } from '../mermaidDataPath'
import { type ChecklistViewConfig, type EffectiveMacroBox } from '../floorplanApi'
import { type ChecklistItemSummary, type FloorplanCommandHost, type FloorplanUndoSnapshot, compileWildcardMatcher, findMatchingMacros, getEffectiveMacrosForPane } from './engineTypesAndMatchers'
import i18n from '@/lib/i18n'

/* -------------------------------------------------------------------------- */
/* Undo Snapshot Capture & Restore                                            */
/* -------------------------------------------------------------------------- */

export function captureUndoSnapshot(host: FloorplanCommandHost, label: string): FloorplanUndoSnapshot {
  return {
    capturedAt: new Date().toLocaleTimeString(i18n.language, { hour12: false }),
    label,
    panes: host.panes.map(p => ({
      paneId: p.paneId,
      viewState: p.canvasHandle?.getViewState() || null,
      auxState: p.canvasHandle ? p.canvasHandle.getCanvasAuxState() : null,
      rulers: p.canvasHandle ? p.canvasHandle.getRulers() : [],
      densityMap: p.activeDensityMap,
      colorBy: p.colorBy,
      moduleLayers: p.moduleLayers.map(l => ({ ...l })),
      selectedInst: p.selectedInst,
      selectedModule: p.selectedModule,
      selectedModules: p.selectedModules ? [...p.selectedModules] : [],
      cellKindFilter: p.cellKindFilter,
      paneViewMode: p.paneViewMode,
      ctsView: { ...p.ctsView },
      ...(p.pmkView ? { pmkView: { ...p.pmkView, types: [...p.pmkView.types] } } : {}),
      ...(p.scanView ? { scanView: { ...p.scanView, selectedChainIds: [...p.scanView.selectedChainIds], highlightedHop: p.scanView.highlightedHop ? { ...p.scanView.highlightedHop } : null } } : {}),
      ...(p.scanPanelTab ? { scanPanelTab: p.scanPanelTab } : {}),
      inspectorTab: p.inspectorTab,
      ctsPanelTab: p.ctsPanelTab,
    })),
    densityDeltaOn: host.densityDeltaOn,
    compareFpId: host.compareFpId,
    isFullscreen: host.isFullscreen,
    floatingNavCollapsed: host.floatingNavCollapsed,
    cameraSync: host.cameraSync,
    tool: host.tool,
    selectedBistGroup: host.selectedBistGroup,
    selectedSet: Array.from(host.selectedSet),
    highlightAhbOnCanvas: host.highlightAhbOnCanvas,
    overrides: Array.from(host.overrides.entries()).map(([k, v]) => [k, { ...v }]),
    userBounds: host.userBounds.map(b => ({
      ...b,
      points: b.points.map(pt => [pt[0], pt[1]] as [number, number]),
      ...(b.extra_polygons
        ? { extra_polygons: b.extra_polygons.map(poly => poly.map(pt => [pt[0], pt[1]] as [number, number])) }
        : {}),
      member_patterns: [...b.member_patterns],
    })),
    selectedUserBoundId: host.selectedUserBoundId,
    showUserBoundViolations: host.showUserBoundViolations,
    userBlockages: (host.userBlockages || []).map(b => ({
      ...b,
      points: b.points.map(pt => [pt[0], pt[1]] as [number, number]),
    })),
    selectedBlockageId: host.selectedBlockageId ?? null,
    utilProbes: (host.utilProbes || []).map(p => ({
      ...p,
      points: p.points.map(pt => [pt[0], pt[1]] as [number, number]),
    })),
    selectedUtilProbeId: host.selectedUtilProbeId ?? null,
    instanceUtilPath: host.instanceUtilPath ?? null,
    ...(host.instanceUtilOptions ? { instanceUtilOptions: { ...host.instanceUtilOptions } } : {}),
    showInstanceTerritory: host.showInstanceTerritory ?? false,
    showInstanceOutliers: host.showInstanceOutliers ?? false,
    ahbSramList: (host.ahbSramList || []).map(a => ({ ...a })),
    datapaths: (host.datapaths || []).map(d => ({
      ...d,
      waypoints: d.waypoints.map(wp => ({ ...wp })),
    })),
    mermaidSource: host.mermaidSource || '',
    flowEdges: (host.flowEdges || []).map(e => ({ ...e })),
    flowView: host.flowView ?? null,
    flowStepMode: host.flowStepMode ?? DEFAULT_FLOW_STEP_MODE,
    flowStepUnit: host.flowStepUnit ?? 'stage',
    flowStep: host.flowStep ?? 1,
    showStepProgression: Boolean(host.showStepProgression),
    reviewPins: host.reviewPins.map(p => ({ ...p })),
    checklistVerdicts: host.checklistVerdicts.map(v => ({ ...v })),
    checklistViews: JSON.parse(JSON.stringify(host.checklistViews)) as Record<string, ChecklistViewConfig[]>,
    customViews: JSON.parse(JSON.stringify(host.customViews)) as ChecklistViewConfig[],
    overallVerdict: host.overallVerdict,
    summaryNote: host.summaryNote,
    wizardStep: host.wizardStep,
  }
}

export function restoreUndoSnapshot(host: FloorplanCommandHost, snap: FloorplanUndoSnapshot): void {
  for (const ps of snap.panes) {
    const pane = host.panes.find(p => p.paneId === ps.paneId)
    if (!pane) continue
    pane.setCtsView({ ...ps.ctsView })
    if (ps.pmkView) pane.setPmkView?.({ ...ps.pmkView, types: [...ps.pmkView.types] })
    if (ps.scanView) pane.setScanView?.({ ...ps.scanView, selectedChainIds: [...ps.scanView.selectedChainIds], highlightedHop: ps.scanView.highlightedHop ? { ...ps.scanView.highlightedHop } : null })
    if (ps.scanPanelTab) pane.setScanPanelTab?.(ps.scanPanelTab)
    pane.setDensityMap(ps.densityMap)
    pane.setColorBy(ps.colorBy)
    pane.setModuleLayers(ps.moduleLayers.map(l => ({ ...l })))
    pane.setSelectedInst(ps.selectedInst)
    pane.setSelectedModule(ps.selectedModule)
    if (ps.selectedModules !== undefined) pane.setSelectedModules?.([...ps.selectedModules])
    if (ps.cellKindFilter !== undefined) pane.setCellKindFilter?.(ps.cellKindFilter)
    if (ps.paneViewMode !== undefined) pane.setPaneViewMode?.(ps.paneViewMode)
    pane.setInspectorTab(ps.inspectorTab)
    pane.setCtsPanelTab(ps.ctsPanelTab)
    if (pane.canvasHandle) {
      if (ps.viewState) pane.canvasHandle.applyViewState(ps.viewState)
      if (ps.auxState) {
        pane.canvasHandle.setHeatmapOptions({
          cellScope: ps.auxState.heatmapCellScope,
          vtMinLvtPct: ps.auxState.vtMinLvtPct,
          vtSplitLlp: ps.auxState.vtSplitLlp,
          vtFocusClass: ps.auxState.vtFocusClass,
          vtFilterMode: ps.auxState.vtFilterMode,
          vtTargetPct: ps.auxState.targetLvtPct,
          driveFocusBucket: ps.auxState.driveFocusBucket,
          driveMinPct: ps.auxState.driveMinPct,
          driveRelativeScale: ps.auxState.driveRelativeScale,
          driveExcludeClock: ps.auxState.driveExcludeClock,
          driveShowHotspots: ps.auxState.driveShowHotspots,
          routingLayerId: ps.auxState.routingLayerId,
          routingMinPct: ps.auxState.routingMinPct,
        })
        pane.canvasHandle.setFloatingPanels({
          modLegendOpen: ps.auxState.modLegendOpen,
          ctsLegendOpen: ps.auxState.ctsLegendOpen,
          ptPanelOpen: ps.auxState.ptPanelOpen,
        })
        pane.canvasHandle.setPhysicalPinsState({
          enabled: ps.auxState.showPhysicalPins,
          colorMode: ps.auxState.pinColorMode,
        })
        if (!ps.auxState.netRouteEnabled) {
          pane.canvasHandle.setNetRoutesState({ enabled: false })
        }
        pane.canvasHandle.setFlylineState({
          enabled: ps.auxState.flylineEnabled,
          mode: ps.auxState.flylineMode,
          direction: ps.auxState.flylineDirection,
          maxFanout: ps.auxState.flylineMaxFanout,
          maxDepth: ps.auxState.flylineMaxDepth,
          bundleByModule: ps.auxState.flylineBundleByModule,
          minDistanceUm: ps.auxState.flylineMinDistanceUm,
          targets: ps.auxState.flylinePinnedTargets,
        })
        pane.canvasHandle.setSandboxSnapOptions({
          enabled: ps.auxState.snapEnabled,
          gridUm: ([0, 1, 5, 10].includes(ps.auxState.snapUm) ? ps.auxState.snapUm : 5) as 0 | 1 | 5 | 10,
        })
      }
      pane.canvasHandle.setRulers(ps.rulers)
    }
  }
  host.setDensityDeltaOn(snap.densityDeltaOn)
  host.setCompareFpId(snap.compareFpId)
  host.setFullscreen(snap.isFullscreen)
  host.setFloatingNavCollapsed(snap.floatingNavCollapsed)
  host.setCameraSync(snap.cameraSync)
  host.setTool(snap.tool)
  host.setSelectedBistGroup(snap.selectedBistGroup)
  host.setSelectedSet(new Set(snap.selectedSet))
  host.setHighlightAhbOnCanvas(snap.highlightAhbOnCanvas)
  host.setOverrides(new Map(snap.overrides.map(([k, v]) => [k, { ...v }])))
  host.setUserBounds(snap.userBounds)
  host.setSelectedUserBoundId(snap.selectedUserBoundId)
  host.setShowUserBoundViolations(snap.showUserBoundViolations)
  host.setUserBlockages?.(snap.userBlockages)
  host.setSelectedBlockageId?.(snap.selectedBlockageId)
  if (snap.utilProbes) host.setUtilProbes?.(snap.utilProbes)
  if (snap.selectedUtilProbeId !== undefined) host.setSelectedUtilProbeId?.(snap.selectedUtilProbeId)
  if (snap.instanceUtilPath !== undefined) host.setInstanceUtilPath?.(snap.instanceUtilPath)
  if (snap.instanceUtilOptions) host.setInstanceUtilOptions?.(snap.instanceUtilOptions)
  if (snap.showInstanceTerritory !== undefined) host.setShowInstanceTerritory?.(snap.showInstanceTerritory)
  if (snap.showInstanceOutliers !== undefined) host.setShowInstanceOutliers?.(snap.showInstanceOutliers)
  host.setAhbSramList?.(snap.ahbSramList)
  host.setDatapaths?.(snap.datapaths)
  if (snap.flowEdges !== undefined || snap.mermaidSource !== undefined) {
    if ((snap.flowEdges && snap.flowEdges.length > 0) || (snap.mermaidSource && snap.mermaidSource.trim())) {
      const primaryPane = snap.panes.find(p => p.paneId === host.panes.find(hp => hp.isPrimary)?.paneId)
      host.applyMermaidDataPath?.({
        mermaidSource: snap.mermaidSource || '',
        moduleLayers: primaryPane ? primaryPane.moduleLayers.map(l => ({ ...l })) : [],
        flowEdges: (snap.flowEdges || []).map(e => ({ ...e })),
        flowView: snap.flowView ?? null,
        flowStepMode: snap.flowStepMode ?? DEFAULT_FLOW_STEP_MODE,
        flowStepUnit: snap.flowStepUnit ?? 'stage',
        flowStep: snap.flowStep ?? 1,
        enableDatapathsLayer: false,
      })
    } else {
      host.clearMermaidDataPath?.({ clearLayers: false })
    }
  }
  host.setShowStepProgression?.(snap.showStepProgression)
  host.setReviewPins(snap.reviewPins)
  host.setChecklistVerdicts(snap.checklistVerdicts)
  host.restoreChecklistViewsState(
    JSON.parse(JSON.stringify(snap.checklistViews)) as Record<string, ChecklistViewConfig[]>,
    JSON.parse(JSON.stringify(snap.customViews)) as ChecklistViewConfig[],
  )
  host.setOverallVerdict(snap.overallVerdict)
  host.setSummaryNote(snap.summaryNote)
  host.setWizardStep(snap.wizardStep)
}

/* -------------------------------------------------------------------------- */
/* Deterministic Action Executor (Scope A + B)                                */
/* -------------------------------------------------------------------------- */

export function resolveSandboxTargetMacros(
  host: FloorplanCommandHost,
  explicitTargets?: string[],
): EffectiveMacroBox[] {
  const primary = host.panes.find(p => p.isPrimary)
  if (!primary?.scene) return []
  const eff = getEffectiveMacrosForPane(host, primary)
  if (explicitTargets?.length) {
    const out = new Map<string, EffectiveMacroBox>()
    for (const q of explicitTargets) {
      for (const m of findMatchingMacros(eff, q)) out.set(m.inst_name, m)
    }
    return Array.from(out.values())
  }
  if (host.selectedSet.size > 0) {
    return eff.filter(m => host.selectedSet.has(m.inst_name))
  }
  if (primary.selectedInst) {
    const hit = eff.find(m => m.inst_name === primary.selectedInst)
    return hit ? [hit] : []
  }
  return []
}

export function resolveChecklistItemForCommand(
  host: FloorplanCommandHost,
  spec: { stepIndex?: number; itemId?: string; itemQuery?: string },
): ChecklistItemSummary | null {
  const items = host.checklistItems
  if (!items.length) return null
  if (spec.itemId) {
    const exact = items.find(it => it.id === spec.itemId)
    if (exact) return exact
  }
  if (spec.stepIndex !== undefined) {
    const byNum = items.find(it => it.number === spec.stepIndex)
    if (byNum) return byNum
  }
  if (spec.itemQuery) {
    const q = spec.itemQuery.trim().toLowerCase()
    const m = compileWildcardMatcher(spec.itemQuery)
    const hit = items.find(it => it.id.toLowerCase() === q || it.title.toLowerCase() === q)
      || items.find(it => m(it.title) || m(it.id))
    if (hit) return hit
  }
  if (host.activeChecklistView) {
    const active = items.find(it => it.id === host.activeChecklistView?.itemId)
    if (active) return active
  }
  if (typeof host.wizardStep === 'number' && items[host.wizardStep]) {
    return items[host.wizardStep]
  }
  return null
}

export function resolveViewInChecklistItem(
  host: FloorplanCommandHost,
  item: ChecklistItemSummary,
  spec: { viewId?: string; viewIndex?: number; viewCaption?: string },
  preferActive = false,
): { id: string; caption: string; index: number } | null {
  const views = item.views
  if (!views.length) return { id: 'v1', caption: item.title, index: 1 }
  if (spec.viewId) {
    const idx = views.findIndex(v => v.id === spec.viewId)
    if (idx >= 0) return { id: views[idx].id, caption: views[idx].caption, index: idx + 1 }
  }
  if (spec.viewIndex !== undefined) {
    const idx = spec.viewIndex - 1
    if (idx >= 0 && idx < views.length) return { id: views[idx].id, caption: views[idx].caption, index: idx + 1 }
    return null
  }
  if (spec.viewCaption) {
    const m = compileWildcardMatcher(spec.viewCaption)
    const idx = views.findIndex(v => m(v.caption))
    if (idx >= 0) return { id: views[idx].id, caption: views[idx].caption, index: idx + 1 }
    return null
  }
  if (preferActive && host.activeChecklistView?.itemId === item.id) {
    const idx = views.findIndex(v => v.id === host.activeChecklistView?.viewId)
    if (idx >= 0) return { id: views[idx].id, caption: views[idx].caption, index: idx + 1 }
  }
  return { id: views[0].id, caption: views[0].caption, index: 1 }
}

export function resolveCustomViewForCommand(
  host: FloorplanCommandHost,
  spec: { viewId?: string; viewIndex?: number; caption?: string },
  preferActive = false,
): { view: ChecklistViewConfig; index: number } | null {
  const list = host.customViews
  if (!list.length) return null
  if (spec.viewId) {
    const idx = list.findIndex(v => v.id === spec.viewId)
    if (idx >= 0) return { view: list[idx], index: idx + 1 }
  }
  if (spec.viewIndex !== undefined) {
    const idx = spec.viewIndex - 1
    if (idx >= 0 && idx < list.length) return { view: list[idx], index: idx + 1 }
    return null
  }
  if (spec.caption) {
    const m = compileWildcardMatcher(spec.caption)
    const idx = list.findIndex(v => m(v.caption))
    if (idx >= 0) return { view: list[idx], index: idx + 1 }
    return null
  }
  if (preferActive && host.activeCustomViewId) {
    const idx = list.findIndex(v => v.id === host.activeCustomViewId)
    if (idx >= 0) return { view: list[idx], index: idx + 1 }
  }
  return { view: list[0], index: 1 }
}

export function waitForPostRenderFlush(): Promise<void> {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    } else {
      setTimeout(resolve, 16)
    }
  })
}
