import { FloorplanContextMenu, type FloorplanContextMacroInfo, type FloorplanContextMenuState } from '../FloorplanContextMenu'
import { type SplitPaneViewMode } from '../FloorplanSplitPane'
import { type SplitAxis } from '../splitLayout'
import { ConfluencePublishDialog } from '../ConfluencePublishDialog'
import {
  ChecklistReuseDialog,
  type ChecklistReuseApplyPayload,
  type ReuseDialogTab,
  type SaveViewerPresetDialogInput,
} from '../ChecklistReuseDialog'
import { type ViewerPreset, type ViewerPresetApplyMode, type ViewerPresetKind, type ViewerPresetViewEntry } from '../viewerPresets'
import { type CtsTreeGraphMode } from '../CtsAnalyzerDock'
import { type RebindReport } from '../checklistReuse'
import { type CellPackStore } from '../cellPack'
import { type RoutingPackStore } from '../routingPack'
import { type CtsPackStore } from '../ctsPack'
import { floorplanRequest, type AhbSramEntry, type CapturedCanvasSnapshot, type ChecklistTemplateItem, type ChecklistVerdict, type ChecklistViewConfig, type ConfluenceInstanceSummary, type ConfluenceUserBoundSummary, type DatapathFlow, type EditableBlockage, type FloorplanVersionDetail, type FloorplanWorkspaceData, type MacroOrientOp, type MacroOverride, type Orient, type ReviewPin } from '../floorplanApi'
import { type BoundContainmentSummary, type UserFloorplanBound } from '../boundCommands'
import {
  OffscreenFloorplanCaptureHost,
  type OffscreenCaptureHostHandle,
} from './OffscreenCaptureHost'

