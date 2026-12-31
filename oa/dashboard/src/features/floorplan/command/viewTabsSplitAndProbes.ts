/**
 * Category A5 View Executor: Window Tabs, Split Panes, Workspace Scope,
 * UI Panels/Layout, Viewer Presets, Rulers, STD Utilization Probes, Tool Mode, and Snapshot Capture.
 */

import { clamp } from '@/lib/math'
import { unsavedSwitchNotice } from '@/lib/unsavedWork'
import { rectToPolygon } from '../boundCommands'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'
import type { PaneDbSource } from '../FloorplanSplitPane'
import { PRIMARY_PANE_ID } from '../splitLayout'
import {
  DEFAULT_INSTANCE_UTIL_OPTIONS,
  buildStdUtilContext,
  computeInstanceStdUtilization,
  computeRegionStdUtilization,
  pickUtilProbeColor,
  pointsBbox,
  type UtilProbeRegion,
} from '../stdUtilization'
import {
  carveRoiCornerNotch,
  ensureCcwRoi,
  insertRoiEdgeVertex,
  isPlainRectRoi,
  isRectilinearRoiPolygon,
  moveRoiCornerVertex,
  moveRoiEdge,
  removeRoiVertex,
  resetRoiToRect,
} from '../utilProbePolygon'
import type { CompareLayoutMode, FloorplanAction } from '../floorplanCommandSchema'
import {
  compileWildcardMatcher,
  findMatchingModulePaths,
  getEffectiveMacrosForPane,
  resolveComparePaneDbSource,
  resolveTargetPanes,
  resolveVersionByStepOrId,
  type FloorplanCommandHost,
} from './engineTypesAndMatchers'
import { resolveRulerPoint } from './packingAndHotspots'
import i18n from '@/lib/i18n'

export interface ViewExecutionMutableState {
  capturedSnapshotDataUrl?: string
}

export type ViewTabsSplitAndProbesActionType =
  | 'tabs.create'
  | 'tabs.select'
  | 'tabs.rename'
  | 'tabs.close'
  | 'tabs.reorder'
  | 'split.split'
  | 'split.compare'
  | 'split.focus'
  | 'split.close'
  | 'split.unsplit_all'
  | 'split.swap'
  | 'split.set_camera_sync'
  | 'split.set_pane_view'
  | 'split.set_ratio'
  | 'scope.switch_step'
  | 'scope.set_compare'
  | 'scope.select_workspace'
  | 'scope.open_home'
  | 'ui.set_inspector_tab'
  | 'ui.set_floating_panel'
  | 'ui.set_layout'
  | 'preset.apply'
  | 'ruler.measure'
  | 'ruler.clear'
  | 'ruler.set_options'
  | 'util.probe_region'
  | 'util.edit_probe'
  | 'util.clear_probes'
  | 'util.inspect_instance'
  | 'tool.set'
  | 'capture.snapshot'
  | 'view.copy_share_link'

export type ViewTabsSplitAndProbesAction = Extract<FloorplanAction, { type: ViewTabsSplitAndProbesActionType }>

const TABS_SPLIT_AND_PROBES_TYPES: ReadonlySet<FloorplanAction['type']> = new Set<ViewTabsSplitAndProbesActionType>([
  'tabs.create',
  'tabs.select',
  'tabs.rename',
  'tabs.close',
  'tabs.reorder',
  'split.split',
  'split.compare',
  'split.focus',
  'split.close',
  'split.unsplit_all',
  'split.swap',
  'split.set_camera_sync',
  'split.set_pane_view',
  'split.set_ratio',
  'scope.switch_step',
  'scope.set_compare',
  'scope.select_workspace',
  'scope.open_home',
  'ui.set_inspector_tab',
  'ui.set_floating_panel',
  'ui.set_layout',
  'preset.apply',
  'ruler.measure',
  'ruler.clear',
  'ruler.set_options',
  'util.probe_region',
  'util.edit_probe',
  'util.clear_probes',
  'util.inspect_instance',
  'tool.set',
  'capture.snapshot',
  'view.copy_share_link',
])

export function isViewTabsSplitAndProbesAction(action: FloorplanAction): action is ViewTabsSplitAndProbesAction {
  return TABS_SPLIT_AND_PROBES_TYPES.has(action.type)
}

