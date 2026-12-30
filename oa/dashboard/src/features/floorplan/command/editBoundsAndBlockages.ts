/**
 * Category B1 Edit Executor: CMU Bounds (`bound.*`) & Placement Blockages (`blockage.*`).
 */

import type {
  AhbSramEntry,
  BlockageKind,
  ChecklistVerdict,
  DatapathFlow,
  EditableBlockage,
  MacroOverride,
  ReviewPin,
} from '../floorplanApi'
import {
  blockageBbox,
  createNewBlockage,
  deleteUserBlockage,
  makeRectPoints,
  resolveEffectiveBlockages,
  restoreDefBlockage,
  upsertUserBlockage,
} from '../canvas/blockageModel'
import {
  boundBbox,
  formatBoundCommand,
  parseBoundCommands,
  pickUserBoundColor,
  rectToPolygon,
  type UserFloorplanBound,
} from '../boundCommands'
import type { FloorplanAction } from '../floorplanCommandSchema'
import { compileWildcardMatcher, type FloorplanCommandHost } from './engineTypesAndMatchers'
import i18n from '@/lib/i18n'

export interface EditExecutionMutableState {
  workingSelectedSet: Set<string>
  workingOverrides: Map<string, MacroOverride>
  workingUserBounds: UserFloorplanBound[]
  workingUserBlockages: EditableBlockage[]
  workingAhbSramList: AhbSramEntry[]
  workingDatapaths: DatapathFlow[]
  workingMermaidSource: string
  workingReviewPins: ReviewPin[]
  workingChecklistVerdicts: ChecklistVerdict[]
  hasPriorApplied: () => boolean
}

export type EditBoundsAndBlockagesActionType =
  | 'bound.add_from_tcl'
  | 'bound.add_box'
  | 'bound.update'
  | 'bound.set_options'
  | 'bound.focus'
  | 'bound.toggle_violations'
  | 'bound.highlight_targets'
  | 'bound.remove'
  | 'blockage.add'
  | 'blockage.update'
  | 'blockage.remove'
  | 'blockage.restore'
  | 'blockage.focus'
  | 'blockage.set_draw_mode'

export type EditBoundsAndBlockagesAction = Extract<FloorplanAction, { type: EditBoundsAndBlockagesActionType }>

const BOUNDS_AND_BLOCKAGES_TYPES: ReadonlySet<FloorplanAction['type']> = new Set<EditBoundsAndBlockagesActionType>([
  'bound.add_from_tcl',
  'bound.add_box',
  'bound.update',
  'bound.set_options',
  'bound.focus',
  'bound.toggle_violations',
  'bound.highlight_targets',
  'bound.remove',
  'blockage.add',
  'blockage.update',
  'blockage.remove',
  'blockage.restore',
  'blockage.focus',
  'blockage.set_draw_mode',
])

export function isEditBoundsAndBlockagesAction(action: FloorplanAction): action is EditBoundsAndBlockagesAction {
  return BOUNDS_AND_BLOCKAGES_TYPES.has(action.type)
}

