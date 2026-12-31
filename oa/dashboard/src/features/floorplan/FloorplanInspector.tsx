import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { LoaderCircle } from 'lucide-react'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import type { CtsPanelTab } from './CtsAnalyzerDock'
import type { DriveModuleSortMode } from './densityMap'
import {
  evaluateSandboxState,
  orientedSize,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type EffectiveMacroBox,
} from './floorplanApi'
import { useInstanceCopyMenu } from './InstanceCopyContextMenu'
import type { ModuleLayer } from './moduleContours'
import { ScanAnalyzerDock } from './ScanAnalyzerDock'
import { DEFAULT_SCAN_VIEW_STATE } from './scanPack'
import { useVtTargetEditor } from './VtTargetEditor'
import { InspectorCellSearchSection, useCellNameSearch } from './inspector/InspectorCellSearchSection'
import { InspectorCtsTab } from './inspector/InspectorCtsTab'
import { InspectorLayoutHierarchySection } from './inspector/InspectorLayoutHierarchySection'
import { InspectorMacroAndBlockageSection, InspectorSelectedMacroCard } from './inspector/InspectorMacroAndBlockageSection'
import { InspectorMetricsTab } from './inspector/InspectorMetricsTab'
import { InspectorPaneBanner } from './inspector/InspectorPrimitives'
import { InspectorReviewHeaderCard, InspectorReviewSummary } from './inspector/InspectorReviewSummary'
import { InspectorReviewWizardStep } from './inspector/InspectorReviewWizardStep'
import type { FloorplanInspectorProps, InspectorTab, MacroKindFilter } from './inspector/inspectorTypes'
import { useTranslation } from 'react-i18next'

export type { FloorplanInspectorProps, InspectorTab } from './inspector/inspectorTypes'

