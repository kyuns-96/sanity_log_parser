import aiCommandCatalog from './command/aiCommandCatalog.json'
import type { Orient } from './floorplanApi'
import type {
  ActionRiskTier,
  FloorplanClarificationReason,
  FloorplanUnsupportedAlternative,
  FloorplanUnsupportedReasonCode,
} from './floorplanCommandSchema'
import type { TopBusProtocol } from './topFloorplan'
import type { CornerKey } from './topFloorplanPolygon'
import type { TopInspectorTab } from './TopFloorplanInspector'
import { DRAWING_COMMAND_ROLES, DRAWING_OPS, DRAWING_ROLE_LABEL, type DrawingCommand } from './topDrawing'
import type { TopCanvasLayers, TopCanvasTool, TopQuickSelectFilter } from './topCanvasHelpers'
import type {
  TopVisioApplyMode,
  TopVisioOrientation,
  TopVisioPageSize,
  TopVisioScaleMode,
} from './topVisio'
import i18n from '@/lib/i18n'

export const TOP_COMMAND_SCHEMA_VERSION = aiCommandCatalog.schemaVersions.top as 'design_atlas.top_ai_command.v1'

export type TopAlignEdge = 'left' | 'right' | 'top' | 'bottom' | 'hcenter' | 'vcenter'
export type TopAutofitAxis = 'both' | 'width' | 'height'

export type TopFloorplanAction =
  // Tier 0: View / Selection / Inspection
  | { type: 'top.select_block'; inst: string }
  | { type: 'top.select_blocks'; targets?: string[]; filter?: TopQuickSelectFilter }
  | { type: 'top.focus_point'; x: number; y: number }
  | {
      type: 'top.set_view'
      tool?: TopCanvasTool
      layers?: Partial<TopCanvasLayers>
      snapEnabled?: boolean
      snapGridUm?: number
      fit?: boolean
      fullscreen?: boolean
    }
  | {
      type: 'top.measure'
      op: 'add' | 'clear'
      x1?: number
      y1?: number
      x2?: number
      y2?: number
    }
  | { type: 'top.set_protocol_filter'; protocol: TopBusProtocol | 'ALL' }
  | { type: 'top.set_focus_connected'; enabled: boolean }
  | { type: 'top.set_inspector_tab'; tab: TopInspectorTab }
  | { type: 'top.select_saved_plan'; planId?: string; planTitle?: string }
  | {
      type: 'top.export_visio'
      openDialog?: boolean
      pageSize?: TopVisioPageSize
      orientation?: TopVisioOrientation
      scaleMode?: TopVisioScaleMode
      includeBuses?: boolean
      includeInternalMacros?: boolean
      includeHalo?: boolean
      includeTopPins?: boolean
      includeKpiBox?: boolean
      leafNamesOnly?: boolean
    }
  | { type: 'top.open_visio_import'; applyMode?: TopVisioApplyMode }
  | { type: 'top.copy_share_link'; title?: string }
  // Tier 1: Undoable Plan Edits
  | { type: 'top.set_die'; widthUm?: number; heightUm?: number; targetUtilPct?: number; title?: string }
  | { type: 'top.create_blank_plan'; widthUm: number; heightUm: number; populate?: boolean }
  | { type: 'top.reset_from_base_def' }
  | {
      type: 'top.add_blackbox'
      inst: string
      widthUm: number
      heightUm: number
      llx?: number
      lly?: number
      master?: string
      stdAreaUm2?: number
      macroAreaUm2?: number
      targetUtilPct?: number
      kind?: 'subblock' | 'macro'
    }
  | { type: 'top.remove_block'; inst: string }
  | { type: 'top.move_block'; inst: string; llx?: number; lly?: number; dx?: number; dy?: number }
  | {
      type: 'top.resize_block'
      inst: string
      widthUm?: number
      heightUm?: number
      scaleX?: number
      scaleY?: number
    }
  | { type: 'top.autofit_block'; inst: string; targetUtilPct?: number; axis?: TopAutofitAxis }
  | {
      type: 'top.orient_block'
      inst: string
      op: 'flip_x' | 'flip_y' | 'rotate_90' | 'rotate_cw' | 'rotate_180' | 'set'
      orient?: Orient
    }
  | { type: 'top.toggle_lock'; inst: string; locked?: boolean }
  | {
      type: 'top.carve_l_notch'
      inst: string
      corner?: CornerKey
      resetToRect?: boolean
      fraction?: number
    }
  | {
      type: 'top.swap_real_db'
      inst: string
      blockName?: string
      fpVersionId?: string
      fpVer?: string
    }
  | { type: 'top.switch_to_blackbox'; inst: string }
  | {
      type: 'top.add_bus_link'
      srcInst: string
      dstInst: string
      busName: string
      protocol?: TopBusProtocol
      bitWidth?: number
    }
  | { type: 'top.align_blocks'; targets: string[]; edge: TopAlignEdge }
  | { type: 'top.stack_blocks'; targets: string[]; axis: 'x' | 'y'; gapUm?: number }
  | {
      type: 'top.auto_partition'
      targetSubblockCount?: number
      targetUtil?: number
      channelUm?: number
      wispBeta?: number
      applyBest?: boolean
    }
  | { type: 'top.select_partition_candidate'; candidateId?: string; index?: number; apply?: boolean }
  | ({ type: 'top.drawing' } & DrawingCommand)
  // Tier 2: Confirmation-Gated DB Persistence
  | { type: 'top.save_plan'; title?: string; note?: string }
  | { type: 'top.delete_plan'; planId?: string; planTitle?: string }

