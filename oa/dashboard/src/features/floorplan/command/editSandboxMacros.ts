/**
 * Category B2 Edit Executor: Sandbox Macro Placement (`sandbox.*`),
 * Auto-Placement (`auto_place.*`), and Proposal Tier-2 Save (`proposal.save`).
 */

import {
  applyMacroOrientOp,
  evaluateSandboxState,
  flipOrientX,
  flipOrientY,
  orientBoxInPlace,
  orientedSize,
  type EffectiveMacroBox,
  type Orient,
} from '../floorplanApi'
import { fetchMacroDataflow, fetchPlacementAnchors } from '../flylinePack'
import { resolveMermaidToFloorplan } from '../mermaidDataPath'
import type { FloorplanAction, SandboxPackCorner, SandboxPackFlow } from '../floorplanCommandSchema'
import { computeDataflowMacroPlacement } from './dataflowPlacement'
import type { EditExecutionMutableState } from './editBoundsAndBlockages'
import {
  SPATIAL_SIDE_KO_LABEL,
  compileWildcardMatcher,
  filterMacrosByCriteria,
  findMatchingMacros,
  macroBoundsOf,
  type FloorplanCommandHost,
} from './engineTypesAndMatchers'
import { computeFlylineMacroPlacement } from './flylinePlacement'
import { flowFromDiagram, flowFromNetlist } from './macroDataflow'
import { computeSmartMacroAutoPlacement, computeUnplaceStaging } from './macroPlacementSolver'
import { computeMultiTierPacking } from './packingAndHotspots'
import { resolveSandboxTargetMacros } from './undoSnapshot'
import i18n from '@/lib/i18n'

export type EditSandboxMacrosActionType =
  | 'sandbox.select_macros'
  | 'sandbox.move'
  | 'sandbox.swap'
  | 'sandbox.align'
  | 'sandbox.stack'
  | 'sandbox.pack_grid'
  | 'sandbox.unplace'
  | 'sandbox.auto_place'
  | 'sandbox.orient'
  | 'sandbox.toggle_lock'
  | 'sandbox.set_halo'
  | 'sandbox.set_snap'
  | 'sandbox.history'
  | 'sandbox.export_tcl'
  | 'sandbox.reset'
  | 'auto_place.run'
  | 'auto_place.select_candidate'
  | 'auto_place.toggle_drc_overlay'

export type EditSandboxMacrosAction = Extract<FloorplanAction, { type: EditSandboxMacrosActionType }>

const SANDBOX_MACROS_TYPES: ReadonlySet<FloorplanAction['type']> = new Set<EditSandboxMacrosActionType>([
  'sandbox.select_macros',
  'sandbox.move',
  'sandbox.swap',
  'sandbox.align',
  'sandbox.stack',
  'sandbox.pack_grid',
  'sandbox.unplace',
  'sandbox.auto_place',
  'sandbox.orient',
  'sandbox.toggle_lock',
  'sandbox.set_halo',
  'sandbox.set_snap',
  'sandbox.history',
  'sandbox.export_tcl',
  'sandbox.reset',
  'auto_place.run',
  'auto_place.select_candidate',
  'auto_place.toggle_drc_overlay',
])

export function isEditSandboxMacrosAction(action: FloorplanAction): action is EditSandboxMacrosAction {
  return SANDBOX_MACROS_TYPES.has(action.type)
}

function resolveBatchTargets(
  host: FloorplanCommandHost,
  state: EditExecutionMutableState,
  explicitTargets?: string[],
): EffectiveMacroBox[] {
  const primary = host.panes.find(p => p.isPrimary)
  if (!primary?.scene) return []
  const eff = evaluateSandboxState(primary.scene, state.workingOverrides).effectiveMacros
  if (explicitTargets?.length) {
    const out = new Map<string, EffectiveMacroBox>()
    for (const q of explicitTargets) {
      for (const m of findMatchingMacros(eff, q)) out.set(m.inst_name, m)
    }
    return Array.from(out.values())
  }
  if (state.workingSelectedSet.size > 0) {
    return eff.filter(m => state.workingSelectedSet.has(m.inst_name))
  }
  return resolveSandboxTargetMacros(host)
}

