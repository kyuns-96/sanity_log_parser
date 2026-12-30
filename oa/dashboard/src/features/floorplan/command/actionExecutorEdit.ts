/**
 * Master Executor Dispatcher for Floorplan Review actions (`executeFloorplanActions`)
 * and Tier-2 Confirmed DB Persistence actions (`executeConfirmedTier2Action`).
 *
 * Delegated across:
 *  - `./actionExecutorView` (Category A: Camera, View, Heatmap, Pins, Routes, Cells, CTS, Scan, Tabs, Split, Probes)
 *  - `./editBoundsAndBlockages` (Category B1: `bound.*`, `blockage.*`)
 *  - `./editSandboxMacros` (Category B2: `sandbox.*`, `auto_place.*`, `proposal.save`)
 *  - `./editChecklistReviewAndDatapath` (Category B3: `review.*`, `checklist.*`, `ahb.manage`, `datapath.*`, `confluence.open`)
 */

import { classifyActionRisk, describeActionShort, type FloorplanAction } from '../floorplanCommandSchema'
import { type ViewExecutionMutableState, executeViewCategoryAction } from './actionExecutorView'
import {
  executeEditBoundsAndBlockagesAction,
  isEditBoundsAndBlockagesAction,
  type EditBoundsAndBlockagesActionType,
  type EditExecutionMutableState,
} from './editBoundsAndBlockages'
import {
  executeConfirmedChecklistReviewTier2Action,
  executeEditChecklistReviewAndDatapathAction,
  isEditChecklistReviewAndDatapathAction,
  type EditChecklistReviewAndDatapathActionType,
} from './editChecklistReviewAndDatapath'
import {
  executeConfirmedSandboxTier2Action,
  executeEditSandboxMacrosAction,
  isEditSandboxMacrosAction,
  type EditSandboxMacrosActionType,
} from './editSandboxMacros'
import type { ActionExecutionReport, ActionTraceItem, FloorplanCommandHost } from './engineTypesAndMatchers'
import { captureUndoSnapshot } from './undoSnapshot'
import i18n from '@/lib/i18n'

export type { EditExecutionMutableState }

export type EditCategoryActionType =
  | EditBoundsAndBlockagesActionType
  | EditSandboxMacrosActionType
  | EditChecklistReviewAndDatapathActionType

export async function executeFloorplanActions(
  host: FloorplanCommandHost,
  actions: FloorplanAction[],
  opts?: { label?: string },
): Promise<ActionExecutionReport> {
  const applied: ActionTraceItem[] = []
  const skipped: ActionTraceItem[] = []
  const pendingConfirmations: FloorplanAction[] = []
  const viewState: ViewExecutionMutableState = {}

  const immediateActions = actions.filter(a => classifyActionRisk(a) < 2)
  const undoSnapshot = immediateActions.length > 0
    ? captureUndoSnapshot(host, opts?.label || describeActionShort(immediateActions[0]))
    : null

  const editState: EditExecutionMutableState = {
    workingSelectedSet: new Set(host.selectedSet),
    workingOverrides: new Map(host.overrides),
    workingUserBounds: [...host.userBounds],
    workingUserBlockages: [...(host.userBlockages || [])],
    workingAhbSramList: [...(host.ahbSramList || [])],
    workingDatapaths: [...(host.datapaths || [])],
    workingMermaidSource: (host.mermaidSource || '').trim(),
    workingReviewPins: [...host.reviewPins],
    workingChecklistVerdicts: [...host.checklistVerdicts],
    hasPriorApplied: () => applied.length > 0,
  }

  for (const action of actions) {
    const riskTier = classifyActionRisk(action)
    const label = describeActionShort(action)

    if (riskTier === 2) {
      pendingConfirmations.push(action)
      applied.push({
        actionType: action.type,
        label,
        status: 'confirm',
        detail: i18n.t('DB 저장/외부 반영 작업은 사용자 확인 후 실행됩니다.'),
        riskTier,
      })
      continue
    }

    const record = (ok: boolean, detail: string) => {
      const entry: ActionTraceItem = { actionType: action.type, label, status: ok ? 'applied' : 'skipped', detail, riskTier }
      if (ok) applied.push(entry)
      else skipped.push(entry)
    }

    try {
      if (await executeViewCategoryAction(host, action, record, viewState)) continue
      if (isEditBoundsAndBlockagesAction(action)) {
        await executeEditBoundsAndBlockagesAction(host, action, record, editState)
        continue
      }
      if (isEditSandboxMacrosAction(action)) {
        await executeEditSandboxMacrosAction(host, action, record, editState)
        continue
      }
      if (isEditChecklistReviewAndDatapathAction(action)) {
        await executeEditChecklistReviewAndDatapathAction(host, action, record, editState)
        continue
      }
    } catch (err) {
      record(false, err instanceof Error ? err.message : i18n.t('액션 실행 중 오류 발생'))
    }
  }

  return {
    applied,
    skipped,
    pendingConfirmations,
    undoSnapshot: applied.some(a => a.status === 'applied') ? undoSnapshot : null,
    capturedSnapshotDataUrl: viewState.capturedSnapshotDataUrl,
  }
}

