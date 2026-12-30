import { clamp } from '@/lib/math'
import { type InspectorTab } from '../FloorplanInspector'
import { type ChecklistReuseApplyPayload, type ReuseDialogTab, type SaveViewerPresetDialogInput } from '../ChecklistReuseDialog'
import { formatViewerPresetApplyNotice, normalizeViewerCtsPanelTab, normalizeViewerInspectorTab, prepareViewerPresetViewsForExport, rebindViewerPresetViews, type ViewerPreset, type ViewerPresetApplyMode, type ViewerPresetKind, type ViewerPresetViewEntry } from '../viewerPresets'
import { type CtsPanelTab } from '../CtsAnalyzerDock'
import { buildTargetDesignIndex, createEmptyRebindReport, formatRebindSummary, mergeChecklistTemplates, rebindAhbSramList, rebindViewConfigForTarget, type RebindReport } from '../checklistReuse'
import { type CellPackStore } from '../cellPack'
import { type CtsPackStore } from '../ctsPack'
import { BIST_CHECKLIST_ITEM_ID, floorplanRequest, type AhbSramEntry, type ChecklistVerdict, type ChecklistViewConfig, type DatapathFlow, type EditableBlockage, type FloorplanVersionDetail, type FloorplanWorkspaceData, type ReviewPin } from '../floorplanApi'
import { type UserFloorplanBound } from '../boundCommands'
import { createInitialWindowTab, type ViewerTabRecord } from './pageHelpers'
import { buildDefaultHardMacroView } from './checklistViewDefaults'
import { useTranslation } from 'react-i18next'

export interface UseViewerPresetsAndReuseParams {
  workspace: FloorplanWorkspaceData | null
  setError: import("react").Dispatch<import("react").SetStateAction<string>>
  activeIsTop: boolean
  checklistVerdicts: ChecklistVerdict[]
  auth: import("@/features/auth/useDashboardAuth").DashboardAuth
  setWorkspace: import("react").Dispatch<import("react").SetStateAction<FloorplanWorkspaceData | null>>
  checklistViews: Record<string, ChecklistViewConfig[]>
  customViews: ChecklistViewConfig[]
  ahbSramList: AhbSramEntry[]
  detail: FloorplanVersionDetail | null
  cellPackStore: CellPackStore | null
  ctsPackStore: CtsPackStore | null
  setChecklistViews: import("react").Dispatch<import("react").SetStateAction<Record<string, ChecklistViewConfig[]>>>
  setCustomViews: import("react").Dispatch<import("react").SetStateAction<ChecklistViewConfig[]>>
  activeViewerTabIdRef: import("react").RefObject<string>
  viewerTabsRef: import("react").RefObject<ViewerTabRecord[]>
  lastWindowTabIdRef: import("react").RefObject<string>
  commitViewerTabs: (nextTabs: ViewerTabRecord[], nextActiveId: string) => void
  activeChecklistView: { itemId: string; viewId: string; itemNumber: number; itemTitle: string; } | null
  setActiveChecklistView: import("react").Dispatch<import("react").SetStateAction<{ itemId: string; viewId: string; itemNumber: number; itemTitle: string; } | null>>
  applyViewConfigToViewer: (cfg: ChecklistViewConfig) => void
  activeCustomViewId: string | null
  activateViewerTabRecord: (targetTab: ViewerTabRecord, allTabs: ViewerTabRecord[], chkViewsMap: Record<string, ChecklistViewConfig[]>, customViewsList: ChecklistViewConfig[]) => void
  setAhbSramList: import("react").Dispatch<import("react").SetStateAction<AhbSramEntry[]>>
  selectedFpId: string
  overallVerdict: "PENDING" | "PASS" | "WARN" | "ACTION"
  summaryNote: string
  reviewPins: ReviewPin[]
  datapaths: DatapathFlow[]
  userBounds: UserFloorplanBound[]
  userBlockages: EditableBlockage[]
  onReviewSaved: () => void
  loadWorkspace: (signal?: AbortSignal) => Promise<void>
  setNotice: import("react").Dispatch<import("react").SetStateAction<string>>
  setReuseInitialTab: import("react").Dispatch<import("react").SetStateAction<ReuseDialogTab>>
  setReuseOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  activeChecklistBanner: { badgeLabel: string; itemTitle: string; viewIndex: number; viewCount: number; viewCaption: string; } | null
  suggestCustomViewCaption: (nextIdx: number) => string
  buildCurrentViewConfig: (newId: string, caption: string, fallbackLayers?: ChecklistViewConfig["layers"]) => ChecklistViewConfig
  inspectorTabRef: import("react").RefObject<InspectorTab>
  ctsPanelTab: CtsPanelTab
  project: import("@/features/atlas/atlasContext").AtlasProject | undefined
  selectedBlock: import("@/features/atlas/atlasContext").AtlasBlock | undefined
  setSharedViewerPresets: import("react").Dispatch<import("react").SetStateAction<ViewerPreset[]>>
  setPersonalViewerPresets: import("react").Dispatch<import("react").SetStateAction<ViewerPreset[]>>
  loadViewerPresets: (signal?: AbortSignal) => Promise<void>
  cancelPendingViewTransition: () => void
  activateWindowTab: (targetWin: ViewerTabRecord, opts?: { overrideInspectorTab?: InspectorTab; overrideCtsEnabled?: boolean; overrideCtsPanelTab?: CtsPanelTab; }) => void
  flushActiveTabSnapshot: (tabs: ViewerTabRecord[], activeId: string, opts?: { skipWindowSnapshot?: boolean; }) => { tabs: ViewerTabRecord[]; checklistViews: Record<string, ChecklistViewConfig[]>; customViews: ChecklistViewConfig[]; }
}