export interface FloorplanReviewDialogsProps {
  contextMenu: FloorplanContextMenuState | null
  paneCount: number
  isSplit: boolean
  cameraSync: boolean
  contextMenuMeta: { hasCtsPack: boolean; hasConnectivityPack: boolean; viewMode: SplitPaneViewMode; macroContext: FloorplanContextMacroInfo | null }
  setContextMenu: import("react").Dispatch<import("react").SetStateAction<FloorplanContextMenuState | null>>
  handleContextOrientMacros: (paneId: string, targets: string[], op: MacroOrientOp, orient?: Orient) => void
  handleContextToggleLockMacros: (paneId: string, targets: string[]) => void
  handleContextResetMacros: (paneId: string, targets: string[]) => void
  handleSplitPane: (sourcePaneId: string, axis: SplitAxis, targetFpId?: string) => void
  handleOpenCtsTreeSplit: (sourcePaneId: string, axis: SplitAxis, graphMode?: CtsTreeGraphMode) => void
  handleOpenSchematicSplit: (sourcePaneId: string, axis?: SplitAxis, opts?: { target?: string; direction?: 'fanin' | 'fanout' | 'both'; depth?: number }) => void
  handleTogglePaneViewMode: (paneId: string, nextMode: SplitPaneViewMode) => void
  handleCloseSplitPane: (targetPaneId: string) => void
  handleUnsplitAll: () => void
  handleSwapTwoPanes: () => void
  handleToggleCameraSync: () => void
  handleFitPane: (paneId: string) => void
  handleFitAllPanes: () => void
  handleAddWindowTab: (customTitle?: string) => void
  detail: FloorplanVersionDetail | null
  offscreenHostRef: import("react").RefObject<OffscreenCaptureHostHandle | null>
  cellPackStore: CellPackStore | null
  ctsPackStore: CtsPackStore | null
  routingPackStore: RoutingPackStore | null
  primaryTargetLvtPct: number | null
  vtSplitLlp: boolean
  ahbSramList: AhbSramEntry[]
  userBounds: UserFloorplanBound[]
  userBlockages: EditableBlockage[]
  boundAnalyses: Map<string, BoundContainmentSummary>
  showUserBoundViolations: boolean
  overrides: Map<string, MacroOverride>
  onReviewSaved: () => void
  datapaths: DatapathFlow[]
  reviewPins: ReviewPin[]
  workspace: FloorplanWorkspaceData | null
  publishOpen: boolean
  setPublishOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  project: import("@/features/atlas/atlasContext").AtlasProject | undefined
  selectedBlock: import("@/features/atlas/atlasContext").AtlasBlock | undefined
  selectedBlockId: string
  activeIsTop: boolean
  overallVerdict: "PENDING" | "PASS" | "WARN" | "ACTION"
  setOverallVerdict: import("react").Dispatch<import("react").SetStateAction<"PENDING" | "PASS" | "WARN" | "ACTION">>
  summaryNote: string
  setSummaryNote: import("react").Dispatch<import("react").SetStateAction<string>>
  activeChecklistTpl: ChecklistTemplateItem[]
  checklistVerdicts: ChecklistVerdict[]
  setChecklistVerdicts: import("react").Dispatch<import("react").SetStateAction<ChecklistVerdict[]>>
  userBoundsSummary: ConfluenceUserBoundSummary[]
  resolvedChecklistViews: Record<string, ChecklistViewConfig[]>
  customViews: ChecklistViewConfig[]
  handleAddCustomView: (explicitCaption?: string) => ChecklistViewConfig | null
  handleRemoveCustomView: (viewId: string) => void
  handleUpdateCustomViewCaption: (viewId: string, caption: string) => void
  handleCaptureAllChecklistViews: (includedItemIds: Set<string>, onProgress?: (done: number, total: number, label: string) => void, customViewsOverride?: ChecklistViewConfig[], isCancelled?: () => boolean) => Promise<CapturedCanvasSnapshot[]>
  activeInstancesSummary: ConfluenceInstanceSummary[]
  canWrite: boolean
  auth: import("@/features/auth/useDashboardAuth").DashboardAuth
  loadWorkspace: (signal?: AbortSignal) => Promise<void>
  loadDetail: (fpId: string, signal?: AbortSignal, opts?: { forceReviewReset?: boolean; }) => Promise<void>
  reuseOpen: boolean
  setReuseOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  reuseInitialTab: ReuseDialogTab
  handleApplyReusedSettings: (payload: ChecklistReuseApplyPayload) => Promise<RebindReport>
  personalViewerPresets: ViewerPreset[]
  sharedViewerPresets: ViewerPreset[]
  viewerPresetsLoading: boolean
  canManageSharedViewerPresets: boolean
  openWindowTabCount: number
  loadViewerPresets: (signal?: AbortSignal) => Promise<void>
  handleSaveViewerPreset: (input: SaveViewerPresetDialogInput) => Promise<ViewerPreset>
  handleDeleteViewerPreset: (preset: ViewerPreset) => Promise<void>
  handleApplyViewerPreset: (source: { name: string; preset_kind: ViewerPresetKind; views: ViewerPresetViewEntry[]; active_view_index: number; }, mode: ViewerPresetApplyMode, preserveCamera: boolean) => RebindReport | null
  captureViewerPresetDraft: (kind: ViewerPresetKind) => { views: ViewerPresetViewEntry[]; activeViewIndex: number; }
}