export type TopFloorplanQuery =
  | { type: 'query.top_diagnose' }
  | { type: 'query.top_blocks'; pattern?: string; onlyIssues?: boolean }
  | { type: 'query.top_buses'; protocol?: TopBusProtocol | 'ALL'; inst?: string; onlyDetour?: boolean }
  | { type: 'query.top_catalog'; pattern?: string }
  | { type: 'query.top_partition_candidates' }

export interface TopClarificationOption {
  label: string
  value: string
  action?: TopFloorplanAction
}

export interface TopClarification {
  question: string
  reason: FloorplanClarificationReason
  options: TopClarificationOption[]
  allow_free_text?: boolean
}

export interface TopUnsupportedInfo {
  reason_code: FloorplanUnsupportedReasonCode
  missing_requirement: string
  alternatives?: FloorplanUnsupportedAlternative[]
}

export interface TopAiPlanEnvelope {
  mode: 'execute' | 'query' | 'clarify' | 'unsupported' | 'reply'
  reply: string
  actions?: TopFloorplanAction[]
  queries?: TopFloorplanQuery[]
  clarification?: TopClarification
  unsupported?: TopUnsupportedInfo
  warnings?: string[]
}

const VALID_PROTOCOLS = new Set<string>(['ALL', 'AHB', 'AXI', 'APB', 'DATA', 'CLK', 'IRQ', 'CTRL', 'OTHER'])
const VALID_TABS = new Set<string>(['subblocks', 'buses', 'summary'])
const VALID_TOP_TOOLS = new Set<string>(['inspect', 'place', 'polygon', 'bus', 'ruler'])
const TOP_TOOL_LABEL: Record<TopCanvasTool, string> = {
  get inspect() { return i18n.t('선택') },
  get place() { return i18n.t('배치') },
  get polygon() { return i18n.t('폴리곤') },
  get bus() { return i18n.t('버스') },
  get ruler() { return i18n.t('자') },
}
const VALID_TOP_SELECT_FILTERS = new Set<string>(['all', 'subblock', 'macro', 'real_db', 'blackbox', 'clear'])
const VALID_TOP_LAYERS = new Set<string>(['internalMacros', 'ports', 'buses', 'utilTint', 'halo', 'origOutline', 'labels', 'macroLabels', 'pads', 'drawing', 'leafNames'])
const VALID_CORNERS = new Set<string>(['nw', 'ne', 'se', 'sw'])
const VALID_EDGES = new Set<string>(['left', 'right', 'top', 'bottom', 'hcenter', 'vcenter'])
const VALID_ORIENTS = new Set<string>(['N', 'S', 'E', 'W', 'FN', 'FS', 'FE', 'FW'])
const VALID_VISIO_PAGE_SIZES = new Set<string>(['A3', 'A4', 'LETTER', 'CUSTOM'])
const VALID_VISIO_ORIENTATIONS = new Set<string>(['landscape', 'portrait'])
const VALID_VISIO_SCALE_MODES = new Set<string>(['paper_fit', 'visio_mm', 'visio_um'])
const VALID_VISIO_APPLY_MODES = new Set<string>(['replace', 'merge'])
const DRAWING_OP_LABEL: Record<DrawingCommand['op'], string> = {
  get open() { return i18n.t('열기') },
  get close() { return i18n.t('닫기') },
  get accept() { return i18n.t('추정 모두 확정') },
  get assign() { return i18n.t('도형 지정') },
  get size() { return i18n.t('실제 크기') },
  get move_die() { return i18n.t('Die 위치') },
  get show_hidden() { return i18n.t('꺼 둔 레이어 보이기') },
  get undo() { return i18n.t('되돌리기') },
  get page() { return i18n.t('페이지 전환') },
  get apply() { return i18n.t('TOP 계획에 적용') },
}
const VALID_UNSUP_REASONS = new Set<string>([
  'capability_not_supported',
  'data_not_loaded',
  'permission_denied',
  'external_tool_required',
  'out_of_scope',
])

const TIER2_ACTIONS = new Set<TopFloorplanAction['type']>(
  Object.entries(aiCommandCatalog.topActions)
    .filter(([, meta]) => meta.tier === 2)
    .map(([k]) => k as TopFloorplanAction['type']),
)
const TIER0_ACTIONS = new Set<TopFloorplanAction['type']>(
  Object.entries(aiCommandCatalog.topActions)
    .filter(([, meta]) => meta.tier === 0)
    .map(([k]) => k as TopFloorplanAction['type']),
)