export async function executeEditSandboxMacrosAction(
  host: FloorplanCommandHost,
  action: EditSandboxMacrosAction,
  record: (ok: boolean, detail: string) => void,
  state: EditExecutionMutableState,
): Promise<void> {
  switch (action.type) {
    case 'sandbox.select_macros': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        break
      }
      const eff = evaluateSandboxState(primary.scene, state.workingOverrides).effectiveMacros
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
        record(false, i18n.t('조건과 일치하는 매크로가 없습니다.'))
        break
      }
      state.workingSelectedSet = new Set(matched.map(m => m.inst_name))
      host.setSelectedSet(new Set(state.workingSelectedSet))
      primary.setSelectedInst(matched[0].inst_name)
      host.setTool('sandbox')
      record(true, i18n.t('매크로 {{count}}개 선택 (Sandbox 활성)', { count: matched.length }))
      break
    }

    case 'sandbox.move': {
      const targets = resolveBatchTargets(host, state, action.targets)
      if (!targets.length) {
        record(false, i18n.t('이동할 매크로가 선택되지 않았습니다.'))
        break
      }
      let moved = 0
      for (const m of targets) {
        if (m.locked) continue
        const prevOv = state.workingOverrides.get(m.inst_name)
        const nextLlx = action.llx !== undefined ? action.llx : m.llx + (action.dx ?? 0)
        const nextLly = action.lly !== undefined ? action.lly : m.lly + (action.dy ?? 0)
        state.workingOverrides.set(m.inst_name, {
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
      host.setOverrides(new Map(state.workingOverrides))
      record(moved > 0, moved > 0 ? i18n.t('매크로 {{count}}개 이동', { count: moved }) : i18n.t('잠긴 매크로만 선택되어 이동하지 않았습니다.'))
      break
    }

    case 'sandbox.swap': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        break
      }
      const allEffective = evaluateSandboxState(primary.scene, state.workingOverrides).effectiveMacros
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
        else if (action.kind === 'non_sram') parts.push(i18n.t('비-SRAM'))
        return parts.join(' ') || i18n.t('그룹')
      }
      const labelA = labelOfSide(action.sideA, action.targetsA)
      const labelB = labelOfSide(action.sideB, action.targetsB)

      if (!groupA.length || !groupB.length) {
        const missing = !groupA.length && !groupB.length
          ? `${labelA}·${labelB}`
          : !groupA.length
            ? labelA
            : labelB
        record(false, i18n.t('교환 대상({{missing}})과 일치하는 매크로를 찾지 못했습니다.', { missing }))
        break
      }
      const movableA = groupA.filter(m => !m.locked)
      const movableB = groupB.filter(m => !m.locked)
      if (!movableA.length || !movableB.length) {
        record(false, i18n.t('교환 대상 중 한쪽 매크로가 모두 잠금(Lock) 상태여서 위치를 교환하지 않았습니다.'))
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
          const prevOv = state.workingOverrides.get(m.inst_name)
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
          state.workingOverrides.set(m.inst_name, {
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
      state.workingSelectedSet = new Set(movedAll.map(m => m.inst_name))
      host.setSelectedSet(new Set(state.workingSelectedSet))
      primary.setSelectedInst(movedAll[0].inst_name)
      host.setTool('sandbox')
      host.setOverrides(new Map(state.workingOverrides))

      const drc = evaluateSandboxState(primary.scene, state.workingOverrides)
      const lockedSkipped = (groupA.length - movableA.length) + (groupB.length - movableB.length)
      const lockedNote = lockedSkipped > 0 ? ` ${i18n.t('· 잠금 제외 {{count}}개', { count: lockedSkipped })}` : ''
      const mirrorNote = mirror ? ` ${i18n.t('· 미러 적용')}` : ''
      record(
        true,
        i18n.t('{{labelA}} {{movableACount}}개 ↔ {{labelB}} {{movableBCount}}개 위치 교환 (Sandbox 활성{{mirrorNote}} · DRC 겹침 {{overlappingCount}} / 이탈 {{outOfBoundCount}}){{lockedNote}}', { labelA, movableACount: movableA.length, labelB, movableBCount: movableB.length, mirrorNote, overlappingCount: drc.overlapping.size, outOfBoundCount: drc.outOfBounds.size, lockedNote }),
      )
      break
    }

    case 'sandbox.align': {
      const targets = resolveBatchTargets(host, state, action.targets)
      if (targets.length < 2) {
        record(false, i18n.t('정렬하려면 2개 이상의 매크로가 필요합니다.'))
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
        const prevOv = state.workingOverrides.get(m.inst_name)
        state.workingOverrides.set(m.inst_name, {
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
      host.setOverrides(new Map(state.workingOverrides))
      record(moved > 0, i18n.t('매크로 {{count}}개 {{edge}} 정렬', { count: moved, edge: action.edge }))
      break
    }

    case 'sandbox.stack': {
      const targets = resolveBatchTargets(host, state, action.targets)
      if (targets.length < 2) {
        record(false, i18n.t('배치하려면 2개 이상의 매크로가 필요합니다.'))
        break
      }
      const gap = action.gapUm ?? 15
      const sorted = [...targets].sort((a, b) => (action.axis === 'x' ? a.llx - b.llx : a.lly - b.lly))
      const anchor = sorted.find(m => m.locked) || sorted[0]
      let cursor = action.axis === 'x' ? anchor.llx : anchor.lly
      let moved = 0
      for (const m of sorted) {
        const [ow, oh] = orientedSize(m.width, m.height, m.orient)
        const prevOv = state.workingOverrides.get(m.inst_name)
        if (!m.locked) {
          state.workingOverrides.set(m.inst_name, {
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
      host.setOverrides(new Map(state.workingOverrides))
      record(moved > 0, i18n.t('매크로 {{count}}개 {{axis}}축 {{gap}}µm 간격 배치', { count: moved, axis: action.axis.toUpperCase(), gap }))
      break
    }

    case 'sandbox.pack_grid': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        break
      }
      const allEffective = evaluateSandboxState(primary.scene, state.workingOverrides).effectiveMacros
      let matched: EffectiveMacroBox[]
      if (action.targets?.length) {
        const seen = new Map<string, EffectiveMacroBox>()
        for (const pat of action.targets) {
          for (const m of findMatchingMacros(allEffective, pat)) seen.set(m.inst_name, m)
        }
        matched = Array.from(seen.values())
      } else if (state.workingSelectedSet.size > 0) {
        matched = allEffective.filter(m => state.workingSelectedSet.has(m.inst_name))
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
            fallbackKindNote = ` ${i18n.t('(kind=sram 미분류 매크로 포함)')}`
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
        const desc = action.targets?.length ? i18n.t('패턴({{targets}})', { targets: action.targets.join(', ') }) : (action.kind || i18n.t('선택'))
        record(false, i18n.t('{{desc}} 조건에 일치하는 배치 대상 매크로가 없습니다.', { desc }))
        break
      }

      const movable = matched.filter(m => !m.locked)
      if (!movable.length) {
        record(false, i18n.t('일치하는 매크로 {{count}}개가 모두 잠금(Lock) 상태여서 이동하지 않았습니다.', { count: matched.length }))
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
        respectBlockages: Boolean(action.respectBlockages),
        userBlockages: state.workingUserBlockages,
      })

      // Strict all-placed inside-die gate: never push overflow macros outside the die outline.
      if (!packRes.fitsInDie || packRes.overflowCount > 0 || packRes.placements.length < movable.length) {
        record(
          false,
          i18n.t('지정한 {{corner}} {{maxTiers}}단 조건으로 매크로 {{movableCount}}개를 모두 Die 윤곽선 안에 배치할 수 없어 기존 배치를 유지했습니다 (초과 {{overflowCount}}개 · Die 밖으로 내보내지 않음).', { corner, maxTiers, movableCount: movable.length, overflowCount: packRes.overflowCount }),
        )
        break
      }

      const candidateOverrides = new Map(state.workingOverrides)
      for (const p of packRes.placements) {
        const prevOv = candidateOverrides.get(p.inst_name)
        candidateOverrides.set(p.inst_name, {
          inst_name: p.inst_name,
          llx: Number(p.llx.toFixed(2)),
          lly: Number(p.lly.toFixed(2)),
          orient: p.orient,
          halo_um: prevOv?.halo_um ?? p.halo_um,
          locked: false,
          unplaced: false,
        })
      }
      const drc = evaluateSandboxState(primary.scene, candidateOverrides)
      const placedHasViolation = packRes.placements.some(
        p => drc.outOfBounds.has(p.inst_name) || (action.respectHalo !== false && drc.overlapping.has(p.inst_name)),
      )
      if (placedHasViolation) {
        record(false, i18n.t('배치 결과에서 Die 경계 이탈 또는 겹침이 감지되어 기존 배치를 유지했습니다.'))
        break
      }

      state.workingOverrides = candidateOverrides
      state.workingSelectedSet = new Set(movable.map(m => m.inst_name))
      host.setSelectedSet(new Set(state.workingSelectedSet))
      primary.setSelectedInst(movable[0].inst_name)
      host.setTool('sandbox')
      host.setOverrides(new Map(state.workingOverrides))
      primary.canvasHandle?.focusBbox(packRes.bbox, 0.28)

      const gapLabel = gapXUm === gapYUm ? `${gapXUm}µm` : `${gapXUm}/${gapYUm}µm`
      const tierNote = packRes.expandedFromPreferred
        ? i18n.t('{{preferredTiers}}단 공간 부족 → {{tiersUsed}}단 자동 확장', { preferredTiers: packRes.preferredTiers, tiersUsed: packRes.tiersUsed })
        : i18n.t('{{tiersUsed}}단', { tiersUsed: packRes.tiersUsed })
      const avoidedParts: string[] = []
      if (packRes.avoidedObstacles.macros > 0) avoidedParts.push(i18n.t('매크로 {{macroPathCount}}', { macroPathCount: packRes.avoidedObstacles.macros }))
      if (packRes.avoidedObstacles.blockages > 0) avoidedParts.push(i18n.t('블로키지 {{blockages}}', { blockages: packRes.avoidedObstacles.blockages }))
      if (packRes.avoidedObstacles.dieNotch) avoidedParts.push(i18n.t('Die 노치'))
      const avoidedNote = avoidedParts.length ? ` ${i18n.t('· 장애물 회피({{avoidedParts}})', { avoidedParts: avoidedParts.join('/') })}` : ''
      const lockedNote = matched.length > movable.length ? ` ${i18n.t('· 잠금 제외 {{count}}개', { count: matched.length - movable.length })}` : ''
      record(
        true,
        i18n.t('매크로 {{count}}개 {{corner}} {{tierNote}} 배치 (간격 {{gapLabel}}{{avoidedNote}} · DRC 겹침 {{overlappingCount}} / 이탈 {{outOfBoundCount}}){{lockedNote}}{{fallbackKindNote}}', { count: movable.length, corner, tierNote, gapLabel, avoidedNote, overlappingCount: drc.overlapping.size, outOfBoundCount: drc.outOfBounds.size, lockedNote, fallbackKindNote }),
      )
      break
    }

    case 'sandbox.unplace': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        break
      }
      const allEffective = evaluateSandboxState(primary.scene, state.workingOverrides).effectiveMacros
      let matched: EffectiveMacroBox[]
      if (action.targets?.length) {
        const seen = new Map<string, EffectiveMacroBox>()
        for (const pat of action.targets) {
          for (const m of findMatchingMacros(allEffective, pat)) seen.set(m.inst_name, m)
        }
        matched = Array.from(seen.values())
      } else if (state.workingSelectedSet.size > 0 && !action.kind) {
        matched = allEffective.filter(m => state.workingSelectedSet.has(m.inst_name))
      } else {
        matched = [...allEffective]
      }
      if (action.kind === 'sram') matched = matched.filter(m => m.kind === 'sram')
      else if (action.kind === 'non_sram') matched = matched.filter(m => m.kind !== 'sram')
      else if (action.kind === 'macro') matched = matched.filter(m => m.kind === 'macro')

      const movable = action.includeLocked ? matched : matched.filter(m => !m.locked)
      if (!movable.length) {
        record(false, matched.length ? i18n.t('일치하는 매크로 {{count}}개가 모두 잠금 상태여서 Unplace 하지 않았습니다.', { count: matched.length }) : i18n.t('Unplace 대상 매크로가 없습니다.'))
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
        const prevOv = state.workingOverrides.get(p.inst_name)
        state.workingOverrides.set(p.inst_name, {
          inst_name: p.inst_name,
          llx: p.llx,
          lly: p.lly,
          orient: p.orient,
          halo_um: prevOv?.halo_um ?? p.halo_um,
          locked: false,
          unplaced: true,
        })
      }
      state.workingSelectedSet = new Set(movable.map(m => m.inst_name))
      host.setSelectedSet(new Set(state.workingSelectedSet))
      primary.setSelectedInst(movable[0].inst_name)
      host.setTool('sandbox')
      host.setOverrides(new Map(state.workingOverrides))
      primary.canvasHandle?.focusBbox(staged.unionWithDieBbox, 0.08)

      const sideKo = staged.side === 'right' ? i18n.t('우측') : staged.side === 'top' ? i18n.t('상단') : staged.side === 'left' ? i18n.t('좌측') : i18n.t('하단')
      const lockedNote = matched.length > movable.length ? ` ${i18n.t('· 잠금 유지 {{count}}개', { count: matched.length - movable.length })}` : ''
      record(true, i18n.t('매크로 {{count}}개를 블록 {{sideKo}} 윤곽선 밖으로 Unplace 정리했습니다{{lockedNote}}', { count: movable.length, sideKo, lockedNote }))
      break
    }

    case 'sandbox.auto_place': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        break
      }
      const allEffective = evaluateSandboxState(primary.scene, state.workingOverrides).effectiveMacros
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
        scopeNote = i18n.t('미배치 대상')
      } else if (scope === 'selected') {
        matched = state.workingSelectedSet.size > 0
          ? allEffective.filter(m => state.workingSelectedSet.has(m.inst_name))
          : [...allEffective]
        scopeNote = state.workingSelectedSet.size > 0 ? i18n.t('선택 대상') : i18n.t('전체 대상')
      } else if (scope === 'all') {
        matched = [...allEffective]
        scopeNote = i18n.t('전체 대상')
      } else {
        const unplacedPool = allEffective.filter(m => m.unplaced && !m.locked)
        if (unplacedPool.length > 0 && !action.kind) {
          matched = unplacedPool
          scopeNote = i18n.t('Unplaced 우선')
        } else if (unplacedPool.length > 0 && action.kind) {
          const filteredUnplaced = unplacedPool.filter(m =>
            action.kind === 'sram' ? m.kind === 'sram'
              : action.kind === 'non_sram' ? m.kind !== 'sram'
                : action.kind === 'macro' ? m.kind === 'macro'
                  : true,
          )
          matched = filteredUnplaced.length > 0 ? filteredUnplaced : [...allEffective]
          scopeNote = filteredUnplaced.length > 0 ? i18n.t('Unplaced 우선') : i18n.t('전체 대상')
        } else if (state.workingSelectedSet.size > 0 && !action.kind) {
          matched = allEffective.filter(m => state.workingSelectedSet.has(m.inst_name))
          scopeNote = i18n.t('선택 대상')
        } else {
          matched = [...allEffective]
          scopeNote = i18n.t('전체 대상')
        }
      }

      if (action.kind === 'sram') matched = matched.filter(m => m.kind === 'sram')
      else if (action.kind === 'non_sram') matched = matched.filter(m => m.kind !== 'sram')
      else if (action.kind === 'macro') matched = matched.filter(m => m.kind === 'macro')

      if (!matched.length) {
        record(false, scope === 'unplaced' ? i18n.t('배치할 Unplaced 매크로가 없습니다.') : i18n.t('자동 배치 조건과 일치하는 매크로가 없습니다.'))
        break
      }

      const movable = matched.filter(m => !m.locked)
      if (!movable.length) {
        record(false, i18n.t('대상 매크로 {{count}}개가 모두 잠금 상태여서 배치하지 않았습니다.', { count: matched.length }))
        break
      }

      const movableNames = new Set(movable.map(m => m.inst_name))
      const fixedMacros = allEffective.filter(m => !movableNames.has(m.inst_name))
      if (action.flyline) {
        const { direction, pins = 'data', dataPins, basis = 'netlist' } = action.flyline
        const dirKo = direction === 'fanin' ? i18n.t('입력') : direction === 'fanout' ? i18n.t('출력') : i18n.t('입출력')
        const applyPlacements = (placements: { inst_name: string; llx: number; lly: number; orient: Orient }[]) => {
          for (const p of placements) {
            const prev = allEffective.find(m => m.inst_name === p.inst_name)
            state.workingOverrides.set(p.inst_name, { ...p, halo_um: prev?.halo_um, locked: false, unplaced: false })
          }
          state.workingSelectedSet = new Set(placements.map(p => p.inst_name))
          host.setSelectedSet(new Set(state.workingSelectedSet))
          primary.setSelectedInst(placements[0].inst_name)
          host.setTool('sandbox')
          host.setOverrides(new Map(state.workingOverrides))
          primary.canvasHandle?.fitToDie()
        }

        if (basis !== 'placed') {
          const { scene } = primary
          let flow
          if (basis === 'diagram') {
            const res = resolveMermaidToFloorplan(state.workingMermaidSource, {
              scene,
              cellPackStore: primary.cellPackStore,
              cellNamePackStore: primary.cellNamePackStore ?? null,
              macros: allEffective,
            })
            if (!res.flowEdges.length) {
              record(false, i18n.t('도면에 적용된 Data-path 연결이 없습니다. 먼저 netlist에서 dataflow를 추출하거나 Mermaid를 적용해 주세요.'))
              break
            }
            flow = flowFromDiagram(res, scene, allEffective, movable)
          } else {
            if (!primary.hasConnectivityPack || !primary.fpId || !host.authRequest) {
              record(false, i18n.t('Netlist 팩(DAFPNETL)이 없어 dataflow 기준 배치를 실행하지 않았습니다.'))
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
              record(false, i18n.t('메모리 dataflow 조회 실패로 배치하지 않았습니다: {{message}}', { message: err instanceof Error ? err.message : String(err) }))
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
            respectBlockages: Boolean(action.respectBlockages),
            edges: action.edges,
            zonePlan: action.zonePlan,
            userBlockages: state.workingUserBlockages,
            existingOverrides: state.workingOverrides,
            pinPackStore: primary.pinPackStore,
          })
          if (!res.ok) {
            record(false, res.reason === 'no_space'
              ? i18n.t('겹침 없이 배치할 공간이 부족해 기존 배치를 유지했습니다.')
              : flow.guessedNodes ? i18n.t('확정된 연결이 없어 배치하지 않았습니다. Data-path의 추정 노드 {{count}}개를 먼저 확정해 주세요.', { count: flow.guessedNodes })
              : i18n.t('메모리와 이어진 port·macro·모듈을 찾지 못해 배치하지 않았습니다. data 핀 이름을 지정하거나 Data-path를 직접 그려 주세요.'))
            break
          }
          const lengthNote = res.beforeUm === null
            ? i18n.t('연결 평균 {{afterUm}}µm', { afterUm: res.afterUm.toFixed(0) })
            : i18n.t('연결 평균 {{beforeUm}} → {{afterUm}}µm', { beforeUm: res.beforeUm.toFixed(0), afterUm: res.afterUm.toFixed(0) })
          if (!res.improved) {
            record(false, i18n.t('더 나은 배치를 찾지 못해 기존 배치를 유지했습니다 ({{lengthNote}}). 새로 배치하려면 먼저 Unplace해 주세요.', { lengthNote }))
            break
          }
          applyPlacements(res.placements)
          const wallKo = { left: i18n.t('좌'), right: i18n.t('우'), top: i18n.t('상'), bottom: i18n.t('하') }
          const shown = [...res.blocks].sort((a, b) => b.count - a.count).slice(0, 5)
          const notes = [
            i18n.t('묶음 {{count}}개: {{shown}}{{blockCount}}', { count: res.blocks.length, shown: shown.map(b => i18n.t('{{label}}×{{count}} {{wallKo}}변 {{stack}}단', { label: b.label, count: b.count, wallKo: wallKo[b.edge], stack: b.stack })).join(', '), blockCount: res.blocks.length > shown.length ? ` ${i18n.t('외')}` : '' }),
            ...(res.anchored ? [] : [i18n.t('위치가 정해진 port·고정 매크로가 연결돼 있지 않아 메모리끼리의 상대 위치만 의미가 있습니다')]),
            ...(flow.unplacedPorts ? [i18n.t('위치 없는 port 버스 {{count}}개 제외', { count: flow.unplacedPorts })] : []),
            ...(flow.guessedNodes ? [i18n.t('확정하지 않은 추정 노드 {{count}}개 제외', { count: flow.guessedNodes })] : []),
            ...(res.unlinked ? [i18n.t('연결 미확인 {{count}}개', { count: res.unlinked })] : []),
            ...(matched.length > movable.length ? [i18n.t('잠금 유지 {{count}}개', { count: matched.length - movable.length })] : []),
          ]
          record(true, i18n.t('{{count}}개를 {{dirKo}} 기준으로 배치 ({{lengthNote}}, 셀 위치 미사용 추정치) · {{notes}}', { count: res.placements.length, dirKo: basis === 'diagram' ? i18n.t('도면의 Data-path') : `${dirKo} dataflow`, lengthNote, notes: notes.join(' · ') }))
          break
        }

        if (!primary.hasConnectivityPack || !primary.fpId || !host.authRequest) {
          record(false, i18n.t('Netlist 팩(DAFPNETL)이 없어 flyline 기준 배치를 실행하지 않았습니다.'))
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
            ...(dataPins?.length && direction !== 'both' ? { data_pins: dataPins } : {}),
          })).macros))
        } catch (err) {
          record(false, i18n.t('Flyline 연결 조회 실패로 배치하지 않았습니다: {{message}}', { message: err instanceof Error ? err.message : String(err) }))
          break
        }
        const res = await computeFlylineMacroPlacement(movable, scene, allEffective, anchorSets, {
          channelGapUm: action.channelGapUm,
          pinChannelUm: action.pinChannelUm,
          pairGapUm: action.pairGapUm,
          edgeMarginUm: action.edgeMarginUm,
          respectHalo: action.respectHalo !== false,
          respectBlockages: Boolean(action.respectBlockages),
          edges: action.edges,
          zonePlan: action.zonePlan,
          userBlockages: state.workingUserBlockages,
          existingOverrides: state.workingOverrides,
          pinPackStore: primary.pinPackStore,
        })
        const infos = anchorSets.flat()
        if (!res.ok) {
          const samples = Array.from(new Set(infos.flatMap(a => a.unmatched_pin_samples))).slice(0, 8)
          record(false, res.reason === 'no_space'
            ? i18n.t('겹침 없이 배치할 공간이 부족해 기존 배치를 유지했습니다.')
            : i18n.t('추적 가능한 data 연결이 없어 배치하지 않았습니다.{{samples}}', { samples: samples.length ? ` ${i18n.t('data 핀 이름을 지정해 주세요 (발견된 핀: {{samples}})', { samples: samples.join(', ') })}` : '' }))
          break
        }
        const lengthNote = res.beforeUm === null
          ? i18n.t('bit당 평균 {{afterUm}}µm', { afterUm: res.afterUm.toFixed(1) })
          : i18n.t('bit당 평균 {{beforeUm}} → {{afterUm}}µm', { beforeUm: res.beforeUm.toFixed(1), afterUm: res.afterUm.toFixed(1) })
        if (!res.improved) {
          record(false, i18n.t('{{dirKo}} flyline이 더 짧아지는 배치를 찾지 못해 기존 배치를 유지했습니다 ({{lengthNote}}).', { dirKo, lengthNote }))
          break
        }
        applyPlacements(res.placements)
        const sum = (pick: (a: (typeof infos)[number]) => number) => infos.reduce((s, a) => s + pick(a), 0)
        const bypassedFfs = sum(a => a.attached_ffs + a.dedicated_far_ffs)
        const untraced = new Set(infos.filter(a => !a.anchors.length).map(a => a.name)).size
        const notes = [
          i18n.t('data 핀 {{sum}}/{{count}}개 추적', { sum: sum(a => a.traced_pins), count: sum(a => a.data_pins) }),
          ...(bypassedFfs ? [i18n.t('매크로를 따라다니는 FF {{count}}개(인접 {{sum}})는 앞뒤 단 기준', { count: bypassedFfs, sum: sum(a => a.attached_ffs) })] : []),
          ...(sum(a => a.shared_ffs) ? [i18n.t('매크로 공유 FF {{count}}개', { count: sum(a => a.shared_ffs) })] : []),
          ...(untraced ? [i18n.t('연결 미확인 {{count}}개', { count: untraced })] : []),
          ...(matched.length > movable.length ? [i18n.t('잠금 유지 {{count}}개', { count: matched.length - movable.length })] : []),
          i18n.t('가장 먼 매크로: {{worst}}', { worst: res.worst.map(w => `${w.name} ${w.avgUm.toFixed(0)}µm`).join(', ') }),
        ]
        record(true, i18n.t('{{count}}개를 {{dirKo}} flyline 기준으로 배치 ({{lengthNote}}) · {{notes}}', { count: res.placements.length, dirKo, lengthNote, notes: notes.join(' · ') }))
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
        respectBlockages: Boolean(action.respectBlockages),
        avoidCongestion: action.avoidCongestion !== false,
        optimizeFor: action.optimizeFor ?? 'balanced',
        candidates: action.candidates ?? 6,
        userBlockages: state.workingUserBlockages,
        pinPackStore: primary.pinPackStore,
        routingPackStore: primary.routingPackStore,
        existingOverrides: state.workingOverrides,
      })

      // Strict all-placed inside-die gate: NEVER push existing or target macros outside the die outline.
      if (
        !res.allPlaced
        || res.overflowCount > 0
        || res.drcOutOfBounds > 0
        || res.drcOverlaps > 0
        || res.placedCount < movable.length
      ) {
        record(
          false,
          i18n.t('모든 대상 매크로({{count}}개)를 겹침 없이 Die 윤곽선 안에 배치할 공간이 부족해 기존 배치를 유지했습니다 (Die 밖으로 내보내지 않음 · 미배치 {{overflowCount}} / 겹침 {{drcOverlaps}} / 이탈 {{drcOutOfBounds}}).', { count: movable.length, overflowCount: res.overflowCount, drcOverlaps: res.drcOverlaps, drcOutOfBounds: res.drcOutOfBounds }),
        )
        break
      }

      for (const p of res.placements) {
        const prevOv = state.workingOverrides.get(p.inst_name)
        state.workingOverrides.set(p.inst_name, {
          inst_name: p.inst_name,
          llx: p.llx,
          lly: p.lly,
          orient: p.orient,
          halo_um: prevOv?.halo_um ?? p.halo_um,
          locked: false,
          unplaced: false,
        })
      }

      state.workingSelectedSet = new Set(movable.map(m => m.inst_name))
      host.setSelectedSet(new Set(state.workingSelectedSet))
      primary.setSelectedInst(movable[0].inst_name)
      host.setTool('sandbox')
      host.setOverrides(new Map(state.workingOverrides))
      primary.canvasHandle?.fitToDie()

      const edgeKoMap: Record<string, string> = { left: i18n.t('좌'), right: i18n.t('우'), top: i18n.t('상'), bottom: i18n.t('하') }
      const edgeStr = res.usedEdges.map(e => edgeKoMap[e] || e).join('·') || '-'
      const pinNote = res.qor.pinFacingPct !== null ? ` ${i18n.t('· 핀일치 {{pinFacingPct}}%', { pinFacingPct: res.qor.pinFacingPct })}` : ''
      const zpNote = res.zonePlanAppliedCount > 0 ? ` ${i18n.t('· 구역설계 {{count}}개 반영', { count: res.zonePlanAppliedCount })}` : ''
      const lockedNote = matched.length > movable.length ? ` ${i18n.t('· 잠금 유지 {{count}}개', { count: matched.length - movable.length })}` : ''
      const scopePrefix = scopeNote ? `[${scopeNote}] ` : ''
      record(
        true,
        i18n.t('{{scopePrefix}}{{count}}개 전원 Die 내 자동 배치 (QoR {{overallScore}}/100 · {{candidatesEvaluated}}안 중 \'{{winningProfile}}\' 채택 · {{edgeStr}}변 · 코어 {{coreOpenPct}}%{{pinNote}} · DRC 겹침 0 / 이탈 0){{zpNote}}{{lockedNote}}', { scopePrefix, count: res.placedCount, overallScore: res.qor.overallScore, candidatesEvaluated: res.candidatesEvaluated, winningProfile: res.winningProfile, edgeStr, coreOpenPct: res.coreOpenPct, pinNote, zpNote, lockedNote }),
      )
      break
    }

    case 'sandbox.orient': {
      const targets = resolveBatchTargets(host, state, action.targets)
      if (!targets.length) {
        record(false, i18n.t('방향을 변경할 매크로가 선택되지 않았습니다.'))
        break
      }
      let changed = 0
      for (const m of targets) {
        if (m.locked) continue
        const prevOv = state.workingOverrides.get(m.inst_name)
        const nextOrient: Orient = applyMacroOrientOp(m.orient, action.op, action.orient)
        const oriented = orientBoxInPlace(m.llx, m.lly, m.width, m.height, m.orient, nextOrient)
        state.workingOverrides.set(m.inst_name, {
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
      host.setOverrides(new Map(state.workingOverrides))
      record(changed > 0, i18n.t('매크로 {{count}}개 방향 변경 ({{orient}})', { count: changed, orient: action.orient || action.op }))
      break
    }

    case 'sandbox.toggle_lock': {
      const targets = resolveBatchTargets(host, state, action.targets)
      if (!targets.length) {
        record(false, i18n.t('잠금 설정할 매크로가 선택되지 않았습니다.'))
        break
      }
      const nextLocked = action.locked !== undefined ? action.locked : !targets.every(m => m.locked)
      for (const m of targets) {
        const prevOv = state.workingOverrides.get(m.inst_name)
        state.workingOverrides.set(m.inst_name, {
          inst_name: m.inst_name,
          llx: m.llx,
          lly: m.lly,
          orient: m.orient,
          halo_um: prevOv?.halo_um ?? m.halo_um,
          locked: nextLocked,
        })
      }
      host.setTool('sandbox')
      host.setOverrides(new Map(state.workingOverrides))
      record(true, i18n.t('매크로 {{count}}개 {{nextLocked}}', { count: targets.length, nextLocked: nextLocked ? i18n.t('잠금') : i18n.t('잠금 해제') }))
      break
    }

    case 'sandbox.set_halo': {
      const primary = host.panes.find(p => p.isPrimary)
      const targets = resolveBatchTargets(host, state, action.targets)
      if (!targets.length || !primary?.scene) {
        record(false, i18n.t('Halo를 변경할 매크로가 선택되지 않았습니다.'))
        break
      }
      const origByName = new Map(primary.scene.macros.map(m => [m.inst_name, m]))
      for (const m of targets) {
        const prevOv = state.workingOverrides.get(m.inst_name)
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
        state.workingOverrides.set(m.inst_name, {
          inst_name: m.inst_name,
          llx: prevOv?.llx ?? m.llx,
          lly: prevOv?.lly ?? m.lly,
          orient: prevOv?.orient ?? m.orient,
          halo_um: nextHalo,
          locked: prevOv?.locked ?? m.locked,
        })
      }
      host.setOverrides(new Map(state.workingOverrides))
      if (!action.reset && primary.canvasHandle) {
        const cur = primary.canvasHandle.getViewState()
        if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
      }
      record(true, action.reset ? i18n.t('매크로 {{count}}개 Halo 원복', { count: targets.length }) : i18n.t('매크로 {{count}}개 Halo 변경', { count: targets.length }))
      break
    }

    case 'sandbox.set_snap': {
      const primary = host.panes.find(p => p.isPrimary)
      primary?.canvasHandle?.setSandboxSnapOptions({
        enabled: action.enabled,
        gridUm: action.gridUm,
      })
      if (action.onlyChangedTcl !== undefined) host.setOnlyChangedTcl?.(action.onlyChangedTcl)
      record(true, i18n.t('Sandbox 스냅/Tcl 옵션 변경'))
      break
    }

    case 'sandbox.history': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        break
      }
      const res = primary.canvasHandle.runSandboxHistory(action.direction)
      record(res.ok, res.detail)
      break
    }

    case 'sandbox.export_tcl': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        break
      }
      if (action.cleanSlate !== undefined) host.setCleanSlateTcl?.(action.cleanSlate)
      const res = primary.canvasHandle.exportSandboxTcl(action.format, action.onlyChanged, action.cleanSlate)
      record(res.ok, res.detail)
      break
    }

    case 'auto_place.run': {
      if (!host.runAutoPlacement) {
        record(false, i18n.t('자동 배치 실행기가 연결되지 않았습니다.'))
        break
      }
      const res = await host.runAutoPlacement({
        mode: action.mode,
        ignoreExistingCells: action.ignoreExistingCells,
        targetUtil: action.targetUtil,
        haloUm: action.haloUm,
        channelUm: action.channelUm,
        pdnSnap: action.pdnSnap,
        respectBlockages: action.respectBlockages,
        enableGwtw: action.enableGwtw,
        applyBest: action.applyBest,
        vlmConnectionId: action.vlmConnectionId,
        vlmModelId: action.vlmModelId,
        imagePackingMode: action.imagePackingMode,
        llmRounds: action.llmRounds,
        forbidSramRot90: action.forbidSramRot90,
        forbidAnalogOrientChange: action.forbidAnalogOrientChange,
        useGoldenPool: action.useGoldenPool,
        goldenProjectFilter: action.goldenProjectFilter,
      })
      record(res.ok, res.detail)
      break
    }

    case 'auto_place.select_candidate': {
      if (!host.selectAutoPlacementCandidate) {
        record(false, i18n.t('자동 배치 후보 선택기가 연결되지 않았습니다.'))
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
        record(false, i18n.t('간이 DRC 오버레이 제어기가 연결되지 않았습니다.'))
        break
      }
      const next = action.enabled !== undefined ? action.enabled : !host.showMiniDrcOverlay
      host.setShowMiniDrcOverlay(next, action.openDock)
      record(true, next ? i18n.t('브라우저 간이 DRC 오버레이 표시') : i18n.t('브라우저 간이 DRC 오버레이 숨김'))
      break
    }

    case 'sandbox.reset': {
      if (action.targets?.length) {
        const targets = resolveBatchTargets(host, state, action.targets)
        for (const m of targets) state.workingOverrides.delete(m.inst_name)
        host.setOverrides(new Map(state.workingOverrides))
        record(true, i18n.t('선택 매크로 {{count}}개 배치 초기화', { count: targets.length }))
      } else {
        state.workingOverrides = new Map()
        host.setOverrides(new Map())
        record(true, i18n.t('모든 Sandbox 배치 변경 초기화'))
      }
      break
    }
  }
}

