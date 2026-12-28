/** Executor for Category B Floorplan Review actions (Bounds, Blockages, Sandbox, Checklist, Review, AHB, Datapath, Confluence) & master executeFloorplanActions / Tier-2 executor. */
import { BIST_CHECKLIST_ITEM_ID, DEFAULT_SUBBLOCK_CHECKLIST_ITEMS, DEFAULT_TOP_CHECKLIST_ITEMS, applyMacroOrientOp, detectAhbSramsFromScene, evaluateSandboxState, flipOrientX, flipOrientY, orientBoxInPlace, orientedSize, type BlockageKind, type ChecklistTemplateItem, type DatapathFlow, type EditableBlockage, type EffectiveMacroBox, type Orient, type ReviewPin } from '../floorplanApi'
import {
  blockageBbox,
  createNewBlockage,
  deleteUserBlockage,
  makeRectPoints,
  resolveEffectiveBlockages,
  restoreDefBlockage,
  upsertUserBlockage,
} from '../canvas/blockageModel'
import { MODULE_PALETTE } from '../moduleContours'
import { confirmGuesses, FLOW_VIEW_LABEL, replaceNodeLayers, resolveMermaidToFloorplan, withMermaidDirective } from '../mermaidDataPath'
import { boundBbox, formatBoundCommand, parseBoundCommands, pickUserBoundColor, rectToPolygon, type UserFloorplanBound } from '../boundCommands'
import { classifyActionRisk, describeActionShort, type FloorplanAction, type SandboxPackCorner, type SandboxPackFlow } from '../floorplanCommandSchema'
import { type ActionExecutionReport, type ActionTraceItem, type FloorplanCommandHost, SPATIAL_SIDE_KO_LABEL, compileWildcardMatcher, filterMacrosByCriteria, findMatchingMacros, getEffectiveMacrosForPane, macroBoundsOf } from './engineTypesAndMatchers'
import { computeMultiTierPacking } from './packingAndHotspots'
import { fetchMacroDataflow, fetchPlacementAnchors } from '../flylinePack'
import { computeDataflowMacroPlacement } from './dataflowPlacement'
import { dataflowToMermaid, flowFromDiagram, flowFromNetlist } from './macroDataflow'
import { computeFlylineMacroPlacement } from './flylinePlacement'
import { computeSmartMacroAutoPlacement, computeUnplaceStaging } from './macroPlacementSolver'
import {
  captureUndoSnapshot,
  resolveChecklistItemForCommand,
  resolveCustomViewForCommand,
  resolveSandboxTargetMacros,
  resolveViewInChecklistItem,
  waitForPostRenderFlush,
} from './undoSnapshot'
import { type ViewExecutionMutableState, executeViewCategoryAction } from './actionExecutorView'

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

  let workingSelectedSet = new Set(host.selectedSet)
  let workingOverrides = new Map(host.overrides)
  let workingUserBounds = [...host.userBounds]
  let workingUserBlockages = [...(host.userBlockages || [])]
  let workingAhbSramList = [...(host.ahbSramList || [])]
  let workingDatapaths = [...(host.datapaths || [])]
  let workingMermaidSource = (host.mermaidSource || '').trim()
  let workingReviewPins = [...host.reviewPins]
  let workingChecklistVerdicts = [...host.checklistVerdicts]

  const resolveBatchTargets = (explicitTargets?: string[]): EffectiveMacroBox[] => {
    const primary = host.panes.find(p => p.isPrimary)
    if (!primary?.scene) return []
    const eff = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
    if (explicitTargets?.length) {
      const out = new Map<string, EffectiveMacroBox>()
      for (const q of explicitTargets) {
        for (const m of findMatchingMacros(eff, q)) out.set(m.inst_name, m)
      }
      return Array.from(out.values())
    }
    if (workingSelectedSet.size > 0) {
      return eff.filter(m => workingSelectedSet.has(m.inst_name))
    }
    return resolveSandboxTargetMacros(host)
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
        detail: 'DB 저장/외부 반영 작업은 사용자 확인 후 실행됩니다.',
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
      const handledByView = await executeViewCategoryAction(host, action, record, viewState)
      if (handledByView) continue

      switch (action.type) {
        /* ── B1. CMU Bounds (Tier 1 — Undoable Draft) ── */
        case 'bound.add_from_tcl': {
          const primaryForBound = host.panes.find(p => p.isPrimary)
          const parsed = parseBoundCommands(action.tcl, {
            preferredTool: action.tool ?? 'auto',
            existingBounds: workingUserBounds,
            dieBbox: primaryForBound?.scene?.die_bbox,
          })
          if (!parsed.bounds.length) {
            const errMsg = parsed.diagnostics[0]?.message || '파싱 가능한 Bound Tcl 명령이 없습니다.'
            record(false, errMsg)
            break
          }
          workingUserBounds = [...workingUserBounds, ...parsed.bounds]
          host.setUserBounds(workingUserBounds)
          host.setSelectedUserBoundId(parsed.bounds[0].id)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
            primary.canvasHandle.focusBbox(boundBbox(parsed.bounds[0]), 0.25)
          }
          record(true, `CMU Bound ${parsed.bounds.length}개 추가 (${parsed.bounds.map(b => b.name).join(', ')})`)
          break
        }

        case 'bound.add_box': {
          const [bx0, by0, bx1, by1] = action.bbox
          const existingNames = new Set(workingUserBounds.map(b => b.name))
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
            color: pickUserBoundColor(workingUserBounds.map(b => b.color || '').filter(Boolean), workingUserBounds.length),
            visible: true,
            note: '',
          }
          workingUserBounds = [...workingUserBounds, newBound]
          host.setUserBounds(workingUserBounds)
          host.setSelectedUserBoundId(newBound.id)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
            primary.canvasHandle.focusBbox(action.bbox, 0.25)
          }
          record(true, `CMU Bound '${name}' 추가`)
          break
        }

        case 'bound.update': {
          const m = compileWildcardMatcher(action.nameOrId)
          const hit = workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
            || workingUserBounds.find(b => m(b.name))
          if (!hit) {
            record(false, `수정할 Bound '${action.nameOrId}'를 찾지 못했습니다.`)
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
          workingUserBounds = workingUserBounds.map(b => (b.id === hit.id ? updated : b))
          host.setUserBounds(workingUserBounds)
          host.setSelectedUserBoundId(updated.id)
          record(true, `CMU Bound '${updated.name}' 수정`)
          break
        }

        case 'bound.set_options': {
          const notes: string[] = []
          if (action.drawMode !== undefined) {
            host.setBoundDrawMode?.(action.drawMode)
            notes.push(`그리기 모드 ${action.drawMode ? 'ON' : 'OFF'}`)
          }
          if (action.drawFfOnly !== undefined) {
            host.setBoundDrawFfOnly?.(action.drawFfOnly)
            notes.push(`FF 전용 ${action.drawFfOnly ? 'ON' : 'OFF'}`)
          }
          if (action.preferredTool !== undefined) {
            host.setBoundPreferredTool?.(action.preferredTool)
            notes.push(`기본 툴=${action.preferredTool}`)
          }
          record(notes.length > 0, `Bound 옵션: ${notes.join(' · ')}`)
          break
        }

        case 'bound.focus': {
          const m = compileWildcardMatcher(action.nameOrId)
          const hit = workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
            || workingUserBounds.find(b => m(b.name))
          if (!hit) {
            record(false, `Bound '${action.nameOrId}'를 찾지 못했습니다.`)
            break
          }
          host.setSelectedUserBoundId(hit.id)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
            primary.canvasHandle.focusBbox(boundBbox(hit), 0.25)
          }
          record(true, `Bound '${hit.name}' 확대`)
          break
        }

        case 'bound.toggle_violations': {
          host.setShowUserBoundViolations(action.enabled)
          record(true, action.enabled ? 'Bound 이탈 강조 활성화' : 'Bound 이탈 강조 비활성화')
          break
        }

        case 'bound.highlight_targets': {
          const m = compileWildcardMatcher(action.nameOrId)
          const hit = workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
            || workingUserBounds.find(b => m(b.name))
          if (!hit) {
            record(false, `Bound '${action.nameOrId}'를 찾지 못했습니다.`)
            break
          }
          const an = host.boundAnalyses.get(hit.id)
          if (!an?.matchedNodePaths?.length) {
            record(false, `Bound '${hit.name}'에 매칭된 셀 계층이 없습니다.`)
            break
          }
          host.highlightBoundTargets(an.matchedNodePaths, hit.name, hit.color, Boolean(hit.ff_only))
          record(true, `Bound '${hit.name}' 대상 ${an.matchedNodePaths.length}개 색칠${hit.ff_only ? ' (FF+LAT)' : ''}`)
          break
        }

        case 'bound.remove': {
          const rawTarget = action.nameOrId.trim()
          if (/^(all|\*|전체|모두|전부|everything)$/i.test(rawTarget)) {
            if (!workingUserBounds.length) {
              record(false, '삭제할 Bound가 없습니다.')
              break
            }
            const cnt = workingUserBounds.length
            workingUserBounds = []
            host.setUserBounds(workingUserBounds)
            host.setSelectedUserBoundId(null)
            record(true, `Bound ${cnt}개 전체 삭제 (Undo 가능)`)
            break
          }
          const m = compileWildcardMatcher(rawTarget)
          const hit = workingUserBounds.find(b => b.id === rawTarget || b.name.toLowerCase() === rawTarget.toLowerCase())
            || workingUserBounds.find(b => m(b.name))
          if (!hit) {
            record(false, `삭제할 Bound '${action.nameOrId}'를 찾지 못했습니다.`)
            break
          }
          workingUserBounds = workingUserBounds.filter(b => b.id !== hit.id)
          host.setUserBounds(workingUserBounds)
          if (host.selectedUserBoundId === hit.id) host.setSelectedUserBoundId(null)
          record(true, `Bound '${hit.name}' 삭제 (Undo 가능)`)
          break
        }

        case 'blockage.add': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
          const kind = action.kind || 'blockage'
          const [bx0, by0, bx1, by1] = action.bbox
          const created = createNewBlockage(resolved.active, kind, bx0, by0, bx1, by1)
          const blk: EditableBlockage = {
            ...created,
            ...(action.name ? { name: action.name } : {}),
            ...(kind === 'partial_blockage' && action.maxDensityPct !== undefined ? { max_density_pct: action.maxDensityPct } : {}),
            ...(action.note !== undefined ? { note: action.note } : {}),
          }
          workingUserBlockages = upsertUserBlockage(workingUserBlockages, blk)
          host.setUserBlockages?.(workingUserBlockages)
          host.setSelectedBlockageId?.(blk.id)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
            primary.canvasHandle.focusBbox(blockageBbox(blk.points), 0.25)
          }
          record(true, `Blockage '${blk.name}' (${blk.kind}) 추가`)
          break
        }

        case 'blockage.update': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
          const m = compileWildcardMatcher(action.target)
          const hit = resolved.active.find(b => b.id === action.target || b.name.toLowerCase() === action.target.toLowerCase())
            || resolved.active.find(b => m(b.name))
          if (!hit) {
            record(false, `수정할 Blockage '${action.target}'를 찾지 못했습니다.`)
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
          workingUserBlockages = upsertUserBlockage(workingUserBlockages, updated)
          host.setUserBlockages?.(workingUserBlockages)
          host.setSelectedBlockageId?.(updated.id)
          record(true, `Blockage '${updated.name}' 수정`)
          break
        }

        case 'blockage.remove': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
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
              ? (effKind ? `삭제할 ${effKind} Blockage가 없습니다.` : '현재 활성 Blockage가 없습니다.')
              : `삭제할 Blockage '${action.target}'를 찾지 못했습니다.`
            record(false, emptyMsg)
            break
          }
          const deletedIds = new Set<string>()
          for (const hit of hits) {
            workingUserBlockages = deleteUserBlockage(workingUserBlockages, hit)
            deletedIds.add(hit.id)
          }
          host.setUserBlockages?.(workingUserBlockages)
          if (host.selectedBlockageId && deletedIds.has(host.selectedBlockageId)) {
            host.setSelectedBlockageId?.(null)
          }
          if (hits.length === 1 && !isAll) {
            record(true, `Blockage '${hits[0].name}' 삭제 (Undo 가능)`)
          } else {
            const kindPrefix = effKind === 'soft_blockage'
              ? 'Soft '
              : effKind === 'partial_blockage'
                ? 'Partial '
                : effKind === 'blockage'
                  ? 'Hard '
                  : ''
            record(true, `${kindPrefix}Blockage ${hits.length}개 삭제 (Undo 가능)`)
          }
          break
        }

        case 'blockage.restore': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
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
              ? '복원할 삭제된 DEF Blockage가 없습니다.'
              : `복원할 삭제 DEF Blockage '${action.target}'를 찾지 못했습니다.`
            record(false, emptyMsg)
            break
          }
          for (const hit of hits) {
            workingUserBlockages = restoreDefBlockage(workingUserBlockages, hit.source_key || hit.id)
          }
          host.setUserBlockages?.(workingUserBlockages)
          if (hits.length === 1 && !isAll) {
            record(true, `DEF Blockage '${hits[0].name}' 복원`)
          } else {
            record(true, `삭제된 DEF Blockage ${hits.length}개 복원`)
          }
          break
        }

        case 'blockage.focus': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
          const m = compileWildcardMatcher(action.target)
          const hit = resolved.active.find(b => b.id === action.target || b.name.toLowerCase() === action.target.toLowerCase())
            || resolved.active.find(b => m(b.name))
          if (!hit || !primary?.canvasHandle) {
            record(false, `포커스할 Blockage '${action.target}'를 찾지 못했습니다.`)
            break
          }
          if (action.select !== false) host.setSelectedBlockageId?.(hit.id)
          const cur = primary.canvasHandle.getViewState()
          if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
          primary.canvasHandle.focusBbox(blockageBbox(hit.points), 0.25)
          record(true, `Blockage '${hit.name}' 확대`)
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
          record(true, action.kind ? `Blockage 그리기 모드 (${action.kind})` : 'Blockage 그리기 모드 해제')
          break
        }

        /* ── B2. Sandbox Macro Placement (Tier 1 — Undoable Draft) ── */
        case 'sandbox.select_macros': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const eff = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
          const matched = eff.filter(m => {
            if (action.filter === 'sram' && m.kind !== 'sram') return false
            if (action.filter === 'non_sram' && m.kind === 'sram') return false
            if (action.bistGroup) {
              const bm = compileWildcardMatcher(action.bistGroup)
              if (!m.bist_group || !bm(m.bist_group)) return false
            } else if (action.filter === 'bist' && !m.bist_group) {
              return false
            }
            if (action.master) {
              const mm = compileWildcardMatcher(action.master)
              if (!mm(m.master)) return false
            }
            if (action.patterns?.length) {
              const pms = action.patterns.map(compileWildcardMatcher)
              if (!pms.some(fn => fn(m.inst_name) || fn(m.master))) return false
            }
            return true
          })
          if (!matched.length) {
            record(false, '조건과 일치하는 매크로가 없습니다.')
            break
          }
          workingSelectedSet = new Set(matched.map(m => m.inst_name))
          host.setSelectedSet(new Set(workingSelectedSet))
          primary.setSelectedInst(matched[0].inst_name)
          host.setTool('sandbox')
          record(true, `매크로 ${matched.length}개 선택 (Sandbox 활성)`)
          break
        }

        case 'sandbox.move': {
          const targets = resolveBatchTargets(action.targets)
          if (!targets.length) {
            record(false, '이동할 매크로가 선택되지 않았습니다.')
            break
          }
          let moved = 0
          for (const m of targets) {
            if (m.locked) continue
            const prevOv = workingOverrides.get(m.inst_name)
            const nextLlx = action.llx !== undefined ? action.llx : m.llx + (action.dx ?? 0)
            const nextLly = action.lly !== undefined ? action.lly : m.lly + (action.dy ?? 0)
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: Number(nextLlx.toFixed(2)),
              lly: Number(nextLly.toFixed(2)),
              orient: m.orient,
              halo_um: prevOv?.halo_um ?? m.halo_um,
              locked: false,
              unplaced: false,
            })
            moved++
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(moved > 0, moved > 0 ? `매크로 ${moved}개 이동` : '잠긴 매크로만 선택되어 이동하지 않았습니다.')
          break
        }

        case 'sandbox.swap': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allEffective = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
          const dieBbox = primary.scene.die_bbox
          const rawA = filterMacrosByCriteria(allEffective, dieBbox, {
            kind: action.kind,
            side: action.sideA,
            patterns: action.targetsA,
          })
          const rawB = filterMacrosByCriteria(allEffective, dieBbox, {
            kind: action.kind,
            side: action.sideB,
            patterns: action.targetsB,
          })
          const namesA = new Set(rawA.map(m => m.inst_name))
          const namesB = new Set(rawB.map(m => m.inst_name))
          const groupA = rawA.filter(m => !namesB.has(m.inst_name))
          const groupB = rawB.filter(m => !namesA.has(m.inst_name))

          const labelOfSide = (side?: typeof action.sideA, targets?: string[]) => {
            const parts: string[] = []
            if (side) parts.push(SPATIAL_SIDE_KO_LABEL[side] || side)
            if (targets?.length) parts.push(targets.slice(0, 2).join(', '))
            if (action.kind === 'sram') parts.push('SRAM')
            else if (action.kind === 'macro') parts.push('Macro')
            else if (action.kind === 'non_sram') parts.push('비-SRAM')
            return parts.join(' ') || '그룹'
          }
          const labelA = labelOfSide(action.sideA, action.targetsA)
          const labelB = labelOfSide(action.sideB, action.targetsB)

          if (!groupA.length || !groupB.length) {
            const missing = !groupA.length && !groupB.length
              ? `${labelA}·${labelB}`
              : !groupA.length
                ? labelA
                : labelB
            record(false, `교환 대상(${missing})과 일치하는 매크로를 찾지 못했습니다.`)
            break
          }
          const movableA = groupA.filter(m => !m.locked)
          const movableB = groupB.filter(m => !m.locked)
          if (!movableA.length || !movableB.length) {
            record(false, '교환 대상 중 한쪽 매크로가 모두 잠금(Lock) 상태여서 위치를 교환하지 않았습니다.')
            break
          }

          const groupBboxOf = (list: EffectiveMacroBox[]): [number, number, number, number] => {
            let x0 = Infinity
            let y0 = Infinity
            let x1 = -Infinity
            let y1 = -Infinity
            for (const m of list) {
              const [mx0, my0, mx1, my1] = macroBoundsOf(m)
              if (mx0 < x0) x0 = mx0
              if (my0 < y0) y0 = my0
              if (mx1 > x1) x1 = mx1
              if (my1 > y1) y1 = my1
            }
            return [x0, y0, x1, y1]
          }

          const [ax0, ay0, ax1, ay1] = groupBboxOf(movableA)
          const [bx0, by0, bx1, by1] = groupBboxOf(movableB)
          const aw = ax1 - ax0
          const ah = ay1 - ay0
          const bw = bx1 - bx0
          const bh = by1 - by0
          const acx = (ax0 + ax1) * 0.5
          const acy = (ay0 + ay1) * 0.5
          const bcx = (bx0 + bx1) * 0.5
          const bcy = (by0 + by1) * 0.5

          const sepX = Math.abs(bcx - acx)
          const sepY = Math.abs(bcy - acy)
          const xSeparated = ax1 <= bx0 || bx1 <= ax0 || (sepX >= sepY && sepX > 0.5)
          const ySeparated = ay1 <= by0 || by1 <= ay0 || (sepY > sepX && sepY > 0.5)

          let targetAx0 = bcx - aw * 0.5
          let targetBx0 = acx - bw * 0.5
          if (xSeparated && acx < bcx) {
            targetAx0 = bx1 - aw
            targetBx0 = ax0
          } else if (xSeparated && acx > bcx) {
            targetAx0 = bx0
            targetBx0 = ax1 - bw
          }

          let targetAy0 = bcy - ah * 0.5
          let targetBy0 = acy - bh * 0.5
          if (ySeparated && acy < bcy) {
            targetAy0 = by1 - ah
            targetBy0 = ay0
          } else if (ySeparated && acy > bcy) {
            targetAy0 = by0
            targetBy0 = ay1 - bh
          }

          if (dieBbox) {
            const [dx0, dy0, dx1, dy1] = dieBbox
            if (dx1 - dx0 >= aw) targetAx0 = Math.max(dx0, Math.min(dx1 - aw, targetAx0))
            if (dy1 - dy0 >= ah) targetAy0 = Math.max(dy0, Math.min(dy1 - ah, targetAy0))
            if (dx1 - dx0 >= bw) targetBx0 = Math.max(dx0, Math.min(dx1 - bw, targetBx0))
            if (dy1 - dy0 >= bh) targetBy0 = Math.max(dy0, Math.min(dy1 - bh, targetBy0))
          }

          const mirror = Boolean(action.mirror)
          const mirrorHorizontal = sepX >= sepY
          const applyGroupMove = (
            list: EffectiveMacroBox[],
            srcX0: number,
            srcY0: number,
            gw: number,
            gh: number,
            dstX0: number,
            dstY0: number,
          ) => {
            for (const m of list) {
              const [ow, oh] = orientedSize(m.width, m.height, m.orient)
              const prevOv = workingOverrides.get(m.inst_name)
              let nextLlx = dstX0 + (m.llx - srcX0)
              let nextLly = dstY0 + (m.lly - srcY0)
              let nextOrient = m.orient
              if (mirror) {
                if (mirrorHorizontal) {
                  nextLlx = dstX0 + (gw - (m.llx - srcX0) - ow)
                  nextOrient = flipOrientX(m.orient)
                } else {
                  nextLly = dstY0 + (gh - (m.lly - srcY0) - oh)
                  nextOrient = flipOrientY(m.orient)
                }
              }
              workingOverrides.set(m.inst_name, {
                inst_name: m.inst_name,
                llx: Number(nextLlx.toFixed(2)),
                lly: Number(nextLly.toFixed(2)),
                orient: nextOrient,
                halo_um: prevOv?.halo_um ?? m.halo_um,
                locked: false,
              })
            }
          }

          applyGroupMove(movableA, ax0, ay0, aw, ah, targetAx0, targetAy0)
          applyGroupMove(movableB, bx0, by0, bw, bh, targetBx0, targetBy0)

          const movedAll = [...movableA, ...movableB]
          workingSelectedSet = new Set(movedAll.map(m => m.inst_name))
          host.setSelectedSet(new Set(workingSelectedSet))
          primary.setSelectedInst(movedAll[0].inst_name)
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))

          const drc = evaluateSandboxState(primary.scene, workingOverrides)
          const lockedSkipped = (groupA.length - movableA.length) + (groupB.length - movableB.length)
          const lockedNote = lockedSkipped > 0 ? ` · 잠금 제외 ${lockedSkipped}개` : ''
          const mirrorNote = mirror ? ' · 미러 적용' : ''
          record(
            true,
            `${labelA} ${movableA.length}개 ↔ ${labelB} ${movableB.length}개 위치 교환 (Sandbox 활성${mirrorNote} · DRC 겹침 ${drc.overlapping.size} / 이탈 ${drc.outOfBounds.size})${lockedNote}`,
          )
          break
        }

        case 'sandbox.align': {
          const targets = resolveBatchTargets(action.targets)
          if (targets.length < 2) {
            record(false, '정렬하려면 2개 이상의 매크로가 필요합니다.')
            break
          }
          const horizontal = action.edge === 'left' || action.edge === 'right' || action.edge === 'hcenter'
          const keyOf = (m: EffectiveMacroBox) => {
            const [x0, y0, x1, y1] = macroBoundsOf(m)
            switch (action.edge) {
              case 'left': return x0
              case 'right': return x1
              case 'hcenter': return (x0 + x1) * 0.5
              case 'bottom': return y0
              case 'top': return y1
              default: return (y0 + y1) * 0.5
            }
          }
          const anchor = targets.find(m => m.locked)
          const vals = targets.map(keyOf)
          const refVal = anchor
            ? keyOf(anchor)
            : action.edge === 'left' || action.edge === 'bottom'
              ? Math.min(...vals)
              : action.edge === 'right' || action.edge === 'top'
                ? Math.max(...vals)
                : vals.reduce((a, b) => a + b, 0) / vals.length
          let moved = 0
          for (const m of targets) {
            if (m.locked) continue
            const [ow, oh] = orientedSize(m.width, m.height, m.orient)
            const size = horizontal ? ow : oh
            const start = action.edge === 'right' || action.edge === 'top'
              ? refVal - size
              : action.edge === 'hcenter' || action.edge === 'vcenter'
                ? refVal - size * 0.5
                : refVal
            const prevOv = workingOverrides.get(m.inst_name)
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: horizontal ? Number(start.toFixed(2)) : m.llx,
              lly: horizontal ? m.lly : Number(start.toFixed(2)),
              orient: m.orient,
              halo_um: prevOv?.halo_um ?? m.halo_um,
              locked: false,
            })
            moved++
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(moved > 0, `매크로 ${moved}개 ${action.edge} 정렬`)
          break
        }

        case 'sandbox.stack': {
          const targets = resolveBatchTargets(action.targets)
          if (targets.length < 2) {
            record(false, '배치하려면 2개 이상의 매크로가 필요합니다.')
            break
          }
          const gap = action.gapUm ?? 15
          const sorted = [...targets].sort((a, b) => (action.axis === 'x' ? a.llx - b.llx : a.lly - b.lly))
          const anchor = sorted.find(m => m.locked) || sorted[0]
          let cursor = action.axis === 'x' ? anchor.llx : anchor.lly
          let moved = 0
          for (const m of sorted) {
            const [ow, oh] = orientedSize(m.width, m.height, m.orient)
            const prevOv = workingOverrides.get(m.inst_name)
            if (!m.locked) {
              workingOverrides.set(m.inst_name, {
                inst_name: m.inst_name,
                llx: action.axis === 'x' ? Number(cursor.toFixed(2)) : anchor.llx,
                lly: action.axis === 'x' ? anchor.lly : Number(cursor.toFixed(2)),
                orient: m.orient,
                halo_um: prevOv?.halo_um ?? m.halo_um,
                locked: false,
              })
              moved++
            } else {
              cursor = action.axis === 'x' ? m.llx : m.lly
            }
            cursor += (action.axis === 'x' ? ow : oh) + gap
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(moved > 0, `매크로 ${moved}개 ${action.axis.toUpperCase()}축 ${gap}µm 간격 배치`)
          break
        }

        case 'sandbox.pack_grid': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allEffective = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
          let matched: EffectiveMacroBox[]
          if (action.targets?.length) {
            const seen = new Map<string, EffectiveMacroBox>()
            for (const pat of action.targets) {
              for (const m of findMatchingMacros(allEffective, pat)) seen.set(m.inst_name, m)
            }
            matched = Array.from(seen.values())
          } else if (workingSelectedSet.size > 0) {
            matched = allEffective.filter(m => workingSelectedSet.has(m.inst_name))
          } else {
            matched = [...allEffective]
          }

          let fallbackKindNote = ''
          if (action.kind === 'sram') {
            const sramOnly = matched.filter(m => m.kind === 'sram')
            if (sramOnly.length > 0) {
              matched = sramOnly
            } else if (action.targets?.length && matched.length > 0) {
              const nonSub = matched.filter(m => m.kind !== 'subblock')
              if (nonSub.length > 0) {
                matched = nonSub
                fallbackKindNote = ' (kind=sram 미분류 매크로 포함)'
              } else {
                matched = []
              }
            } else {
              matched = []
            }
          } else if (action.kind === 'non_sram') {
            matched = matched.filter(m => m.kind !== 'sram')
          }

          if (!matched.length) {
            const desc = action.targets?.length ? `패턴(${action.targets.join(', ')})` : (action.kind || '선택')
            record(false, `${desc} 조건에 일치하는 배치 대상 매크로가 없습니다.`)
            break
          }

          const movable = matched.filter(m => !m.locked)
          if (!movable.length) {
            record(false, `일치하는 매크로 ${matched.length}개가 모두 잠금(Lock) 상태여서 이동하지 않았습니다.`)
            break
          }

          const movableNames = new Set(movable.map(m => m.inst_name))
          const obstacles = allEffective.filter(m => !movableNames.has(m.inst_name) && !m.unplaced)
          const gapXUm = action.gapXUm ?? action.gapUm ?? 15
          const gapYUm = action.gapYUm ?? action.gapUm ?? 15
          const corner: SandboxPackCorner = action.corner || 'bottom_left'
          const tiers = action.tiers ?? 2
          const maxTiers = Math.max(tiers, action.maxTiers ?? Math.max(tiers, 8))
          const defaultFlow: SandboxPackFlow = action.flow || (corner === 'top' || corner === 'bottom' ? 'row_first' : 'column_first')
          const defaultSortBy = action.sortBy || (defaultFlow === 'column_first' ? 'width_desc' : 'height_desc')

          const packRes = computeMultiTierPacking(movable, primary.scene, obstacles, {
            corner,
            flow: action.flow,
            gapXUm,
            gapYUm,
            obstacleGapXUm: action.obstacleGapUm ?? gapXUm,
            obstacleGapYUm: action.obstacleGapUm ?? gapYUm,
            marginUm: action.marginUm ?? 10,
            explicitMargin: action.marginUm !== undefined,
            tiers,
            maxTiers,
            sortBy: defaultSortBy,
            respectHalo: action.respectHalo !== false,
            userBlockages: workingUserBlockages,
          })

          // Stage any overflow macros cleanly in the bottom Unplaced tray instead of dumping them out-of-bounds
          const inDieCount = packRes.placements.length - packRes.overflowCount
          const inDiePlacements = packRes.placements.slice(0, inDieCount)
          const overflowNames = new Set(packRes.placements.slice(inDieCount).map(p => p.inst_name))
          for (const p of inDiePlacements) {
            const prevOv = workingOverrides.get(p.inst_name)
            workingOverrides.set(p.inst_name, {
              inst_name: p.inst_name,
              llx: Number(p.llx.toFixed(2)),
              lly: Number(p.lly.toFixed(2)),
              orient: p.orient,
              halo_um: prevOv?.halo_um ?? p.halo_um,
              locked: false,
              unplaced: false,
            })
          }
          if (overflowNames.size > 0) {
            const overflowMacros = movable.filter(m => overflowNames.has(m.inst_name))
            const existingUnplaced = allEffective.filter(m => m.unplaced && !movableNames.has(m.inst_name))
            const staged = computeUnplaceStaging(overflowMacros, primary.scene, {
              side: 'bottom',
              existingUnplaced,
            })
            for (const u of staged.placements) {
              const prevOv = workingOverrides.get(u.inst_name)
              workingOverrides.set(u.inst_name, {
                inst_name: u.inst_name,
                llx: u.llx,
                lly: u.lly,
                orient: u.orient,
                halo_um: prevOv?.halo_um ?? u.halo_um,
                locked: false,
                unplaced: true,
              })
            }
          }

          workingSelectedSet = new Set(movable.map(m => m.inst_name))
          host.setSelectedSet(new Set(workingSelectedSet))
          primary.setSelectedInst(movable[0].inst_name)
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          primary.canvasHandle?.focusBbox(packRes.bbox, 0.28)

          const drc = evaluateSandboxState(primary.scene, workingOverrides)
          const gapLabel = gapXUm === gapYUm ? `${gapXUm}µm` : `${gapXUm}/${gapYUm}µm`
          const tierNote = packRes.expandedFromPreferred
            ? `${packRes.preferredTiers}단 공간 부족 → ${packRes.tiersUsed}단 자동 확장`
            : `${packRes.tiersUsed}단`
          const avoidedParts: string[] = []
          if (packRes.avoidedObstacles.macros > 0) avoidedParts.push(`매크로 ${packRes.avoidedObstacles.macros}`)
          if (packRes.avoidedObstacles.blockages > 0) avoidedParts.push(`블로키지 ${packRes.avoidedObstacles.blockages}`)
          if (packRes.avoidedObstacles.dieNotch) avoidedParts.push('Die 노치')
          const avoidedNote = avoidedParts.length ? ` · 장애물 회피(${avoidedParts.join('/')})` : ''
          const overflowNote = packRes.overflowCount > 0 ? ` · 공간 부족 ${packRes.overflowCount}개 Unplaced 트레이 정리` : ''
          const lockedNote = matched.length > movable.length ? ` · 잠금 제외 ${matched.length - movable.length}개` : ''
          record(
            true,
            `매크로 ${movable.length}개 ${corner} ${tierNote} 배치 (간격 ${gapLabel}${avoidedNote} · DRC 겹침 ${drc.overlapping.size} / 이탈 ${drc.outOfBounds.size})${overflowNote}${lockedNote}${fallbackKindNote}`,
          )
          break
        }

        case 'sandbox.unplace': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allEffective = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
          let matched: EffectiveMacroBox[]
          if (action.targets?.length) {
            const seen = new Map<string, EffectiveMacroBox>()
            for (const pat of action.targets) {
              for (const m of findMatchingMacros(allEffective, pat)) seen.set(m.inst_name, m)
            }
            matched = Array.from(seen.values())
          } else if (workingSelectedSet.size > 0 && !action.kind) {
            matched = allEffective.filter(m => workingSelectedSet.has(m.inst_name))
          } else {
            matched = [...allEffective]
          }
          if (action.kind === 'sram') matched = matched.filter(m => m.kind === 'sram')
          else if (action.kind === 'non_sram') matched = matched.filter(m => m.kind !== 'sram')
          else if (action.kind === 'macro') matched = matched.filter(m => m.kind === 'macro')

          const movable = action.includeLocked ? matched : matched.filter(m => !m.locked)
          if (!movable.length) {
            record(false, matched.length ? `일치하는 매크로 ${matched.length}개가 모두 잠금 상태여서 Unplace 하지 않았습니다.` : 'Unplace 대상 매크로가 없습니다.')
            break
          }
          const movableNames = new Set(movable.map(m => m.inst_name))
          const existingUnplaced = allEffective.filter(m => m.unplaced && !movableNames.has(m.inst_name))
          const staged = computeUnplaceStaging(movable, primary.scene, {
            side: action.side ?? 'bottom',
            gapUm: action.gapUm,
            existingUnplaced,
          })
          for (const p of staged.placements) {
            const prevOv = workingOverrides.get(p.inst_name)
            workingOverrides.set(p.inst_name, {
              inst_name: p.inst_name,
              llx: p.llx,
              lly: p.lly,
              orient: p.orient,
              halo_um: prevOv?.halo_um ?? p.halo_um,
              locked: false,
              unplaced: true,
            })
          }
          workingSelectedSet = new Set(movable.map(m => m.inst_name))
          host.setSelectedSet(new Set(workingSelectedSet))
          primary.setSelectedInst(movable[0].inst_name)
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          primary.canvasHandle?.focusBbox(staged.unionWithDieBbox, 0.08)

          const sideKo = staged.side === 'right' ? '우측' : staged.side === 'top' ? '상단' : staged.side === 'left' ? '좌측' : '하단'
          const lockedNote = matched.length > movable.length ? ` · 잠금 유지 ${matched.length - movable.length}개` : ''
          record(true, `매크로 ${movable.length}개를 블록 ${sideKo} 윤곽선 밖으로 Unplace 정리했습니다${lockedNote}`)
          break
        }

        case 'sandbox.auto_place': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allEffective = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
          const scope = action.scope ?? 'auto'
          let matched: EffectiveMacroBox[]
          let scopeNote = ''

          if (action.targets?.length) {
            const seen = new Map<string, EffectiveMacroBox>()
            for (const pat of action.targets) {
              for (const m of findMatchingMacros(allEffective, pat)) seen.set(m.inst_name, m)
            }
            matched = Array.from(seen.values())
          } else if (scope === 'unplaced') {
            matched = allEffective.filter(m => m.unplaced)
            scopeNote = '미배치 대상'
          } else if (scope === 'selected') {
            matched = workingSelectedSet.size > 0
              ? allEffective.filter(m => workingSelectedSet.has(m.inst_name))
              : [...allEffective]
            scopeNote = workingSelectedSet.size > 0 ? '선택 대상' : '전체 대상'
          } else if (scope === 'all') {
            matched = [...allEffective]
            scopeNote = '전체 대상'
          } else {
            // Default 'auto': if unplaced macros exist, place those into open perimeter; else selected or all unlocked
            const unplacedPool = allEffective.filter(m => m.unplaced && !m.locked)
            if (unplacedPool.length > 0 && !action.kind) {
              matched = unplacedPool
              scopeNote = 'Unplaced 우선'
            } else if (unplacedPool.length > 0 && action.kind) {
              const filteredUnplaced = unplacedPool.filter(m =>
                action.kind === 'sram' ? m.kind === 'sram'
                  : action.kind === 'non_sram' ? m.kind !== 'sram'
                    : action.kind === 'macro' ? m.kind === 'macro'
                      : true,
              )
              matched = filteredUnplaced.length > 0 ? filteredUnplaced : [...allEffective]
              scopeNote = filteredUnplaced.length > 0 ? 'Unplaced 우선' : '전체 대상'
            } else if (workingSelectedSet.size > 0 && !action.kind) {
              matched = allEffective.filter(m => workingSelectedSet.has(m.inst_name))
              scopeNote = '선택 대상'
            } else {
              matched = [...allEffective]
              scopeNote = '전체 대상'
            }
          }

          if (action.kind === 'sram') matched = matched.filter(m => m.kind === 'sram')
          else if (action.kind === 'non_sram') matched = matched.filter(m => m.kind !== 'sram')
          else if (action.kind === 'macro') matched = matched.filter(m => m.kind === 'macro')

          if (!matched.length) {
            record(false, scope === 'unplaced' ? '배치할 Unplaced 매크로가 없습니다.' : '자동 배치 조건과 일치하는 매크로가 없습니다.')
            break
          }

          const movable = matched.filter(m => !m.locked)
          if (!movable.length) {
            record(false, `대상 매크로 ${matched.length}개가 모두 잠금 상태여서 배치하지 않았습니다.`)
            break
          }

          const movableNames = new Set(movable.map(m => m.inst_name))
          const fixedMacros = allEffective.filter(m => !movableNames.has(m.inst_name))
          if (action.flyline) {
            const { direction, pins = 'data', dataPins, basis = 'netlist' } = action.flyline
            const dirKo = direction === 'fanin' ? '입력' : direction === 'fanout' ? '출력' : '입출력'
            const applyPlacements = (placements: { inst_name: string; llx: number; lly: number; orient: Orient }[]) => {
              for (const p of placements) {
                const prev = allEffective.find(m => m.inst_name === p.inst_name)
                workingOverrides.set(p.inst_name, { ...p, halo_um: prev?.halo_um, locked: false, unplaced: false })
              }
              workingSelectedSet = new Set(placements.map(p => p.inst_name))
              host.setSelectedSet(new Set(workingSelectedSet))
              primary.setSelectedInst(placements[0].inst_name)
              host.setTool('sandbox')
              host.setOverrides(new Map(workingOverrides))
              primary.canvasHandle?.fitToDie()
            }

            if (basis !== 'placed') {
              const { scene } = primary
              let flow
              if (basis === 'diagram') {
                const res = resolveMermaidToFloorplan(workingMermaidSource, {
                  scene,
                  cellPackStore: primary.cellPackStore,
                  cellNamePackStore: primary.cellNamePackStore ?? null,
                  macros: allEffective,
                })
                if (!res.flowEdges.length) {
                  record(false, '도면에 적용된 Data-path 연결이 없습니다. 먼저 netlist에서 dataflow를 추출하거나 Mermaid를 적용해 주세요.')
                  break
                }
                flow = flowFromDiagram(res, scene, allEffective, movable)
              } else {
                if (!primary.hasConnectivityPack || !primary.fpId || !host.authRequest) {
                  record(false, 'Netlist 팩(DAFPNETL)이 없어 dataflow 기준 배치를 실행하지 않았습니다.')
                  break
                }
                const names = pins === 'all' ? ['*'] : direction !== 'both' && dataPins?.length ? dataPins : undefined
                try {
                  const raw = await fetchMacroDataflow(host.authRequest, primary.fpId, {
                    targets: allEffective.map(m => m.inst_name),
                    ...(names && direction !== 'fanout' ? { data_in_pins: names } : {}),
                    ...(names && direction !== 'fanin' ? { data_out_pins: names } : {}),
                  })
                  flow = flowFromNetlist(raw, movable, direction)
                } catch (err) {
                  record(false, `메모리 dataflow 조회 실패로 배치하지 않았습니다: ${err instanceof Error ? err.message : String(err)}`)
                  break
                }
              }
              const res = await computeDataflowMacroPlacement(movable, scene, allEffective, flow, {
                channelGapUm: action.channelGapUm,
                pinChannelUm: action.pinChannelUm,
                pairGapUm: action.pairGapUm,
                edgeMarginUm: action.edgeMarginUm,
                maxStack: action.maxStack,
                respectHalo: action.respectHalo !== false,
                edges: action.edges,
                zonePlan: action.zonePlan,
                userBlockages: workingUserBlockages,
                existingOverrides: workingOverrides,
                pinPackStore: primary.pinPackStore,
              })
              if (!res.ok) {
                record(false, res.reason === 'no_space'
                  ? '겹침 없이 배치할 공간이 부족해 기존 배치를 유지했습니다.'
                  : flow.guessedNodes ? `확정된 연결이 없어 배치하지 않았습니다. Data-path의 추정 노드 ${flow.guessedNodes}개를 먼저 확정해 주세요.`
                  : '메모리와 이어진 port·macro·모듈을 찾지 못해 배치하지 않았습니다. data 핀 이름을 지정하거나 Data-path를 직접 그려 주세요.')
                break
              }
              const lengthNote = res.beforeUm === null
                ? `연결 평균 ${res.afterUm.toFixed(0)}µm`
                : `연결 평균 ${res.beforeUm.toFixed(0)} → ${res.afterUm.toFixed(0)}µm`
              if (!res.improved) {
                record(false, `더 나은 배치를 찾지 못해 기존 배치를 유지했습니다 (${lengthNote}). 새로 배치하려면 먼저 Unplace해 주세요.`)
                break
              }
              applyPlacements(res.placements)
              const wallKo = { left: '좌', right: '우', top: '상', bottom: '하' }
              const shown = [...res.blocks].sort((a, b) => b.count - a.count).slice(0, 5)
              const notes = [
                `묶음 ${res.blocks.length}개: ${shown.map(b => `${b.label}×${b.count} ${wallKo[b.edge]}변 ${b.stack}단`).join(', ')}${res.blocks.length > shown.length ? ' 외' : ''}`,
                ...(res.anchored ? [] : ['위치가 정해진 port·고정 매크로가 연결돼 있지 않아 메모리끼리의 상대 위치만 의미가 있습니다']),
                ...(flow.unplacedPorts ? [`위치 없는 port 버스 ${flow.unplacedPorts}개 제외`] : []),
                ...(flow.guessedNodes ? [`확정하지 않은 추정 노드 ${flow.guessedNodes}개 제외`] : []),
                ...(res.unlinked ? [`연결 미확인 ${res.unlinked}개`] : []),
                ...(matched.length > movable.length ? [`잠금 유지 ${matched.length - movable.length}개`] : []),
              ]
              record(true, `${res.placements.length}개를 ${basis === 'diagram' ? '도면의 Data-path' : `${dirKo} dataflow`} 기준으로 배치 (${lengthNote}, 셀 위치 미사용 추정치) · ${notes.join(' · ')}`)
              break
            }

            if (!primary.hasConnectivityPack || !primary.fpId || !host.authRequest) {
              record(false, 'Netlist 팩(DAFPNETL)이 없어 flyline 기준 배치를 실행하지 않았습니다.')
              break
            }
            const dirs = direction === 'both' ? (['fanin', 'fanout'] as const) : [direction]
            const { authRequest } = host
            const { fpId, scene } = primary
            let anchorSets
            try {
              anchorSets = await Promise.all(dirs.map(async dir => (await fetchPlacementAnchors(authRequest, fpId, {
                targets: movable.map(m => m.inst_name),
                direction: dir,
                pins,
                // Custom names describe one side only; with both directions the server defaults apply.
                ...(dataPins?.length && direction !== 'both' ? { data_pins: dataPins } : {}),
              })).macros))
            } catch (err) {
              record(false, `Flyline 연결 조회 실패로 배치하지 않았습니다: ${err instanceof Error ? err.message : String(err)}`)
              break
            }
            const res = await computeFlylineMacroPlacement(movable, scene, allEffective, anchorSets, {
              channelGapUm: action.channelGapUm,
              pinChannelUm: action.pinChannelUm,
              pairGapUm: action.pairGapUm,
              edgeMarginUm: action.edgeMarginUm,
              respectHalo: action.respectHalo !== false,
              edges: action.edges,
              zonePlan: action.zonePlan,
              userBlockages: workingUserBlockages,
              existingOverrides: workingOverrides,
              pinPackStore: primary.pinPackStore,
            })
            const infos = anchorSets.flat()
            if (!res.ok) {
              const samples = Array.from(new Set(infos.flatMap(a => a.unmatched_pin_samples))).slice(0, 8)
              record(false, res.reason === 'no_space'
                ? '겹침 없이 배치할 공간이 부족해 기존 배치를 유지했습니다.'
                : `추적 가능한 data 연결이 없어 배치하지 않았습니다.${samples.length ? ` data 핀 이름을 지정해 주세요 (발견된 핀: ${samples.join(', ')})` : ''}`)
              break
            }
            const lengthNote = res.beforeUm === null
              ? `bit당 평균 ${res.afterUm.toFixed(1)}µm`
              : `bit당 평균 ${res.beforeUm.toFixed(1)} → ${res.afterUm.toFixed(1)}µm`
            if (!res.improved) {
              record(false, `${dirKo} flyline이 더 짧아지는 배치를 찾지 못해 기존 배치를 유지했습니다 (${lengthNote}).`)
              break
            }
            applyPlacements(res.placements)
            const sum = (pick: (a: (typeof infos)[number]) => number) => infos.reduce((s, a) => s + pick(a), 0)
            const passed = sum(a => a.attached_ffs + a.dedicated_far_ffs)
            const untraced = new Set(infos.filter(a => !a.anchors.length).map(a => a.name)).size
            const notes = [
              `data 핀 ${sum(a => a.traced_pins)}/${sum(a => a.data_pins)}개 추적`,
              ...(passed ? [`매크로를 따라다니는 FF ${passed}개(인접 ${sum(a => a.attached_ffs)})는 앞뒤 단 기준`] : []),
              ...(sum(a => a.shared_ffs) ? [`매크로 공유 FF ${sum(a => a.shared_ffs)}개`] : []),
              ...(untraced ? [`연결 미확인 ${untraced}개`] : []),
              ...(matched.length > movable.length ? [`잠금 유지 ${matched.length - movable.length}개`] : []),
              `가장 먼 매크로: ${res.worst.map(w => `${w.name} ${w.avgUm.toFixed(0)}µm`).join(', ')}`,
            ]
            record(true, `${res.placements.length}개를 ${dirKo} flyline 기준으로 배치 (${lengthNote}) · ${notes.join(' · ')}`)
            break
          }

          const res = computeSmartMacroAutoPlacement(movable, primary.scene, fixedMacros, {
            strategy: action.strategy ?? 'perimeter',
            edges: action.edges,
            zonePlan: action.zonePlan,
            channelGapUm: action.channelGapUm,
            pinChannelUm: action.pinChannelUm,
            pairGapUm: action.pairGapUm,
            edgeMarginUm: action.edgeMarginUm,
            respectHalo: action.respectHalo !== false,
            avoidCongestion: action.avoidCongestion !== false,
            optimizeFor: action.optimizeFor ?? 'balanced',
            candidates: action.candidates ?? 6,
            userBlockages: workingUserBlockages,
            pinPackStore: primary.pinPackStore,
            routingPackStore: primary.routingPackStore,
            unplaceSide: 'bottom',
            existingOverrides: workingOverrides,
          })

          for (const p of res.placements) {
            const prevOv = workingOverrides.get(p.inst_name)
            workingOverrides.set(p.inst_name, {
              inst_name: p.inst_name,
              llx: p.llx,
              lly: p.lly,
              orient: p.orient,
              halo_um: prevOv?.halo_um ?? p.halo_um,
              locked: false,
              unplaced: false,
            })
          }
          for (const u of res.overflowUnplaced) {
            const prevOv = workingOverrides.get(u.inst_name)
            workingOverrides.set(u.inst_name, {
              inst_name: u.inst_name,
              llx: u.llx,
              lly: u.lly,
              orient: u.orient,
              halo_um: prevOv?.halo_um ?? u.halo_um,
              locked: false,
              unplaced: true,
            })
          }

          workingSelectedSet = new Set(movable.map(m => m.inst_name))
          host.setSelectedSet(new Set(workingSelectedSet))
          primary.setSelectedInst(movable[0].inst_name)
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          if (res.overflowCount > 0) {
            const [dx0, dy0, dx1, dy1] = primary.scene.die_bbox
            let ux0 = dx0, uy0 = dy0, ux1 = dx1, uy1 = dy1
            for (const u of res.overflowUnplaced) {
              ux0 = Math.min(ux0, u.llx)
              uy0 = Math.min(uy0, u.lly)
              ux1 = Math.max(ux1, u.llx + u.ow)
              uy1 = Math.max(uy1, u.lly + u.oh)
            }
            primary.canvasHandle?.focusBbox([ux0, uy0, ux1, uy1], 0.08)
          } else {
            primary.canvasHandle?.fitToDie()
          }

          const edgeKoMap: Record<string, string> = { left: '좌', right: '우', top: '상', bottom: '하' }
          const edgeStr = res.usedEdges.map(e => edgeKoMap[e] || e).join('·') || '-'
          const pinNote = res.qor.pinFacingPct !== null ? ` · 핀일치 ${res.qor.pinFacingPct}%` : ''
          const zpNote = res.zonePlanAppliedCount > 0 ? ` · 구역설계 ${res.zonePlanAppliedCount}개 반영` : ''
          const overflowNote = res.overflowCount > 0 ? ` · 공간 부족 ${res.overflowCount}개 Unplaced 유지` : ''
          const lockedNote = matched.length > movable.length ? ` · 잠금 유지 ${matched.length - movable.length}개` : ''
          const scopePrefix = scopeNote ? `[${scopeNote}] ` : ''
          record(
            true,
            `${scopePrefix}${res.placedCount}개 자동 배치 (QoR ${res.qor.overallScore}/100 · ${res.candidatesEvaluated}안 중 '${res.winningProfile}' 채택 · ${edgeStr}변 · 코어 ${res.coreOpenPct}%${pinNote} · DRC 겹침 ${res.drcOverlaps} / 이탈 ${res.drcOutOfBounds})${zpNote}${overflowNote}${lockedNote}`,
          )
          break
        }

        case 'sandbox.orient': {
          const targets = resolveBatchTargets(action.targets)
          if (!targets.length) {
            record(false, '방향을 변경할 매크로가 선택되지 않았습니다.')
            break
          }
          let changed = 0
          for (const m of targets) {
            if (m.locked) continue
            const prevOv = workingOverrides.get(m.inst_name)
            const nextOrient: Orient = applyMacroOrientOp(m.orient, action.op, action.orient)
            const oriented = orientBoxInPlace(m.llx, m.lly, m.width, m.height, m.orient, nextOrient)
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: oriented.llx,
              lly: oriented.lly,
              orient: oriented.orient,
              halo_um: prevOv?.halo_um ?? m.halo_um,
              locked: false,
              ...(prevOv?.unplaced ? { unplaced: true } : {}),
            })
            changed++
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(changed > 0, `매크로 ${changed}개 방향 변경 (${action.orient || action.op})`)
          break
        }

        case 'sandbox.toggle_lock': {
          const targets = resolveBatchTargets(action.targets)
          if (!targets.length) {
            record(false, '잠금 설정할 매크로가 선택되지 않았습니다.')
            break
          }
          const nextLocked = action.locked !== undefined ? action.locked : !targets.every(m => m.locked)
          for (const m of targets) {
            const prevOv = workingOverrides.get(m.inst_name)
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: m.llx,
              lly: m.lly,
              orient: m.orient,
              halo_um: prevOv?.halo_um ?? m.halo_um,
              locked: nextLocked,
            })
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(true, `매크로 ${targets.length}개 ${nextLocked ? '잠금' : '잠금 해제'}`)
          break
        }

        case 'sandbox.set_halo': {
          const primary = host.panes.find(p => p.isPrimary)
          const targets = resolveBatchTargets(action.targets)
          if (!targets.length || !primary?.scene) {
            record(false, 'Halo를 변경할 매크로가 선택되지 않았습니다.')
            break
          }
          const origByName = new Map(primary.scene.macros.map(m => [m.inst_name, m]))
          for (const m of targets) {
            const prevOv = workingOverrides.get(m.inst_name)
            const orig = origByName.get(m.inst_name)
            let nextHalo: [number, number, number, number]
            if (action.reset) {
              nextHalo = orig ? [...orig.halo_um] as [number, number, number, number] : [0, 0, 0, 0]
            } else if (Array.isArray(action.haloUm)) {
              nextHalo = action.haloUm.map(v => Number(Math.max(0, Math.min(500, v)).toFixed(2))) as [number, number, number, number]
            } else {
              const v = Number(Math.max(0, Math.min(500, action.haloUm ?? 0)).toFixed(2))
              nextHalo = [v, v, v, v]
            }
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: prevOv?.llx ?? m.llx,
              lly: prevOv?.lly ?? m.lly,
              orient: prevOv?.orient ?? m.orient,
              halo_um: nextHalo,
              locked: prevOv?.locked ?? m.locked,
            })
          }
          host.setOverrides(new Map(workingOverrides))
          if (!action.reset && primary.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
          }
          record(true, action.reset ? `매크로 ${targets.length}개 Halo 원복` : `매크로 ${targets.length}개 Halo 변경`)
          break
        }

        case 'sandbox.set_snap': {
          const primary = host.panes.find(p => p.isPrimary)
          primary?.canvasHandle?.setSandboxSnapOptions({
            enabled: action.enabled,
            gridUm: action.gridUm,
          })
          if (action.onlyChangedTcl !== undefined) host.setOnlyChangedTcl?.(action.onlyChangedTcl)
          record(true, 'Sandbox 스냅/Tcl 옵션 변경')
          break
        }

        case 'sandbox.history': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = primary.canvasHandle.runSandboxHistory(action.direction)
          record(res.ok, res.detail)
          break
        }

        case 'sandbox.export_tcl': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          if (action.cleanSlate !== undefined) host.setCleanSlateTcl?.(action.cleanSlate)
          const res = primary.canvasHandle.exportSandboxTcl(action.format, action.onlyChanged, action.cleanSlate)
          record(res.ok, res.detail)
          break
        }

        case 'auto_place.run': {
          if (!host.runAutoPlacement) {
            record(false, '자동 배치 실행기가 연결되지 않았습니다.')
            break
          }
          const res = await host.runAutoPlacement({
            mode: action.mode,
            ignoreExistingCells: action.ignoreExistingCells,
            targetUtil: action.targetUtil,
            haloUm: action.haloUm,
            channelUm: action.channelUm,
            pdnSnap: action.pdnSnap,
            enableGwtw: action.enableGwtw,
            applyBest: action.applyBest,
          })
          record(res.ok, res.detail)
          break
        }

        case 'auto_place.select_candidate': {
          if (!host.selectAutoPlacementCandidate) {
            record(false, '자동 배치 후보 선택기가 연결되지 않았습니다.')
            break
          }
          const res = host.selectAutoPlacementCandidate({
            candidateId: action.candidateId,
            index: action.index,
            apply: action.apply,
          })
          record(res.ok, res.detail)
          break
        }

        case 'auto_place.toggle_drc_overlay': {
          if (!host.setShowMiniDrcOverlay) {
            record(false, '간이 DRC 오버레이 제어기가 연결되지 않았습니다.')
            break
          }
          const next = action.enabled !== undefined ? action.enabled : !host.showMiniDrcOverlay
          host.setShowMiniDrcOverlay(next, action.openDock)
          record(true, next ? '브라우저 간이 DRC 오버레이 표시' : '브라우저 간이 DRC 오버레이 숨김')
          break
        }

        case 'sandbox.reset': {
          if (action.targets?.length) {
            const targets = resolveBatchTargets(action.targets)
            for (const m of targets) workingOverrides.delete(m.inst_name)
            host.setOverrides(new Map(workingOverrides))
            record(true, `선택 매크로 ${targets.length}개 배치 초기화`)
          } else {
            workingOverrides = new Map()
            host.setOverrides(new Map())
            record(true, '모든 Sandbox 배치 변경 초기화')
          }
          break
        }

        /* ── B3. Review & Checklist Assistance ── */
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
            idx = workingChecklistVerdicts.findIndex(v => v.item_id === action.itemId)
          }
          if (idx < 0 || idx >= workingChecklistVerdicts.length) {
            record(false, '해당 체크리스트 항목을 찾지 못했습니다.')
            break
          }
          host.setWizardStep(idx)
          record(true, `체크리스트 #${idx + 1} (${workingChecklistVerdicts[idx].title}) 이동`)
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
          record(
            true,
            `체크리스트 #${item.number} 뷰 #${vw.index} '${vw.caption}' 열기`,
          )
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
          // If earlier actions in the same batch mutated heatmap/modules/CTS, wait for React commit so the new view captures them cleanly!
          if (applied.length > 0) {
            await waitForPostRenderFlush()
          }
          if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
          const created = host.addChecklistView(item.id, item.number, item.title, action.caption)
          if (!created) {
            record(false, `체크리스트 #${item.number}에 새 뷰를 추가하지 못했습니다.`)
            break
          }
          record(
            true,
            `체크리스트 #${item.number} (${item.title}) 새 뷰 '${created.caption}' 추가 (Undo 가능)`,
          )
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
          if (applied.length > 0) {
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
          const nextNum = workingReviewPins.reduce((acc, p) => Math.max(acc, p.number), 0) + 1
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
          workingReviewPins = [...workingReviewPins, newPin]
          host.setReviewPins(workingReviewPins)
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
          const hit = workingReviewPins.find(p =>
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
            workingReviewPins = workingReviewPins.filter(p => p.id !== hit.id)
            host.setReviewPins(workingReviewPins)
            record(true, `리뷰 핀 #${hit.number} 삭제 (미저장 초안)`)
            break
          }
          workingReviewPins = workingReviewPins.map(p => {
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
          host.setReviewPins(workingReviewPins)
          record(true, `리뷰 핀 #${hit.number} ${action.operation === 'resolve' ? '해결' : action.operation === 'reopen' ? '재오픈' : '수정'} (미저장 초안)`)
          break
        }

        case 'review.set_verdict': {
          let idx = action.stepIndex !== undefined ? action.stepIndex - 1 : -1
          if (idx < 0 && action.itemId) {
            idx = workingChecklistVerdicts.findIndex(v => v.item_id === action.itemId)
          }
          if (idx < 0 && typeof host.wizardStep === 'number') {
            idx = host.wizardStep
          }
          if (idx < 0 || idx >= workingChecklistVerdicts.length) {
            record(false, '판정을 기록할 체크리스트 항목을 찾지 못했습니다.')
            break
          }
          workingChecklistVerdicts = workingChecklistVerdicts.map((item, i) =>
            i === idx
              ? {
                  ...item,
                  verdict: action.verdict,
                  ...(action.comment !== undefined ? { comment: action.comment } : {}),
                  ...(action.includeInExport !== undefined ? { include_in_export: action.includeInExport } : {}),
                }
              : item,
          )
          host.setChecklistVerdicts(workingChecklistVerdicts)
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
            workingAhbSramList = []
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
            const existing = new Set(workingAhbSramList.map(a => a.inst_name))
            const added = detected.filter(d => !existing.has(d.inst_name))
            workingAhbSramList = [...workingAhbSramList, ...added]
            host.setAhbSramList?.(workingAhbSramList)
            if (workingAhbSramList.length > 0) host.setHighlightAhbOnCanvas(true)
            record(true, `AHB SRAM 자동 감지: ${added.length}개 추가 (총 ${workingAhbSramList.length}개)`)
            break
          }
          const macros = action.macros || []
          if (!macros.length) {
            record(false, '대상 매크로 이름이 필요합니다.')
            break
          }
          if (action.operation === 'remove') {
            const matchers = macros.map(compileWildcardMatcher)
            const before = workingAhbSramList.length
            workingAhbSramList = workingAhbSramList.filter(e => !matchers.some(m => m(e.inst_name)))
            host.setAhbSramList?.(workingAhbSramList)
            record(true, `AHB SRAM ${before - workingAhbSramList.length}개 제거`)
            break
          }
          const allMacros = primary?.scene ? getEffectiveMacrosForPane(host, primary) : []
          const existing = new Set(workingAhbSramList.map(a => a.inst_name))
          let addedCnt = 0
          for (const pat of macros) {
            const hits = findMatchingMacros(allMacros, pat)
            if (hits.length) {
              for (const h of hits) {
                if (!existing.has(h.inst_name)) {
                  existing.add(h.inst_name)
                  workingAhbSramList = [...workingAhbSramList, { inst_name: h.inst_name, master: h.master, note: '' }]
                  addedCnt++
                }
              }
            } else if (!existing.has(pat)) {
              existing.add(pat)
              workingAhbSramList = [...workingAhbSramList, { inst_name: pat, master: '', note: '' }]
              addedCnt++
            }
          }
          host.setAhbSramList?.(workingAhbSramList)
          if (workingAhbSramList.length > 0) host.setHighlightAhbOnCanvas(true)
          record(addedCnt > 0, `AHB SRAM ${addedCnt}개 추가 (총 ${workingAhbSramList.length}개)`)
          break
        }

        case 'datapath.manage': {
          if (action.operation === 'clear') {
            workingDatapaths = []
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
            const before = workingDatapaths.length
            workingDatapaths = workingDatapaths.filter(d => d.id !== key && d.name.toLowerCase() !== key.toLowerCase())
            host.setDatapaths?.(workingDatapaths)
            record(workingDatapaths.length < before, workingDatapaths.length < before ? `Data-path '${key}' 삭제` : `Data-path '${key}'를 찾지 못했습니다.`)
            break
          }
          const pts = action.points || []
          if (pts.length < 2) {
            record(false, 'Data-path 추가에는 최소 2개의 [x, y] 좌표가 필요합니다.')
            break
          }
          const dp: DatapathFlow = {
            id: `dp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
            name: (action.label || `Data-path ${workingDatapaths.length + 1}`).trim(),
            color: action.color || MODULE_PALETTE[workingDatapaths.length % MODULE_PALETTE.length],
            waypoints: pts.map((pt, idx) => ({ label: `P${idx + 1}`, x: Number(pt[0].toFixed(2)), y: Number(pt[1].toFixed(2)) })),
            note: '',
          }
          workingDatapaths = [...workingDatapaths, dp]
          host.setDatapaths?.(workingDatapaths)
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
            workingMermaidSource = ''
            host.clearMermaidDataPath?.({ clearLayers: action.clearPrevious === true })
            record(true, action.clearPrevious ? 'Mermaid Data-path 및 색칠 그룹 초기화' : 'Mermaid Data-path 화살표 해제')
            break
          }
          if (op === 'set_view') {
            if (!action.flowView || (!workingMermaidSource && !host.flowEdges?.length)) {
              record(false, '적용된 Mermaid Data-path가 없습니다.')
              break
            }
            host.setFlowView?.(action.flowView)
            record(true, `Data-path 화살표 보기: ${FLOW_VIEW_LABEL[action.flowView]}`)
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
            const baseSrc = workingMermaidSource
            if (!baseSrc) {
              record(false, '먼저 적용된 Mermaid Data-path가 없습니다.')
              break
            }
            const parsedCheck = resolveMermaidToFloorplan(baseSrc, resolveCtx)
            const findNode = (raw: string | undefined) => {
              const key = (raw || '').trim().toLowerCase()
              return parsedCheck.nodes.find(rn => rn.node.id.toLowerCase() === key || rn.node.label.toLowerCase() === key)
            }
            // An earlier action of this plan may have replaced the diagram whose layers the pane still shows.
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
              workingMermaidSource = confirmGuesses(baseSrc, guesses)
              const confirmed = resolveMermaidToFloorplan(workingMermaidSource, resolveCtx)
              host.applyMermaidDataPath?.({
                mermaidSource: workingMermaidSource,
                moduleLayers: replaceNodeLayers(baseLayers, confirmed.nodes.filter(n => guesses.some(g => g.node.id === n.node.id))),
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
              // Ordered pair, so that a later change of the same link replaces this one.
              const reversed = new RegExp(`%%\\s*@?link\\s+${to.node.id}\\s+${from.node.id}\\s*[:=]`, 'i').test(baseSrc)
              const [a, b] = reversed ? [to.node.id, from.node.id] : [from.node.id, to.node.id]
              workingMermaidSource = withMermaidDirective(baseSrc, `link ${a} ${b}`, String(bits))
              host.applyMermaidDataPath?.({
                mermaidSource: workingMermaidSource,
                moduleLayers: baseLayers,
                flowEdges: resolveMermaidToFloorplan(workingMermaidSource, resolveCtx).flowEdges,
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
            const nextLayers = replaceNodeLayers(baseLayers, [remapped])
            workingMermaidSource = updatedSrc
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
          workingMermaidSource = src
          host.applyMermaidDataPath?.({
            mermaidSource: src,
            moduleLayers: nextLayers,
            flowEdges: res.flowEdges,
            ...(action.flowView ? { flowView: action.flowView } : {}),
            enableDatapathsLayer: true,
          })
          const list = (nodes: typeof res.nodes) => `${nodes.length}개(${nodes.slice(0, 4).map(n => n.node.label).join(', ')}${nodes.length > 4 ? ' 외' : ''})`
          const notes = [
            `노드 ${res.mappedCount}/${res.parsed.nodes.length} 매핑`,
            ...(res.guessedNodes.length ? [`확인할 추정 ${list(res.guessedNodes)}`] : []),
            ...(res.unmappedNodes.length ? [`미매핑 ${list(res.unmappedNodes)}`] : []),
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
    } catch (err) {
      record(false, err instanceof Error ? err.message : '액션 실행 중 오류 발생')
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
    if (!host.saveViewerPreset) return { ok: false, detail: '뷰어 프리셋 저장 기능이 연결되지 않았습니다.' }
    const scope = action.scope || 'personal'
    if (scope === 'shared' && !host.canManageSharedViewerPresets) {
      return { ok: false, detail: '팀 표준 프리셋을 저장할 권한이 없습니다.' }
    }
    const saved = await host.saveViewerPreset({
      name: action.name,
      scope,
      presetKind: 'single',
    })
    return { ok: true, detail: `뷰어 프리셋 '${saved.name}' (${saved.scope})을 DB에 저장했습니다.` }
  }
  if (action.type === 'preset.delete') {
    if (!host.deleteViewerPreset) return { ok: false, detail: '뷰어 프리셋 삭제 기능이 연결되지 않았습니다.' }
    const hit = host.viewerPresets.find(p => p.id === action.target || p.name.toLowerCase() === action.target.toLowerCase())
    if (!hit) return { ok: false, detail: `삭제할 프리셋 '${action.target}'을 찾지 못했습니다.` }
    if (hit.scope === 'shared' && !host.canManageSharedViewerPresets) {
      return { ok: false, detail: '팀 표준 프리셋을 삭제할 권한이 없습니다.' }
    }
    await host.deleteViewerPreset(hit)
    return { ok: true, detail: `뷰어 프리셋 '${hit.name}'을 삭제했습니다.` }
  }
  if (!host.canWrite) {
    return { ok: false, detail: '현재 계정에 쓰기 권한이 없습니다.' }
  }
  if (action.type === 'review.save') {
    await host.saveReview()
    return { ok: true, detail: '리뷰 체크리스트와 뷰 설정을 DB에 저장했습니다.' }
  }
  if (action.type === 'proposal.save') {
    await host.saveProposal(action.title, action.note || '')
    return { ok: true, detail: `배치 제안 '${action.title}'을 DB에 저장했습니다.` }
  }
  if (action.type === 'heatmap.save_target_lvt') {
    if (!host.saveBlockTargetLvt) return { ok: false, detail: '블록 Target LVT 저장 기능이 연결되지 않았습니다.' }
    await host.saveBlockTargetLvt(action.targetLvtPct)
    return { ok: true, detail: `블록 Target LVT 기준을 ${action.targetLvtPct}%로 DB에 저장했습니다.` }
  }
  if (action.type === 'scope.set_top_block') {
    if (!host.setProjectTopBlock) return { ok: false, detail: 'TOP 블록 지정 기능이 연결되지 않았습니다.' }
    if (action.clear || action.block === null) {
      await host.setProjectTopBlock(null)
      return { ok: true, detail: '별도 TOP 블록 지정을 해제했습니다 (기본: 프로젝트명 일치).' }
    }
    const curProj = host.projects.find(p => p.id === host.projectId)
    const rawTarget = (action.block || '').trim()
    const bq = rawTarget.toLowerCase()
    const bHit = curProj?.blocks.find(
      b => b.nativeId === rawTarget || b.id === rawTarget || b.name.toLowerCase() === bq,
    ) || curProj?.blocks.find(b => b.name.toLowerCase().includes(bq))
    if (!bHit) {
      return { ok: false, detail: `현재 프로젝트에서 블록 '${rawTarget}'을 찾지 못했습니다.` }
    }
    await host.setProjectTopBlock(bHit.nativeId || bHit.id)
    return { ok: true, detail: `'${bHit.name}' 블록을 이 프로젝트의 TOP(Full-chip)으로 지정했습니다.` }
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
  if (action.type === 'auto_place.save_decision') {
    if (!host.saveAutoPlacementDecision) {
      return { ok: false, detail: '배치 확정안 저장 기능이 연결되지 않았습니다.' }
    }
    return await host.saveAutoPlacementDecision({
      title: action.title,
      approvalReason: action.approvalReason,
      applicabilityConditions: action.applicabilityConditions,
      isCorpusEnabled: action.isCorpusEnabled,
    })
  }
  return { ok: false, detail: `확인 실행 대상이 아닌 액션입니다: ${action.type}` }
}