export function useViewerPresetsAndReuse({
  workspace,
  setError,
  activeIsTop,
  checklistVerdicts,
  auth,
  setWorkspace,
  checklistViews,
  customViews,
  ahbSramList,
  detail,
  cellPackStore,
  ctsPackStore,
  setChecklistViews,
  setCustomViews,
  activeViewerTabIdRef,
  viewerTabsRef,
  lastWindowTabIdRef,
  commitViewerTabs,
  activeChecklistView,
  setActiveChecklistView,
  applyViewConfigToViewer,
  activeCustomViewId,
  activateViewerTabRecord,
  setAhbSramList,
  selectedFpId,
  overallVerdict,
  summaryNote,
  reviewPins,
  datapaths,
  userBounds,
  userBlockages,
  onReviewSaved,
  loadWorkspace,
  setNotice,
  setReuseInitialTab,
  setReuseOpen,
  activeChecklistBanner,
  suggestCustomViewCaption,
  buildCurrentViewConfig,
  inspectorTabRef,
  ctsPanelTab,
  project,
  selectedBlock,
  setSharedViewerPresets,
  setPersonalViewerPresets,
  loadViewerPresets,
  cancelPendingViewTransition,
  activateWindowTab,
  flushActiveTabSnapshot,
}: UseViewerPresetsAndReuseParams) {
  const { t } = useTranslation()
  async function handleApplyReusedSettings(payload: ChecklistReuseApplyPayload): Promise<RebindReport> {
    if (!workspace) throw new Error(t('프로젝트 워크스페이스가 로드되지 않았습니다.'))
    const report = createEmptyRebindReport()
    setError('')

    // 1) Checklist template (TOP / Sub-block) merge or replace
    if (payload.includeTemplate && payload.template) {
      const curTop = workspace.checklist_template.top_items || []
      const curSub = workspace.checklist_template.subblock_items || []
      const srcTop = payload.template.top_items?.length ? payload.template.top_items : (payload.template.subblock_items || [])
      const srcSub = payload.template.subblock_items?.length ? payload.template.subblock_items : (payload.template.top_items || [])

      let nextTop = curTop
      let nextSub = curSub
      if (payload.templateScope === 'both' || activeIsTop) {
        if (srcTop.length) {
          const res = mergeChecklistTemplates(curTop, srcTop, payload.templateMode, activeIsTop ? checklistVerdicts : [])
          nextTop = res.items
          report.templateApplied = true
          report.templateAdded += res.added
          report.templateUpdated += res.updated
          report.templateKept += res.kept
        }
      }
      if (payload.templateScope === 'both' || !activeIsTop) {
        if (srcSub.length) {
          const res = mergeChecklistTemplates(curSub, srcSub, payload.templateMode, !activeIsTop ? checklistVerdicts : [])
          nextSub = res.items
          report.templateApplied = true
          report.templateAdded += res.added
          report.templateUpdated += res.updated
          report.templateKept += res.kept
        }
      }
      if (report.templateApplied) {
        const savedTpl = await floorplanRequest<FloorplanWorkspaceData['checklist_template']>(
          auth.request,
          `/projects/${encodeURIComponent(workspace.project_id)}/checklist-template`,
          {
            top_items: nextTop,
            subblock_items: nextSub,
            copied_from: {
              source_kind: payload.sourceKind,
              source_label: payload.sourceLabel,
              source_ref: payload.sourceRef || null,
            },
          },
        )
        setWorkspace(prev => prev ? { ...prev, checklist_template: savedTpl } : prev)
      }
    }

    // 2) Re-bind Checklist views, Custom views & AHB SRAM list to target design
    let nextChecklistViews = checklistViews
    let nextCustomViews = customViews
    let nextAhbList = ahbSramList

    if (detail?.scene && (payload.includeViews || payload.includeAhb)) {
      const targetIndex = buildTargetDesignIndex(detail.scene, cellPackStore)

      if (payload.includeViews) {
        const incomingViews = payload.checklistViews || {}
        const mergedViews: Record<string, ChecklistViewConfig[]> = { ...checklistViews }
        for (const [itemId, list] of Object.entries(incomingViews)) {
          if (!list?.length) continue
          const bounded = itemId === BIST_CHECKLIST_ITEM_ID ? list.slice(0, 1) : list
          mergedViews[itemId] = bounded.map(cfg =>
            rebindViewConfigForTarget(cfg, targetIndex, ctsPackStore, { preserveCamera: payload.preserveCamera }, report),
          )
          report.viewItemsApplied += 1
          report.viewsApplied += bounded.length
        }
        nextChecklistViews = mergedViews
        setChecklistViews(mergedViews)

        if (payload.customViews?.length) {
          const reboundCustom = payload.customViews.map(cfg =>
            rebindViewConfigForTarget(cfg, targetIndex, ctsPackStore, { preserveCamera: payload.preserveCamera }, report),
          )
          nextCustomViews = reboundCustom
          report.customViewsApplied = reboundCustom.length
          setCustomViews(reboundCustom)
        }

        // Reconcile open viewer tabs with rebound views and immediately reflect on live canvas
        const reconciledTabs: ViewerTabRecord[] = []
        let nextActiveId = activeViewerTabIdRef.current
        for (const t of viewerTabsRef.current) {
          if (t.kind === 'checklist' && t.checklistItemId && mergedViews[t.checklistItemId]?.length) {
            const updatedList = mergedViews[t.checklistItemId]
            const match = updatedList.find(v => v.id === t.checklistViewId) || updatedList[0]
            reconciledTabs.push({ ...t, checklistViewId: match.id })
          } else if (t.kind === 'custom' && payload.customViews?.length) {
            const match = nextCustomViews.find(v => v.id === t.customViewId)
            if (match) {
              reconciledTabs.push(t)
            } else if (t.id === nextActiveId) {
              nextActiveId = ''
            }
          } else {
            reconciledTabs.push(t)
          }
        }
        if (reconciledTabs.length === 0) {
          const fallbackWin = createInitialWindowTab('layout')
          reconciledTabs.push(fallbackWin)
          nextActiveId = fallbackWin.id
          lastWindowTabIdRef.current = fallbackWin.id
        } else if (!nextActiveId || !reconciledTabs.some(t => t.id === nextActiveId)) {
          nextActiveId = reconciledTabs[0].id
        }
        commitViewerTabs(reconciledTabs, nextActiveId)

        if (activeChecklistView && mergedViews[activeChecklistView.itemId]?.length) {
          const updatedList = mergedViews[activeChecklistView.itemId]
          const match = updatedList.find(v => v.id === activeChecklistView.viewId) || updatedList[0]
          if (match) {
            setActiveChecklistView(prev => prev ? { ...prev, viewId: match.id } : null)
            applyViewConfigToViewer(match)
          }
        } else if (activeCustomViewId && nextCustomViews.length) {
          const match = nextCustomViews.find(v => v.id === activeCustomViewId)
          if (match) {
            applyViewConfigToViewer(match)
          } else {
            const nextTab = reconciledTabs.find(t => t.id === nextActiveId)
            if (nextTab) activateViewerTabRecord(nextTab, reconciledTabs, mergedViews, nextCustomViews)
          }
        }
      }

      if (payload.includeAhb && payload.ahbSramList?.length) {
        nextAhbList = rebindAhbSramList(payload.ahbSramList, targetIndex, report)
        setAhbSramList(nextAhbList)
      }
    }

    // 3) Optionally persist review right away with the freshly rebound state
    if (payload.saveReviewAfter && selectedFpId) {
      await floorplanRequest(auth.request, `/versions/${encodeURIComponent(selectedFpId)}/review`, {
        overall_verdict: overallVerdict,
        summary_note: summaryNote,
        checklist: checklistVerdicts,
        review_pins: reviewPins,
        datapaths,
        ahb_sram_list: nextAhbList,
        user_bounds: userBounds,
        user_blockages: userBlockages,
        checklist_views: nextChecklistViews,
        custom_views: nextCustomViews,
      })
      onReviewSaved()
      await loadWorkspace()
    }

    setNotice(t('설정 재활용 완료 ({{sourceLabel}}): {{report}}', { sourceLabel: payload.sourceLabel, report: formatRebindSummary(report) }))
    return report
  }

  function openReuseDialog(initial: ReuseDialogTab = 'project') {
    setReuseInitialTab(initial)
    setReuseOpen(true)
  }

  function captureViewerPresetDraft(kind: ViewerPresetKind): {
    views: ViewerPresetViewEntry[]
    activeViewIndex: number
  } {
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)

    const buildSingleEntry = (): ViewerPresetViewEntry => {
      const title = curTab?.kind === 'window'
        ? curTab.title
        : (activeChecklistBanner?.viewCaption || suggestCustomViewCaption(1))
      const cfg = buildCurrentViewConfig('vp-1', title)
      return {
        title: title.trim().slice(0, 60) || 'Window 1',
        inspector_tab: normalizeViewerInspectorTab(inspectorTabRef.current),
        cts_panel_tab: normalizeViewerCtsPanelTab(ctsPanelTab),
        config: {
          ...cfg,
          layers: { ...cfg.layers, datapaths: false, reviewPins: false },
        },
      }
    }

    if (kind === 'single') {
      return { views: [buildSingleEntry()], activeViewIndex: 0 }
    }

    const winTabs = curTabs.filter(t => t.kind === 'window').slice(0, 12)
    if (winTabs.length === 0) {
      return { views: [buildSingleEntry()], activeViewIndex: 0 }
    }

    const entries: ViewerPresetViewEntry[] = winTabs.map((t, idx) => {
      const isLive = t.id === curActiveId
      const rawCfg = isLive
        ? buildCurrentViewConfig(t.id, t.title)
        : (t.viewState ?? buildDefaultHardMacroView())
      const title = t.title.trim().slice(0, 60) || `Window ${idx + 1}`
      return {
        title,
        inspector_tab: normalizeViewerInspectorTab(isLive ? inspectorTabRef.current : t.inspectorTab),
        cts_panel_tab: normalizeViewerCtsPanelTab(isLive ? ctsPanelTab : t.ctsPanelTab),
        config: {
          ...rawCfg,
          caption: title,
          layers: { ...(rawCfg.layers || {}), datapaths: false, reviewPins: false },
        },
      }
    })

    let activeIdx = winTabs.findIndex(t => t.id === curActiveId)
    if (activeIdx < 0) {
      activeIdx = winTabs.findIndex(t => t.id === lastWindowTabIdRef.current)
    }
    return { views: entries, activeViewIndex: Math.max(0, activeIdx) }
  }

  async function handleSaveViewerPreset(input: SaveViewerPresetDialogInput): Promise<ViewerPreset> {
    const trimmedName = input.name.trim()
    if (!trimmedName) throw new Error(t('프리셋 이름을 입력해 주세요.'))
    const strip = input.scope === 'shared'
    const draft = input.views && input.views.length > 0
      ? { views: input.views, activeViewIndex: input.activeViewIndex ?? 0 }
      : captureViewerPresetDraft(input.presetKind)
    const effectiveKind: ViewerPresetKind = input.presetKind === 'tabset' ? 'tabset' : 'single'
    const rawViews = effectiveKind === 'single' ? draft.views.slice(0, 1) : draft.views.slice(0, 12)
    const preparedViews = prepareViewerPresetViewsForExport(rawViews, {
      ctsPackStore,
      stripDesignSpecific: strip,
    })
    const activeIdx = clamp(draft.activeViewIndex, 0, Math.max(0, preparedViews.length - 1))

    const res = await floorplanRequest<{ preset: ViewerPreset; revision: number }>(
      auth.request,
      '/viewer-presets',
      {
        scope: input.scope,
        name: trimmedName,
        description: (input.description || '').trim(),
        preset_kind: effectiveKind,
        views: preparedViews,
        active_view_index: activeIdx,
        source_project_name: strip ? '' : (project?.name || workspace?.project_name || ''),
        source_block_name: strip ? '' : (selectedBlock?.name || ''),
      },
    )
    const saved = res.preset
    if (saved.scope === 'shared') {
      setSharedViewerPresets(prev => [saved, ...prev.filter(p => p.id !== saved.id)])
    } else {
      setPersonalViewerPresets(prev => [saved, ...prev.filter(p => p.id !== saved.id)])
    }
    setNotice(
      saved.scope === 'shared'
        ? t('팀 표준 뷰어 프리셋 \'{{name}}\'을 저장했습니다 (프로젝트별 경로·카메라 제거됨).', { name: saved.name })
        : t('뷰어 프리셋 \'{{name}}\'을 저장했습니다.', { name: saved.name }),
    )
    void loadViewerPresets()
    return saved
  }

  async function handleDeleteViewerPreset(preset: ViewerPreset): Promise<void> {
    await floorplanRequest(
      auth.request,
      `/viewer-presets/${encodeURIComponent(preset.id)}/delete`,
      { scope: preset.scope },
    )
    if (preset.scope === 'shared') {
      setSharedViewerPresets(prev => prev.filter(p => p.id !== preset.id))
    } else {
      setPersonalViewerPresets(prev => prev.filter(p => p.id !== preset.id))
    }
    setNotice(t('뷰어 프리셋 \'{{name}}\'을 삭제했습니다.', { name: preset.name }))
    void loadViewerPresets()
  }

  function handleApplyViewerPreset(
    source: { name: string; preset_kind: ViewerPresetKind; views: ViewerPresetViewEntry[]; active_view_index: number },
    mode: ViewerPresetApplyMode,
    preserveCamera: boolean,
  ): RebindReport | null {
    if (!detail?.scene || !source.views?.length) return null
    const targetIndex = buildTargetDesignIndex(detail.scene, cellPackStore)
    const { views: rebound, report, fallbackNotes } = rebindViewerPresetViews(
      source.preset_kind === 'single' ? source.views.slice(0, 1) : source.views.slice(0, 12),
      targetIndex,
      ctsPackStore,
      { preserveCamera },
    )
    if (rebound.length === 0) return null

    cancelPendingViewTransition()
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)
    const nowTag = Date.now().toString(36)
    let protectedChecklistTab = false

    const makeWindowTab = (entry: ViewerPresetViewEntry, idx: number, overrideTitle?: string): ViewerTabRecord => {
      const title = (overrideTitle || entry.title || `Window ${idx + 1}`).trim().slice(0, 60) || `Window ${idx + 1}`
      return {
        id: `win-${nowTag}-${idx}-${Math.random().toString(36).slice(2, 5)}`,
        kind: 'window',
        title,
        viewState: { ...entry.config, caption: title },
        inspectorTab: entry.inspector_tab,
        ctsPanelTab: entry.cts_panel_tab,
      }
    }

    if (source.preset_kind === 'single') {
      const entry = rebound[0]
      if (mode === 'current' && curTab?.kind === 'window') {
        const updatedWin: ViewerTabRecord = {
          ...curTab,
          viewState: { ...entry.config, caption: curTab.title },
          inspectorTab: entry.inspector_tab,
          ctsPanelTab: entry.cts_panel_tab,
        }
        const nextTabs = curTabs.map(t => (t.id === curTab.id ? updatedWin : t))
        commitViewerTabs(nextTabs, updatedWin.id)
        activateWindowTab(updatedWin)
      } else {
        if (mode === 'current' && curTab?.kind !== 'window') {
          protectedChecklistTab = true
        }
        const { tabs: flushedTabs } = flushActiveTabSnapshot(curTabs, curActiveId)
        const newWin = makeWindowTab(entry, 0, source.name)
        const nextTabs = [...flushedTabs, newWin]
        commitViewerTabs(nextTabs, newWin.id)
        activateWindowTab(newWin)
      }
    } else {
      const { tabs: flushedTabs } = flushActiveTabSnapshot(curTabs, curActiveId)
      const newWindows = rebound.map((entry, idx) => makeWindowTab(entry, idx))
      const clampedActiveIdx = clamp(source.active_view_index || 0, 0, newWindows.length - 1)
      const targetWin = newWindows[clampedActiveIdx] || newWindows[0]
      if (mode === 'append-tabs') {
        const nextTabs = [...flushedTabs, ...newWindows]
        commitViewerTabs(nextTabs, targetWin.id)
        activateWindowTab(targetWin)
      } else {
        const preservedNonWindows = flushedTabs.filter(t => t.kind !== 'window')
        const nextTabs = [...newWindows, ...preservedNonWindows]
        commitViewerTabs(nextTabs, targetWin.id)
        activateWindowTab(targetWin)
      }
    }

    setNotice(
      formatViewerPresetApplyNotice(
        source.name,
        source.preset_kind,
        mode,
        rebound.length,
        report,
        fallbackNotes,
        protectedChecklistTab,
      ),
    )
    return report
  }

  return {
    openReuseDialog,
    handleSaveViewerPreset,
    handleDeleteViewerPreset,
    handleApplyViewerPreset,
    handleApplyReusedSettings,
    captureViewerPresetDraft,
  }
}
