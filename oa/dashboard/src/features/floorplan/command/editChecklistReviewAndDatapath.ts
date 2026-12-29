/**
 * Category B3 Edit Executor: Review & Checklist Assistance (`review.*`, `checklist.*`),
 * AHB SRAM Management (`ahb.manage`), Data-Path / Mermaid (`datapath.*`),
 * Confluence Dialog (`confluence.open`), and Review/Checklist Tier-2 Saves.
 */

import {
  BIST_CHECKLIST_ITEM_ID,
  DEFAULT_SUBBLOCK_CHECKLIST_ITEMS,
  DEFAULT_TOP_CHECKLIST_ITEMS,
  detectAhbSramsFromScene,
  type ChecklistTemplateItem,
  type DatapathFlow,
  type ReviewPin,
} from '../floorplanApi'
import { fetchMacroDataflow } from '../flylinePack'
import {
  DEFAULT_FLOW_STEP_MODE,
  FLOW_STEP_MODE_LABEL,
  FLOW_STEP_UNIT_LABEL,
  FLOW_VIEW_LABEL,
  buildDataFlowStepPlan,
  clampFlowStep,
  confirmGuesses,
  currentFlowView,
  replaceNodeLayers,
  resolveMermaidToFloorplan,
  withMermaidDirective,
} from '../mermaidDataPath'
import { MODULE_PALETTE } from '../moduleContours'
import type { FloorplanAction } from '../floorplanCommandSchema'
import type { EditExecutionMutableState } from './editBoundsAndBlockages'
import {
  compileWildcardMatcher,
  findMatchingMacros,
  getEffectiveMacrosForPane,
  type FloorplanCommandHost,
} from './engineTypesAndMatchers'
import { dataflowToMermaid } from './macroDataflow'
import {
  resolveChecklistItemForCommand,
  resolveCustomViewForCommand,
  resolveViewInChecklistItem,
  waitForPostRenderFlush,
} from './undoSnapshot'

export type EditChecklistReviewAndDatapathActionType =
  | 'review.select_step'
  | 'checklist.open_view'
  | 'checklist.add_view'
  | 'checklist.rename_view'
  | 'checklist.remove_view'
  | 'checklist.reset_view'
  | 'checklist.add_custom_view'
  | 'checklist.open_custom_view'
  | 'checklist.rename_custom_view'
  | 'checklist.remove_custom_view'
  | 'review.add_pin'
  | 'review.manage_pin'
  | 'review.set_verdict'
  | 'review.set_summary'
  | 'ahb.manage'
  | 'datapath.manage'
  | 'datapath.import_mermaid'
  | 'confluence.open'

export type EditChecklistReviewAndDatapathAction = Extract<
  FloorplanAction,
  { type: EditChecklistReviewAndDatapathActionType }
>

const CHECKLIST_REVIEW_AND_DATAPATH_TYPES: ReadonlySet<FloorplanAction['type']> = new Set<
  EditChecklistReviewAndDatapathActionType
>([
  'review.select_step',
  'checklist.open_view',
  'checklist.add_view',
  'checklist.rename_view',
  'checklist.remove_view',
  'checklist.reset_view',
  'checklist.add_custom_view',
  'checklist.open_custom_view',
  'checklist.rename_custom_view',
  'checklist.remove_custom_view',
  'review.add_pin',
  'review.manage_pin',
  'review.set_verdict',
  'review.set_summary',
  'ahb.manage',
  'datapath.manage',
  'datapath.import_mermaid',
  'confluence.open',
])

export function isEditChecklistReviewAndDatapathAction(
  action: FloorplanAction,
): action is EditChecklistReviewAndDatapathAction {
  return CHECKLIST_REVIEW_AND_DATAPATH_TYPES.has(action.type)
}