export function FloorplanInspector(props: FloorplanInspectorProps) {
  const { t } = useTranslation()
  const {
    scene,
    cellPackStore = null,
    cellNamePackStore = null,
    cellKindFilter = 'all',
    ctsPackStore = null,
    ctsPackLoading = false,
    ctsView,
    onCtsViewChange,
    scanPackStore = null,
    scanPackLoading = false,
    scanView = DEFAULT_SCAN_VIEW_STATE,
    onScanViewChange,
    scanPanelTab = 'occ',
    onScanPanelTabChange,
    onFocusScanBbox,
    onFocusScanPoint,
    inspectorTab,
    onInspectorTabChange,
    wizardStep: wizardStepProp,
    onWizardStepChange,
    onEnterHardMacroTab,
    onEnterCtsTab,
    viewTransitionActive = false,
    onScheduleViewTransition,
    onCancelViewTransition,
    ctsPanelTab: ctsPanelTabProp,
    onCtsPanelTabChange,
    selectedInst,
    onSelectInst,
    selectedModule,
    moduleLayers,
    selectedSet,
    onSelectedSetChange,
    overrides,
    targetLvtPct = null,
    canEditTargetLvt,
    onSaveTargetLvtPct,
    vtTargetDraft: vtTargetDraftProp,
    onVtTargetDraftChange,
    vtSplitLlp: vtSplitLlpProp,
    onVtSplitLlpChange,
    checklistTemplate,
    checklistVerdicts,
    onChecklistVerdictsChange,
    blockName,
    onFocusUtilBbox,
    checklistViews = {},
    activeChecklistView = null,
    onSelectChecklistView,
    activeCustomViewId = null,
    onSaveReview,
    detailLoadSeq = 0,
    canWrite,
    linkedPaneBanner = null,
    hideReviewTab = false,
  } = props

  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDarkTheme = colorTheme === 'dark'

  const [localTab, setLocalTab] = useState<InspectorTab>('layout')
  const rawTab: InspectorTab = inspectorTab ?? localTab
  const tab: InspectorTab = hideReviewTab && rawTab === 'review' ? 'layout' : rawTab
  const setTab = (next: InspectorTab) => {
    setLocalTab(next)
    onInspectorTabChange?.(next)
  }
  // The selected-macro card opens at the top of the tab. When the pick came from the list below it,
  // scroll by the same amount so the clicked row stays under the pointer.
  const clickedRow = useRef<{ row: HTMLElement; top: number } | null>(null)
  useLayoutEffect(() => {
    const clicked = clickedRow.current
    clickedRow.current = null
    const body = clicked?.row.isConnected ? clicked.row.closest<HTMLElement>('.fp-tab-body') : null
    if (clicked && body) body.scrollTop += clicked.row.getBoundingClientRect().top - clicked.top
  }, [selectedInst])
  const [pendingTab, setPendingTab] = useState<'layout' | 'cts' | 'review' | null>(null)
  useEffect(() => {
    if (!viewTransitionActive) setPendingTab(null)
  }, [viewTransitionActive])

  // Cross-tab persistent UI/search/expansion state
  const [macroKindFilter, setMacroKindFilter] = useState<MacroKindFilter>('all')
  const [macroQuery, setMacroQuery] = useState('')
  const deferredMacroQuery = useDeferredValue(macroQuery)
  const [macroListLimit, setMacroListLimit] = useState(60)
  const [treeQuery, setTreeQuery] = useState('')
  const deferredTreeQuery = useDeferredValue(treeQuery)
  const [treeSearchLimit, setTreeSearchLimit] = useState(60)
  const [expandedChildLimits, setExpandedChildLimits] = useState<Record<string, number>>({})
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => new Set())
  const [pmkQuery, setPmkQuery] = useState('')
  const [macroListOpen, setMacroListOpen] = useState(false)
  const [blkCardOpen, setBlkCardOpen] = useState(false)

  const [ctsClockQuery, setCtsClockQuery] = useState('')
  const [ctsExpandedClocks, setCtsExpandedClocks] = useState<Record<number, boolean>>({})
  const [localCtsSubTab, setLocalCtsSubTab] = useState<CtsPanelTab>('overview')
  const activeCtsSubTab: CtsPanelTab = ctsPanelTabProp ?? localCtsSubTab
  const setCtsSubTab = (next: CtsPanelTab) => {
    setLocalCtsSubTab(next)
    onCtsPanelTabChange?.(next)
  }

  const [vtSplitLlpLocal, setVtSplitLlpLocal] = useState(false)
  const vtSplitLlp = vtSplitLlpProp ?? vtSplitLlpLocal
  const setVtSplitLlp = (next: boolean) => {
    setVtSplitLlpLocal(next)
    onVtSplitLlpChange?.(next)
  }
  const [driveModSort, setDriveModSort] = useState<DriveModuleSortMode>('impact')

  const [editingTpl, setEditingTpl] = useState(false)
  const [newItemTitle, setNewItemTitle] = useState('')
  const [newItemDesc, setNewItemDesc] = useState('')
  const [savingRev, setSavingRev] = useState(false)
  const [ahbPasteOpen, setAhbPasteOpen] = useState(false)
  const [ahbPasteText, setAhbPasteText] = useState('')
  const [localWizardStep, setLocalWizardStep] = useState<number | 'summary'>(0)
  const wizardStep: number | 'summary' = wizardStepProp ?? localWizardStep
  const setWizardStep = (next: number | 'summary') => {
    setLocalWizardStep(next)
    onWizardStepChange?.(next)
  }

  useEffect(() => { setTreeSearchLimit(60) }, [deferredTreeQuery, cellPackStore])
  useEffect(() => { setExpandedChildLimits({}) }, [cellPackStore])
  useEffect(() => { setMacroListLimit(60) }, [deferredMacroQuery, macroKindFilter, scene])

  useEffect(() => {
    if (!ctsPackStore) return
    const init: Record<number, boolean> = {}
    const maxAutoDepth = ctsPackStore.index.clocks.length <= 12 ? 1 : 0
    for (const ck of ctsPackStore.index.clocks) {
      const dep = ctsPackStore.clockDepthById.get(ck.id) ?? 0
      if ((ctsPackStore.childClockIdsById.get(ck.id)?.length ?? 0) > 0 && dep <= maxAutoDepth) init[ck.id] = true
    }
    setCtsExpandedClocks(init)
  }, [ctsPackStore])

  useEffect(() => {
    if (!ctsPackStore || ctsView?.clockId === null || ctsView?.clockId === undefined) return
    const chain = ctsPackStore.getClockAncestorChain(ctsView.clockId)
    if (chain.length <= 1) return
    setCtsExpandedClocks(prev => {
      let changed = false
      const next = { ...prev }
      for (let i = 0; i < chain.length - 1; i++) {
        if (!next[chain[i].id]) { next[chain[i].id] = true; changed = true }
      }
      return changed ? next : prev
    })
  }, [ctsPackStore, ctsView?.clockId])

  const cellSearch = useCellNameSearch({ cellNamePackStore, cellKindFilter, selectedModule })
  const vtEditor = useVtTargetEditor({
    targetLvtPct,
    resetKey: `${blockName ?? ''}\0${scene?.design_name ?? ''}`,
    canEditTargetLvt,
    canWrite,
    onSaveTargetLvtPct,
    liveTargetLvtPct: vtTargetDraftProp,
    onLiveTargetLvtPctChange: onVtTargetDraftChange,
  })
  const copyMenu = useInstanceCopyMenu()

  const hierSep = cellPackStore?.index.hier_separator || cellNamePackStore?.index.hier_separator || '/'
  const cellNameSep = cellNamePackStore?.index.hier_separator || hierSep
  const liveSandbox = useMemo(() => (scene ? evaluateSandboxState(scene, overrides) : null), [scene, overrides])
  const moduleLayerByPath = useMemo(() => {
    const map = new Map<string, ModuleLayer>()
    for (let i = 0; i < moduleLayers.length; i++) map.set(moduleLayers[i].path, moduleLayers[i])
    return map
  }, [moduleLayers])

  const focusBboxOnCanvas = (bbox: [number, number, number, number], pad = 0.25) => {
    if (onFocusScanBbox) onFocusScanBbox(bbox, pad)
    else onFocusUtilBbox?.(bbox)
  }

  const selectMacroFromInspector = (instName: string, toggle = false) => {
    if (toggle && onSelectedSetChange) {
      const next = new Set(selectedSet.size > 0 ? selectedSet : (selectedInst ? [selectedInst] : []))
      if (next.has(instName)) next.delete(instName)
      else next.add(instName)
      onSelectedSetChange(next)
      onSelectInst(next.has(instName) ? instName : ([...next][0] || ''))
      return
    }
    if (onSelectedSetChange) onSelectedSetChange(instName ? new Set([instName]) : new Set())
    onSelectInst(instName)
  }

  const focusMacroOnCanvas = (m: EffectiveMacroBox, toggle = false) => {
    selectMacroFromInspector(m.inst_name, toggle)
    if (!toggle) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      focusBboxOnCanvas([m.llx, m.lly, m.llx + ow, m.lly + oh], 0.35)
    }
  }

  const verdictMap = useMemo(() => new Map(checklistVerdicts.map(v => [v.item_id, v])), [checklistVerdicts])
  const activeItems = useMemo(() => checklistTemplate.filter(i => i.active), [checklistTemplate])
  const completedCount = useMemo(
    () => activeItems.filter(i => {
      const c = verdictMap.get(i.id)
      return Boolean(c && (c.verdict !== 'PENDING' || c.comment.trim()))
    }).length,
    [activeItems, verdictMap],
  )
  const safeWizardStep: number | 'summary' =
    wizardStep === 'summary' ? 'summary' : activeItems.length === 0 ? 'summary' : Math.min(wizardStep, activeItems.length - 1)

  const updateChecklistItem = (item: ChecklistTemplateItem, patch: Partial<ChecklistVerdict>) => {
    const cur = verdictMap.get(item.id) || {
      item_id: item.id,
      title: item.title,
      description: item.description,
      verdict: 'PENDING' as const,
      comment: '',
      include_in_export: true,
    }
    const updated = { ...cur, title: item.title, description: item.description, ...patch }
    onChecklistVerdictsChange([...checklistVerdicts.filter(v => v.item_id !== item.id), updated])
  }

  function goToChecklistStep(target: number | 'summary', opts?: { skipHardMacroSnapshot?: boolean; immediate?: boolean }) {
    if (target === 'summary') {
      onCancelViewTransition?.()
      setWizardStep('summary')
      return
    }
    const item = activeItems[target]
    if (!opts?.skipHardMacroSnapshot && item && safeWizardStep === target && activeChecklistView?.itemId === item.id) return
    const applyStep = () => {
      setWizardStep(target)
      const curItem = activeItems[target]
      if (!curItem || !onSelectChecklistView) return
      const views = checklistViews[curItem.id] || []
      const viewId = (activeChecklistView?.itemId === curItem.id ? activeChecklistView.viewId : views[0]?.id) || 'v1'
      onSelectChecklistView(curItem.id, viewId, target + 1, curItem.title, { ...opts, matchAnyItemTab: true })
    }
    if (!opts?.immediate && onScheduleViewTransition) {
      onScheduleViewTransition(t('체크리스트 #{{target}} 불러오는 중…', { target: target + 1 }), applyStep)
    } else {
      applyStep()
    }
  }

  const lastHandledDetailLoadSeqRef = useRef(detailLoadSeq)
  useEffect(() => {
    if (detailLoadSeq === lastHandledDetailLoadSeqRef.current) return
    lastHandledDetailLoadSeqRef.current = detailLoadSeq
    if (tab === 'review' && safeWizardStep !== 'summary' && activeItems[safeWizardStep]) {
      goToChecklistStep(safeWizardStep, { skipHardMacroSnapshot: true, immediate: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-apply active checklist view when a new version detail loads
  }, [detailLoadSeq])

  const triggerSaveReview = async () => {
    setSavingRev(true)
    // The page has already shown the error.
    try { await onSaveReview() } catch { /* stays marked unsaved */ } finally { setSavingRev(false) }
  }

  return (
    <aside className="fp-inspector" aria-label={t('Floorplan 검토 패널')}>
      {linkedPaneBanner && <InspectorPaneBanner banner={linkedPaneBanner} />}
      <div className="fp-inspector-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'layout'}
          onClick={() => {
            const enterHardMacro = () => {
              setPendingTab(null)
              if (onEnterHardMacroTab) {
                setLocalTab('layout')
                onEnterHardMacroTab()
              } else {
                setTab('layout')
                if (ctsView?.enabled && onCtsViewChange) onCtsViewChange({ ...ctsView, enabled: false })
              }
            }
            const needsRestore = Boolean(tab === 'review' || tab === 'cts' || ctsView?.enabled || activeChecklistView || activeCustomViewId)
            if (tab !== 'layout' && needsRestore && onScheduleViewTransition) {
              setPendingTab('layout')
              onScheduleViewTransition(t('Hard Macro 뷰 복원 중…'), enterHardMacro)
            } else {
              onCancelViewTransition?.()
              enterHardMacro()
            }
          }}
        >
          <span className="fp-tab-label">
            {pendingTab === 'layout' && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
            Hard Macro
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'cts'}
          onClick={() => {
            const enterCts = () => {
              setPendingTab(null)
              if (onEnterCtsTab) {
                setLocalTab('cts')
                onEnterCtsTab()
              } else {
                setTab('cts')
                if (ctsPackStore && ctsView && !ctsView.enabled && onCtsViewChange) onCtsViewChange({ ...ctsView, enabled: true })
              }
            }
            const needsCtsTransition = Boolean(ctsPackStore && (!ctsView?.enabled || Boolean(activeChecklistView && !activeChecklistView.itemId.startsWith('cts_'))))
            if (tab !== 'cts' && needsCtsTransition && onScheduleViewTransition) {
              setPendingTab('cts')
              onScheduleViewTransition(t('CTS 뷰 불러오는 중…'), enterCts)
            } else {
              onCancelViewTransition?.()
              enterCts()
            }
          }}
        >
          <span className="fp-tab-label">
            {((ctsPackLoading && !ctsPackStore) || pendingTab === 'cts') && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
            CTS · Clock{ctsPackStore ? ` (${ctsPackStore.index.totals.clock_count})` : ''}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'scan'}
          onClick={() => {
            onCancelViewTransition?.()
            setPendingTab(null)
            setTab('scan')
            if (scanPackStore && !scanView.enabled && onScanViewChange) onScanViewChange({ enabled: true })
          }}
        >
          <span className="fp-tab-label">
            {scanPackLoading && !scanPackStore && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
            Scan{scanPackStore ? ` (${scanPackStore.index.totals.occ_count || scanPackStore.index.totals.chain_count})` : ''}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'metrics'}
          onClick={() => {
            onCancelViewTransition?.()
            setPendingTab(null)
            setTab('metrics')
          }}
        >
          Area · LVT
        </button>
        {!hideReviewTab && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'review'}
            onClick={() => {
              const targetItem = safeWizardStep !== 'summary' ? activeItems[safeWizardStep] : null
              const needsViewSwitch = Boolean(targetItem && activeChecklistView?.itemId !== targetItem.id)
              const enterReview = () => {
                setPendingTab(null)
                setTab('review')
                if (safeWizardStep !== 'summary' && activeItems[safeWizardStep]) {
                  const it = activeItems[safeWizardStep]
                  if (activeChecklistView?.itemId !== it.id) goToChecklistStep(safeWizardStep, { immediate: true })
                }
              }
              if (tab !== 'review' && needsViewSwitch && onScheduleViewTransition) {
                setPendingTab('review')
                onScheduleViewTransition(t('체크리스트 불러오는 중…'), enterReview)
              } else {
                onCancelViewTransition?.()
                enterReview()
              }
            }}
          >
            <span className="fp-tab-label">
              {pendingTab === 'review' && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
              {t('체크리스트 ({{completedCount}}/{{activeItemCount}})', { completedCount, activeItemCount: activeItems.length })}
            </span>
          </button>
        )}
      </div>

      {tab === 'layout' && (
        <div
          className="fp-tab-body"
          onClickCapture={event => {
            const row = (event.target as HTMLElement).closest<HTMLElement>('.fp-macro-list-row')
            clickedRow.current = row && { row, top: row.getBoundingClientRect().top }
          }}
        >
          <InspectorSelectedMacroCard inspectorProps={props} liveSandbox={liveSandbox} />
          <InspectorLayoutHierarchySection
            inspectorProps={props}
            hierSep={hierSep}
            cellNameSep={cellNameSep}
            liveSandbox={liveSandbox}
            moduleLayerByPath={moduleLayerByPath}
            treeQuery={treeQuery}
            onTreeQueryChange={setTreeQuery}
            treeSearchLimit={treeSearchLimit}
            onTreeSearchLimitChange={setTreeSearchLimit}
            expandedChildLimits={expandedChildLimits}
            onExpandedChildLimitsChange={setExpandedChildLimits}
            expandedNodes={expandedNodes}
            onExpandedNodesChange={setExpandedNodes}
            pmkQuery={pmkQuery}
            onPmkQueryChange={setPmkQuery}
            focusBboxOnCanvas={focusBboxOnCanvas}
            focusMacroOnCanvas={focusMacroOnCanvas}
            onHandoffQueryToCellSearch={cellSearch.handoffQueryToCellSearch}
            openCopyMenu={copyMenu.openMenu}
          />
          <InspectorCellSearchSection
            inspectorProps={props}
            cellNameSep={cellNameSep}
            moduleLayerByPath={moduleLayerByPath}
            focusBboxOnCanvas={focusBboxOnCanvas}
            openCopyMenu={copyMenu.openMenu}
            search={cellSearch}
          />
          <InspectorMacroAndBlockageSection
            inspectorProps={props}
            liveSandbox={liveSandbox}
            hierSep={hierSep}
            moduleLayerByPath={moduleLayerByPath}
            macroKindFilter={macroKindFilter}
            onMacroKindFilterChange={setMacroKindFilter}
            macroQuery={macroQuery}
            onMacroQueryChange={setMacroQuery}
            macroListLimit={macroListLimit}
            onMacroListLimitChange={setMacroListLimit}
            macroListOpen={macroListOpen}
            onMacroListOpenChange={setMacroListOpen}
            blkCardOpen={blkCardOpen}
            onBlkCardOpenChange={setBlkCardOpen}
            focusMacroOnCanvas={focusMacroOnCanvas}
            openCopyMenu={copyMenu.openMenu}
          />
        </div>
      )}

      {tab === 'cts' && (
        <InspectorCtsTab
          inspectorProps={props}
          isDarkTheme={isDarkTheme}
          activeCtsSubTab={activeCtsSubTab}
          onCtsSubTabChange={setCtsSubTab}
          ctsClockQuery={ctsClockQuery}
          onCtsClockQueryChange={setCtsClockQuery}
          ctsExpandedClocks={ctsExpandedClocks}
          onCtsExpandedClocksChange={setCtsExpandedClocks}
          selectMacroFromInspector={selectMacroFromInspector}
        />
      )}

      {tab === 'scan' && (
        <div className="fp-tab-body">
          <ScanAnalyzerDock
            scanPackStore={scanPackStore}
            loading={scanPackLoading}
            scanView={scanView}
            activeTab={scanPanelTab}
            onTabChange={next => onScanPanelTabChange?.(next)}
            onChangeScanView={patch => onScanViewChange?.(patch)}
            onFocusBbox={(bbox, pad) => onFocusScanBbox?.(bbox, pad)}
            onFocusPoint={(x, y, mz) => onFocusScanPoint?.(x, y, mz)}
          />
        </div>
      )}

      {tab === 'metrics' && (
        <InspectorMetricsTab
          inspectorProps={props}
          vtEditor={vtEditor}
          vtSplitLlp={vtSplitLlp}
          onVtSplitLlpChange={setVtSplitLlp}
          driveModSort={driveModSort}
          onDriveModSortChange={setDriveModSort}
        />
      )}

      {tab === 'review' && (
        <div className="fp-tab-body fp-wiz-body">
          <InspectorReviewHeaderCard
            inspectorProps={props}
            activeItems={activeItems}
            completedCount={completedCount}
            verdictMap={verdictMap}
            safeWizardStep={safeWizardStep}
            onGoToStep={target => goToChecklistStep(target)}
            savingRev={savingRev}
            onTriggerSaveReview={triggerSaveReview}
            editingTpl={editingTpl}
            onEditingTplChange={setEditingTpl}
            newItemTitle={newItemTitle}
            onNewItemTitleChange={setNewItemTitle}
            newItemDesc={newItemDesc}
            onNewItemDescChange={setNewItemDesc}
          />
          {safeWizardStep !== 'summary' && activeItems[safeWizardStep] ? (
            <InspectorReviewWizardStep
              inspectorProps={props}
              stepIndex={safeWizardStep}
              activeItems={activeItems}
              verdictMap={verdictMap}
              onUpdateChecklistItem={updateChecklistItem}
              onGoToStep={goToChecklistStep}
              liveSandbox={liveSandbox}
              isDarkTheme={isDarkTheme}
              selectMacroFromInspector={selectMacroFromInspector}
              ahbPasteOpen={ahbPasteOpen}
              onAhbPasteOpenChange={setAhbPasteOpen}
              ahbPasteText={ahbPasteText}
              onAhbPasteTextChange={setAhbPasteText}
            />
          ) : (
            <InspectorReviewSummary
              inspectorProps={props}
              activeItems={activeItems}
              completedCount={completedCount}
              verdictMap={verdictMap}
              onGoToStep={target => goToChecklistStep(target)}
              savingRev={savingRev}
              onTriggerSaveReview={triggerSaveReview}
            />
          )}
        </div>
      )}
      {copyMenu.portalNode}
    </aside>
  )
}