export function classifyTopActionRisk(action: TopFloorplanAction): ActionRiskTier {
  if (TIER2_ACTIONS.has(action.type)) return 2
  if (TIER0_ACTIONS.has(action.type)) return 0
  return 1
}

export function describeTopActionShort(action: TopFloorplanAction): string {
  switch (action.type) {
    case 'top.select_block': return i18n.t('블록 선택 ({{inst}})', { inst: action.inst })
    case 'top.select_blocks': return action.filter ? i18n.t('블록 다중 선택 ({{filter}})', { filter: action.filter }) : i18n.t('블록 다중 선택 ({{count}}개)', { count: action.targets?.length ?? 0 })
    case 'top.focus_point': return i18n.t('좌표 포커스 ({{action}}, {{action2}})', { action: Math.round(action.x), action2: Math.round(action.y) })
    case 'top.set_view': {
      const parts: string[] = []
      if (action.tool) parts.push(i18n.t('도구={{topToolLabel}}', { topToolLabel: TOP_TOOL_LABEL[action.tool] }))
      if (action.layers) parts.push(i18n.t('레이어'))
      if (action.snapEnabled !== undefined) parts.push(i18n.t('스냅 {{snapEnabled}}', { snapEnabled: action.snapEnabled ? 'ON' : 'OFF' }))
      if (action.snapGridUm !== undefined) parts.push(i18n.t('그리드 {{snapGridUm}}µm', { snapGridUm: action.snapGridUm }))
      if (action.fit) parts.push(i18n.t('맞춤'))
      if (action.fullscreen !== undefined) parts.push(i18n.t('전체화면 {{fullscreen}}', { fullscreen: action.fullscreen ? 'ON' : 'OFF' }))
      return i18n.t('TOP 보기 설정 ({{parts}})', { parts: parts.join(' · ') || i18n.t('갱신') })
    }
    case 'top.measure': return action.op === 'clear' ? i18n.t('TOP 거리 자 모두 지우기') : i18n.t('TOP 거리 측정 ({{action}},{{action2}}→{{action3}},{{action4}})', { action: Math.round(action.x1 ?? 0), action2: Math.round(action.y1 ?? 0), action3: Math.round(action.x2 ?? 0), action4: Math.round(action.y2 ?? 0) })
    case 'top.set_protocol_filter': return i18n.t('버스 필터 ({{protocol}})', { protocol: action.protocol })
    case 'top.set_focus_connected': return i18n.t('연결 버스만 보기 {{enabled}}', { enabled: action.enabled ? 'ON' : 'OFF' })
    case 'top.set_inspector_tab': return i18n.t('인스펙터 탭 ({{tab}})', { tab: action.tab })
    case 'top.select_saved_plan': return i18n.t('저장 계획 불러오기 ({{planTitle}})', { planTitle: action.planTitle || action.planId || '' })
    case 'top.export_visio': return action.openDialog ? i18n.t('Visio(.vsdx) 내보내기 옵션 열기') : i18n.t('Visio(.vsdx) 내보내기{{pageSize}}', { pageSize: action.pageSize ? ` (${action.pageSize})` : '' })
    case 'top.open_visio_import': return i18n.t('Visio(.vsdx) 가져오기 창 열기{{applyMode}}', { applyMode: action.applyMode === 'merge' ? ` ${i18n.t('(병합 모드)')}` : '' })
    case 'top.copy_share_link': return i18n.t('현재 TOP 화면 공유 링크 복사')
    case 'top.set_die': return i18n.t('Die 설정 ({{widthUm}}×{{heightUm}}µm)', { widthUm: action.widthUm ?? '-', heightUm: action.heightUm ?? '-' })
    case 'top.create_blank_plan': return i18n.t('백지 TOP 생성 ({{widthUm}}×{{heightUm}}µm)', { widthUm: action.widthUm, heightUm: action.heightUm })
    case 'top.reset_from_base_def': return i18n.t('기준 TOP DEF로 초기화')
    case 'top.add_blackbox': return i18n.t('블랙박스 추가 ({{inst}} {{widthUm}}×{{heightUm}}µm)', { inst: action.inst, widthUm: action.widthUm, heightUm: action.heightUm })
    case 'top.remove_block': return i18n.t('블록 삭제 ({{inst}})', { inst: action.inst })
    case 'top.move_block': return i18n.t('블록 이동 ({{inst}})', { inst: action.inst })
    case 'top.resize_block': return i18n.t('블록 크기 변경 ({{inst}})', { inst: action.inst })
    case 'top.autofit_block': return i18n.t('Util 자동 맞춤 ({{inst}}{{targetUtilPct}})', { inst: action.inst, targetUtilPct: action.targetUtilPct ? ` ${action.targetUtilPct}%` : '' })
    case 'top.orient_block': return i18n.t('블록 방향 ({{inst}} · {{orient}})', { inst: action.inst, orient: action.orient || action.op })
    case 'top.toggle_lock': return i18n.t('블록 잠금 ({{inst}})', { inst: action.inst })
    case 'top.carve_l_notch': return action.resetToRect ? i18n.t('사각형 복원 ({{inst}})', { inst: action.inst }) : i18n.t('L자 깎기 ({{inst}} · {{corner}})', { inst: action.inst, corner: (action.corner || 'ne').toUpperCase() })
    case 'top.swap_real_db': return i18n.t('실제 DB 교체 ({{inst}}{{blockName}})', { inst: action.inst === '*' ? i18n.t('전체') : action.inst, blockName: action.blockName ? ` ← ${action.blockName}` : '' })
    case 'top.switch_to_blackbox': return i18n.t('Black-box 전환 ({{inst}})', { inst: action.inst === '*' ? i18n.t('전체') : action.inst })
    case 'top.add_bus_link': return i18n.t('버스 추가 ({{srcInst}}→{{dstInst}} {{busName}})', { srcInst: action.srcInst, dstInst: action.dstInst, busName: action.busName })
    case 'top.align_blocks': return i18n.t('블록 정렬 ({{edge}})', { edge: action.edge })
    case 'top.stack_blocks': return i18n.t('블록 쌓기 ({{axis}}축 {{gapUm}}µm)', { axis: action.axis.toUpperCase(), gapUm: action.gapUm ?? 20 })
    case 'top.auto_partition': return i18n.t('TOP 자동 파티셔닝 · L자 Shaping{{targetSubblockCount}}', { targetSubblockCount: action.targetSubblockCount ? ` ${i18n.t('({{targetSubblockCount}}블록)', { targetSubblockCount: action.targetSubblockCount })}` : '' })
    case 'top.select_partition_candidate': return i18n.t('TOP 파티셔닝 후보 전환 ({{candidateId}})', { candidateId: action.candidateId || `#${action.index}` })
    case 'top.drawing': {
      const role = action.role === 'die' ? i18n.t('Die 외곽') : action.role === 'none' ? i18n.t('지정 취소') : action.role && DRAWING_ROLE_LABEL[action.role]
      const what = action.op === 'assign' ? ` (${action.pattern ?? i18n.t('같은 모양')} → ${role})` : action.op === 'size' ? ` (${action.pattern ?? 'Die'} ${action.widthUm ?? '-'}×${action.heightUm ?? '-'}µm)` : ''
      return i18n.t('도면 정리 · {{drawingOpLabel}}{{what}}', { drawingOpLabel: DRAWING_OP_LABEL[action.op], what })
    }
    case 'top.save_plan': return i18n.t('TOP 계획 DB 저장{{title}}', { title: action.title ? ` ("${action.title}")` : '' })
    case 'top.delete_plan': return i18n.t('저장된 TOP 계획 삭제{{planTitle}}', { planTitle: action.planTitle ? ` ("${action.planTitle}")` : '' })
  }
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function cleanStr(v: unknown, maxLen = 200): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  return s ? s.slice(0, maxLen) : undefined
}