export async function executeEditBoundsAndBlockagesAction(
  host: FloorplanCommandHost,
  action: EditBoundsAndBlockagesAction,
  record: (ok: boolean, detail: string) => void,
  state: EditExecutionMutableState,
): Promise<void> {
  switch (action.type) {
    case 'bound.add_from_tcl': {
      const primaryForBound = host.panes.find(p => p.isPrimary)
      const parsed = parseBoundCommands(action.tcl, {
        preferredTool: action.tool ?? 'auto',
        existingBounds: state.workingUserBounds,
        dieBbox: primaryForBound?.scene?.die_bbox,
      })
      if (!parsed.bounds.length) {
        const errMsg = parsed.diagnostics[0]?.message || i18n.t('파싱 가능한 Bound Tcl 명령이 없습니다.')
        record(false, errMsg)
        break
      }
      state.workingUserBounds = [...state.workingUserBounds, ...parsed.bounds]
      host.setUserBounds(state.workingUserBounds)
      host.setSelectedUserBoundId(parsed.bounds[0].id)
      const primary = host.panes.find(p => p.isPrimary)
      if (primary?.canvasHandle) {
        const cur = primary.canvasHandle.getViewState()
        if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
        primary.canvasHandle.focusBbox(boundBbox(parsed.bounds[0]), 0.25)
      }
      record(true, i18n.t('CMU Bound {{count}}개 추가 ({{bounds}})', { count: parsed.bounds.length, bounds: parsed.bounds.map(b => b.name).join(', ') }))
      break
    }

    case 'bound.add_box': {
      const [bx0, by0, bx1, by1] = action.bbox
      const existingNames = new Set(state.workingUserBounds.map(b => b.name))
      let name = action.name || 'BND_AI_1'
      if (existingNames.has(name)) {
        let i = 2
        while (existingNames.has(`${name}_${i}`)) i++
        name = `${name}_${i}`
      }
      const sourceTool = action.sourceTool || 'fusion_compiler'
      const boundType = action.boundType || 'fence'
      const ffOnly = Boolean(action.ffOnly)
      const points = rectToPolygon(bx0, by0, bx1, by1)
      const memberPatterns = action.memberPatterns || []
      const newBound: UserFloorplanBound = {
        id: `ubnd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        source_tool: sourceTool,
        bound_type: boundType,
        points,
        member_patterns: memberPatterns,
        ...(ffOnly ? { ff_only: true } : {}),
        command: formatBoundCommand({
          name,
          source_tool: sourceTool,
          bound_type: boundType,
          points,
          member_patterns: memberPatterns,
          ff_only: ffOnly,
        }),
        color: pickUserBoundColor(state.workingUserBounds.map(b => b.color || '').filter(Boolean), state.workingUserBounds.length),
        visible: true,
        note: '',
      }
      state.workingUserBounds = [...state.workingUserBounds, newBound]
      host.setUserBounds(state.workingUserBounds)
      host.setSelectedUserBoundId(newBound.id)
      const primary = host.panes.find(p => p.isPrimary)
      if (primary?.canvasHandle) {
        const cur = primary.canvasHandle.getViewState()
        if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
        primary.canvasHandle.focusBbox(action.bbox, 0.25)
      }
      record(true, i18n.t('CMU Bound \'{{name}}\' 추가', { name }))
      break
    }

    case 'bound.update': {
      const m = compileWildcardMatcher(action.nameOrId)
      const hit = state.workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
        || state.workingUserBounds.find(b => m(b.name))
      if (!hit) {
        record(false, i18n.t('수정할 Bound \'{{nameOrId}}\'를 찾지 못했습니다.', { nameOrId: action.nameOrId }))
        break
      }
      const nextName = action.name || hit.name
      const nextType = action.boundType || hit.bound_type
      const nextPoints = action.bbox ? rectToPolygon(action.bbox[0], action.bbox[1], action.bbox[2], action.bbox[3]) : hit.points
      const nextFfOnly = action.ffOnly !== undefined ? action.ffOnly : Boolean(hit.ff_only)
      const nextMembers = action.memberPatterns !== undefined ? action.memberPatterns : hit.member_patterns
      const updated: UserFloorplanBound = {
        ...hit,
        name: nextName,
        bound_type: nextType,
        points: nextPoints,
        member_patterns: nextMembers,
        ff_only: nextFfOnly,
        ...(action.color ? { color: action.color } : {}),
        ...(action.note !== undefined ? { note: action.note } : {}),
        command: formatBoundCommand({
          name: nextName,
          source_tool: hit.source_tool,
          bound_type: nextType,
          points: nextPoints,
          member_patterns: nextMembers,
          ff_only: nextFfOnly,
        }),
      }
      state.workingUserBounds = state.workingUserBounds.map(b => (b.id === hit.id ? updated : b))
      host.setUserBounds(state.workingUserBounds)
      host.setSelectedUserBoundId(updated.id)
      record(true, i18n.t('CMU Bound \'{{name}}\' 수정', { name: updated.name }))
      break
    }

    case 'bound.set_options': {
      const notes: string[] = []
      if (action.drawMode !== undefined) {
        host.setBoundDrawMode?.(action.drawMode)
        notes.push(i18n.t('그리기 모드 {{drawMode}}', { drawMode: action.drawMode ? 'ON' : 'OFF' }))
      }
      if (action.drawFfOnly !== undefined) {
        host.setBoundDrawFfOnly?.(action.drawFfOnly)
        notes.push(i18n.t('FF 전용 {{drawFfOnly}}', { drawFfOnly: action.drawFfOnly ? 'ON' : 'OFF' }))
      }
      if (action.preferredTool !== undefined) {
        host.setBoundPreferredTool?.(action.preferredTool)
        notes.push(i18n.t('기본 툴={{preferredTool}}', { preferredTool: action.preferredTool }))
      }
      record(notes.length > 0, i18n.t('Bound 옵션: {{notes}}', { notes: notes.join(' · ') }))
      break
    }

    case 'bound.focus': {
      const m = compileWildcardMatcher(action.nameOrId)
      const hit = state.workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
        || state.workingUserBounds.find(b => m(b.name))
      if (!hit) {
        record(false, i18n.t('Bound \'{{nameOrId}}\'를 찾지 못했습니다.', { nameOrId: action.nameOrId }))
        break
      }
      host.setSelectedUserBoundId(hit.id)
      const primary = host.panes.find(p => p.isPrimary)
      if (primary?.canvasHandle) {
        const cur = primary.canvasHandle.getViewState()
        if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
        primary.canvasHandle.focusBbox(boundBbox(hit), 0.25)
      }
      record(true, i18n.t('Bound \'{{name}}\' 확대', { name: hit.name }))
      break
    }

    case 'bound.toggle_violations': {
      host.setShowUserBoundViolations(action.enabled)
      record(true, action.enabled ? i18n.t('Bound 이탈 강조 활성화') : i18n.t('Bound 이탈 강조 비활성화'))
      break
    }

    case 'bound.highlight_targets': {
      const m = compileWildcardMatcher(action.nameOrId)
      const hit = state.workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
        || state.workingUserBounds.find(b => m(b.name))
      if (!hit) {
        record(false, i18n.t('Bound \'{{nameOrId}}\'를 찾지 못했습니다.', { nameOrId: action.nameOrId }))
        break
      }
      const an = host.boundAnalyses.get(hit.id)
      if (!an?.matchedNodePaths?.length) {
        record(false, i18n.t('Bound \'{{name}}\'에 매칭된 셀 계층이 없습니다.', { name: hit.name }))
        break
      }
      host.highlightBoundTargets(an.matchedNodePaths, hit.name, hit.color, Boolean(hit.ff_only))
      record(true, i18n.t('Bound \'{{name}}\' 대상 {{count}}개 색칠{{ffOnly}}', { name: hit.name, count: an.matchedNodePaths.length, ffOnly: hit.ff_only ? ' (FF+LAT)' : '' }))
      break
    }

    case 'bound.remove': {
      const rawTarget = action.nameOrId.trim()
      if (/^(all|\*|전체|모두|전부|everything)$/i.test(rawTarget)) {
        if (!state.workingUserBounds.length) {
          record(false, i18n.t('삭제할 Bound가 없습니다.'))
          break
        }
        const cnt = state.workingUserBounds.length
        state.workingUserBounds = []
        host.setUserBounds(state.workingUserBounds)
        host.setSelectedUserBoundId(null)
        record(true, i18n.t('Bound {{count}}개 전체 삭제 (Undo 가능)', { count: cnt }))
        break
      }
      const m = compileWildcardMatcher(rawTarget)
      const hit = state.workingUserBounds.find(b => b.id === rawTarget || b.name.toLowerCase() === rawTarget.toLowerCase())
        || state.workingUserBounds.find(b => m(b.name))
      if (!hit) {
        record(false, i18n.t('삭제할 Bound \'{{nameOrId}}\'를 찾지 못했습니다.', { nameOrId: action.nameOrId }))
        break
      }
      state.workingUserBounds = state.workingUserBounds.filter(b => b.id !== hit.id)
      host.setUserBounds(state.workingUserBounds)
      if (host.selectedUserBoundId === hit.id) host.setSelectedUserBoundId(null)
      record(true, i18n.t('Bound \'{{name}}\' 삭제 (Undo 가능)', { name: hit.name }))
      break
    }

    case 'blockage.add': {
      const primary = host.panes.find(p => p.isPrimary)
      const resolved = resolveEffectiveBlockages(primary?.scene?.regions, state.workingUserBlockages)
      const kind = action.kind || 'blockage'
      const [bx0, by0, bx1, by1] = action.bbox
      const created = createNewBlockage(resolved.active, kind, bx0, by0, bx1, by1)
      const blk: EditableBlockage = {
        ...created,
        ...(action.name ? { name: action.name } : {}),
        ...(kind === 'partial_blockage' && action.maxDensityPct !== undefined ? { max_density_pct: action.maxDensityPct } : {}),
        ...(action.note !== undefined ? { note: action.note } : {}),
      }
      state.workingUserBlockages = upsertUserBlockages(state.workingUserBlockages, blk)
      host.setUserBlockages?.(state.workingUserBlockages)
      host.setSelectedBlockageId?.(blk.id)
      if (primary?.canvasHandle) {
        const cur = primary.canvasHandle.getViewState()
        if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
        primary.canvasHandle.focusBbox(blockageBbox(blk.points), 0.25)
      }
      record(true, i18n.t('Blockage \'{{name}}\' ({{kind}}) 추가', { name: blk.name, kind: blk.kind }))
      break
    }

    case 'blockage.update': {
      const primary = host.panes.find(p => p.isPrimary)
      const resolved = resolveEffectiveBlockages(primary?.scene?.regions, state.workingUserBlockages)
      const m = compileWildcardMatcher(action.target)
      const hit = resolved.active.find(b => b.id === action.target || b.name.toLowerCase() === action.target.toLowerCase())
        || resolved.active.find(b => m(b.name))
      if (!hit) {
        record(false, i18n.t('수정할 Blockage \'{{target}}\'를 찾지 못했습니다.', { target: action.target }))
        break
      }
      const nextKind = action.kind || hit.kind
      const nextPoints = action.bbox ? makeRectPoints(action.bbox[0], action.bbox[1], action.bbox[2], action.bbox[3]) : hit.points
      const updated: EditableBlockage = {
        ...hit,
        name: action.name || hit.name,
        kind: nextKind,
        points: nextPoints,
        max_density_pct: nextKind === 'partial_blockage'
          ? (action.maxDensityPct ?? hit.max_density_pct ?? 50)
          : null,
        note: action.note !== undefined ? action.note : hit.note,
      }
      state.workingUserBlockages = upsertUserBlockages(state.workingUserBlockages, updated)
      host.setUserBlockages?.(state.workingUserBlockages)
      host.setSelectedBlockageId?.(updated.id)
      record(true, i18n.t('Blockage \'{{name}}\' 수정', { name: updated.name }))
      break
    }

    case 'blockage.remove': {
      const primary = host.panes.find(p => p.isPrimary)
      const resolved = resolveEffectiveBlockages(primary?.scene?.regions, state.workingUserBlockages)
      const rawTarget = action.target.trim()
      const lowTarget = rawTarget.toLowerCase()
      const isAll = /^(all|\*|전체|모두|전부|everything)$/i.test(rawTarget)
      const kindFromTarget: BlockageKind | undefined =
        lowTarget === 'soft' || lowTarget === 'soft_blockage' ? 'soft_blockage'
          : lowTarget === 'hard' || lowTarget === 'hard_blockage' || lowTarget === 'blockage' ? 'blockage'
            : lowTarget === 'partial' || lowTarget === 'partial_blockage' ? 'partial_blockage'
              : undefined
      const effKind = action.kind || (isAll ? undefined : kindFromTarget)
      const pool = effKind ? resolved.active.filter(b => b.kind === effKind) : resolved.active

      let hits: EditableBlockage[] = []
      if (isAll) {
        hits = pool
      } else {
        const exact = pool.find(b => b.id === rawTarget || b.source_key === rawTarget || b.name.toLowerCase() === lowTarget)
        if (exact) {
          hits = [exact]
        } else if (kindFromTarget && !action.kind) {
          hits = pool
        } else {
          const m = compileWildcardMatcher(rawTarget)
          const matched = pool.filter(b => m(b.name))
          hits = (rawTarget.includes('*') || rawTarget.includes('?')) ? matched : matched.slice(0, 1)
        }
      }
      if (!hits.length) {
        const emptyMsg = isAll
          ? (effKind ? i18n.t('삭제할 {{effKind}} Blockage가 없습니다.', { effKind }) : i18n.t('현재 활성 Blockage가 없습니다.'))
          : i18n.t('삭제할 Blockage \'{{target}}\'를 찾지 못했습니다.', { target: action.target })
        record(false, emptyMsg)
        break
      }
      const deletedIds = new Set<string>()
      for (const hit of hits) {
        state.workingUserBlockages = deleteUserBlockage(state.workingUserBlockages, hit)
        deletedIds.add(hit.id)
      }
      host.setUserBlockages?.(state.workingUserBlockages)
      if (host.selectedBlockageId && deletedIds.has(host.selectedBlockageId)) {
        host.setSelectedBlockageId?.(null)
      }
      if (hits.length === 1 && !isAll) {
        record(true, i18n.t('Blockage \'{{name}}\' 삭제 (Undo 가능)', { name: hits[0].name }))
      } else {
        const kindPrefix = effKind === 'soft_blockage'
          ? 'Soft '
          : effKind === 'partial_blockage'
            ? 'Partial '
            : effKind === 'blockage'
              ? 'Hard '
              : ''
        record(true, i18n.t('{{kindPrefix}}Blockage {{count}}개 삭제 (Undo 가능)', { kindPrefix, count: hits.length }))
      }
      break
    }

    case 'blockage.restore': {
      const primary = host.panes.find(p => p.isPrimary)
      const resolved = resolveEffectiveBlockages(primary?.scene?.regions, state.workingUserBlockages)
      const rawTarget = action.target.trim()
      const lowTarget = rawTarget.toLowerCase()
      const isAll = /^(all|\*|전체|모두|전부|everything)$/i.test(rawTarget)
      const kindFromTarget: BlockageKind | undefined =
        lowTarget === 'soft' || lowTarget === 'soft_blockage' ? 'soft_blockage'
          : lowTarget === 'hard' || lowTarget === 'hard_blockage' || lowTarget === 'blockage' ? 'blockage'
            : lowTarget === 'partial' || lowTarget === 'partial_blockage' ? 'partial_blockage'
              : undefined
      const effKind = action.kind || (isAll ? undefined : kindFromTarget)
      const pool = effKind ? resolved.deletedDef.filter(b => b.kind === effKind) : resolved.deletedDef

      let hits: EditableBlockage[] = []
      if (isAll) {
        hits = pool
      } else {
        const exact = pool.find(b => b.id === rawTarget || b.source_key === rawTarget || b.name.toLowerCase() === lowTarget)
        if (exact) {
          hits = [exact]
        } else if (kindFromTarget && !action.kind) {
          hits = pool
        } else {
          const m = compileWildcardMatcher(rawTarget)
          const matched = pool.filter(b => m(b.name))
          hits = (rawTarget.includes('*') || rawTarget.includes('?')) ? matched : matched.slice(0, 1)
        }
      }
      if (!hits.length) {
        const emptyMsg = isAll
          ? i18n.t('복원할 삭제된 DEF Blockage가 없습니다.')
          : i18n.t('복원할 삭제 DEF Blockage \'{{target}}\'를 찾지 못했습니다.', { target: action.target })
        record(false, emptyMsg)
        break
      }
      for (const hit of hits) {
        state.workingUserBlockages = restoreDefBlockage(state.workingUserBlockages, hit.source_key || hit.id)
      }
      host.setUserBlockages?.(state.workingUserBlockages)
      if (hits.length === 1 && !isAll) {
        record(true, i18n.t('DEF Blockage \'{{name}}\' 복원', { name: hits[0].name }))
      } else {
        record(true, i18n.t('삭제된 DEF Blockage {{count}}개 복원', { count: hits.length }))
      }
      break
    }

    case 'blockage.focus': {
      const primary = host.panes.find(p => p.isPrimary)
      const resolved = resolveEffectiveBlockages(primary?.scene?.regions, state.workingUserBlockages)
      const m = compileWildcardMatcher(action.target)
      const hit = resolved.active.find(b => b.id === action.target || b.name.toLowerCase() === action.target.toLowerCase())
        || resolved.active.find(b => m(b.name))
      if (!hit || !primary?.canvasHandle) {
        record(false, i18n.t('포커스할 Blockage \'{{target}}\'를 찾지 못했습니다.', { target: action.target }))
        break
      }
      if (action.select !== false) host.setSelectedBlockageId?.(hit.id)
      const cur = primary.canvasHandle.getViewState()
      if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
      primary.canvasHandle.focusBbox(blockageBbox(hit.points), 0.25)
      record(true, i18n.t('Blockage \'{{name}}\' 확대', { name: hit.name }))
      break
    }

    case 'blockage.set_draw_mode': {
      host.setBlockageDrawKind?.(action.kind)
      if (action.kind) {
        const primary = host.panes.find(p => p.isPrimary)
        if (primary?.canvasHandle) {
          const cur = primary.canvasHandle.getViewState()
          if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
        }
      }
      record(true, action.kind ? i18n.t('Blockage 그리기 모드 ({{kind}})', { kind: action.kind }) : i18n.t('Blockage 그리기 모드 해제'))
      break
    }
  }
}

function upsertUserBlockages(list: EditableBlockage[], blk: EditableBlockage): EditableBlockage[] {
  return upsertUserBlockage(list, blk)
}