export async function executeConfirmedTier2Action(
  host: FloorplanCommandHost,
  action: FloorplanAction,
): Promise<{ ok: boolean; detail: string }> {
  if (action.type === 'preset.save') {
    if (!host.saveViewerPreset) return { ok: false, detail: i18n.t('뷰어 프리셋 저장 기능이 연결되지 않았습니다.') }
    const scope = action.scope || 'personal'
    if (scope === 'shared' && !host.canManageSharedViewerPresets) {
      return { ok: false, detail: i18n.t('팀 표준 프리셋을 저장할 권한이 없습니다.') }
    }
    const saved = await host.saveViewerPreset({ name: action.name, scope, presetKind: 'single' })
    return { ok: true, detail: i18n.t('뷰어 프리셋 \'{{name}}\' ({{scope}})을 DB에 저장했습니다.', { name: saved.name, scope: saved.scope }) }
  }
  if (action.type === 'preset.delete') {
    if (!host.deleteViewerPreset) return { ok: false, detail: i18n.t('뷰어 프리셋 삭제 기능이 연결되지 않았습니다.') }
    const hit = host.viewerPresets.find(p => p.id === action.target || p.name.toLowerCase() === action.target.toLowerCase())
    if (!hit) return { ok: false, detail: i18n.t('삭제할 프리셋 \'{{target}}\'을 찾지 못했습니다.', { target: action.target }) }
    if (hit.scope === 'shared' && !host.canManageSharedViewerPresets) {
      return { ok: false, detail: i18n.t('팀 표준 프리셋을 삭제할 권한이 없습니다.') }
    }
    await host.deleteViewerPreset(hit)
    return { ok: true, detail: i18n.t('뷰어 프리셋 \'{{name}}\'을 삭제했습니다.', { name: hit.name }) }
  }
  // A personal preference like a preset, so it needs confirmation but no project write access.
  if (action.type === 'scope.set_favorite') {
    if (!host.setFavorite) return { ok: false, detail: i18n.t('즐겨찾기 저장 기능이 연결되지 않았습니다.') }
    const find = <T extends { id: string; name: string }>(rows: T[], query: string) => {
      const wanted = query.trim().toLowerCase()
      return rows.find(row => row.id === query || row.name.toLowerCase() === wanted) || rows.find(row => row.name.toLowerCase().includes(wanted))
    }
    const project = action.project ? find(host.projects, action.project) : host.projects.find(p => p.id === host.projectId)
    if (!project) return { ok: false, detail: i18n.t('프로젝트 \'{{project}}\'를 찾지 못했습니다.', { project: action.project || '' }) }
    let block: (typeof project.blocks)[number] | undefined
    if (action.target === 'block') {
      block = action.block ? find(project.blocks, action.block) : project.blocks.find(b => b.id === host.selectedBlockId)
      if (!block) return { ok: false, detail: i18n.t('블록 \'{{block}}\'을 찾지 못했습니다.', { block: action.block || '' }) }
    }
    await host.setFavorite(project.id, block ? block.nativeId || block.id : null, action.favorite)
    const name = block ? `${project.name} / ${block.name}` : project.name
    return { ok: true, detail: i18n.t('\'{{name}}\'을(를) 즐겨찾기{{favorite}}', { name, favorite: action.favorite ? i18n.t('에 추가했습니다.') : i18n.t('에서 해제했습니다.') }) }
  }
  if (!host.canWrite) {
    return { ok: false, detail: i18n.t('현재 계정에 쓰기 권한이 없습니다.') }
  }

  const sandboxTier2 = await executeConfirmedSandboxTier2Action(host, action)
  if (sandboxTier2) return sandboxTier2

  const reviewTier2 = await executeConfirmedChecklistReviewTier2Action(host, action)
  if (reviewTier2) return reviewTier2

  if (action.type === 'heatmap.save_target_lvt') {
    if (!host.saveBlockTargetLvt) return { ok: false, detail: i18n.t('블록 Target LVT 저장 기능이 연결되지 않았습니다.') }
    await host.saveBlockTargetLvt(action.targetLvtPct)
    return { ok: true, detail: i18n.t('블록 Target LVT 기준을 {{targetLvtPct}}%로 DB에 저장했습니다.', { targetLvtPct: action.targetLvtPct }) }
  }
  if (action.type === 'scope.set_top_block') {
    if (!host.setProjectTopBlock) return { ok: false, detail: i18n.t('TOP 블록 지정 기능이 연결되지 않았습니다.') }
    if (action.clear || action.block === null) {
      await host.setProjectTopBlock(null)
      return { ok: true, detail: i18n.t('별도 TOP 블록 지정을 해제했습니다 (기본: 프로젝트명 일치).') }
    }
    const curProj = host.projects.find(p => p.id === host.projectId)
    const rawTarget = (action.block || '').trim()
    const bq = rawTarget.toLowerCase()
    const bHit = curProj?.blocks.find(
      b => b.nativeId === rawTarget || b.id === rawTarget || b.name.toLowerCase() === bq,
    ) || curProj?.blocks.find(b => b.name.toLowerCase().includes(bq))
    if (!bHit) {
      return { ok: false, detail: i18n.t('현재 프로젝트에서 블록 \'{{rawTarget}}\'을 찾지 못했습니다.', { rawTarget }) }
    }
    await host.setProjectTopBlock(bHit.nativeId || bHit.id)
    return { ok: true, detail: i18n.t('\'{{name}}\' 블록을 이 프로젝트의 TOP(Full-chip)으로 지정했습니다.', { name: bHit.name }) }
  }
  return { ok: false, detail: i18n.t('확인 실행 대상이 아닌 액션입니다: {{type}}', { type: action.type }) }
}