export function validateTopAction(raw: unknown): TopFloorplanAction | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const type = cleanStr(r.type, 64)
  if (!type) return null

  switch (type) {
    case 'top.select_block':
    case 'top.remove_block':
    case 'top.switch_to_blackbox': {
      const inst = cleanStr(r.inst, 160)
      return inst ? { type, inst } : null
    }
    case 'top.select_blocks': {
      const rawFilter = cleanStr(r.filter, 32)
      const filter = rawFilter === 'ip_macro' || rawFilter === 'ip' ? 'macro' : rawFilter
      const targets = Array.isArray(r.targets)
        ? r.targets.map(t => cleanStr(t, 160)).filter((v): v is string => Boolean(v)).slice(0, 64)
        : undefined
      const validFilter = filter && VALID_TOP_SELECT_FILTERS.has(filter) ? (filter as TopQuickSelectFilter) : undefined
      if (!validFilter && (!targets || targets.length === 0)) return null
      return { type, ...(validFilter ? { filter: validFilter } : {}), ...(targets && targets.length ? { targets } : {}) }
    }
    case 'top.focus_point':
      return isFiniteNum(r.x) && isFiniteNum(r.y) ? { type, x: r.x, y: r.y } : null
    case 'top.set_view': {
      const toolRaw = cleanStr(r.tool, 24)
      const tool = toolRaw && VALID_TOP_TOOLS.has(toolRaw) ? (toolRaw as TopCanvasTool) : undefined
      let layers: Partial<TopCanvasLayers> | undefined
      if (r.layers && typeof r.layers === 'object' && !Array.isArray(r.layers)) {
        const nextLayers: Partial<TopCanvasLayers> = {}
        for (const [k, v] of Object.entries(r.layers as Record<string, unknown>)) {
          if (VALID_TOP_LAYERS.has(k) && typeof v === 'boolean') {
            nextLayers[k as keyof TopCanvasLayers] = v
          }
        }
        if (Object.keys(nextLayers).length > 0) layers = nextLayers
      }
      const snapEnabled = typeof r.snapEnabled === 'boolean' ? r.snapEnabled : undefined
      const snapGridUm = isFiniteNum(r.snapGridUm) ? Math.max(0, Math.min(200, Math.round(r.snapGridUm))) : undefined
      const fit = typeof r.fit === 'boolean' ? r.fit : undefined
      const fullscreen = typeof r.fullscreen === 'boolean' ? r.fullscreen : undefined
      if (!tool && !layers && snapEnabled === undefined && snapGridUm === undefined && fit === undefined && fullscreen === undefined) {
        return null
      }
      return { type, tool, layers, snapEnabled, snapGridUm, fit, fullscreen }
    }
    case 'top.measure': {
      const op = cleanStr(r.op, 16)
      if (op === 'clear') return { type, op: 'clear' }
      if (op === 'add' && isFiniteNum(r.x1) && isFiniteNum(r.y1) && isFiniteNum(r.x2) && isFiniteNum(r.y2)) {
        return { type, op: 'add', x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2 }
      }
      return null
    }
    case 'top.set_protocol_filter': {
      const proto = cleanStr(r.protocol, 16)?.toUpperCase()
      return proto && VALID_PROTOCOLS.has(proto)
        ? { type, protocol: proto as TopBusProtocol | 'ALL' }
        : null
    }
    case 'top.set_focus_connected':
      return typeof r.enabled === 'boolean' ? { type, enabled: r.enabled } : null
    case 'top.set_inspector_tab': {
      const tab = cleanStr(r.tab, 32)
      return tab && VALID_TABS.has(tab) ? { type, tab: tab as TopInspectorTab } : null
    }
    case 'top.select_saved_plan': {
      const planId = cleanStr(r.planId, 120)
      const planTitle = cleanStr(r.planTitle, 160)
      return planId || planTitle ? { type, planId, planTitle } : null
    }
    case 'top.export_visio': {
      const psRaw = cleanStr(r.pageSize, 16)?.toUpperCase()
      const oriRaw = cleanStr(r.orientation, 16)?.toLowerCase()
      const smRaw = cleanStr(r.scaleMode, 24)?.toLowerCase()
      return {
        type,
        openDialog: typeof r.openDialog === 'boolean' ? r.openDialog : undefined,
        pageSize: psRaw && VALID_VISIO_PAGE_SIZES.has(psRaw) ? (psRaw as TopVisioPageSize) : undefined,
        orientation: oriRaw && VALID_VISIO_ORIENTATIONS.has(oriRaw) ? (oriRaw as TopVisioOrientation) : undefined,
        scaleMode: smRaw && VALID_VISIO_SCALE_MODES.has(smRaw) ? (smRaw as TopVisioScaleMode) : undefined,
        includeBuses: typeof r.includeBuses === 'boolean' ? r.includeBuses : undefined,
        includeInternalMacros: typeof r.includeInternalMacros === 'boolean' ? r.includeInternalMacros : undefined,
        includeHalo: typeof r.includeHalo === 'boolean' ? r.includeHalo : undefined,
        includeTopPins: typeof r.includeTopPins === 'boolean' ? r.includeTopPins : undefined,
        includeKpiBox: typeof r.includeKpiBox === 'boolean' ? r.includeKpiBox : undefined,
        leafNamesOnly: typeof r.leafNamesOnly === 'boolean' ? r.leafNamesOnly : undefined,
      }
    }
    case 'top.open_visio_import': {
      const amRaw = cleanStr(r.applyMode, 16)?.toLowerCase()
      return {
        type,
        applyMode: amRaw && VALID_VISIO_APPLY_MODES.has(amRaw) ? (amRaw as TopVisioApplyMode) : undefined,
      }
    }
    case 'top.copy_share_link': {
      const title = cleanStr(r.title, 160)
      return { type, ...(title ? { title } : {}) }
    }
    case 'top.set_die': {
      const widthUm = isFiniteNum(r.widthUm) ? Math.max(200, Math.min(100000, r.widthUm)) : undefined
      const heightUm = isFiniteNum(r.heightUm) ? Math.max(200, Math.min(100000, r.heightUm)) : undefined
      const targetUtilPct = isFiniteNum(r.targetUtilPct) ? Math.max(10, Math.min(98, r.targetUtilPct)) : undefined
      const title = cleanStr(r.title, 120)
      return widthUm !== undefined || heightUm !== undefined || targetUtilPct !== undefined || title
        ? { type, widthUm, heightUm, targetUtilPct, title }
        : null
    }
    case 'top.create_blank_plan': {
      if (!isFiniteNum(r.widthUm) || !isFiniteNum(r.heightUm)) return null
      return {
        type,
        widthUm: Math.max(200, Math.min(100000, r.widthUm)),
        heightUm: Math.max(200, Math.min(100000, r.heightUm)),
        populate: typeof r.populate === 'boolean' ? r.populate : true,
      }
    }
    case 'top.reset_from_base_def':
      return { type }
    case 'top.add_blackbox': {
      const inst = cleanStr(r.inst, 160)
      if (!inst || !isFiniteNum(r.widthUm) || !isFiniteNum(r.heightUm)) return null
      return {
        type,
        inst,
        widthUm: Math.max(40, Math.min(50000, r.widthUm)),
        heightUm: Math.max(40, Math.min(50000, r.heightUm)),
        llx: isFiniteNum(r.llx) ? r.llx : undefined,
        lly: isFiniteNum(r.lly) ? r.lly : undefined,
        master: cleanStr(r.master, 120),
        stdAreaUm2: isFiniteNum(r.stdAreaUm2) ? Math.max(0, r.stdAreaUm2) : undefined,
        macroAreaUm2: isFiniteNum(r.macroAreaUm2) ? Math.max(0, r.macroAreaUm2) : undefined,
        targetUtilPct: isFiniteNum(r.targetUtilPct) ? Math.max(10, Math.min(98, r.targetUtilPct)) : undefined,
        kind: r.kind === 'ip' || r.kind === 'macro' ? 'macro' : 'subblock',
      }
    }
    case 'top.move_block': {
      const inst = cleanStr(r.inst, 160)
      if (!inst) return null
      const llx = isFiniteNum(r.llx) ? r.llx : undefined
      const lly = isFiniteNum(r.lly) ? r.lly : undefined
      const dx = isFiniteNum(r.dx) ? r.dx : undefined
      const dy = isFiniteNum(r.dy) ? r.dy : undefined
      return llx !== undefined || lly !== undefined || dx !== undefined || dy !== undefined
        ? { type, inst, llx, lly, dx, dy }
        : null
    }
    case 'top.resize_block': {
      const inst = cleanStr(r.inst, 160)
      if (!inst) return null
      const widthUm = isFiniteNum(r.widthUm) ? Math.max(40, Math.min(50000, r.widthUm)) : undefined
      const heightUm = isFiniteNum(r.heightUm) ? Math.max(40, Math.min(50000, r.heightUm)) : undefined
      const scaleX = isFiniteNum(r.scaleX) ? Math.max(0.1, Math.min(10, r.scaleX)) : undefined
      const scaleY = isFiniteNum(r.scaleY) ? Math.max(0.1, Math.min(10, r.scaleY)) : undefined
      return widthUm !== undefined || heightUm !== undefined || scaleX !== undefined || scaleY !== undefined
        ? { type, inst, widthUm, heightUm, scaleX, scaleY }
        : null
    }
    case 'top.autofit_block': {
      const inst = cleanStr(r.inst, 160)
      if (!inst) return null
      const axis = r.axis === 'width' || r.axis === 'height' || r.axis === 'both' ? r.axis : 'both'
      return {
        type,
        inst,
        targetUtilPct: isFiniteNum(r.targetUtilPct) ? Math.max(10, Math.min(98, r.targetUtilPct)) : undefined,
        axis,
      }
    }
    case 'top.orient_block': {
      const inst = cleanStr(r.inst, 160)
      if (!inst) return null
      if (
        r.op !== 'flip_x'
        && r.op !== 'flip_y'
        && r.op !== 'rotate_90'
        && r.op !== 'rotate_cw'
        && r.op !== 'rotate_180'
        && r.op !== 'set'
      ) return null
      const orient = cleanStr(r.orient, 8)?.toUpperCase()
      if (r.op === 'set' && (!orient || !VALID_ORIENTS.has(orient))) return null
      return {
        type,
        inst,
        op: r.op,
        orient: orient && VALID_ORIENTS.has(orient) ? (orient as Orient) : undefined,
      }
    }
    case 'top.toggle_lock': {
      const inst = cleanStr(r.inst, 160)
      if (!inst) return null
      return { type, inst, locked: typeof r.locked === 'boolean' ? r.locked : undefined }
    }
    case 'top.carve_l_notch': {
      const inst = cleanStr(r.inst, 160)
      if (!inst) return null
      const resetToRect = typeof r.resetToRect === 'boolean' ? r.resetToRect : undefined
      const cornerStr = cleanStr(r.corner, 8)?.toLowerCase()
      const corner = cornerStr && VALID_CORNERS.has(cornerStr) ? (cornerStr as CornerKey) : undefined
      const fraction = isFiniteNum(r.fraction) ? Math.max(0.14, Math.min(0.48, r.fraction)) : undefined
      return { type, inst, corner: resetToRect ? undefined : (corner || 'ne'), resetToRect, fraction }
    }
    case 'top.swap_real_db': {
      const inst = cleanStr(r.inst, 160)
      if (!inst) return null
      return {
        type,
        inst,
        blockName: cleanStr(r.blockName, 120),
        fpVersionId: cleanStr(r.fpVersionId, 120),
        fpVer: cleanStr(r.fpVer, 120),
      }
    }
    case 'top.add_bus_link': {
      const srcInst = cleanStr(r.srcInst, 160)
      const dstInst = cleanStr(r.dstInst, 160)
      const busName = cleanStr(r.busName, 120)
      if (!srcInst || !dstInst || !busName) return null
      const proto = cleanStr(r.protocol, 16)?.toUpperCase()
      return {
        type,
        srcInst,
        dstInst,
        busName,
        protocol: proto && VALID_PROTOCOLS.has(proto) && proto !== 'ALL' ? (proto as TopBusProtocol) : undefined,
        bitWidth: isFiniteNum(r.bitWidth) ? Math.max(1, Math.min(4096, Math.round(r.bitWidth))) : undefined,
      }
    }
    case 'top.align_blocks': {
      const edge = cleanStr(r.edge, 16)
      if (!edge || !VALID_EDGES.has(edge)) return null
      const rawTargets = Array.isArray(r.targets) ? r.targets : ['*']
      const targets = rawTargets.map(t => cleanStr(t, 160)).filter((t): t is string => Boolean(t)).slice(0, 30)
      if (targets.length === 0) return null
      return { type, targets, edge: edge as TopAlignEdge }
    }
    case 'top.stack_blocks': {
      if (r.axis !== 'x' && r.axis !== 'y') return null
      const rawTargets = Array.isArray(r.targets) ? r.targets : ['*']
      const targets = rawTargets.map(t => cleanStr(t, 160)).filter((t): t is string => Boolean(t)).slice(0, 30)
      if (targets.length === 0) return null
      return {
        type,
        targets,
        axis: r.axis,
        gapUm: isFiniteNum(r.gapUm) ? Math.max(0, Math.min(500, r.gapUm)) : 20,
      }
    }
    case 'top.save_plan':
      return {
        type,
        title: cleanStr(r.title, 120),
        note: typeof r.note === 'string' ? r.note.slice(0, 1000) : undefined,
      }
    case 'top.delete_plan':
      return {
        type,
        planId: cleanStr(r.planId, 120),
        planTitle: cleanStr(r.planTitle, 160),
      }
    case 'top.auto_partition':
      return {
        type,
        ...(isFiniteNum(r.targetSubblockCount) ? { targetSubblockCount: Math.max(2, Math.min(16, Math.trunc(r.targetSubblockCount))) } : {}),
        ...(isFiniteNum(r.targetUtil) ? { targetUtil: Math.max(0.2, Math.min(0.95, r.targetUtil)) } : {}),
        ...(isFiniteNum(r.channelUm) ? { channelUm: Math.max(2, Math.min(200, r.channelUm)) } : {}),
        ...(isFiniteNum(r.wispBeta) ? { wispBeta: Math.max(0, Math.min(1, r.wispBeta)) } : {}),
        ...(typeof r.applyBest === 'boolean' ? { applyBest: r.applyBest } : {}),
      }
    case 'top.drawing': {
      const op = DRAWING_OPS.find(o => o === r.op)
      const role = DRAWING_COMMAND_ROLES.find(o => o === r.role)
      const look = cleanStr(r.look, 80)
      const pattern = cleanStr(r.pattern, 160)
      const um = (v: unknown) => (isFiniteNum(v) && v > 0 ? Math.min(1_000_000, v) : undefined)
      const [widthUm, heightUm] = [um(r.widthUm), um(r.heightUm)]
      if (!op) return null
      if (op === 'assign' && (!role || (!look && !pattern))) return null
      if (op === 'size' && widthUm === undefined && heightUm === undefined) return null
      if (op === 'move_die' && !isFiniteNum(r.dxUm) && !isFiniteNum(r.dyUm)) return null
      if (op === 'page' && !isFiniteNum(r.page)) return null
      return {
        type,
        op,
        ...(op === 'assign' ? { role } : {}),
        ...(op === 'assign' || op === 'size' ? { ...(look ? { look } : {}), ...(pattern ? { pattern } : {}) } : {}),
        ...(op === 'size' ? { widthUm, heightUm } : {}),
        ...(op === 'move_die' ? { dxUm: isFiniteNum(r.dxUm) ? r.dxUm : 0, dyUm: isFiniteNum(r.dyUm) ? r.dyUm : 0 } : {}),
        ...(op === 'page' && isFiniteNum(r.page) ? { page: Math.max(1, Math.trunc(r.page)) } : {}),
        ...(op === 'apply' && typeof r.keepBlocks === 'boolean' ? { keepBlocks: r.keepBlocks } : {}),
      }
    }
    case 'top.select_partition_candidate': {
      const candidateId = cleanStr(r.candidateId, 120)
      const index = isFiniteNum(r.index) ? Math.max(1, Math.trunc(r.index)) : undefined
      if (!candidateId && index === undefined) return null
      return {
        type,
        ...(candidateId ? { candidateId } : {}),
        ...(index !== undefined ? { index } : {}),
        ...(typeof r.apply === 'boolean' ? { apply: r.apply } : {}),
      }
    }
    default:
      return null
  }
}