export async function executeViewTabsSplitAndProbesAction(
  host: FloorplanCommandHost,
  action: ViewTabsSplitAndProbesAction,
  record: (ok: boolean, detail: string) => void,
  state: ViewExecutionMutableState,
): Promise<void> {
  switch (action.type) {
    /* ── Tabs ── */
    case 'tabs.create': {
      host.createWindowTab(action.title)
      record(true, i18n.t('새 Window 탭 생성{{title}}', { title: action.title ? ` ('${action.title}')` : '' }))
      return
    }

    case 'tabs.select': {
      let hit = action.tabId ? host.tabs.find(t => t.id === action.tabId) : undefined
      if (!hit && action.index !== undefined) hit = host.tabs[action.index]
      if (!hit && action.title) {
        const m = compileWildcardMatcher(action.title)
        hit = host.tabs.find(t => m(t.title))
      }
      if (!hit) {
        record(false, i18n.t('일치하는 탭을 찾지 못했습니다.'))
        return
      }
      host.selectViewerTab(hit.id)
      record(true, i18n.t('탭 \'{{title}}\' 전환', { title: hit.title }))
      return
    }

    case 'tabs.rename': {
      const active = action.tabId ? host.tabs.find(t => t.id === action.tabId) : host.tabs.find(t => t.active)
      if (!active) {
        record(false, i18n.t('이름을 변경할 탭을 찾지 못했습니다.'))
        return
      }
      host.renameViewerTab(active.id, action.title)
      record(true, i18n.t('탭 이름 → \'{{title}}\'', { title: action.title }))
      return
    }

    case 'tabs.close': {
      const targetTab = action.tabId ? host.tabs.find(t => t.id === action.tabId) : host.tabs.find(t => t.active)
      if (!targetTab || host.tabs.length <= 1) {
        record(false, i18n.t('마지막 탭은 닫을 수 없습니다.'))
        return
      }
      host.closeViewerTab(targetTab.id)
      record(true, i18n.t('탭 \'{{title}}\' 닫기', { title: targetTab.title }))
      return
    }

    case 'tabs.reorder': {
      const fromTab = action.tabId
        ? host.tabs.find(t => t.id === action.tabId)
        : (action.fromIndex !== undefined ? host.tabs[action.fromIndex] : host.tabs.find(t => t.active))
      if (!fromTab || !host.reorderViewerTabs) {
        record(false, i18n.t('순서를 변경할 탭을 찾지 못했습니다.'))
        return
      }
      const toIdx = clamp(action.toIndex, 0, Math.max(0, host.tabs.length - 1))
      host.reorderViewerTabs(fromTab.id, toIdx)
      record(true, i18n.t('탭 \'{{title}}\' → 위치 #{{toIdx}}', { title: fromTab.title, toIdx: toIdx + 1 }))
      return
    }

    /* ── Split Panes ── */
    case 'split.split': {
      const src = resolveTargetPanes(host, action.sourcePane)[0]
      const srcId = src?.paneId || host.focusedPaneId || PRIMARY_PANE_ID
      let targetFpId: string | undefined
      if (action.targetStep) {
        targetFpId = resolveVersionByStepOrId(host, action.targetStep)?.id
      }
      host.splitPane(srcId, action.axis, targetFpId)
      record(true, i18n.t('{{count}} 분할{{targetStep}}', { count: action.axis === 'row' ? i18n.t('좌우') : i18n.t('상하'), targetStep: action.targetStep ? ` (${action.targetStep.toUpperCase()})` : '' }))
      return
    }

    case 'split.compare': {
      const paneSources: PaneDbSource[] = []
      const labels: string[] = []
      for (let i = 0; i < action.panes.length; i++) {
        const resolved = resolveComparePaneDbSource(host, action.panes[i])
        if (!resolved.ok) {
          record(false, i18n.t('창 {{value}}: {{error}}', { value: i + 1, error: resolved.error }))
          return
        }
        paneSources.push(resolved.source)
        labels.push(resolved.label)
      }
      const layout: CompareLayoutMode = action.layout || (paneSources.length >= 4 ? 'grid' : 'row')
      const cameraSync = action.cameraSync !== false
      host.applyCompareLayout({ layout, cameraSync, panes: paneSources })
      const layoutLabel = layout === 'col' ? i18n.t('상하') : layout === 'grid' ? i18n.t('2×2 그리드') : i18n.t('좌우')
      const viewHints: string[] = action.panes
        .map((p): string | null => (p.ctsEnabled ? 'CTS' : p.densityMap && p.densityMap !== 'off' ? p.densityMap : null))
        .filter((v): v is string => v !== null)
      const uniqueViews = Array.from(new Set(viewHints))
      record(
        true,
        i18n.t('{{layoutLabel}} {{count}}분할 비교 ({{labels}}){{uniqueViews}}{{cameraSync}}', { layoutLabel, count: paneSources.length, labels: labels.join(' vs '), uniqueViews: uniqueViews.length ? ` ${i18n.t('· 오버레이 {{uniqueViews}}', { uniqueViews: uniqueViews.join('/') })}` : '', cameraSync: cameraSync ? ` ${i18n.t('· 카메라 동기화')}` : '' }),
      )
      return
    }

    case 'split.focus': {
      const hit = resolveTargetPanes(host, action.pane)[0]
      if (!hit) {
        record(false, i18n.t('창 \'{{pane}}\'을 찾지 못했습니다.', { pane: String(action.pane) }))
        return
      }
      host.focusPane(hit.paneId)
      record(true, i18n.t('창 {{pane}} 포커스', { pane: hit.paneNumber }))
      return
    }

    case 'split.close': {
      const hit = resolveTargetPanes(host, action.pane)[0]
      if (!hit || host.panes.length <= 1) {
        record(false, i18n.t('닫을 분할 창이 없습니다.'))
        return
      }
      host.closeSplitPane(hit.paneId)
      record(true, i18n.t('창 {{paneNumber}} 닫기', { paneNumber: hit.paneNumber }))
      return
    }

    case 'split.unsplit_all': {
      host.unsplitAll()
      record(true, i18n.t('모든 분할 해제'))
      return
    }

    case 'split.swap': {
      if (host.panes.length !== 2) {
        record(false, i18n.t('2분할 상태에서만 위치를 바꿀 수 있습니다.'))
        return
      }
      host.swapTwoPanes()
      record(true, i18n.t('분할 창 위치 교체'))
      return
    }

    case 'split.set_camera_sync': {
      host.setCameraSync(action.enabled)
      record(true, action.enabled ? i18n.t('분할 창 카메라 동기화 켜기') : i18n.t('분할 창 카메라 동기화 끄기'))
      return
    }

    case 'split.set_pane_view': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane) {
        record(false, i18n.t('대상 창을 찾지 못했습니다.'))
        return
      }
      if (host.setPaneViewMode) host.setPaneViewMode(pane.paneId, action.viewMode)
      else pane.setPaneViewMode?.(action.viewMode)
      record(true, i18n.t('창 {{paneNumber}} 뷰 모드 → {{viewMode}}', { paneNumber: pane.paneNumber, viewMode: action.viewMode === 'cts_tree' ? i18n.t('CTS 트리') : action.viewMode === 'schematic' ? 'Schematic Trace' : action.viewMode === 'top_bus' ? 'TOP Bus' : i18n.t('레이아웃') }))
      return
    }

    case 'split.set_ratio': {
      const dividers = host.splitDividers || []
      const targetBranch = action.branchId
        ? dividers.find(d => d.branchId === action.branchId)?.branchId
        : dividers[0]?.branchId
      if (!targetBranch || !host.setSplitRatio) {
        record(false, i18n.t('비율을 조정할 분할 경계선이 없습니다.'))
        return
      }
      const ratio = clamp(action.ratio, 0.2, 0.8)
      host.setSplitRatio(targetBranch, ratio)
      record(true, i18n.t('분할 비율 → {{ratio}}% : {{ratio2}}%', { ratio: Math.round(ratio * 100), ratio2: Math.round((1 - ratio) * 100) }))
      return
    }

    /* ── Workspace Scope, UI & Presets ── */
    case 'scope.switch_step': {
      const hit = resolveVersionByStepOrId(host, action.step, action.fpId)
      if (!hit) {
        record(false, i18n.t('스텝 \'{{step}}\'을 찾지 못했습니다.', { step: action.step || action.fpId || '' }))
        return
      }
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (pane && !pane.isPrimary && pane.switchFpId) {
        pane.switchFpId(hit.id)
      } else if (!host.switchPrimaryStep(hit.id)) {
        record(false, unsavedSwitchNotice())
        return
      }
      record(true, i18n.t('스텝 {{label}} 전환', { label: hit.label }))
      return
    }

    case 'scope.set_compare': {
      if (action.step === null || action.fpId === null || (!action.step && !action.fpId)) {
        host.setCompareFpId('')
        host.setDensityDeltaOn(false)
        record(true, i18n.t('비교 대상 해제'))
        return
      }
      const hit = resolveVersionByStepOrId(host, action.step, action.fpId)
      if (!hit) {
        record(false, i18n.t('비교 스텝 \'{{step}}\'을 찾지 못했습니다.', { step: action.step || action.fpId }))
        return
      }
      host.setCompareFpId(hit.id)
      record(true, i18n.t('비교 대상 → {{label}}', { label: hit.label }))
      return
    }

    case 'scope.open_home': {
      if (!host.openHome) {
        record(false, i18n.t('Floorplan 홈 기능이 연결되지 않았습니다.'))
        return
      }
      if (host.openHome()) record(true, i18n.t('Floorplan 홈(블록 선택)으로 이동'))
      else record(false, unsavedSwitchNotice())
      return
    }

    case 'scope.select_workspace': {
      if (!host.selectWorkspaceScope) {
        record(false, i18n.t('워크스페이스 전환 기능이 연결되지 않았습니다.'))
        return
      }
      let targetProjId: string | undefined
      let targetBlkId: string | undefined
      if (action.project) {
        const q = action.project.toLowerCase()
        const pHit = host.projects.find(p => p.id === action.project || p.name.toLowerCase() === q)
          || host.projects.find(p => p.name.toLowerCase().includes(q))
        if (!pHit) {
          record(false, i18n.t('프로젝트 \'{{project}}\'를 찾지 못했습니다.', { project: action.project }))
          return
        }
        targetProjId = pHit.id
        if (action.block) {
          const bq = action.block.toLowerCase()
          const bHit = pHit.blocks.find(b => b.id === action.block || b.name.toLowerCase() === bq)
            || pHit.blocks.find(b => b.name.toLowerCase().includes(bq))
          if (!bHit) {
            record(false, i18n.t('블록 \'{{block}}\'을 찾지 못했습니다.', { block: action.block }))
            return
          }
          targetBlkId = bHit.id
        }
      } else if (action.block) {
        const curProj = host.projects.find(p => p.id === host.projectId)
        const bq = action.block.toLowerCase()
        const bHit = curProj?.blocks.find(b => b.id === action.block || b.name.toLowerCase() === bq)
          || curProj?.blocks.find(b => b.name.toLowerCase().includes(bq))
        if (!bHit) {
          record(false, i18n.t('블록 \'{{block}}\'을 찾지 못했습니다.', { block: action.block }))
          return
        }
        targetBlkId = bHit.id
      }
      if (!host.selectWorkspaceScope({
        projectId: targetProjId,
        blockId: targetBlkId,
        versionGroupKey: action.version,
      })) {
        record(false, unsavedSwitchNotice())
        return
      }
      const parts = [action.project, action.block, action.version].filter(Boolean)
      record(true, i18n.t('워크스페이스 전환: {{parts}}', { parts: parts.join(' / ') }))
      return
    }

    case 'ui.set_inspector_tab': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane) {
        record(false, i18n.t('대상 창 없음'))
        return
      }
      if (!pane.isPrimary && action.tab === 'review') {
        record(false, i18n.t('분할 창에서는 체크리스트 탭을 열 수 없습니다.'))
        return
      }
      pane.setInspectorTab(action.tab)
      if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
      record(true, i18n.t('우측 패널 \'{{tab}}\' 탭 전환', { tab: action.tab }))
      return
    }

    case 'ui.set_floating_panel': {
      if (action.panel === 'nav') {
        host.setFloatingNavCollapsed(!action.open)
        record(true, i18n.t('검토 패널 {{open}}', { open: action.open ? i18n.t('펼치기') : i18n.t('접기') }))
        return
      }
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        return
      }
      pane.canvasHandle.setFloatingPanels({
        ...(action.panel === 'mod' ? { modLegendOpen: action.open } : {}),
        ...(action.panel === 'cts' ? { ctsLegendOpen: action.open } : {}),
        ...(action.panel === 'pt' ? { ptPanelOpen: action.open } : {}),
      })
      record(true, i18n.t('{{panel}} 플로팅 패널 {{open}}', { panel: action.panel.toUpperCase(), open: action.open ? i18n.t('열기') : i18n.t('접기') }))
      return
    }

    case 'ui.set_layout': {
      const notes: string[] = []
      if (action.stepProgression !== undefined) {
        host.setShowStepProgression?.(action.stepProgression)
        notes.push(i18n.t('스텝 비교 매트릭스 {{stepProgression}}', { stepProgression: action.stepProgression ? 'ON' : 'OFF' }))
      }
      if (action.inspectorWidth !== undefined) {
        host.setInspectorWidthOverride?.(action.inspectorWidth)
        notes.push(i18n.t('우측 패널 폭={{inspectorWidth}}', { inspectorWidth: action.inspectorWidth }))
      }
      if (action.reuseDialog !== undefined) {
        if (action.reuseDialog === 'close') {
          host.closeReuseDialog?.()
          notes.push(i18n.t('체크리스트/프리셋 재사용 창 닫기'))
        } else {
          host.openReuseDialog?.(action.reuseDialog)
          notes.push(i18n.t('재사용 창 열기 ({{reuseDialog}})', { reuseDialog: action.reuseDialog }))
        }
      }
      if (action.topReviewMode !== undefined) {
        const switched = host.setTopReviewMode?.(action.topReviewMode) ?? true
        notes.push(switched ? i18n.t('TOP 리뷰 모드 → {{topReviewMode}}', { topReviewMode: action.topReviewMode }) : unsavedSwitchNotice())
      }
      if (action.metricsUploadId !== undefined) {
        host.setSelectedUploadId?.(action.metricsUploadId)
        notes.push(i18n.t('Area Metrics 업로드 → {{metricsUploadId}}', { metricsUploadId: action.metricsUploadId || i18n.t('자동') }))
      }
      record(notes.length > 0, notes.join(' · ') || i18n.t('변경된 UI 레이아웃 옵션 없음'))
      return
    }

    case 'preset.apply': {
      const m = compileWildcardMatcher(action.name)
      const hit = host.viewerPresets.find(p => p.name.toLowerCase() === action.name.toLowerCase())
        || host.viewerPresets.find(p => m(p.name))
      if (!hit) {
        record(false, i18n.t('프리셋 \'{{name}}\'을 찾지 못했습니다.', { name: action.name }))
        return
      }
      host.applyViewerPreset(hit, action.mode || 'current', action.preserveCamera ?? false)
      record(true, i18n.t('뷰어 프리셋 \'{{name}}\' 적용', { name: hit.name }))
      return
    }

    /* ── Rulers ── */
    case 'ruler.measure': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.scene || !pane.canvasHandle) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        return
      }
      const macros = getEffectiveMacrosForPane(host, pane)
      const p1 = resolveRulerPoint(action.from, macros)
      const p2 = resolveRulerPoint(action.to, macros)
      if (!p1 || !p2) {
        record(false, i18n.t('룰러 시작/끝 지점 또는 매크로를 찾지 못했습니다.'))
        return
      }
      pane.canvasHandle.addRuler(p1.x, p1.y, p2.x, p2.y, { manhattan: action.manhattan })
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y)
      record(true, i18n.t('룰러 추가: {{label}} ↔ {{label2}} ({{dist}} µm)', { label: p1.label, label2: p2.label, dist: dist.toFixed(1) }))
      return
    }

    case 'ruler.clear': {
      const targets = resolveTargetPanes(host, action.pane)
      for (const p of targets) p.canvasHandle?.clearRulers()
      record(targets.length > 0, i18n.t('모든 룰러 삭제'))
      return
    }

    case 'ruler.set_options': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        return
      }
      const res = pane.canvasHandle.setRulerOptions({
        subMode: action.subMode,
        autoChop: action.autoChop,
        channelsOnly: action.channelsOnly,
        snapOn: action.snapOn,
        manhattan: action.manhattan,
        explode: action.explode,
        undo: action.undo,
        removeIndex: action.removeIndex,
      })
      record(res.ok, res.detail)
      return
    }

    /* ── STD Utilization Probes ── */
    case 'util.probe_region': {
      const primary = host.panes.find(p => p.isPrimary)
      const pts: [number, number][] = action.points?.length
        ? action.points
        : action.bbox
          ? rectToPolygon(action.bbox[0], action.bbox[1], action.bbox[2], action.bbox[3])
          : []
      if (pts.length < 3) {
        record(false, i18n.t('유효한 사각형(bbox) 또는 다각형(points) 좌표가 필요합니다.'))
        return
      }
      if (!host.setUtilProbes) {
        record(false, i18n.t('영역 STD Utilization 측정 기능이 준비되지 않았습니다.'))
        return
      }
      const prev = action.clearPrevious ? [] : (host.utilProbes || [])
      const id = `uprobe-ai-${Date.now()}-${prev.length + 1}`
      const shape = action.points?.length ? 'polygon' : 'rect'
      const label = action.label || `ROI #${prev.length + 1}`
      const nextProbe: UtilProbeRegion = {
        id,
        label,
        shape,
        points: pts,
        color: pickUtilProbeColor(prev),
        visible: true,
        source: 'ai',
      }
      host.setUtilProbes([...prev, nextProbe])
      host.setSelectedUtilProbeId?.(id)
      const bbox = pointsBbox(pts)
      if (action.focus !== false) {
        primary?.canvasHandle?.focusBbox(bbox, 0.16)
      }
      let detail = i18n.t('{{label}} 영역 등록', { label })
      if (primary?.scene) {
        const ctx = host.stdUtilContext ?? buildStdUtilContext({
          scene: primary.scene,
          cellPackStore: primary.cellPackStore,
          effectiveMacros: getEffectiveMacrosForPane(host, primary),
          effectiveBlockages: resolveEffectiveBlockages(primary.scene.regions, host.userBlockages || []).active,
        })
        const res = computeRegionStdUtilization(ctx, [pts], { cellPackStore: primary.cellPackStore, topN: 3 })
        const eff = res.effectiveUtilPct !== null ? `${res.effectiveUtilPct.toFixed(1)}%` : i18n.t('배치불가')
        const grs = res.grossUtilPct !== null ? ` (Gross ${res.grossUtilPct.toFixed(1)}%)` : ''
        detail = `${label}: Effective STD Util ${eff}${grs}`
      }
      record(true, detail)
      return
    }

    case 'util.edit_probe': {
      if (!host.setUtilProbes) {
        record(false, i18n.t('측정 영역 편집 기능이 준비되지 않았습니다.'))
        return
      }
      const cur = host.utilProbes || []
      if (!cur.length) {
        record(false, i18n.t('편집할 측정 영역이 없습니다.'))
        return
      }
      let target: UtilProbeRegion | undefined
      if (action.probeId) {
        const q = action.probeId.toLowerCase()
        target = cur.find(p => p.id.toLowerCase() === q || p.label.toLowerCase() === q)
      } else if (action.index !== undefined) {
        const idx = action.index >= 1 && action.index <= cur.length ? action.index - 1 : action.index
        target = cur[idx]
      } else if (host.selectedUtilProbeId) {
        target = cur.find(p => p.id === host.selectedUtilProbeId)
      }
      if (!target) target = cur[cur.length - 1]
      const basePts = isRectilinearRoiPolygon(target.points) ? ensureCcwRoi(target.points) : target.points
      let nextPts: [number, number][] | null = null
      let failReason = ''
      if (action.op === 'insert_vertex') {
        const ei = action.edgeIndex ?? 0
        const a = basePts[ei]
        const b = basePts[(ei + 1) % basePts.length]
        const cx = action.x ?? (a && b ? (a[0] + b[0]) * 0.5 : 0)
        const cy = action.y ?? (a && b ? (a[1] + b[1]) * 0.5 : 0)
        const res = insertRoiEdgeVertex(basePts, ei, cx, cy)
        nextPts = res ? res.points : null
        if (!nextPts) failReason = i18n.t('변이 너무 짧아 꼭짓점을 추가할 수 없습니다.')
      } else if (action.op === 'remove_vertex') {
        const res = removeRoiVertex(basePts, action.vertexIndex ?? 0)
        nextPts = res.points
        failReason = res.reason || i18n.t('꼭짓점을 제거할 수 없습니다.')
      } else if (action.op === 'carve_corner') {
        const res = carveRoiCornerNotch(basePts, action.corner || 'ne', action.fraction ?? 0.36)
        nextPts = res.points
        failReason = res.reason || i18n.t('코너 L자 깎기를 수행할 수 없습니다.')
      } else if (action.op === 'reset_rect') {
        nextPts = resetRoiToRect(basePts)
      } else if (action.op === 'move_edge') {
        const res = moveRoiEdge(basePts, action.edgeIndex ?? 0, action.coord ?? 0)
        nextPts = res.points
      } else if (action.op === 'move_vertex') {
        const res = moveRoiCornerVertex(basePts, action.vertexIndex ?? 0, action.x ?? 0, action.y ?? 0)
        nextPts = res.points
      }
      if (!nextPts) {
        record(false, failReason || i18n.t('영역 편집에 실패했습니다.'))
        return
      }
      const nextShape: 'rect' | 'polygon' = isPlainRectRoi(nextPts) ? 'rect' : 'polygon'
      const updated = cur.map(p => (p.id === target!.id ? { ...p, shape: nextShape, points: nextPts! } : p))
      host.setUtilProbes(updated)
      host.setSelectedUtilProbeId?.(target.id)
      let detail = i18n.t('{{label}} 직교 편집 ({{action}})', { label: target.label, action: action.op })
      const primary = host.panes.find(p => p.isPrimary)
      if (primary?.scene) {
        const ctx = host.stdUtilContext ?? buildStdUtilContext({
          scene: primary.scene,
          cellPackStore: primary.cellPackStore,
          effectiveMacros: getEffectiveMacrosForPane(host, primary),
          effectiveBlockages: resolveEffectiveBlockages(primary.scene.regions, host.userBlockages || []).active,
        })
        const res = computeRegionStdUtilization(ctx, [nextPts], { topN: 0, computePeak: false })
        const eff = res.effectiveUtilPct !== null ? `${res.effectiveUtilPct.toFixed(1)}%` : i18n.t('배치불가')
        detail = i18n.t('{{label}} 편집 ({{action}}): Effective STD {{eff}}', { label: target.label, action: action.op, eff })
      }
      record(true, detail)
      return
    }

    case 'util.clear_probes': {
      if (!host.setUtilProbes) {
        record(false, i18n.t('영역 STD Utilization 측정 기능이 준비되지 않았습니다.'))
        return
      }
      const cur = host.utilProbes || []
      if (action.probeId) {
        const next = cur.filter(p => p.id !== action.probeId && p.label !== action.probeId)
        host.setUtilProbes(next)
        if (host.selectedUtilProbeId === action.probeId) host.setSelectedUtilProbeId?.(null)
        record(next.length !== cur.length, next.length !== cur.length ? i18n.t('영역 \'{{probeId}}\' 삭제', { probeId: action.probeId }) : i18n.t('영역 \'{{probeId}}\'을 찾지 못했습니다.', { probeId: action.probeId }))
        return
      }
      if (action.index !== undefined) {
        if (action.index < 0 || action.index >= cur.length) {
          record(false, i18n.t('영역 인덱스({{index}})가 범위를 벗어났습니다.', { index: action.index }))
          return
        }
        const removed = cur[action.index]
        host.setUtilProbes(cur.filter((_, i) => i !== action.index))
        if (host.selectedUtilProbeId === removed.id) host.setSelectedUtilProbeId?.(null)
        record(true, i18n.t('영역 \'{{probeId}}\' 삭제', { probeId: removed.label }))
        return
      }
      host.setUtilProbes([])
      host.setSelectedUtilProbeId?.(null)
      record(true, i18n.t('측정 영역 {{count}}개 모두 삭제', { count: cur.length }))
      return
    }

    case 'util.inspect_instance': {
      if (!host.setInstanceUtilPath) {
        record(false, i18n.t('Instance STD Utilization 분석 기능이 준비되지 않았습니다.'))
        return
      }
      if (action.enabled === false) {
        host.setInstanceUtilPath(null)
        record(true, i18n.t('Instance STD Utilization 분석을 닫았습니다.'))
        return
      }
      const optPatch: Partial<typeof DEFAULT_INSTANCE_UTIL_OPTIONS> = {}
      if (action.territoryMode !== undefined) optPatch.territoryMode = action.territoryMode
      if (action.mergeRadiusUm !== undefined) optPatch.mergeRadiusUm = action.mergeRadiusUm
      if (action.outlierMaxSharePct !== undefined) optPatch.outlierMaxSharePct = action.outlierMaxSharePct
      if (action.outlierMaxCells !== undefined) optPatch.outlierMaxCells = action.outlierMaxCells
      if (action.includeOutliers !== undefined) optPatch.includeOutliers = action.includeOutliers
      if (Object.keys(optPatch).length > 0) {
        host.setInstanceUtilOptions?.(optPatch)
      }
      if (action.showTerritory !== undefined) {
        host.setShowInstanceTerritory?.(action.showTerritory)
      }
      if (action.showOutliers !== undefined) {
        host.setShowInstanceOutliers?.(action.showOutliers)
      }
      const primary = host.panes.find(p => p.isPrimary)
      let targetPath = host.instanceUtilPath || null
      if (action.path) {
        const matched = primary
          ? findMatchingModulePaths(primary, [action.path])
          : []
        targetPath = matched[0]?.path || action.path
        host.setInstanceUtilPath(targetPath)
      }
      if (!targetPath) {
        const changedOpt = Object.keys(optPatch).length > 0 || action.showTerritory !== undefined || action.showOutliers !== undefined
        record(changedOpt, changedOpt ? i18n.t('Instance STD Util 옵션 변경') : i18n.t('분석할 Instance 경로(path)를 지정하세요.'))
        return
      }
      let detail = i18n.t('Instance \'{{targetPath}}\' STD Utilization 분석', { targetPath })
      if (primary?.scene) {
        const ctx = host.stdUtilContext ?? buildStdUtilContext({
          scene: primary.scene,
          cellPackStore: primary.cellPackStore,
          effectiveMacros: getEffectiveMacrosForPane(host, primary),
          effectiveBlockages: resolveEffectiveBlockages(primary.scene.regions, host.userBlockages || []).active,
        })
        const nextOpts = { ...(host.instanceUtilOptions || DEFAULT_INSTANCE_UTIL_OPTIONS), ...optPatch }
        const res = computeInstanceStdUtilization({
          ctx,
          scene: primary.scene,
          path: targetPath,
          cellPackStore: primary.cellPackStore,
          options: nextOpts,
        })
        if (res && res.clusters.length > 0) {
          const eff = res.summary.effectiveTotalUtilPct !== null ? `${res.summary.effectiveTotalUtilPct.toFixed(1)}%` : '—'
          const slf = res.summary.effectiveSelfUtilPct !== null ? `${res.summary.effectiveSelfUtilPct.toFixed(1)}%` : '—'
          detail = i18n.t('{{name}}: Effective STD {{eff}} (자체 {{slf}} · 구역 {{clusterCount}}개 · 떨어진 셀 {{outlierCount}}곳)', { name: res.name, eff, slf, clusterCount: res.clusters.length, outlierCount: res.outliers.length })
          if (action.focusCluster !== undefined) {
            const cl = res.clusters[action.focusCluster - 1]
            if (cl) {
              host.setSelectedInstanceClusterId?.(cl.clusterId)
              primary.canvasHandle?.focusBbox(cl.bbox, 0.16)
            }
          } else if (action.path) {
            primary.canvasHandle?.focusBbox(res.summary.bbox, 0.16)
          }
        }
      }
      record(true, detail)
      return
    }

    /* ── Tool & Snapshot Capture ── */
    case 'tool.set': {
      host.setTool(action.tool)
      record(true, i18n.t('도구 모드 \'{{tool}}\' 전환', { tool: action.tool }))
      return
    }

    case 'capture.snapshot': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        return
      }
      if (action.copyToClipboard) {
        const res = await pane.canvasHandle.copyCaptureToClipboard({
          cropBboxUm: action.bbox,
          caption: action.caption,
          includeLegend: action.includeLegend,
        })
        if (res.snapshot) state.capturedSnapshotDataUrl = res.snapshot.data_url
        record(res.ok, res.detail)
        return
      }
      const shot = await pane.canvasHandle.capture({
        caption: action.caption,
        cropBboxUm: action.bbox,
        includeLegend: action.includeLegend,
      })
      if (!shot) {
        record(false, action.bbox ? i18n.t('지정 영역이 현재 화면에 없거나 스냅샷 캡처에 실패했습니다.') : i18n.t('스냅샷 캡처에 실패했습니다.'))
        return
      }
      state.capturedSnapshotDataUrl = shot.data_url
      record(true, i18n.t('{{bbox}}스냅샷 캡처 완료 ({{byteLength}} KB)', { bbox: action.bbox ? `${i18n.t('영역')} ` : '', byteLength: Math.round(shot.byte_length / 1024) }))
      return
    }

    case 'view.copy_share_link': {
      if (!host.copyShareLink) {
        record(false, i18n.t('공유 링크 핸들러가 연결되지 않았습니다.'))
        return
      }
      const res = await host.copyShareLink(action.title ? { title: action.title } : undefined)
      if (!res.ok) {
        record(false, res.error || i18n.t('공유 링크를 생성하지 못했습니다.'))
        return
      }
      const detail = res.copied
        ? i18n.t('공유 링크 복사 완료: {{url}}', { url: res.url || '' })
        : i18n.t('공유 링크 생성 완료: {{url}}', { url: res.url || '' })
      record(true, detail)
      return
    }

    default: {
      const exhaustive: never = action
      void exhaustive
    }
  }
}