export function FloorplanReviewDialogs({
  contextMenu,
  paneCount,
  isSplit,
  cameraSync,
  contextMenuMeta,
  setContextMenu,
  handleContextOrientMacros,
  handleContextToggleLockMacros,
  handleContextResetMacros,
  handleSplitPane,
  handleOpenCtsTreeSplit,
  handleOpenSchematicSplit,
  handleTogglePaneViewMode,
  handleCloseSplitPane,
  handleUnsplitAll,
  handleSwapTwoPanes,
  handleToggleCameraSync,
  handleFitPane,
  handleFitAllPanes,
  handleAddWindowTab,
  detail,
  offscreenHostRef,
  cellPackStore,
  ctsPackStore,
  routingPackStore,
  primaryTargetLvtPct,
  vtSplitLlp,
  ahbSramList,
  userBounds,
  userBlockages,
  boundAnalyses,
  showUserBoundViolations,
  overrides,
  onReviewSaved,
  datapaths,
  reviewPins,
  workspace,
  publishOpen,
  setPublishOpen,
  project,
  selectedBlock,
  selectedBlockId,
  activeIsTop,
  overallVerdict,
  setOverallVerdict,
  summaryNote,
  setSummaryNote,
  activeChecklistTpl,
  checklistVerdicts,
  setChecklistVerdicts,
  userBoundsSummary,
  resolvedChecklistViews,
  customViews,
  handleAddCustomView,
  handleRemoveCustomView,
  handleUpdateCustomViewCaption,
  handleCaptureAllChecklistViews,
  activeInstancesSummary,
  canWrite,
  auth,
  loadWorkspace,
  loadDetail,
  reuseOpen,
  setReuseOpen,
  reuseInitialTab,
  handleApplyReusedSettings,
  personalViewerPresets,
  sharedViewerPresets,
  viewerPresetsLoading,
  canManageSharedViewerPresets,
  openWindowTabCount,
  loadViewerPresets,
  handleSaveViewerPreset,
  handleDeleteViewerPreset,
  handleApplyViewerPreset,
  captureViewerPresetDraft,
}: FloorplanReviewDialogsProps) {
  return (
    <>
      <FloorplanContextMenu
        menu={contextMenu}
        macroContext={contextMenuMeta.macroContext}
        paneCount={paneCount}
        isSplit={isSplit}
        cameraSync={cameraSync}
        canAddWindowTab={!isSplit}
        hasCtsPack={contextMenuMeta.hasCtsPack}
        hasConnectivityPack={contextMenuMeta.hasConnectivityPack}
        paneViewMode={contextMenuMeta.viewMode}
        onClose={() => setContextMenu(null)}
        onOrientMacros={handleContextOrientMacros}
        onToggleLockMacros={handleContextToggleLockMacros}
        onResetMacros={handleContextResetMacros}
        onSplit={handleSplitPane}
        onSplitCtsTree={(paneId, axis) => handleOpenCtsTreeSplit(paneId, axis, 'latency')}
        onSplitSchematic={(paneId, axis, target) => handleOpenSchematicSplit(paneId, axis, target ? { target } : undefined)}
        onTogglePaneViewMode={handleTogglePaneViewMode}
        onClosePane={handleCloseSplitPane}
        onUnsplitAll={handleUnsplitAll}
        onSwapPanes={paneCount === 2 ? handleSwapTwoPanes : undefined}
        onToggleCameraSync={handleToggleCameraSync}
        onFitPane={handleFitPane}
        onFitAllPanes={handleFitAllPanes}
        onAddWindowTab={!isSplit ? () => handleAddWindowTab() : undefined}
      />

      {detail && detail.scene && (
        <OffscreenFloorplanCaptureHost
          hostRef={offscreenHostRef}
          scene={detail.scene}
          compareScene={detail.compare_scene}
          metrics={detail.metrics}
          cellPackStore={cellPackStore}
          ctsPackStore={ctsPackStore}
          routingPackStore={routingPackStore}
          targetLvtPct={primaryTargetLvtPct}
          vtSplitLlp={vtSplitLlp}
          ahbSramList={ahbSramList}
          userBounds={userBounds}
          userBlockages={userBlockages}
          boundAnalyses={boundAnalyses}
          showUserBoundViolations={showUserBoundViolations}
          overrides={overrides}
          datapaths={datapaths}
          reviewPins={reviewPins}
        />
      )}

      {detail && workspace && (
        <ConfluencePublishDialog
          open={publishOpen}
          onOpenChange={setPublishOpen}
          projectName={project?.name || ''}
          blockName={selectedBlock?.name || ''}
          blockId={selectedBlockId}
          fpVer={detail.fp_version.fp_ver}
          isTop={activeIsTop}
          projectConfluence={workspace.project_confluence}
          blockConfluence={workspace.block_confluence[selectedBlockId]}
          patStatus={workspace.confluence_pat}
          proposals={detail.proposals}
          extraAttachments={detail.attachments}
          publishes={detail.publishes}
          hasBist={Boolean(detail.scene?.bist_summary?.length)}
          hasDatapaths={datapaths.length > 0}
          hasMetrics={Boolean(detail.metrics)}
          overallVerdict={overallVerdict}
          onOverallVerdictChange={setOverallVerdict}
          summaryNote={summaryNote}
          onSummaryNoteChange={setSummaryNote}
          checklistTemplate={activeChecklistTpl}
          checklistVerdicts={checklistVerdicts}
          onChecklistVerdictsChange={setChecklistVerdicts}
          reviewPins={reviewPins}
          datapaths={datapaths}
          ahbSramList={ahbSramList}
          userBounds={userBounds}
          userBlockages={userBlockages}
          userBoundsSummary={userBoundsSummary}
          checklistViews={resolvedChecklistViews}
          customViews={customViews}
          onAddCustomView={handleAddCustomView}
          onRemoveCustomView={handleRemoveCustomView}
          onUpdateCustomViewCaption={handleUpdateCustomViewCaption}
          onCaptureAllChecklistViews={handleCaptureAllChecklistViews}
          activeInstancesSummary={activeInstancesSummary}
          ctsClocksSummary={ctsPackStore ? ctsPackStore.getOrderedClockSummaries() : []}
          siblingSteps={detail.sibling_steps || []}
          canWrite={canWrite}
          onSaveTargetConfig={async (scope, spaceKey, urlOrId) => {
            await floorplanRequest(auth.request, `/projects/${encodeURIComponent(workspace.project_id)}/confluence-config`, {
              block_id: scope === 'block' ? selectedBlockId : null,
              space_key: spaceKey,
              parent_url_or_id: urlOrId,
            })
            await loadWorkspace()
          }}
          onSavePat={async token => {
            if (token === null) {
              await floorplanRequest(auth.request, '/pat/remove', { expected_revision: workspace.confluence_pat.revision })
            } else {
              await floorplanRequest(auth.request, '/pat', { token, expected_revision: workspace.confluence_pat.revision })
            }
            await loadWorkspace()
          }}
          onPreview={opts => floorplanRequest(auth.request, `/versions/${encodeURIComponent(detail.fp_version.id)}/confluence-preview`, opts as unknown as Record<string, unknown>)}
          onPublish={async opts => {
            await floorplanRequest(auth.request, `/versions/${encodeURIComponent(detail.fp_version.id)}/confluence-publish`, opts as unknown as Record<string, unknown>)
            // Publishing saved the review but not moved macros, which a reset would throw away.
            onReviewSaved()
            await loadDetail(detail.fp_version.id, undefined, { forceReviewReset: overrides.size === 0 })
          }}
        />
      )}

      {workspace && (
        <ChecklistReuseDialog
          open={reuseOpen}
          onOpenChange={setReuseOpen}
          initialTab={reuseInitialTab}
          authRequest={auth.request}
          currentProjectId={workspace.project_id}
          currentProjectName={project?.name || workspace.project_name}
          currentBlockName={selectedBlock?.name || ''}
          isTop={activeIsTop}
          hasActiveVersion={Boolean(detail && detail.scene)}
          canWrite={canWrite}
          checklistTemplate={workspace.checklist_template}
          checklistVerdicts={checklistVerdicts}
          checklistViews={resolvedChecklistViews}
          customViews={customViews}
          ahbSramList={ahbSramList}
          scene={detail?.scene || null}
          cellPackStore={cellPackStore}
          ctsPackStore={ctsPackStore}
          onApplySettings={handleApplyReusedSettings}
          personalViewerPresets={personalViewerPresets}
          sharedViewerPresets={sharedViewerPresets}
          viewerPresetsLoading={viewerPresetsLoading}
          canManageSharedViewerPresets={canManageSharedViewerPresets}
          openWindowTabCount={openWindowTabCount}
          onRefreshViewerPresets={loadViewerPresets}
          onSaveViewerPreset={handleSaveViewerPreset}
          onDeleteViewerPreset={handleDeleteViewerPreset}
          onApplyViewerPreset={handleApplyViewerPreset}
          onCaptureViewerPresetDraft={captureViewerPresetDraft}
        />
      )}
    </>
  )
}