export function validateTopQuery(raw: unknown): TopFloorplanQuery | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const type = cleanStr(r.type, 64)
  if (!type) return null
  switch (type) {
    case 'query.top_diagnose':
      return { type }
    case 'query.top_blocks':
      return {
        type,
        pattern: cleanStr(r.pattern, 160),
        onlyIssues: typeof r.onlyIssues === 'boolean' ? r.onlyIssues : undefined,
      }
    case 'query.top_buses': {
      const proto = cleanStr(r.protocol, 16)?.toUpperCase()
      return {
        type,
        protocol: proto && VALID_PROTOCOLS.has(proto) ? (proto as TopBusProtocol | 'ALL') : undefined,
        inst: cleanStr(r.inst, 160),
        onlyDetour: typeof r.onlyDetour === 'boolean' ? r.onlyDetour : undefined,
      }
    }
    case 'query.top_catalog':
      return { type, pattern: cleanStr(r.pattern, 160) }
    case 'query.top_partition_candidates':
      return { type }
    default:
      return null
  }
}

export function validateTopPlanEnvelope(
  raw: unknown,
): { ok: true; envelope: TopAiPlanEnvelope; warnings: string[] } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: i18n.t('응답이 JSON 객체가 아닙니다.') }
  }
  const r = raw as Record<string, unknown>
  const mode = cleanStr(r.mode, 32)
  if (mode !== 'execute' && mode !== 'query' && mode !== 'clarify' && mode !== 'unsupported' && mode !== 'reply') {
    return { ok: false, error: i18n.t('지원하지 않는 응답 모드: {{mode}}', { mode: String(r.mode) }) }
  }
  const reply = cleanStr(r.reply, 2000) || ''
  const warnings: string[] = Array.isArray(r.warnings)
    ? r.warnings.map(w => cleanStr(w, 300)).filter((w): w is string => Boolean(w)).slice(0, 8)
    : []

  if (mode === 'execute') {
    const rawActions = Array.isArray(r.actions) ? r.actions : []
    const actions: TopFloorplanAction[] = []
    let dropped = 0
    for (const item of rawActions.slice(0, 16)) {
      const act = validateTopAction(item)
      if (act) actions.push(act)
      else dropped += 1
    }
    if (actions.length === 0) {
      return { ok: false, error: i18n.t('유효한 TOP 액션이 없습니다.') }
    }
    if (dropped > 0) warnings.push(i18n.t('유효하지 않은 액션 {{count}}건을 제외했습니다.', { count: dropped }))
    return {
      ok: true,
      envelope: { mode, reply: reply || i18n.t('TOP 액션 {{count}}건을 실행합니다.', { count: actions.length }), actions, warnings },
      warnings,
    }
  }

  if (mode === 'query') {
    const rawQueries = Array.isArray(r.queries) ? r.queries : []
    const queries: TopFloorplanQuery[] = []
    for (const item of rawQueries.slice(0, 4)) {
      const q = validateTopQuery(item)
      if (q) queries.push(q)
    }
    if (queries.length === 0) {
      return { ok: false, error: i18n.t('유효한 TOP 조회 요청이 없습니다.') }
    }
    return {
      ok: true,
      envelope: { mode, reply: reply || i18n.t('TOP 데이터 조회 {{count}}건을 수행합니다.', { count: queries.length }), queries, warnings },
      warnings,
    }
  }

  if (mode === 'clarify') {
    const c = (r.clarification && typeof r.clarification === 'object' ? r.clarification : {}) as Record<string, unknown>
    const question = cleanStr(c.question, 400) || reply || i18n.t('세부 대상을 선택해 주세요.')
    const reason = c.reason === 'ambiguous_target' || c.reason === 'missing_parameter' || c.reason === 'confirm_scope'
      ? c.reason
      : 'ambiguous_target'
    const options: TopClarificationOption[] = []
    if (Array.isArray(c.options)) {
      for (const item of c.options.slice(0, 6)) {
        if (!item || typeof item !== 'object') continue
        const o = item as Record<string, unknown>
        const label = cleanStr(o.label, 120)
        const value = cleanStr(o.value, 400) || label
        if (!label || !value) continue
        const act = o.action ? validateTopAction(o.action) ?? undefined : undefined
        options.push({ label, value, action: act })
      }
    }
    return {
      ok: true,
      envelope: {
        mode,
        reply: reply || question,
        clarification: { question, reason, options, allow_free_text: c.allow_free_text !== false },
        warnings,
      },
      warnings,
    }
  }

  if (mode === 'unsupported') {
    const u = (r.unsupported && typeof r.unsupported === 'object' ? r.unsupported : {}) as Record<string, unknown>
    const rc = cleanStr(u.reason_code, 48)
    const reason_code = (rc && VALID_UNSUP_REASONS.has(rc)
      ? rc
      : 'capability_not_supported') as FloorplanUnsupportedReasonCode
    const missing_requirement = cleanStr(u.missing_requirement, 400) || reply || i18n.t('현재 TOP 워크스페이스에서 지원하지 않는 작업입니다.')
    const alternatives: FloorplanUnsupportedAlternative[] = []
    if (Array.isArray(u.alternatives)) {
      for (const item of u.alternatives.slice(0, 4)) {
        if (!item || typeof item !== 'object') continue
        const a = item as Record<string, unknown>
        const label = cleanStr(a.label, 120)
        const prompt = cleanStr(a.prompt, 400)
        if (label && prompt) alternatives.push({ label, prompt })
      }
    }
    return {
      ok: true,
      envelope: {
        mode,
        reply: reply || missing_requirement,
        unsupported: { reason_code, missing_requirement, alternatives },
        warnings,
      },
      warnings,
    }
  }

  return {
    ok: true,
    envelope: { mode: 'reply', reply: reply || i18n.t('안내할 내용이 없습니다.'), warnings },
    warnings,
  }
}