export async function executeEditChecklistReviewAndDatapathAction(
  host: FloorplanCommandHost,
  action: EditChecklistReviewAndDatapathAction,
  record: (ok: boolean, detail: string) => void,
  state: EditExecutionMutableState,
): Promise<void> {
  switch (action.type) {
    case 'review.select_step': {
      const primary = host.panes.find(p => p.isPrimary)
      if (primary) primary.setInspectorTab('review')
      if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
      if (action.summary) {
        host.setWizardStep('summary')
        record(true, '체크리스트 요약 화면으로 이동')
        break
      }
      const resolvedItem = resolveChecklistItemForCommand(host, {
        stepIndex: action.stepIndex,
        itemId: action.itemId,
        itemQuery: action.itemQuery,
      })
      if (resolvedItem) {
        const targetView = resolveViewInChecklistItem(host, resolvedItem, {}, true)
        if (action.openView !== false && targetView) {
          host.selectChecklistView(resolvedItem.id, targetView.id, resolvedItem.number, resolvedItem.title)
          record(true, `체크리스트 #${resolvedItem.number} '${resolvedItem.title}' 뷰 열기`)
        } else {
          host.setWizardStep(resolvedItem.number - 1)
          record(true, `체크리스트 #${resolvedItem.number} (${resolvedItem.title}) 이동`)
        }
        break
      }
      let idx = action.stepIndex !== undefined ? action.stepIndex - 1 : -1
      if (idx < 0 && action.itemId) {
        idx = state.workingChecklistVerdicts.findIndex(v => v.item_id === action.itemId)
      }
      if (idx < 0 || idx >= state.workingChecklistVerdicts.length) {
        record(false, '해당 체크리스트 항목을 찾지 못했습니다.')
        break
      }
      host.setWizardStep(idx)
      record(true, `체크리스트 #${idx + 1} (${state.workingChecklistVerdicts[idx].title}) 이동`)
      break
    }

    case 'checklist.open_view': {
      const item = resolveChecklistItemForCommand(host, {
        stepIndex: action.stepIndex,
        itemId: action.itemId,
        itemQuery: action.itemQuery,
      })
      if (!item) {
        record(false, '열려는 체크리스트 항목을 찾지 못했습니다.')
        break
      }
      const vw = resolveViewInChecklistItem(
        host,
        item,
        { viewId: action.viewId, viewIndex: action.viewIndex, viewCaption: action.viewCaption },
        false,
      )
      if (!vw) {
        record(false, `체크리스트 #${item.number}에서 요청한 뷰를 찾지 못했습니다. (현재 ${item.views.length}개)`)
        break
      }
      if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
      host.selectChecklistView(item.id, vw.id, item.number, item.title)
      record(true, `체크리스트 #${item.number} 뷰 #${vw.index} '${vw.caption}' 열기`)
      break
    }

    case 'checklist.add_view': {
      const item = resolveChecklistItemForCommand(host, {
        stepIndex: action.stepIndex,
        itemId: action.itemId,
        itemQuery: action.itemQuery,
      })
      if (!item) {
        record(false, '뷰를 추가할 체크리스트 항목을 찾지 못했습니다. (항목 번호나 이름을 함께 지정해 주세요.)')
        break
      }
      if (item.id === BIST_CHECKLIST_ITEM_ID) {
        record(false, 'BIST Group 체크리스트 항목은 단일 뷰만 유지하므로 추가 뷰를 생성할 수 없습니다.')
        break
      }
      if (state.hasPriorApplied()) {
        await waitForPostRenderFlush()
      }
      if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
      const created = host.addChecklistView(item.id, item.number, item.title, action.caption)
      if (!created) {
        record(false, `체크리스트 #${item.number}에 새 뷰를 추가하지 못했습니다.`)
        break
      }
      record(true, `체크리스트 #${item.number} (${item.title}) 새 뷰 '${created.caption}' 추가 (Undo 가능)`)
      break
    }

    case 'checklist.rename_view': {
      const item = resolveChecklistItemForCommand(host, {
        stepIndex: action.stepIndex,
        itemId: action.itemId,
        itemQuery: action.itemQuery,
      })
      if (!item) {
        record(false, '이름을 변경할 체크리스트 항목을 찾지 못했습니다.')
        break
      }
      const vw = resolveViewInChecklistItem(
        host,
        item,
        { viewId: action.viewId, viewIndex: action.viewIndex },
        true,
      )
      if (!vw) {
        record(false, `체크리스트 #${item.number}에서 이름을 변경할 뷰를 찾지 못했습니다.`)
        break
      }
      host.updateChecklistViewCaption(item.id, vw.id, action.caption)
      record(true, `체크리스트 #${item.number} 뷰 #${vw.index} 이름 → '${action.caption}'`)
      break
    }

    case 'checklist.remove_view': {
      const item = resolveChecklistItemForCommand(host, {
        stepIndex: action.stepIndex,
        itemId: action.itemId,
        itemQuery: action.itemQuery,
      })
      if (!item) {
        record(false, '뷰를 삭제할 체크리스트 항목을 찾지 못했습니다.')
        break
      }
      if (item.views.length <= 1) {
        record(false, `체크리스트 #${item.number}의 마지막 기본 뷰는 삭제할 수 없습니다.`)
        break
      }
      const vw = resolveViewInChecklistItem(
        host,
        item,
        { viewId: action.viewId, viewIndex: action.viewIndex, viewCaption: action.viewCaption },
        true,
      )
      if (!vw) {
        record(false, `체크리스트 #${item.number}에서 삭제할 뷰를 찾지 못했습니다.`)
        break
      }
      host.removeChecklistView(item.id, vw.id)
      record(true, `체크리스트 #${item.number} 뷰 #${vw.index} '${vw.caption}' 삭제 (Undo 가능)`)
      break
    }

    case 'checklist.reset_view': {
      const item = resolveChecklistItemForCommand(host, {
        stepIndex: action.stepIndex,
        itemId: action.itemId,
        itemQuery: action.itemQuery,
      })
      if (!item) {
        record(false, '초기화할 체크리스트 항목을 찾지 못했습니다.')
        break
      }
      const vw = resolveViewInChecklistItem(
        host,
        item,
        { viewId: action.viewId, viewIndex: action.viewIndex },
        true,
      )
      if (!vw) {
        record(false, `체크리스트 #${item.number}에서 초기화할 뷰를 찾지 못했습니다.`)
        break
      }
      host.resetChecklistView(item.id, vw.id, item.number, item.title)
      record(true, `체크리스트 #${item.number} 뷰 #${vw.index} 기본값으로 초기화`)
      break
    }

    case 'checklist.add_custom_view': {
      if (host.customViews.length >= 16) {
        record(false, '요약 추가 뷰는 최대 16개까지 등록할 수 있습니다.')
        break
      }
      if (state.hasPriorApplied()) {
        await waitForPostRenderFlush()
      }
      if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
      const created = host.addCustomView(action.caption)
      if (!created) {
        record(false, '요약 추가 뷰를 등록하지 못했습니다.')
        break
      }
      record(true, `Confluence 요약 추가 뷰 '${created.caption}' 등록 (Undo 가능)`)
      break
    }

    case 'checklist.open_custom_view': {
      const hit = resolveCustomViewForCommand(
        host,
        { viewId: action.viewId, viewIndex: action.viewIndex, caption: action.caption },
        false,
      )
      if (!hit) {
        record(false, '열려는 요약 추가 뷰를 찾지 못했습니다.')
        break
      }
      if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
      host.selectCustomView(hit.view.id)
      record(true, `요약 추가 뷰 #${hit.index} '${hit.view.caption}' 열기`)
      break
    }

    case 'checklist.rename_custom_view': {
      const hit = resolveCustomViewForCommand(
        host,
        { viewId: action.viewId, viewIndex: action.viewIndex, caption: action.targetCaption },
        true,
      )
      if (!hit) {
        record(false, '이름을 변경할 요약 추가 뷰를 찾지 못했습니다.')
        break
      }
      host.updateCustomViewCaption(hit.view.id, action.caption)
      record(true, `요약 추가 뷰 #${hit.index} 이름 → '${action.caption}'`)
      break
    }

    case 'checklist.remove_custom_view': {
      const hit = resolveCustomViewForCommand(
        host,
        { viewId: action.viewId, viewIndex: action.viewIndex, caption: action.caption },
        true,
      )
      if (!hit) {
        record(false, '삭제할 요약 추가 뷰를 찾지 못했습니다.')
        break
      }
      host.removeCustomView(hit.view.id)
      record(true, `요약 추가 뷰 #${hit.index} '${hit.view.caption}' 삭제 (Undo 가능)`)
      break
    }

    case 'review.add_pin': {
      const nextNum = state.workingReviewPins.reduce((acc, p) => Math.max(acc, p.number), 0) + 1
      const newPin: ReviewPin = {
        id: `pin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        number: nextNum,
        x: Number(action.x.toFixed(2)),
        y: Number(action.y.toFixed(2)),
        severity: action.severity || 'ACTION',
        title: action.title,
        comment: action.comment || '',
        resolved: false,
      }
      state.workingReviewPins = [...state.workingReviewPins, newPin]
      host.setReviewPins(state.workingReviewPins)
      const primary = host.panes.find(p => p.isPrimary)
      if (primary?.canvasHandle) {
        const cur = primary.canvasHandle.getViewState()
        if (!cur.layers.reviewPins) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, reviewPins: true } })
        primary.canvasHandle.focusPoint(newPin.x, newPin.y, 2.0)
      }
      record(true, `리뷰 핀 #${nextNum} '${newPin.title}' 추가 (미저장 초안)`)
      break
    }

    case 'review.manage_pin': {
      const target = action.target
      const hit = state.workingReviewPins.find(p =>
        p.id === String(target)
        || (typeof target === 'number' && p.number === target)
        || (!Number.isNaN(Number(target)) && p.number === Number(target))
        || p.title.toLowerCase().includes(String(target).toLowerCase()),
      )
      if (!hit) {
        record(false, `리뷰 핀 '${String(target)}'를 찾지 못했습니다.`)
        break
      }
      if (action.operation === 'focus') {
        const primary = host.panes.find(p => p.isPrimary)
        if (primary?.canvasHandle) {
          const cur = primary.canvasHandle.getViewState()
          if (!cur.layers.reviewPins) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, reviewPins: true } })
          primary.canvasHandle.focusPoint(hit.x, hit.y, 2.5)
        }
        record(true, `리뷰 핀 #${hit.number} '${hit.title}' 포커스`)
        break
      }
      if (action.operation === 'remove') {
        state.workingReviewPins = state.workingReviewPins.filter(p => p.id !== hit.id)
        host.setReviewPins(state.workingReviewPins)
        record(true, `리뷰 핀 #${hit.number} 삭제 (미저장 초안)`)
        break
      }
      state.workingReviewPins = state.workingReviewPins.map(p => {
        if (p.id !== hit.id) return p
        if (action.operation === 'resolve') return { ...p, resolved: true }
        if (action.operation === 'reopen') return { ...p, resolved: false }
        return {
          ...p,
          ...(action.title !== undefined ? { title: action.title } : {}),
          ...(action.comment !== undefined ? { comment: action.comment } : {}),
          ...(action.severity !== undefined ? { severity: action.severity } : {}),
        }
      })
      host.setReviewPins(state.workingReviewPins)
      record(true, `리뷰 핀 #${hit.number} ${action.operation === 'resolve' ? '해결' : action.operation === 'reopen' ? '재오픈' : '수정'} (미저장 초안)`)
      break
    }

    case 'review.set_verdict': {
      let idx = action.stepIndex !== undefined ? action.stepIndex - 1 : -1
      if (idx < 0 && action.itemId) {
        idx = state.workingChecklistVerdicts.findIndex(v => v.item_id === action.itemId)
      }
      if (idx < 0 && typeof host.wizardStep === 'number') {
        idx = host.wizardStep
      }
      if (idx < 0 || idx >= state.workingChecklistVerdicts.length) {
        record(false, '판정을 기록할 체크리스트 항목을 찾지 못했습니다.')
        break
      }
      state.workingChecklistVerdicts = state.workingChecklistVerdicts.map((item, i) =>
        i === idx
          ? {
              ...item,
              verdict: action.verdict,
              ...(action.comment !== undefined ? { comment: action.comment } : {}),
              ...(action.includeInExport !== undefined ? { include_in_export: action.includeInExport } : {}),
            }
          : item,
      )
      host.setChecklistVerdicts(state.workingChecklistVerdicts)
      const primary = host.panes.find(p => p.isPrimary)
      if (primary) primary.setInspectorTab('review')
      host.setWizardStep(idx)
      record(true, `체크리스트 #${idx + 1} → ${action.verdict} (미저장 초안)`)
      break
    }

    case 'review.set_summary': {
      if (action.overallVerdict) host.setOverallVerdict(action.overallVerdict)
      if (action.summaryNote !== undefined) host.setSummaryNote(action.summaryNote)
      const primary = host.panes.find(p => p.isPrimary)
      if (primary) primary.setInspectorTab('review')
      host.setWizardStep('summary')
      record(true, '종합 리뷰 의견 초안 업데이트 (미저장)')
      break
    }

    case 'ahb.manage': {
      const primary = host.panes.find(p => p.isPrimary)
      if (action.operation === 'clear') {
        state.workingAhbSramList = []
        host.setAhbSramList?.([])
        record(true, 'AHB SRAM 목록 초기화')
        break
      }
      if (action.operation === 'auto_detect') {
        if (!primary?.scene) {
          record(false, '도면이 로드되지 않았습니다.')
          break
        }
        const detected = detectAhbSramsFromScene(primary.scene)
        const existing = new Set(state.workingAhbSramList.map(a => a.inst_name))
        const added = detected.filter(d => !existing.has(d.inst_name))
        state.workingAhbSramList = [...state.workingAhbSramList, ...added]
        host.setAhbSramList?.(state.workingAhbSramList)
        if (state.workingAhbSramList.length > 0) host.setHighlightAhbOnCanvas(true)
        record(true, `AHB SRAM 자동 감지: ${added.length}개 추가 (총 ${state.workingAhbSramList.length}개)`)
        break
      }
      const macros = action.macros || []
      if (!macros.length) {
        record(false, '대상 매크로 이름이 필요합니다.')
        break
      }
      if (action.operation === 'remove') {
        const matchers = macros.map(compileWildcardMatcher)
        const before = state.workingAhbSramList.length
        state.workingAhbSramList = state.workingAhbSramList.filter(e => !matchers.some(m => m(e.inst_name)))
        host.setAhbSramList?.(state.workingAhbSramList)
        record(true, `AHB SRAM ${before - state.workingAhbSramList.length}개 제거`)
        break
      }
      const allMacros = primary?.scene ? getEffectiveMacrosForPane(host, primary) : []
      const existing = new Set(state.workingAhbSramList.map(a => a.inst_name))
      let addedCnt = 0
      for (const pat of macros) {
        const hits = findMatchingMacros(allMacros, pat)
        if (hits.length) {
          for (const h of hits) {
            if (!existing.has(h.inst_name)) {
              existing.add(h.inst_name)
              state.workingAhbSramList = [...state.workingAhbSramList, { inst_name: h.inst_name, master: h.master, note: '' }]
              addedCnt++
            }
          }
        } else if (!existing.has(pat)) {
          existing.add(pat)
          state.workingAhbSramList = [...state.workingAhbSramList, { inst_name: pat, master: '', note: '' }]
          addedCnt++
        }
      }
      host.setAhbSramList?.(state.workingAhbSramList)
      if (state.workingAhbSramList.length > 0) host.setHighlightAhbOnCanvas(true)
      record(addedCnt > 0, `AHB SRAM ${addedCnt}개 추가 (총 ${state.workingAhbSramList.length}개)`)
      break
    }

    case 'datapath.manage': {
      if (action.operation === 'clear') {
        state.workingDatapaths = []
        host.setDatapaths?.([])
        record(true, '모든 Data-path 화살표 삭제')
        break
      }
      if (action.operation === 'remove') {
        const key = (action.id || action.label || '').trim()
        if (!key) {
          record(false, '삭제할 Data-path ID 또는 이름이 필요합니다.')
          break
        }
        const before = state.workingDatapaths.length
        state.workingDatapaths = state.workingDatapaths.filter(d => d.id !== key && d.name.toLowerCase() !== key.toLowerCase())
        host.setDatapaths?.(state.workingDatapaths)
        record(state.workingDatapaths.length < before, state.workingDatapaths.length < before ? `Data-path '${key}' 삭제` : `Data-path '${key}'를 찾지 못했습니다.`)
        break
      }
      const pts = action.points || []
      if (pts.length < 2) {
        record(false, 'Data-path 추가에는 최소 2개의 [x, y] 좌표가 필요합니다.')
        break
      }
      const dp: DatapathFlow = {
        id: `dp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        name: (action.label || `Data-path ${state.workingDatapaths.length + 1}`).trim(),
        color: action.color || MODULE_PALETTE[state.workingDatapaths.length % MODULE_PALETTE.length],
        waypoints: pts.map((pt, idx) => ({ label: `P${idx + 1}`, x: Number(pt[0].toFixed(2)), y: Number(pt[1].toFixed(2)) })),
        note: '',
      }
      state.workingDatapaths = [...state.workingDatapaths, dp]
      host.setDatapaths?.(state.workingDatapaths)
      const primary = host.panes.find(p => p.isPrimary)
      if (primary?.canvasHandle) {
        const cur = primary.canvasHandle.getViewState()
        if (!cur.layers.datapaths) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, datapaths: true } })
      }
      record(true, `Data-path '${dp.name}' (${dp.waypoints.length}개 점) 추가`)
      break
    }

    case 'datapath.import_mermaid': {
      const primary = host.panes.find(p => p.isPrimary) || host.panes[0]
      const op = action.operation || 'apply'
      if (op === 'clear') {
        state.workingMermaidSource = ''
        host.clearMermaidDataPath?.({ clearLayers: action.clearPrevious === true })
        record(true, action.clearPrevious ? 'Mermaid Data-path 및 색칠 그룹 초기화' : 'Mermaid Data-path 화살표 해제')
        break
      }
      if (op === 'set_view') {
        if (!action.flowView || (!state.workingMermaidSource && !host.flowEdges?.length)) {
          record(false, '적용된 Mermaid Data-path가 없습니다.')
          break
        }
        host.setFlowView?.(action.flowView)
        if (action.flowStepMode) host.setFlowStepMode?.(action.flowStepMode)
        if (action.flowStepUnit) host.setFlowStepUnit?.(action.flowStepUnit)
        record(true, `Data-path 화살표 보기: ${FLOW_VIEW_LABEL[action.flowView]}`)
        break
      }
      if (op === 'set_step') {
        const edges = host.flowEdges || []
        if (!state.workingMermaidSource && !edges.length) {
          record(false, '적용된 Mermaid Data-path가 없습니다.')
          break
        }
        const nextUnit = action.flowStepUnit ?? host.flowStepUnit ?? 'stage'
        const curMode = host.flowStepMode ?? DEFAULT_FLOW_STEP_MODE
        const nextMode = action.flowStepMode ?? (action.flowStep !== undefined && curMode === 'all' ? 'step' : curMode)
        const viewEdges = currentFlowView(edges, host.flowView)?.edges || edges
        const nameByGroupId = new Map<string, string>()
        for (const l of primary?.moduleLayers || []) {
          if (l.groupId && !nameByGroupId.has(l.groupId)) nameByGroupId.set(l.groupId, l.groupName || l.path)
        }
        const plan = buildDataFlowStepPlan(viewEdges, {
          unit: nextUnit,
          allEdges: edges,
          allGroupIds: Array.from(nameByGroupId.keys()),
          nameByGroupId,
        })
        const stepCount = plan.steps.length
        const curIdx = clampFlowStep(host.flowStep, stepCount)
        let targetStep = curIdx || 1
        if (action.flowStep !== undefined && stepCount > 0) {
          if (action.flowStep === 'next') targetStep = curIdx >= stepCount ? 1 : curIdx + 1
          else if (action.flowStep === 'prev') targetStep = curIdx <= 1 ? stepCount : curIdx - 1
          else if (action.flowStep === 'first') targetStep = 1
          else if (action.flowStep === 'last') targetStep = stepCount
          else targetStep = clampFlowStep(action.flowStep, stepCount)
        }
        if (action.flowStepUnit) host.setFlowStepUnit?.(nextUnit)
        if (action.flowStepMode || (action.flowStep !== undefined && curMode === 'all')) {
          host.setFlowStepMode?.(nextMode)
        }
        if (action.flowStep !== undefined || (action.flowStepUnit && stepCount > 0)) {
          host.setFlowStep?.(targetStep)
        }
        const stepObj = stepCount > 0 ? plan.steps[targetStep - 1] : null
        const summaryParts = [
          `모드: ${FLOW_STEP_MODE_LABEL[nextMode]}`,
          ...(nextMode !== 'all' ? [`단위: ${FLOW_STEP_UNIT_LABEL[nextUnit]}`] : []),
          ...(nextMode !== 'all' && stepObj ? [`Step ${targetStep}/${stepCount} (${stepObj.title})`] : []),
        ]
        record(true, `Data-path 단계 전환 · ${summaryParts.join(' · ')}`)
        break
      }
      if (!primary?.scene) {
        record(false, '활성 Sub-block Floorplan 도면이 없습니다.')
        break
      }
      if (primary.scene.scope_kind === 'top') {
        record(false, 'Mermaid Data-path는 Sub-block 내부 도면 전용입니다.')
        break
      }
      const macros = getEffectiveMacrosForPane(host, primary)
      const resolveCtx = {
        scene: primary.scene,
        cellPackStore: primary.cellPackStore,
        cellNamePackStore: primary.cellNamePackStore ?? null,
        macros,
      }
      if (op === 'remap_node' || op === 'set_link' || op === 'confirm_guess') {
        const baseSrc = state.workingMermaidSource
        if (!baseSrc) {
          record(false, '먼저 적용된 Mermaid Data-path가 없습니다.')
          break
        }
        const parsedCheck = resolveMermaidToFloorplan(baseSrc, resolveCtx)
        const findNode = (raw: string | undefined) => {
          const key = (raw || '').trim().toLowerCase()
          return parsedCheck.nodes.find(rn => rn.node.id.toLowerCase() === key || rn.node.label.toLowerCase() === key)
        }
        const baseLayers = baseSrc === (host.mermaidSource || '').trim() ? primary.moduleLayers : parsedCheck.moduleLayers
        if (op === 'confirm_guess') {
          const wanted = action.nodeId ? findNode(action.nodeId) : null
          if (action.nodeId && !wanted) {
            record(false, `Mermaid 노드 '${action.nodeId}'를 찾지 못했습니다.`)
            break
          }
          const guesses = parsedCheck.guessedNodes.filter(g => !wanted || g === wanted)
          if (!guesses.length) {
            record(false, '확정할 추정 노드가 없습니다.')
            break
          }
          state.workingMermaidSource = confirmGuesses(baseSrc, guesses)
          const confirmed = resolveMermaidToFloorplan(state.workingMermaidSource, resolveCtx)
          host.applyMermaidDataPath?.({
            mermaidSource: state.workingMermaidSource,
            moduleLayers: replaceNodeLayers(baseLayers, confirmed.nodes.filter(n => guesses.some(g => g.node.id === n.node.id)), confirmed.parsed),
            flowEdges: confirmed.flowEdges,
            enableDatapathsLayer: true,
          })
          record(true, `추정 노드 ${guesses.length}개 확정: ${guesses.slice(0, 4).map(g => g.node.label).join(', ')}${guesses.length > 4 ? ' 외' : ''}`)
          break
        }
        if (op === 'set_link') {
          const from = findNode(action.fromNode)
          const to = findNode(action.toNode)
          if (!from || !to || from === to) {
            record(false, `Data-path 노드 '${!from ? action.fromNode : action.toNode}'를 찾지 못했습니다.`)
            break
          }
          const bits = action.bits ?? 0
          const reversed = new RegExp(`%%\\s*@?link\\s+${to.node.id}\\s+${from.node.id}\\s*[:=]`, 'i').test(baseSrc)
          const [a, b] = reversed ? [to.node.id, from.node.id] : [from.node.id, to.node.id]
          state.workingMermaidSource = withMermaidDirective(baseSrc, `link ${a} ${b}`, String(bits))
          host.applyMermaidDataPath?.({
            mermaidSource: state.workingMermaidSource,
            moduleLayers: baseLayers,
            flowEdges: resolveMermaidToFloorplan(state.workingMermaidSource, resolveCtx).flowEdges,
            enableDatapathsLayer: true,
          })
          record(true, `Data-path 연결 ${from.node.label} ↔ ${to.node.label} ${bits ? `${bits}b로 설정` : '제거'}`)
          break
        }
        const pat = (action.pattern || '').trim()
        const matchedNode = findNode(action.nodeId)
        if (!matchedNode) {
          record(false, `Mermaid 노드 '${(action.nodeId || '').trim()}'를 찾지 못했습니다.`)
          break
        }
        const nid = matchedNode.node.id
        const updatedSrc = withMermaidDirective(baseSrc, `map ${nid}`, pat)
        const nextRes = resolveMermaidToFloorplan(updatedSrc, resolveCtx)
        const remapped = nextRes.nodes.find(rn => rn.node.id === nid)
        if (!remapped || remapped.layers.length === 0) {
          record(false, remapped?.takenBy ? `'${pat}' 블록은 이미 노드 '${remapped.takenBy}'에 연결돼 있습니다.` : `패턴 '${pat}'에 일치하는 인스턴스/SRAM/핀이 없습니다.`)
          break
        }
        const nextLayers = replaceNodeLayers(baseLayers, [remapped], nextRes.parsed)
        state.workingMermaidSource = updatedSrc
        host.applyMermaidDataPath?.({
          mermaidSource: updatedSrc,
          moduleLayers: nextLayers,
          flowEdges: nextRes.flowEdges.length > 0 ? nextRes.flowEdges : (host.flowEdges || []),
          enableDatapathsLayer: true,
        })
        record(true, `Mermaid 노드 '${remapped.node.label}' 재매핑 완료 (${remapped.layers.length}개 항목${remapped.confidence === 'guess' ? ` · 비슷한 이름 ${remapped.layers[0].path}로 추정, 확인 필요` : ''})`)
        break
      }

      let src = (action.mermaid || '').trim()
      let extractNote = ''
      if (op === 'extract') {
        if (!primary.hasConnectivityPack || !primary.fpId || !host.authRequest) {
          record(false, 'Netlist 팩(DAFPNETL)이 없어 메모리 dataflow를 추출할 수 없습니다.')
          break
        }
        if (!macros.length) {
          record(false, '도면에 매크로가 없습니다.')
          break
        }
        const raw = await fetchMacroDataflow(host.authRequest, primary.fpId, { targets: macros.map(m => m.inst_name) })
        const diagram = dataflowToMermaid(raw, macros)
        src = diagram.mermaid
        const guessed = raw.macros.filter(m => m.pattern_missed).length
        extractNote = `Netlist dataflow 추출: 메모리 묶음 ${diagram.groupCount}개${diagram.hiddenGroups ? `(연결이 약한 ${diagram.hiddenGroups}개 생략)` : ''} · 연결 ${diagram.edgeCount}개`
          + (guessed ? ` · data 핀 이름을 몰라 전체 핀으로 추적 ${guessed}개` : '')
          + (raw.missing_targets.length ? ` · netlist에 없는 매크로 ${raw.missing_targets.length}개` : '')
          + ' · '
      }
      const res = resolveMermaidToFloorplan(src, resolveCtx)
      if (res.parsed.nodes.length === 0) {
        record(false, '해석 가능한 Mermaid 노드/경로를 찾지 못했습니다.')
        break
      }
      const clearPrev = action.clearPrevious !== false
      const nextLayers = clearPrev
        ? res.moduleLayers
        : [
            ...primary.moduleLayers.filter(l => !res.moduleLayers.some(nl => nl.path === l.path || (nl.groupId && nl.groupId === l.groupId))),
            ...res.moduleLayers,
          ]
      state.workingMermaidSource = src
      host.applyMermaidDataPath?.({
        mermaidSource: src,
        moduleLayers: nextLayers,
        flowEdges: res.flowEdges,
        ...(action.flowView ? { flowView: action.flowView } : {}),
        flowStepMode: action.flowStepMode ?? DEFAULT_FLOW_STEP_MODE,
        ...(action.flowStepUnit ? { flowStepUnit: action.flowStepUnit } : {}),
        flowStep: typeof action.flowStep === 'number' ? action.flowStep : 1,
        enableDatapathsLayer: true,
      })
      const list = (nodes: typeof res.nodes) => `${nodes.length}개(${nodes.slice(0, 4).map(n => n.node.label).join(', ')}${nodes.length > 4 ? ' 외' : ''})`
      const notes = [
        `노드 ${res.mappedCount}/${res.parsed.nodes.length} 매핑`,
        ...(res.guessedNodes.length ? [`확인할 추정 ${list(res.guessedNodes)}`] : []),
        ...(res.unmappedNodes.length ? [`미매핑 ${list(res.unmappedNodes)}`] : []),
        ...(res.virtualNodes.length ? [`그림 전용 ${list(res.virtualNodes)}`] : []),
        `연결 ${res.flowEdges.length}개`,
        ...res.parsed.warnings,
      ]
      record(true, `${extractNote}Mermaid Data-path 적용: ${notes.join(' · ')}`)
      break
    }

    case 'confluence.open': {
      host.openConfluenceDialog()
      record(true, 'Confluence 내보내기 대화상자 열기')
      break
    }
  }
}

export async function executeConfirmedChecklistReviewTier2Action(
  host: FloorplanCommandHost,
  action: FloorplanAction,
): Promise<{ ok: boolean; detail: string } | null> {
  if (action.type === 'review.save') {
    await host.saveReview()
    return { ok: true, detail: '리뷰 체크리스트와 뷰 설정을 DB에 저장했습니다.' }
  }
  if (action.type === 'checklist.save_template') {
    if (!host.saveChecklistTemplate) return { ok: false, detail: '체크리스트 템플릿 저장 기능이 연결되지 않았습니다.' }
    const current = (host.checklistTemplateItems || []).map(it => ({ ...it }))
    let nextItems: ChecklistTemplateItem[] = current
    if (action.operation === 'reset_defaults') {
      nextItems = (host.isTop ? DEFAULT_TOP_CHECKLIST_ITEMS : DEFAULT_SUBBLOCK_CHECKLIST_ITEMS).map(x => ({ ...x }))
    } else if (action.operation === 'add_item') {
      const title = (action.title || '').trim()
      if (!title) return { ok: false, detail: '추가할 체크리스트 항목 제목이 필요합니다.' }
      nextItems = [
        ...current,
        {
          id: `chk_custom_${Date.now().toString(36)}`,
          title,
          description: (action.category || '').trim(),
          active: true,
        },
      ]
    } else if (action.operation === 'toggle_item') {
      const id = (action.itemId || '').trim()
      if (!id) return { ok: false, detail: '토글할 체크리스트 항목 ID가 필요합니다.' }
      let found = false
      nextItems = current.map(it => {
        if (it.id === id || it.title.toLowerCase() === id.toLowerCase()) {
          found = true
          return { ...it, active: action.active !== undefined ? action.active : !it.active }
        }
        return it
      })
      if (!found) return { ok: false, detail: `체크리스트 항목 '${id}'을 찾지 못했습니다.` }
    }
    await host.saveChecklistTemplate(nextItems)
    return { ok: true, detail: `체크리스트 템플릿 (${nextItems.length}개 항목)을 DB에 저장했습니다.` }
  }
  return null
}