export async function executeConfirmedSandboxTier2Action(
  host: FloorplanCommandHost,
  action: FloorplanAction,
): Promise<{ ok: boolean; detail: string } | null> {
  if (action.type === 'proposal.save') {
    await host.saveProposal(action.title, action.note || '')
    return { ok: true, detail: i18n.t('배치 제안 \'{{title}}\'을 DB에 저장했습니다.', { title: action.title }) }
  }
  if (action.type === 'auto_place.save_decision') {
    if (!host.saveAutoPlacementDecision) {
      return { ok: false, detail: i18n.t('배치 확정안 저장 기능이 연결되지 않았습니다.') }
    }
    return await host.saveAutoPlacementDecision({
      title: action.title,
      approvalReason: action.approvalReason,
      applicabilityConditions: action.applicabilityConditions,
      isCorpusEnabled: action.isCorpusEnabled,
    })
  }
  if (action.type === 'auto_place.register_golden') {
    if (!host.registerGoldenFp) {
      return { ok: false, detail: i18n.t('Golden FP 등록 기능이 연결되지 않았습니다.') }
    }
    return await host.registerGoldenFp({
      registered: action.registered,
      note: action.note,
    })
  }
  if (action.type === 'auto_place.build_playbook_loo') {
    if (!host.buildGoldenPlaybookLoo) {
      return { ok: false, detail: i18n.t('Golden Playbook·LOO 검증 기능이 연결되지 않았습니다.') }
    }
    return await host.buildGoldenPlaybookLoo({
      projectFilter: action.projectFilter,
      vlmConnectionId: action.vlmConnectionId,
      vlmModelId: action.vlmModelId,
      imagePackingMode: action.imagePackingMode,
      llmRounds: action.llmRounds,
      forbidSramRot90: action.forbidSramRot90,
    })
  }
  return null
}
