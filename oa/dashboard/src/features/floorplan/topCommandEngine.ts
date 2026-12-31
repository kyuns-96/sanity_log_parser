import { unsavedSwitchNotice } from '@/lib/unsavedWork'
import { applyMacroOrientOp, orientBoxInPlace, type MacroOrientOp, type Orient } from './floorplanApi'
import {
  computeSubblockUtil,
  computeTopPlanSummary,
  computeAutoFitSize,
  evaluateTopPlanCollisions,
  inferProtocolFromName,
  matchTopCatalogBlock,
  resizeBusLinksForSubblock,
  subblockWorldBbox,
  TOP_BUS_PROTOCOLS,
  TOP_SUBBLOCK_PALETTE,
  type ResolvedTopBusGeometry,
  type SubblockMacroLayoutResult,
  type TopBusLink,
  type TopBusProtocol,
  type TopCatalogData,
  type TopFloorplanPlan,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from './topFloorplan'
import {
  carveCornerNotchWithMacroClamp,
  clampNumericSubblockResize,
  countCornerVertices,
  getSubblockLocalPolygon,
  resetSubblockToRectangle,
  worldCornerToLocalCorner,
  type CornerKey,
} from './topFloorplanPolygon'
import {
  classifyTopActionRisk,
  describeTopActionShort,
  TOP_COMMAND_SCHEMA_VERSION,
  validateTopPlanEnvelope,
  type TopAiPlanEnvelope,
  type TopFloorplanAction,
  type TopFloorplanQuery,
} from './topCommandSchema'
import type { TopInspectorTab } from './TopFloorplanInspector'
import {
  selectTopSubblocksByFilter,
  type TopCanvasLayers,
  type TopCanvasTool,
} from './topCanvasHelpers'
import { compileWildcardMatcher } from './command/engineTypesAndMatchers'
import type { TopVisioApplyMode, TopVisioExportOptions } from './topVisio'
import type { DrawingCommand } from './topDrawing'
import i18n from '@/lib/i18n'

export interface TopCommandHost {
  getPlan: () => TopFloorplanPlan | null
  getCatalog: () => TopCatalogData | null
  getBundlesByFpId: () => Record<string, TopSubblockBundle>
  getMacroLayoutsByInst: () => Record<string, SubblockMacroLayoutResult>
  getResolvedBuses: () => ResolvedTopBusGeometry[]
  getUiState: () => {
    selectedInst: string
    selectedInsts?: string[]
    selectedBusId: string
    protocolFilter: TopBusProtocol | 'ALL'
    focusConnectedOnly: boolean
    inspectorTab: TopInspectorTab
    activeTool?: TopCanvasTool
    layers?: TopCanvasLayers
    snapEnabled?: boolean
    snapGridUm?: number
    rulerCount?: number
    isFullscreen?: boolean
    isDirty: boolean
    canUndo: boolean
    canRedo: boolean
    canWrite: boolean
    hasBaseDef: boolean
    projectName: string
    areaProjectId: string
  }
  setSelectedInst: (inst: string) => void
  setSelectedInsts?: (insts: string[]) => void
  setFocusPoint: (x: number, y: number) => void
  setProtocolFilter: (protocol: TopBusProtocol | 'ALL') => void
  setFocusConnectedOnly: (enabled: boolean) => void
  setInspectorTab: (tab: TopInspectorTab) => void
  setTopView?: (opts: {
    tool?: TopCanvasTool
    layers?: Partial<TopCanvasLayers>
    snapEnabled?: boolean
    snapGridUm?: number
    fit?: boolean
    fullscreen?: boolean
  }) => void
  addRuler?: (x1: number, y1: number, x2: number, y2: number) => void
  clearRulers?: () => void
  commitPlanChange: (next: TopFloorplanPlan) => void
  undo: () => void
  redo: () => void
  swapSubblockToRealDb: (instName: string, blockId: string, blockName: string, fpVersionId: string) => Promise<void>
  switchSubblockToBlackbox: (instName: string) => void
  savePlan: (override?: { title?: string; note?: string }) => Promise<boolean>
  deletePlan: (planId: string) => Promise<void>
  /** Returns false when the user is being asked about unsaved changes first. */
  selectSavedPlan: (planId: string) => boolean
  createBlankPlan: (dieW: number, dieH: number, populate: boolean) => void
  resetFromBaseDef: () => void
  exportVisio?: (opts?: Partial<TopVisioExportOptions> & { openDialog?: boolean }) => Promise<void> | void
  openVisioImport?: (mode?: TopVisioApplyMode) => void
  copyShareLink?: (override?: { title?: string }) => Promise<{ ok: boolean; url?: string; copied?: boolean; hasUnsaved?: boolean; error?: string }>
  /** Visio page being sorted, if there is one. */
  getDrawingDigest?: () => Record<string, unknown> | null
  runDrawing?: (cmd: DrawingCommand) => Promise<{ ok: boolean; detail: string }>
  runAutoPartition?: (opts?: {
    targetSubblockCount?: number
    targetUtil?: number
    channelUm?: number
    wispBeta?: number
    applyBest?: boolean
  }) => Promise<{ ok: boolean; detail: string }>
  selectPartitionCandidate?: (opts: { candidateId?: string; index?: number; apply?: boolean }) => { ok: boolean; detail: string }
  getPartitionResult?: () => import('./autoPlacementApi').AutoPlacementJobResult | null
  notify: (msg: string) => void
  error: (msg: string) => void
}

export interface TopActionTraceItem {
  type: TopFloorplanAction['type']
  label: string
  detail?: string
}

export interface TopQueryResultEntry {
  type: TopFloorplanQuery['type']
  summary: string
  data: Record<string, unknown>
}

export interface TopActionExecutionResult {
  applied: TopActionTraceItem[]
  skipped: TopActionTraceItem[]
  pendingConfirmations: TopFloorplanAction[]
  mutatedPlan: boolean
}

// ---------------------------------------------------------------------------
// Helpers: Fuzzy Matching & Orient Transforms
// ---------------------------------------------------------------------------

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function resolveSubblock(plan: TopFloorplanPlan, query: string): { exact?: TopSubblockEntry; matches: TopSubblockEntry[] } {
  const q = query.trim().toLowerCase()
  if (!q) return { matches: [] }
  const exactInst = plan.subblocks.find(sb => sb.inst_name.toLowerCase() === q)
  if (exactInst) return { exact: exactInst, matches: [exactInst] }
  const exactStripped = plan.subblocks.find(
    sb => sb.inst_name.toLowerCase().replace(/^u_/, '') === q.replace(/^u_/, '')
      || (sb.bound_block_name && sb.bound_block_name.toLowerCase() === q)
      || sb.master.toLowerCase() === q,
  )
  if (exactStripped) return { exact: exactStripped, matches: [exactStripped] }
  const match = compileWildcardMatcher(query)
  const matches = plan.subblocks.filter(
    sb => match(sb.inst_name)
      || match(sb.master)
      || (sb.bound_block_name ? match(sb.bound_block_name) : false),
  )
  return { exact: matches.length === 1 ? matches[0] : undefined, matches }
}

function applyOrientOp(cur: Orient, op: MacroOrientOp, explicit?: Orient): Orient {
  return applyMacroOrientOp(cur, op, explicit)
}

// ---------------------------------------------------------------------------
// 1. Compact Context Digest (~2~4 KB)
// ---------------------------------------------------------------------------

export function buildTopContextDigest(host: TopCommandHost): Record<string, unknown> {
  const plan = host.getPlan()
  const catalog = host.getCatalog()
  const bundlesByFpId = host.getBundlesByFpId()
  const macroLayouts = host.getMacroLayoutsByInst()
  const resolvedBuses = host.getResolvedBuses()
  const ui = host.getUiState()

  if (!plan) {
    return {
      schema_version: TOP_COMMAND_SCHEMA_VERSION,
      scope: {
        project_name: ui.projectName,
        can_write: ui.canWrite,
        has_base_def: ui.hasBaseDef,
      },
      plan: null,
    }
  }

  const collisions = evaluateTopPlanCollisions(plan)
  const summary = computeTopPlanSummary(plan, resolvedBuses)

  const subblocks = plan.subblocks.slice(0, 40).map(sb => {
    const util = computeSubblockUtil(sb)
    const mLayout = macroLayouts[sb.inst_name]
    const corners = countCornerVertices(getSubblockLocalPolygon(sb))
    return {
      inst_name: sb.inst_name,
      master: sb.master,
      // subblock = BLK(What-if·실제 DB 교체 대상), ip/macro = LEF 크기 고정(위치만 편집, Black-box 아님)
      kind: sb.kind,
      mode: sb.mode,
      llx: round1(sb.llx),
      lly: round1(sb.lly),
      width: round1(sb.width),
      height: round1(sb.height),
      orient: sb.orient,
      locked: sb.locked,
      is_polygon: corners > 4,
      std_util_pct: util.stdUtilPct != null ? round1(util.stdUtilPct) : null,
      severity: util.severity,
      macro_count: mLayout?.totalCount ?? 0,
      macro_overflow: mLayout?.overflowCount ?? 0,
      bound_block_name: sb.bound_block_name || null,
      bound_fp_ver: sb.bound_fp_ver || null,
    }
  })

  const macroOverflowBlocks = subblocks.filter(s => s.macro_overflow > 0).map(s => s.inst_name)

  const protoCounts: Record<string, number> = {}
  for (const b of resolvedBuses) {
    protoCounts[b.link.protocol] = (protoCounts[b.link.protocol] || 0) + 1
  }
  const topBuses = [...resolvedBuses]
    .sort((a, b) => (a.facing === 'detour' ? -1 : 0) - (b.facing === 'detour' ? -1 : 0) || b.manhattanUm - a.manhattanUm)
    .slice(0, 14)
    .map(b => ({
      bus_name: b.link.bus_name,
      protocol: b.link.protocol,
      src_inst: b.link.src_inst,
      dst_inst: b.link.dst_inst,
      bit_width: b.link.bit_width,
      manhattan_um: Math.round(b.manhattanUm),
      facing: b.facing,
      source: b.link.source,
    }))

  const catalogBlocks = (catalog?.blocks || []).slice(0, 20).map(blk => ({
    block_name: blk.block_name,
    is_top: blk.is_top,
    fp_versions: blk.fp_versions.slice(0, 4).map(v => ({
      id: v.id,
      fp_ver: v.fp_ver,
      step: v.step || null,
    })),
  }))

  const savedPlans = (catalog?.top_plans || []).slice(0, 12).map(tp => ({
    id: tp.id || '',
    title: tp.title,
  }))

  return {
    schema_version: TOP_COMMAND_SCHEMA_VERSION,
    scope: {
      project_name: ui.projectName,
      can_write: ui.canWrite,
      has_base_def: ui.hasBaseDef,
      is_dirty: ui.isDirty,
      can_undo: ui.canUndo,
      can_redo: ui.canRedo,
      loaded_bundles: Object.keys(bundlesByFpId).length,
      visio_supported: true,
    },
    plan: {
      id: plan.id || null,
      title: plan.title,
      die_width_um: round1(plan.die_width_um),
      die_height_um: round1(plan.die_height_um),
      target_util_pct: plan.target_util_pct,
      subblock_count: plan.subblocks.length,
      bus_count: plan.bus_links.length,
      // corporate = VWP 사내 TopBusResolver 결과(자동 추정 없음), manual/csv = 사용자 입력
      bus_source_counts: plan.bus_links.reduce<Record<string, number>>((acc, l) => {
        acc[l.source] = (acc[l.source] || 0) + 1
        return acc
      }, {}),
    },
    summary: {
      packing_ratio_pct: round1(summary.packingRatioPct),
      free_channel_pct: round1(summary.freeChannelPct),
      weighted_std_util_pct: summary.weightedStdUtilPct != null ? round1(summary.weightedStdUtilPct) : null,
      total_bus_manhattan_um: Math.round(summary.totalBusManhattanUm),
      detour_bus_count: summary.detourBusCount,
      over_util_count: summary.overUtilBlockCount,
      overlap_count: collisions.overlaps.length,
      oob_count: collisions.outOfBounds.length,
      macro_overflow_blocks: macroOverflowBlocks,
    },
    ui: {
      selected_inst: ui.selectedInst || null,
      selected_insts: ui.selectedInsts || (ui.selectedInst ? [ui.selectedInst] : []),
      protocol_filter: ui.protocolFilter,
      focus_connected_only: ui.focusConnectedOnly,
      inspector_tab: ui.inspectorTab,
      active_tool: ui.activeTool || 'inspect',
      layers: ui.layers || null,
      snap_enabled: ui.snapEnabled ?? true,
      snap_grid_um: ui.snapGridUm ?? 10,
      ruler_count: ui.rulerCount ?? 0,
      is_fullscreen: ui.isFullscreen ?? false,
    },
    pad_count: plan.pads?.length ?? 0,
    drawing: host.getDrawingDigest?.() ?? null,
    subblocks,
    bus_protocol_counts: protoCounts,
    top_buses: topBuses,
    catalog_blocks: catalogBlocks,
    saved_plans: savedPlans,
  }
}

// ---------------------------------------------------------------------------
// 2. Local Queries (4 queries)
// ---------------------------------------------------------------------------

export function runTopQuery(host: TopCommandHost, query: TopFloorplanQuery): TopQueryResultEntry {
  const plan = host.getPlan()
  const catalog = host.getCatalog()
  const macroLayouts = host.getMacroLayoutsByInst()
  const resolvedBuses = host.getResolvedBuses()

  if (!plan) {
    return { type: query.type, summary: i18n.t('활성 TOP 계획이 없습니다.'), data: {} }
  }

  switch (query.type) {
    case 'query.top_diagnose': {
      const collisions = evaluateTopPlanCollisions(plan)
      const summary = computeTopPlanSummary(plan, resolvedBuses)

      const overUtilBlocks = plan.subblocks
        .map(sb => ({ inst: sb.inst_name, util: computeSubblockUtil(sb) }))
        .filter(item => item.util.severity === 'warn' || item.util.severity === 'critical' || item.util.severity === 'overflow')
        .map(item => ({
          inst: item.inst,
          std_util_pct: item.util.stdUtilPct != null ? round1(item.util.stdUtilPct) : null,
          severity: item.util.severity,
        }))

      const macroOverflowBlocks = plan.subblocks
        .map(sb => ({ inst: sb.inst_name, layout: macroLayouts[sb.inst_name] }))
        .filter(item => (item.layout?.overflowCount ?? 0) > 0)
        .map(item => ({
          inst: item.inst,
          overflow_count: item.layout!.overflowCount,
          total_macros: item.layout!.totalCount,
        }))

      const detourBuses = resolvedBuses
        .filter(b => b.facing === 'detour')
        .sort((a, b) => b.manhattanUm - a.manhattanUm)
        .slice(0, 12)
        .map(b => ({
          bus_name: b.link.bus_name,
          protocol: b.link.protocol,
          src_inst: b.link.src_inst,
          dst_inst: b.link.dst_inst,
          bit_width: b.link.bit_width,
          manhattan_um: Math.round(b.manhattanUm),
        }))

      const issueCount =
        collisions.overlaps.length
        + collisions.outOfBounds.length
        + overUtilBlocks.length
        + macroOverflowBlocks.length
        + detourBuses.length

      const parts: string[] = [
        `Die ${Math.round(plan.die_width_um)}×${Math.round(plan.die_height_um)}µm`,
        i18n.t('배치율 {{packingRatioPct}}%', { packingRatioPct: summary.packingRatioPct.toFixed(1) }),
        i18n.t('겹침 {{overlapCount}}쌍', { overlapCount: collisions.overlaps.length }),
        i18n.t('경계이탈 {{count}}개', { count: collisions.outOfBounds.length }),
        i18n.t('고밀도 {{count}}개', { count: overUtilBlocks.length }),
        i18n.t('매크로초과 {{count}}개', { count: macroOverflowBlocks.length }),
        i18n.t('버스우회 {{count}}건', { count: detourBuses.length }),
      ]
      return {
        type: query.type,
        summary: issueCount === 0
          ? i18n.t('진단 통과(이상 없음): {{parts}}', { parts: parts.join(' · ') })
          : i18n.t('진단 완료(점검 {{count}}건): {{parts}}', { count: issueCount, parts: parts.join(' · ') }),
        data: {
          die_um: [round1(plan.die_width_um), round1(plan.die_height_um)],
          packing_ratio_pct: round1(summary.packingRatioPct),
          free_channel_pct: round1(summary.freeChannelPct),
          weighted_std_util_pct: summary.weightedStdUtilPct != null ? round1(summary.weightedStdUtilPct) : null,
          total_bus_manhattan_um: Math.round(summary.totalBusManhattanUm),
          overlaps: collisions.overlaps,
          out_of_bounds: collisions.outOfBounds,
          over_util_blocks: overUtilBlocks,
          macro_overflow_blocks: macroOverflowBlocks,
          detour_buses: detourBuses,
        },
      }
    }

    case 'query.top_blocks': {
      const collisions = evaluateTopPlanCollisions(plan)
      const patMatch = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const items = plan.subblocks
        .filter(sb => !patMatch || patMatch(sb.inst_name) || patMatch(sb.master))
        .map(sb => {
          const util = computeSubblockUtil(sb)
          const mLayout = macroLayouts[sb.inst_name]
          const hasOverlap = collisions.overlapSet.has(sb.inst_name)
          const isOob = collisions.oobSet.has(sb.inst_name)
          const hasIssue =
            hasOverlap
            || isOob
            || util.severity === 'warn'
            || util.severity === 'critical'
            || util.severity === 'overflow'
            || (mLayout?.overflowCount ?? 0) > 0
          return {
            inst_name: sb.inst_name,
            master: sb.master,
            mode: sb.mode,
            llx: round1(sb.llx),
            lly: round1(sb.lly),
            width: round1(sb.width),
            height: round1(sb.height),
            orient: sb.orient,
            locked: sb.locked,
            std_util_pct: util.stdUtilPct != null ? round1(util.stdUtilPct) : null,
            severity: util.severity,
            overlap: hasOverlap,
            oob: isOob,
            macro_overflow: mLayout?.overflowCount ?? 0,
            has_issue: hasIssue,
          }
        })
        .filter(item => !query.onlyIssues || item.has_issue)
      return {
        type: query.type,
        summary: i18n.t('Sub-block {{count}}개 조회{{onlyIssues}}', { count: items.length, onlyIssues: query.onlyIssues ? ` ${i18n.t('(이상 항목만)')}` : '' }),
        data: { count: items.length, blocks: items.slice(0, 30) },
      }
    }

    case 'query.top_buses': {
      const instMatch = query.inst ? compileWildcardMatcher(query.inst) : null
      const items = resolvedBuses
        .filter(b => {
          if (query.protocol && query.protocol !== 'ALL' && b.link.protocol !== query.protocol) return false
          if (instMatch && !instMatch(b.link.src_inst) && !instMatch(b.link.dst_inst)) return false
          if (query.onlyDetour && b.facing !== 'detour') return false
          return true
        })
        .sort((a, b) => b.manhattanUm - a.manhattanUm)
        .slice(0, 30)
        .map(b => ({
          id: b.link.id,
          bus_name: b.link.bus_name,
          protocol: b.link.protocol,
          src_inst: b.link.src_inst,
          dst_inst: b.link.dst_inst,
          bit_width: b.link.bit_width,
          manhattan_um: Math.round(b.manhattanUm),
          facing: b.facing,
          // Canvas line colour (one per bus) so the AI can map "the red bus" to a link.
          color: b.color,
        }))
      return {
        type: query.type,
        summary: i18n.t('버스 연결 {{count}}건 조회{{onlyDetour}}', { count: items.length, onlyDetour: query.onlyDetour ? ` ${i18n.t('(우회만)')}` : '' }),
        data: { count: items.length, buses: items },
      }
    }

    case 'query.top_catalog': {
      const patMatch = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const blocks = (catalog?.blocks || [])
        .filter(b => !patMatch || patMatch(b.block_name))
        .slice(0, 24)
        .map(b => ({
          block_id: b.block_id,
          block_name: b.block_name,
          is_top: b.is_top,
          fp_versions: b.fp_versions.slice(0, 6).map(v => ({
            id: v.id,
            fp_ver: v.fp_ver,
            step: v.step || null,
          })),
          area_uploads: b.area_uploads.slice(0, 3).map(a => ({
            id: a.id,
            version_id: a.version_id,
            logic_area: a.logic_area ?? null,
            sram_area: a.sram_area ?? null,
          })),
        }))
      return {
        type: query.type,
        summary: i18n.t('카탈로그 블록 {{blockCount}}개 · 저장 계획 {{topPlanCount}}개', { blockCount: blocks.length, topPlanCount: catalog?.top_plans.length ?? 0 }),
        data: {
          blocks,
          saved_plans: (catalog?.top_plans || []).map(tp => ({ id: tp.id || '', title: tp.title })),
        },
      }
    }

    case 'query.top_partition_candidates': {
      const res = host.getPartitionResult?.()
      const cands = res?.candidates ?? []
      return {
        type: query.type,
        summary: cands.length
          ? i18n.t('TOP 자동 파티셔닝 후보 {{count}}개 생성됨', { count: cands.length })
          : i18n.t('아직 실행된 TOP 자동 파티셔닝 후보안이 없습니다.'),
        data: {
          count: cands.length,
          candidates: cands.map(c => ({
            candidate_id: c.candidate_id,
            label: c.label,
            subblock_count: c.sub_block_polygons.length,
            l_shape_count: c.sub_block_polygons.filter(s => s.is_rectilinear_l).length,
            recycled_area_pct: c.proxy_metrics.recycled_area_pct,
            manhattan_bus_wl_um: c.proxy_metrics.manhattan_bus_wl_um,
            composite_score: c.human_likeness_scores.composite_score,
          })),
        },
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Deterministic Capability Guard
// ---------------------------------------------------------------------------

export function guardTopCapabilities(host: TopCommandHost, envelope: TopAiPlanEnvelope): TopAiPlanEnvelope {
  if (envelope.mode !== 'execute' || !envelope.actions?.length) return envelope
  const ui = host.getUiState()
  for (const act of envelope.actions) {
    if (!ui.canWrite && (act.type === 'top.save_plan' || act.type === 'top.delete_plan')) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 계정은 읽기 전용 권한이므로 TOP 계획을 DB에 저장하거나 삭제할 수 없습니다.'),
        unsupported: {
          reason_code: 'permission_denied',
          missing_requirement: i18n.t('현재 프로젝트의 쓰기 권한(can_write)이 없습니다.'),
          alternatives: [{ label: i18n.t('현재 TOP 계획 진단'), prompt: '현재 TOP 계획 전체 진단해줘' }],
        },
      }
    }
    if (!ui.hasBaseDef && act.type === 'top.reset_from_base_def') {
      return {
        mode: 'unsupported',
        reply: i18n.t('기준 TOP DEF 버전이 로드되지 않아 DEF 기준 초기화를 실행할 수 없습니다.'),
        unsupported: {
          reason_code: 'data_not_loaded',
          missing_requirement: i18n.t('현재 워크스페이스에 기준 TOP DEF가 없습니다.'),
          alternatives: [{ label: i18n.t('백지 TOP 생성'), prompt: '3000x2400 백지 TOP 계획 새로 만들어줘' }],
        },
      }
    }
  }
  return envelope
}

// ---------------------------------------------------------------------------
// 4. Action Execution Engine (atomic workingPlan chaining + Undoable commit)
// ---------------------------------------------------------------------------

export async function executeTopActions(
  host: TopCommandHost,
  actions: TopFloorplanAction[],
): Promise<TopActionExecutionResult> {
  const applied: TopActionTraceItem[] = []
  const skipped: TopActionTraceItem[] = []
  const pendingConfirmations: TopFloorplanAction[] = []

  const initialPlan = host.getPlan()
  let workingPlan: TopFloorplanPlan | null = initialPlan
    ? { ...initialPlan, subblocks: [...initialPlan.subblocks], bus_links: [...initialPlan.bus_links] }
    : null
  let workingDirty = false
  let mutatedPlan = false

  const flushWorkingPlan = () => {
    if (workingPlan && workingDirty) {
      host.commitPlanChange(workingPlan)
      workingDirty = false
      mutatedPlan = true
    }
  }

  for (const action of actions) {
    const risk = classifyTopActionRisk(action)
    if (risk === 2) {
      pendingConfirmations.push(action)
      continue
    }

    const label = describeTopActionShort(action)
    const bundlesByFpId = host.getBundlesByFpId()
    const macroLayouts = host.getMacroLayoutsByInst()
    const catalog = host.getCatalog()

    try {
      switch (action.type) {
        case 'top.select_block': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({
              type: action.type,
              label,
              detail: res.matches.length === 0 ? i18n.t('\'{{inst}}\' 블록을 찾지 못했습니다.', { inst: action.inst }) : i18n.t('후보가 여러 개입니다: {{matches}}', { matches: res.matches.map(m => m.inst_name).join(', ') }),
            })
            break
          }
          host.setSelectedInst(res.exact.inst_name)
          host.setInspectorTab('subblocks')
          const [x0, y0, x1, y1] = subblockWorldBbox(res.exact)
          host.setFocusPoint((x0 + x1) / 2, (y0 + y1) / 2)
          applied.push({ type: action.type, label, detail: res.exact.inst_name })
          break
        }

        case 'top.select_blocks': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          let resolved: string[] = []
          if (action.filter) {
            resolved = selectTopSubblocksByFilter(workingPlan.subblocks, action.filter)
          } else if (action.targets?.length) {
            const seen = new Set<string>()
            for (const q of action.targets) {
              const r = resolveSubblock(workingPlan, q)
              for (const m of r.exact ? [r.exact] : r.matches) {
                if (!seen.has(m.inst_name)) {
                  seen.add(m.inst_name)
                  resolved.push(m.inst_name)
                }
              }
            }
          }
          if (host.setSelectedInsts) host.setSelectedInsts(resolved)
          else host.setSelectedInst(resolved[0] || '')
          applied.push({ type: action.type, label, detail: i18n.t('{{count}}개 선택', { count: resolved.length }) })
          break
        }

        case 'top.focus_point':
          host.setFocusPoint(action.x, action.y)
          applied.push({ type: action.type, label })
          break

        case 'top.set_view':
          host.setTopView?.({
            tool: action.tool,
            layers: action.layers,
            snapEnabled: action.snapEnabled,
            snapGridUm: action.snapGridUm,
            fit: action.fit,
            fullscreen: action.fullscreen,
          })
          applied.push({ type: action.type, label })
          break

        case 'top.measure':
          if (action.op === 'clear') {
            host.clearRulers?.()
            applied.push({ type: action.type, label, detail: i18n.t('모든 자 지움') })
          } else if (
            action.x1 !== undefined && action.y1 !== undefined
            && action.x2 !== undefined && action.y2 !== undefined
          ) {
            host.addRuler?.(action.x1, action.y1, action.x2, action.y2)
            host.setTopView?.({ tool: 'ruler' })
            applied.push({ type: action.type, label })
          } else {
            skipped.push({ type: action.type, label, detail: i18n.t('좌표가 부족합니다.') })
          }
          break

        case 'top.set_protocol_filter':
          host.setProtocolFilter(action.protocol)
          applied.push({ type: action.type, label })
          break

        case 'top.set_focus_connected':
          host.setFocusConnectedOnly(action.enabled)
          applied.push({ type: action.type, label })
          break

        case 'top.set_inspector_tab':
          host.setInspectorTab(action.tab)
          applied.push({ type: action.type, label })
          break

        case 'top.select_saved_plan': {
          const plans = catalog?.top_plans || []
          const titleMatch = action.planTitle ? compileWildcardMatcher(action.planTitle) : null
          const found = plans.find(
            tp => (action.planId && tp.id === action.planId)
              || (titleMatch ? titleMatch(tp.title) : false),
          )
          if (!found?.id) {
            skipped.push({ type: action.type, label, detail: i18n.t('일치하는 저장 계획을 찾지 못했습니다.') })
            break
          }
          flushWorkingPlan()
          if (!host.selectSavedPlan(found.id)) {
            skipped.push({ type: action.type, label, detail: unsavedSwitchNotice() })
            break
          }
          workingPlan = { ...found, subblocks: [...found.subblocks], bus_links: [...found.bus_links] }
          applied.push({ type: action.type, label, detail: found.title })
          break
        }

        case 'top.export_visio': {
          if (!host.exportVisio) {
            skipped.push({ type: action.type, label, detail: i18n.t('Visio 내보내기 핸들러 미연결') })
            break
          }
          flushWorkingPlan()
          await host.exportVisio({
            openDialog: action.openDialog,
            ...(action.pageSize ? { pageSize: action.pageSize } : {}),
            ...(action.orientation ? { orientation: action.orientation } : {}),
            ...(action.scaleMode ? { scaleMode: action.scaleMode } : {}),
            ...(action.includeBuses !== undefined ? { includeBuses: action.includeBuses } : {}),
            ...(action.includeInternalMacros !== undefined ? { includeInternalMacros: action.includeInternalMacros } : {}),
            ...(action.includeHalo !== undefined ? { includeHalo: action.includeHalo } : {}),
            ...(action.includeTopPins !== undefined ? { includeTopPins: action.includeTopPins } : {}),
            ...(action.includeKpiBox !== undefined ? { includeKpiBox: action.includeKpiBox } : {}),
            ...(action.leafNamesOnly !== undefined ? { leafNamesOnly: action.leafNamesOnly } : {}),
          })
          applied.push({ type: action.type, label })
          break
        }

        case 'top.open_visio_import': {
          if (!host.openVisioImport) {
            skipped.push({ type: action.type, label, detail: i18n.t('Visio 가져오기 핸들러 미연결') })
            break
          }
          host.openVisioImport(action.applyMode)
          applied.push({ type: action.type, label })
          break
        }

        case 'top.copy_share_link': {
          if (!host.copyShareLink) {
            skipped.push({ type: action.type, label, detail: i18n.t('공유 링크 핸들러가 연결되지 않았습니다.') })
            break
          }
          const res = await host.copyShareLink(action.title ? { title: action.title } : undefined)
          if (!res.ok) {
            skipped.push({ type: action.type, label, detail: res.error || i18n.t('공유 링크를 생성하지 못했습니다.') })
            break
          }
          applied.push({
            type: action.type,
            label,
            detail: res.copied
              ? i18n.t('공유 링크 복사 완료: {{url}}', { url: res.url || '' })
              : i18n.t('공유 링크 생성 완료: {{url}}', { url: res.url || '' }),
          })
          break
        }

        case 'top.drawing': {
          if (!host.runDrawing) {
            skipped.push({ type: action.type, label, detail: i18n.t('도면 정리 화면 미연결') })
            break
          }
          flushWorkingPlan()
          const r = await host.runDrawing(action)
          const latest = host.getPlan()
          if (r.ok && action.op === 'apply' && latest) {
            workingPlan = { ...latest, subblocks: [...latest.subblocks], bus_links: [...latest.bus_links] }
          }
          ;(r.ok ? applied : skipped).push({ type: action.type, label, detail: r.detail })
          break
        }

        case 'top.auto_partition': {
          if (!host.runAutoPartition) {
            skipped.push({ type: action.type, label, detail: i18n.t('TOP 자동 파티셔닝 핸들러 미연결') })
            break
          }
          flushWorkingPlan()
          const r = await host.runAutoPartition({
            targetSubblockCount: action.targetSubblockCount,
            targetUtil: action.targetUtil,
            channelUm: action.channelUm,
            wispBeta: action.wispBeta,
            applyBest: action.applyBest,
          })
          if (r.ok) {
            const latest = host.getPlan()
            if (latest) workingPlan = { ...latest, subblocks: [...latest.subblocks], bus_links: [...latest.bus_links] }
            applied.push({ type: action.type, label, detail: r.detail })
          } else {
            skipped.push({ type: action.type, label, detail: r.detail })
          }
          break
        }

        case 'top.select_partition_candidate': {
          if (!host.selectPartitionCandidate) {
            skipped.push({ type: action.type, label, detail: i18n.t('TOP 파티셔닝 후보 선택기 미연결') })
            break
          }
          const r = host.selectPartitionCandidate({
            candidateId: action.candidateId,
            index: action.index,
            apply: action.apply,
          })
          if (r.ok) {
            const latest = host.getPlan()
            if (latest) workingPlan = { ...latest, subblocks: [...latest.subblocks], bus_links: [...latest.bus_links] }
            applied.push({ type: action.type, label, detail: r.detail })
          } else {
            skipped.push({ type: action.type, label, detail: r.detail })
          }
          break
        }

        case 'top.set_die': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          workingPlan = {
            ...workingPlan,
            die_width_um: action.widthUm ?? workingPlan.die_width_um,
            die_height_um: action.heightUm ?? workingPlan.die_height_um,
            target_util_pct: action.targetUtilPct ?? workingPlan.target_util_pct,
            title: action.title ?? workingPlan.title,
          }
          workingDirty = true
          applied.push({
            type: action.type,
            label,
            detail: i18n.t('{{dieWidthUm}}×{{dieHeightUm}}µm (목표 Util {{targetUtilPct}}%)', { dieWidthUm: Math.round(workingPlan.die_width_um), dieHeightUm: Math.round(workingPlan.die_height_um), targetUtilPct: workingPlan.target_util_pct }),
          })
          break
        }

        case 'top.create_blank_plan': {
          flushWorkingPlan()
          host.createBlankPlan(action.widthUm, action.heightUm, action.populate ?? true)
          workingPlan = null
          mutatedPlan = true
          applied.push({ type: action.type, label })
          break
        }

        case 'top.reset_from_base_def': {
          if (!host.getUiState().hasBaseDef) {
            skipped.push({ type: action.type, label, detail: i18n.t('기준 TOP DEF가 없습니다.') })
            break
          }
          flushWorkingPlan()
          host.resetFromBaseDef()
          workingPlan = null
          mutatedPlan = true
          applied.push({ type: action.type, label })
          break
        }

        case 'top.add_blackbox': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          let inst = action.inst
          const existingNames = new Set(workingPlan.subblocks.map(s => s.inst_name.toLowerCase()))
          let suffix = 2
          while (existingNames.has(inst.toLowerCase())) {
            inst = `${action.inst}_${suffix++}`
          }
          const color = TOP_SUBBLOCK_PALETTE[workingPlan.subblocks.length % TOP_SUBBLOCK_PALETTE.length]
          const llx = action.llx ?? Math.max(20, Math.round((workingPlan.die_width_um - action.widthUm) / 2))
          const lly = action.lly ?? Math.max(20, Math.round((workingPlan.die_height_um - action.heightUm) / 2))
          const entry: TopSubblockEntry = {
            id: `sb-ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            inst_name: inst,
            master: action.master || inst.replace(/^u_/i, '').toUpperCase(),
            kind: action.kind || 'subblock',
            mode: 'blackbox',
            llx: round1(llx),
            lly: round1(lly),
            width: round1(action.widthUm),
            height: round1(action.heightUm),
            orient: 'N',
            halo_um: [0, 0, 0, 0],
            core_margin_um: 10,
            polygon: null,
            color,
            locked: false,
            est_std_area_um2: action.stdAreaUm2 ?? Math.round(action.widthUm * action.heightUm * 0.55),
            est_macro_area_um2: action.macroAreaUm2 ?? 0,
            area_source: 'manual',
            target_util_pct: action.targetUtilPct ?? workingPlan.target_util_pct,
            custom_pins: [],
          }
          workingPlan = { ...workingPlan, subblocks: [...workingPlan.subblocks, entry] }
          workingDirty = true
          host.setSelectedInst(inst)
          applied.push({
            type: action.type,
            label,
            detail: `${inst} (${Math.round(entry.width)}×${Math.round(entry.height)}µm @ ${Math.round(entry.llx)},${Math.round(entry.lly)})`,
          })
          break
        }

        case 'top.remove_block': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          if (res.exact.locked) {
            skipped.push({ type: action.type, label, detail: i18n.t('{{instName}}은(는) 잠금 상태입니다.', { instName: res.exact.inst_name }) })
            break
          }
          const targetInst = res.exact.inst_name
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.filter(s => s.inst_name !== targetInst),
            bus_links: workingPlan.bus_links.filter(l => l.src_inst !== targetInst && l.dst_inst !== targetInst),
          }
          workingDirty = true
          applied.push({ type: action.type, label, detail: i18n.t('{{label}} 삭제', { label: targetInst }) })
          break
        }

        case 'top.move_block': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          const sb = res.exact
          if (sb.locked) {
            skipped.push({ type: action.type, label, detail: i18n.t('{{instName}}은(는) 잠금 상태입니다.', { instName: sb.inst_name }) })
            break
          }
          const nextLlx = round1(action.llx !== undefined ? action.llx : sb.llx + (action.dx ?? 0))
          const nextLly = round1(action.lly !== undefined ? action.lly : sb.lly + (action.dy ?? 0))
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(s =>
              s.inst_name === sb.inst_name ? { ...s, llx: nextLlx, lly: nextLly } : s,
            ),
          }
          workingDirty = true
          host.setSelectedInst(sb.inst_name)
          applied.push({
            type: action.type,
            label,
            detail: `${sb.inst_name} → (${nextLlx}, ${nextLly})`,
          })
          break
        }

        case 'top.resize_block': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          const sb = res.exact
          if (sb.locked || sb.kind !== 'subblock') {
            skipped.push({ type: action.type, label, detail: i18n.t('{{instName}}은(는) 잠금이거나 크기 고정 블록입니다.', { instName: sb.inst_name }) })
            break
          }
          const nextW = round1(action.widthUm ?? (action.scaleX ? sb.width * action.scaleX : sb.width))
          const nextH = round1(action.heightUm ?? (action.scaleY ? sb.height * action.scaleY : sb.height))
          const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
          const guarded = clampNumericSubblockResize(sb, Math.max(40, nextW), Math.max(40, nextH), bundle)
          const updatedSb = guarded.subblock
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(s => (s.inst_name === sb.inst_name ? updatedSb : s)),
            bus_links: resizeBusLinksForSubblock(workingPlan.bus_links, sb.inst_name, sb.width, sb.height, updatedSb.width, updatedSb.height),
          }
          workingDirty = true
          host.setSelectedInst(sb.inst_name)
          applied.push({
            type: action.type,
            label,
            detail: `${sb.inst_name}: ${Math.round(updatedSb.width)}×${Math.round(updatedSb.height)}µm${guarded.clamped ? ` ${i18n.t('(매크로 보호 클램프)')}` : ''}`,
          })
          break
        }

        case 'top.autofit_block': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          const sb = res.exact
          if (sb.locked || sb.kind !== 'subblock') {
            skipped.push({ type: action.type, label, detail: i18n.t('{{instName}}은(는) 잠금이거나 크기 고정 블록입니다.', { instName: sb.inst_name }) })
            break
          }
          const targetUtil = action.targetUtilPct ?? sb.target_util_pct ?? workingPlan.target_util_pct ?? 70
          const mLayout = macroLayouts[sb.inst_name]
          const fit = computeAutoFitSize(sb, targetUtil, action.axis || 'both', {
            minWidth: mLayout?.minRequiredWidth,
            minHeight: mLayout?.minRequiredHeight,
          })
          if (!fit) {
            skipped.push({ type: action.type, label, detail: i18n.t('{{instName}}의 예상 면적(std/macro)이 0이어서 자동 맞춤할 수 없습니다.', { instName: sb.inst_name }) })
            break
          }
          const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
          const guarded = clampNumericSubblockResize(sb, fit.width, fit.height, bundle)
          const updatedSb: TopSubblockEntry = { ...guarded.subblock, target_util_pct: targetUtil }
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(s => (s.inst_name === sb.inst_name ? updatedSb : s)),
            bus_links: resizeBusLinksForSubblock(workingPlan.bus_links, sb.inst_name, sb.width, sb.height, updatedSb.width, updatedSb.height),
          }
          workingDirty = true
          host.setSelectedInst(sb.inst_name)
          applied.push({
            type: action.type,
            label,
            detail: i18n.t('{{instName}} → {{width}}×{{height}}µm (목표 {{targetUtil}}%{{clamped}})', { instName: sb.inst_name, width: Math.round(updatedSb.width), height: Math.round(updatedSb.height), targetUtil, clamped: guarded.clamped ? i18n.t(', 매크로 한계 클램프') : '' }),
          })
          break
        }

        case 'top.orient_block': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          const sb = res.exact
          if (sb.locked) {
            skipped.push({ type: action.type, label, detail: i18n.t('{{instName}}은(는) 잠금 상태입니다.', { instName: sb.inst_name }) })
            break
          }
          const nextOrient = applyOrientOp(sb.orient, action.op, action.orient)
          const oriented = orientBoxInPlace(sb.llx, sb.lly, sb.width, sb.height, sb.orient, nextOrient)
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(s => (
              s.inst_name === sb.inst_name
                ? { ...s, llx: oriented.llx, lly: oriented.lly, orient: oriented.orient }
                : s
            )),
          }
          workingDirty = true
          host.setSelectedInst(sb.inst_name)
          applied.push({ type: action.type, label, detail: `${sb.inst_name}: ${sb.orient} → ${nextOrient}` })
          break
        }

        case 'top.toggle_lock': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          const sb = res.exact
          const nextLocked = action.locked ?? !sb.locked
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(s => (s.inst_name === sb.inst_name ? { ...s, locked: nextLocked } : s)),
          }
          workingDirty = true
          applied.push({ type: action.type, label, detail: `${sb.inst_name} ${nextLocked ? i18n.t('잠금') : i18n.t('잠금 해제')}` })
          break
        }

        case 'top.carve_l_notch': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          const sb = res.exact
          if (sb.locked || sb.kind !== 'subblock') {
            skipped.push({ type: action.type, label, detail: i18n.t('{{instName}}은(는) 잠금이거나 크기 고정 블록입니다.', { instName: sb.inst_name }) })
            break
          }
          if (action.resetToRect) {
            const rectSb = resetSubblockToRectangle(sb)
            workingPlan = {
              ...workingPlan,
              subblocks: workingPlan.subblocks.map(s => (s.inst_name === sb.inst_name ? rectSb : s)),
            }
            workingDirty = true
            host.setSelectedInst(sb.inst_name)
            applied.push({ type: action.type, label, detail: i18n.t('{{instName}} 직사각형 복원', { instName: sb.inst_name }) })
            break
          }
          const worldCorner: CornerKey = action.corner || 'ne'
          const localCorner = worldCornerToLocalCorner(worldCorner, sb.orient)
          const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
          const carved = carveCornerNotchWithMacroClamp(sb, localCorner, bundle, 10, action.fraction ?? 0.36)
          if (!carved.subblock) {
            skipped.push({ type: action.type, label, detail: carved.reason || i18n.t('L자 깎기 불가') })
            break
          }
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(s => (s.inst_name === sb.inst_name ? carved.subblock! : s)),
          }
          workingDirty = true
          host.setSelectedInst(sb.inst_name)
          applied.push({
            type: action.type,
            label,
            detail: i18n.t('{{instName}} {{worldCorner}} 코너 L자 깎기 완료', { instName: sb.inst_name, worldCorner: worldCorner.toUpperCase() }),
          })
          break
        }

        case 'top.swap_real_db': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const blocks = (catalog?.blocks || []).filter(b => !b.is_top && b.fp_versions.length > 0)
          const isAllTargets = action.inst === '*' || /^(all|전체|모두|전부)$/i.test(action.inst)
          if (isAllTargets) {
            const candidates = workingPlan.subblocks.filter(s => s.kind === 'subblock' && !s.locked)
            if (candidates.length === 0) {
              skipped.push({ type: action.type, label, detail: i18n.t('실제 DB로 교체 가능한 잠금 해제 Sub-block이 없습니다.') })
              break
            }
            const verMatch = action.fpVer ? compileWildcardMatcher(action.fpVer) : null
            const pairs: Array<{ instName: string; blockId: string; blockName: string; fpVersionId: string; fpVer: string }> = []
            for (const sb of candidates) {
              const matchedBlock = matchTopCatalogBlock(sb.inst_name, sb.bound_block_name || sb.master, blocks)
              const matchedVer = matchedBlock
                ? (verMatch
                    ? matchedBlock.fp_versions.find(v => verMatch(v.fp_ver))
                    : matchedBlock.fp_versions[0])
                : undefined
              if (matchedBlock && matchedVer) {
                pairs.push({
                  instName: sb.inst_name,
                  blockId: matchedBlock.block_id,
                  blockName: matchedBlock.block_name,
                  fpVersionId: matchedVer.id,
                  fpVer: matchedVer.fp_ver,
                })
              }
            }
            if (pairs.length === 0) {
              skipped.push({ type: action.type, label, detail: i18n.t('카탈로그에 실제 Floorplan DB가 있는 Sub-block을 찾지 못했습니다.') })
              break
            }
            flushWorkingPlan()
            for (const p of pairs) {
              await host.swapSubblockToRealDb(p.instName, p.blockId, p.blockName, p.fpVersionId)
            }
            workingPlan = host.getPlan()
              ? { ...host.getPlan()!, subblocks: [...host.getPlan()!.subblocks], bus_links: [...host.getPlan()!.bus_links] }
              : workingPlan
            mutatedPlan = true
            applied.push({
              type: action.type,
              label,
              detail: i18n.t('{{count}}개 Sub-block 실제 DB 연결 ({{pairs}})', { count: pairs.length, pairs: pairs.map(p => `${p.instName}←${p.blockName}`).join(', ') }),
            })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          const sb = res.exact
          if (sb.kind !== 'subblock') {
            skipped.push({ type: action.type, label, detail: i18n.t('{{instName}}은(는) 고정 Macro라 실제 DB 교체 대상이 아닙니다.', { instName: sb.inst_name }) })
            break
          }
          const searchKey = action.blockName || sb.bound_block_name || sb.master || sb.inst_name.replace(/^u_/i, '')
          const keyMatch = compileWildcardMatcher(searchKey)
          let matchedBlock = blocks.find(b => b.block_name.toLowerCase() === searchKey.toLowerCase())
            || matchTopCatalogBlock(sb.inst_name, searchKey, blocks)
            || blocks.find(b => keyMatch(b.block_name))
          if (!matchedBlock && action.fpVersionId) {
            matchedBlock = blocks.find(b => b.fp_versions.some(v => v.id === action.fpVersionId))
          }
          if (!matchedBlock) {
            skipped.push({ type: action.type, label, detail: i18n.t('카탈로그에서 \'{{searchKey}}\' 실제 Floorplan DB를 찾지 못했습니다.', { searchKey }) })
            break
          }
          const fpVerMatch = action.fpVer ? compileWildcardMatcher(action.fpVer) : null
          const matchedVer = action.fpVersionId
            ? matchedBlock.fp_versions.find(v => v.id === action.fpVersionId)
            : fpVerMatch
              ? matchedBlock.fp_versions.find(v => fpVerMatch(v.fp_ver))
              : matchedBlock.fp_versions[0]
          if (!matchedVer) {
            skipped.push({ type: action.type, label, detail: i18n.t('{{blockName}}에서 일치하는 버전을 찾지 못했습니다.', { blockName: matchedBlock.block_name }) })
            break
          }
          flushWorkingPlan()
          await host.swapSubblockToRealDb(sb.inst_name, matchedBlock.block_id, matchedBlock.block_name, matchedVer.id)
          workingPlan = host.getPlan()
            ? { ...host.getPlan()!, subblocks: [...host.getPlan()!.subblocks], bus_links: [...host.getPlan()!.bus_links] }
            : workingPlan
          mutatedPlan = true
          applied.push({ type: action.type, label, detail: `${sb.inst_name} ← ${matchedBlock.block_name} (${matchedVer.fp_ver})` })
          break
        }

        case 'top.switch_to_blackbox': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const isAllTargets = action.inst === '*' || /^(all|전체|모두|전부)$/i.test(action.inst)
          if (isAllTargets) {
            const targets = workingPlan.subblocks.filter(s => s.kind === 'subblock' && !s.locked)
            if (targets.length === 0) {
              skipped.push({ type: action.type, label, detail: i18n.t('Black-box로 전환할 잠금 해제 Sub-block이 없습니다.') })
              break
            }
            const targetSet = new Set(targets.map(s => s.inst_name))
            workingPlan = {
              ...workingPlan,
              subblocks: workingPlan.subblocks.map(sb =>
                targetSet.has(sb.inst_name)
                  ? {
                      ...sb,
                      mode: 'blackbox' as const,
                      bound_fp_version_id: null,
                      bound_fp_ver: null,
                      orig_db_width: null,
                      orig_db_height: null,
                      area_source: sb.area_source === 'fp_db' ? ('manual' as const) : sb.area_source,
                    }
                  : sb,
              ),
            }
            workingDirty = true
            applied.push({ type: action.type, label, detail: i18n.t('{{count}}개 Sub-block → Black-box', { count: targets.length }) })
            break
          }
          const res = resolveSubblock(workingPlan, action.inst)
          if (!res.exact) {
            skipped.push({ type: action.type, label, detail: i18n.t('\'{{inst}}\' 블록을 정확히 찾지 못했습니다.', { inst: action.inst }) })
            break
          }
          const targetInst = res.exact.inst_name
          if (res.exact.kind !== 'subblock') {
            skipped.push({ type: action.type, label, detail: i18n.t('{{targetInst}}은(는) 고정 Macro라 Black-box 대상이 아닙니다.', { targetInst }) })
            break
          }
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(sb =>
              sb.inst_name === targetInst
                ? {
                    ...sb,
                    mode: 'blackbox' as const,
                    bound_fp_version_id: null,
                    bound_fp_ver: null,
                    orig_db_width: null,
                    orig_db_height: null,
                    area_source: sb.area_source === 'fp_db' ? ('manual' as const) : sb.area_source,
                  }
                : sb,
            ),
          }
          workingDirty = true
          applied.push({ type: action.type, label, detail: `${targetInst} → Black-box` })
          break
        }

        case 'top.add_bus_link': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const src = resolveSubblock(workingPlan, action.srcInst).exact
          const dst = resolveSubblock(workingPlan, action.dstInst).exact
          if (!src || !dst) {
            skipped.push({ type: action.type, label, detail: i18n.t('출발/도착 블록을 정확히 찾지 못했습니다.') })
            break
          }
          const link: TopBusLink = {
            id: `bus-ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            bus_name: action.busName,
            protocol: action.protocol || inferProtocolFromName(action.busName),
            src_inst: src.inst_name,
            dst_inst: dst.inst_name,
            bit_width: action.bitWidth ?? 64,
            source: 'manual',
          }
          workingPlan = { ...workingPlan, bus_links: [link, ...workingPlan.bus_links] }
          workingDirty = true
          host.setInspectorTab('buses')
          applied.push({
            type: action.type,
            label,
            detail: `${src.inst_name} → ${dst.inst_name} (${link.protocol} ${link.bit_width}b)`,
          })
          break
        }

        case 'top.align_blocks': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const picked: TopSubblockEntry[] = []
          if (action.targets.length === 1 && action.targets[0] === '*') {
            picked.push(...workingPlan.subblocks.filter(s => !s.locked))
          } else {
            const seen = new Set<string>()
            for (const t of action.targets) {
              const r = resolveSubblock(workingPlan, t)
              for (const m of r.matches) {
                if (!m.locked && !seen.has(m.inst_name)) {
                  seen.add(m.inst_name)
                  picked.push(m)
                }
              }
            }
          }
          if (picked.length < 2) {
            skipped.push({ type: action.type, label, detail: i18n.t('정렬할 잠금 해제 블록이 2개 미만입니다.') })
            break
          }
          const bboxes = picked.map(sb => ({ sb, box: subblockWorldBbox(sb) }))
          const minX = Math.min(...bboxes.map(b => b.box[0]))
          const maxX = Math.max(...bboxes.map(b => b.box[2]))
          const minY = Math.min(...bboxes.map(b => b.box[1]))
          const maxY = Math.max(...bboxes.map(b => b.box[3]))
          const midX = (minX + maxX) / 2
          const midY = (minY + maxY) / 2

          const updates = new Map<string, { llx: number; lly: number }>()
          for (const { sb, box } of bboxes) {
            const w = box[2] - box[0]
            const h = box[3] - box[1]
            let llx = sb.llx
            let lly = sb.lly
            if (action.edge === 'left') llx = minX
            else if (action.edge === 'right') llx = maxX - w
            else if (action.edge === 'hcenter') llx = midX - w / 2
            else if (action.edge === 'bottom') lly = minY
            else if (action.edge === 'top') lly = maxY - h
            else if (action.edge === 'vcenter') lly = midY - h / 2
            updates.set(sb.inst_name, { llx: round1(llx), lly: round1(lly) })
          }
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(s => {
              const u = updates.get(s.inst_name)
              return u ? { ...s, llx: u.llx, lly: u.lly } : s
            }),
          }
          workingDirty = true
          applied.push({ type: action.type, label, detail: i18n.t('{{count}}개 블록 {{edge}} 정렬', { count: picked.length, edge: action.edge }) })
          break
        }

        case 'top.stack_blocks': {
          if (!workingPlan) {
            skipped.push({ type: action.type, label, detail: i18n.t('활성 TOP 계획 없음') })
            break
          }
          const picked: TopSubblockEntry[] = []
          if (action.targets.length === 1 && action.targets[0] === '*') {
            picked.push(...workingPlan.subblocks.filter(s => !s.locked))
          } else {
            const seen = new Set<string>()
            for (const t of action.targets) {
              const r = resolveSubblock(workingPlan, t)
              for (const m of r.matches) {
                if (!m.locked && !seen.has(m.inst_name)) {
                  seen.add(m.inst_name)
                  picked.push(m)
                }
              }
            }
          }
          if (picked.length < 2) {
            skipped.push({ type: action.type, label, detail: i18n.t('쌓을 잠금 해제 블록이 2개 미만입니다.') })
            break
          }
          const gap = action.gapUm ?? 20
          const ordered = [...picked].sort((a, b) => (action.axis === 'x' ? a.llx - b.llx : a.lly - b.lly))
          const firstBox = subblockWorldBbox(ordered[0])
          let cursor = action.axis === 'x' ? firstBox[0] : firstBox[1]
          const updates = new Map<string, { llx: number; lly: number }>()
          for (const sb of ordered) {
            const box = subblockWorldBbox(sb)
            const w = box[2] - box[0]
            const h = box[3] - box[1]
            if (action.axis === 'x') {
              updates.set(sb.inst_name, { llx: round1(cursor), lly: round1(sb.lly) })
              cursor += w + gap
            } else {
              updates.set(sb.inst_name, { llx: round1(sb.llx), lly: round1(cursor) })
              cursor += h + gap
            }
          }
          workingPlan = {
            ...workingPlan,
            subblocks: workingPlan.subblocks.map(s => {
              const u = updates.get(s.inst_name)
              return u ? { ...s, llx: u.llx, lly: u.lly } : s
            }),
          }
          workingDirty = true
          applied.push({
            type: action.type,
            label,
            detail: i18n.t('{{count}}개 블록 {{axis}}축 {{gap}}µm 간격 배치', { count: ordered.length, axis: action.axis.toUpperCase(), gap }),
          })
          break
        }
      }
    } catch (err) {
      skipped.push({
        type: action.type,
        label,
        detail: err instanceof Error ? err.message : i18n.t('실행 중 오류'),
      })
    }
  }

  flushWorkingPlan()
  return { applied, skipped, pendingConfirmations, mutatedPlan }
}

export async function executeConfirmedTopTier2Action(
  host: TopCommandHost,
  action: TopFloorplanAction,
): Promise<{ ok: boolean; detail: string }> {
  if (action.type === 'top.save_plan') {
    if (!host.getUiState().canWrite) {
      return { ok: false, detail: i18n.t('읽기 전용 권한에서는 TOP 계획을 저장할 수 없습니다.') }
    }
    if (!(await host.savePlan({ title: action.title, note: action.note }))) {
      return { ok: false, detail: i18n.t('TOP 계획을 저장하지 못했습니다.') }
    }
    return { ok: true, detail: i18n.t('TOP 계획 "{{title}}" 저장 완료', { title: action.title || host.getPlan()?.title || 'TOP Plan' }) }
  }
  if (action.type === 'top.delete_plan') {
    if (!host.getUiState().canWrite) {
      return { ok: false, detail: i18n.t('읽기 전용 권한에서는 TOP 계획을 삭제할 수 없습니다.') }
    }
    const catalog = host.getCatalog()
    const currentPlan = host.getPlan()
    const titleMatch = action.planTitle ? compileWildcardMatcher(action.planTitle) : null
    const target = action.planId
      ? catalog?.top_plans.find(tp => tp.id === action.planId)
      : titleMatch
        ? catalog?.top_plans.find(tp => titleMatch(tp.title))
        : currentPlan?.id
          ? catalog?.top_plans.find(tp => tp.id === currentPlan.id)
          : undefined
    if (!target?.id) {
      return { ok: false, detail: i18n.t('삭제할 저장된 TOP 계획을 찾지 못했습니다.') }
    }
    await host.deletePlan(target.id)
    return { ok: true, detail: i18n.t('저장된 TOP 계획 "{{title}}" 삭제 완료', { title: target.title }) }
  }
  return { ok: false, detail: i18n.t('Tier 2 확인 대상 액션이 아닙니다.') }
}

// ---------------------------------------------------------------------------
// 5. Local Korean/English Natural-Language Interpreter (0ms fast-path / offline)
// ---------------------------------------------------------------------------

function extractBlockMention(text: string, plan: TopFloorplanPlan | null): { exact?: TopSubblockEntry; matches: TopSubblockEntry[] } {
  if (!plan || plan.subblocks.length === 0) return { matches: [] }
  const low = text.toLowerCase()
  const scored: { sb: TopSubblockEntry; score: number }[] = []
  for (const sb of plan.subblocks) {
    const instLow = sb.inst_name.toLowerCase()
    const shortLow = instLow.replace(/^u_/, '')
    const masterLow = sb.master.toLowerCase()
    const boundLow = (sb.bound_block_name || '').toLowerCase()
    let score = 0
    if (low.includes(instLow)) score = Math.max(score, instLow.length + 10)
    if (shortLow.length >= 2 && new RegExp(`(^|[^a-z0-9_])${shortLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`, 'i').test(low)) {
      score = Math.max(score, shortLow.length + 6)
    }
    if (boundLow.length >= 2 && low.includes(boundLow)) score = Math.max(score, boundLow.length + 5)
    if (masterLow.length >= 3 && low.includes(masterLow)) score = Math.max(score, masterLow.length + 4)
    if (score > 0) scored.push({ sb, score })
  }
  if (scored.length === 0) return { matches: [] }
  scored.sort((a, b) => b.score - a.score)
  if (scored.length === 1 || scored[0].score > scored[1].score + 2) {
    return { exact: scored[0].sb, matches: [scored[0].sb] }
  }
  return { matches: scored.map(s => s.sb) }
}

function extractCorner(text: string): CornerKey | null {
  if (/우상단|오른쪽\s*위|북동|\bne\b|top[_\s-]?right/i.test(text)) return 'ne'
  if (/좌상단|왼쪽\s*위|북서|\bnw\b|top[_\s-]?left/i.test(text)) return 'nw'
  if (/우하단|오른쪽\s*아래|남동|\bse\b|bottom[_\s-]?right/i.test(text)) return 'se'
  if (/좌하단|왼쪽\s*아래|남서|\bsw\b|bottom[_\s-]?left/i.test(text)) return 'sw'
  return null
}

/** Short sentences for the drawing screen; most of them count only while it is open. */
function localDrawingCommand(host: TopCommandHost, text: string): Extract<TopFloorplanAction, { type: 'top.drawing' }> | null {
  const digest = host.getDrawingDigest?.()
  if (!digest) return null
  const type = 'top.drawing' as const
  if (/도면\s*(정리|레이어)/.test(text) && /열|보여|시작|다시/.test(text)) return { type, op: 'open' }
  if (!digest.open) return null
  if (/^(도면\s*정리\s*)?(닫아|닫기|그만)/.test(text)) return { type, op: 'close' }
  if (text === '/undo' || /^(실행\s*취소|되돌려|언두|undo)/i.test(text)) return { type, op: 'undo' }
  if (/추정.*(맞|확정|수락)|^모두\s*맞/.test(text)) return { type, op: 'accept' }
  if (/꺼\s*(둔|진)\s*레이어/.test(text)) return { type, op: 'show_hidden' }
  if (/(계획|top)에?\s*적용|^적용/i.test(text)) return { type, op: 'apply', ...(/(블록|기존).*(남기|유지)/.test(text) ? { keepBlocks: true } : {}) }
  const page = text.match(/(\d+)\s*(페이지|쪽)/)
  if (page) return { type, op: 'page', page: Number(page[1]) }
  const name = text.match(/[A-Za-z][\w$*.-]*/g)?.find(w => !/^(die|macro|pad|pin|block|um|x|to|as)s?$/i.test(w))
  const size = text.match(/(\d[\d,.]*)\s*[x×*]\s*(\d[\d,.]*)/i)
  if (size) {
    const [widthUm, heightUm] = [size[1], size[2]].map(v => Number(v.replaceAll(',', '')))
    return widthUm > 0 && heightUm > 0 ? { type, op: 'size', widthUm, heightUm, ...(name ? { pattern: name } : {}) } : null
  }
  const role = /숨겨|숨김|빼/.test(text) ? 'hide'
    : /(die|다이|외곽)(으로|로)/i.test(text) ? 'die'
      : /(macro|매크로|메모리)(으로|로)?/i.test(text) ? 'macro'
        : /(pad|패드|pin|핀)(으로|로)/i.test(text) ? 'pad'
          : /(block|블록)(으로|로)/i.test(text) ? 'block' : null
  return role && name ? { type, op: 'assign', role, pattern: name } : null
}

export function interpretLocalTopCommand(host: TopCommandHost, rawInput: string): TopAiPlanEnvelope {
  const text = rawInput.trim()
  const plan = host.getPlan()
  const ui = host.getUiState()

  // Raw JSON envelope pass-through
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text) as unknown
      const v = validateTopPlanEnvelope(parsed)
      if (v.ok) return v.envelope
      return { mode: 'reply', reply: i18n.t('JSON 명령 검증 실패: {{error}}', { error: v.error }) }
    } catch {
      return { mode: 'reply', reply: i18n.t('JSON 파싱에 실패했습니다.') }
    }
  }

  const drawingCmd = localDrawingCommand(host, text)
  if (drawingCmd) return { mode: 'execute', reply: `${describeTopActionShort(drawingCmd)}`, actions: [drawingCmd] }

  // Slash commands
  if (text === '/help' || /^도움말|help$/i.test(text)) {
    return {
      mode: 'reply',
      reply: [
        i18n.t('TOP Planning AI 주요 명령 예시:'),
        i18n.t('• 진단: "전체 진단해줘" / "버스 우회 확인해줘"'),
        i18n.t('• 블록 편집: "GPU 우상단 L자 깎아줘", "CPU target util 65%로 자동 맞춤", "블랙박스 \'u_ai_npu\' 600x500 추가해줘", "u_ai_npu 오른쪽으로 100um 이동"'),
        i18n.t('• 버스/필터: "AXI 버스만 보여줘", "모든 버스 보여줘", "포트 자동 매칭 돌려줘"'),
        i18n.t('• 정렬/배치: "u_cpu, u_gpu 왼쪽 정렬", "전체 블록 가로로 30um 간격 쌓아줘"'),
        i18n.t('• Visio 도면 정리: "도면 정리 열어줘", "추정 모두 확정", "SRAM은 macro로", "pad는 숨겨", "Die 5100 x 4500", "계획에 적용"'),
        i18n.t('• 저장/이력: "현재 계획 저장해줘" (확인 후 저장), "/undo", "/redo", "/context"'),
      ].join('\n'),
    }
  }

  if (text === '/undo' || /^(실행\s*취소|되돌려|언두|undo)$/i.test(text)) {
    if (!ui.canUndo) return { mode: 'reply', reply: i18n.t('되돌릴 TOP 편집 이력이 없습니다.') }
    host.undo()
    return { mode: 'reply', reply: i18n.t('직전 TOP Floorplan 변경을 실행 취소(Undo)했습니다.') }
  }

  if (text === '/redo' || /^(다시\s*실행|리두|redo)$/i.test(text)) {
    if (!ui.canRedo) return { mode: 'reply', reply: i18n.t('다시 실행할(Redo) 이력이 없습니다.') }
    host.redo()
    return { mode: 'reply', reply: i18n.t('취소했던 TOP Floorplan 변경을 다시 실행(Redo)했습니다.') }
  }

  if (text === '/context') {
    const digest = buildTopContextDigest(host)
    return {
      mode: 'reply',
      reply: i18n.t('현재 TOP Context Digest ({{stringifyCount}}B):\n{{stringify}}', { stringifyCount: JSON.stringify(digest).length, stringify: JSON.stringify(digest.summary, null, 2) }),
    }
  }

  if (text === '/diagnose') {
    return {
      mode: 'query',
      reply: i18n.t('현재 TOP Floorplan 계획의 겹침·Util·매크로·버스 우회 상태를 종합 진단합니다.'),
      queries: [{ type: 'query.top_diagnose' }],
    }
  }

  // Honest unsupported detection (external EDA / P&R tools / unsupported exports)
  if (
    /실제.*(p&r|pnr|라우팅|배치|routing|place|cts)|innovus|fusion\s*compiler|prime\s*time|\bsta\b|타이밍\s*(재계산|분석|최적화)|ir\s*drop|em\s*분석|\blvs\b|\bdrc\b\s*수정|netlist|네트리스트|eco\s*버퍼|원본\s*def\s*(다운|추출|내보내)|gds/i.test(text)
  ) {
    return {
      mode: 'unsupported',
      reply: i18n.t('실제 P&R/라우팅/STA/IR 해석이나 네트리스트·DEF 수정은 외부 EDA 도구(Fusion Compiler/Innovus) 작업이므로 TOP Planning 뷰어에서 실행할 수 없습니다.'),
      unsupported: {
        reason_code: 'external_tool_required',
        missing_requirement: i18n.t('TOP Planning AI는 What-if 블록 배치·크기/L자 편집·Util/버스 진단만 지원합니다.'),
        alternatives: [
          { label: i18n.t('현재 TOP 계획 전체 진단'), prompt: '현재 TOP 계획 전체 진단해줘' },
          { label: i18n.t('포트 자동 매칭 실행'), prompt: '포트 자동 매칭 돌려줘' },
        ],
      },
    }
  }

  // Diagnostics & queries
  if (/진단|diagnose|문제\s*(찾|점검|확인|분석)|겹침\s*(확인|찾|검사)|우회\s*버스\s*(확인|찾|분석)|건강\s*점검|audit/i.test(text)) {
    if (/우회|detour/i.test(text) && !/전체|종합/i.test(text)) {
      return {
        mode: 'query',
        reply: i18n.t('우회(Detour) 상태인 TOP 버스 연결을 조회합니다.'),
        queries: [{ type: 'query.top_buses', onlyDetour: true }],
      }
    }
    return {
      mode: 'query',
      reply: i18n.t('현재 TOP 계획의 겹침·경계 이탈·고밀도·매크로 초과·버스 우회를 종합 진단합니다.'),
      queries: [{ type: 'query.top_diagnose' }],
    }
  }

  // Save / Delete plan (Tier 2 confirmation)
  // Visio (.vsdx) Export / Import
  if (/(visio|비지오|vsdx)/i.test(text)) {
    const wantsImport = /(가져오|불러오|임포트|import|병합|merge|열어|업로드|upload|적용)/i.test(text)
      && !/(내보내|엑스포트|export|다운로드|download|추출|저장)/i.test(text)
    if (wantsImport) {
      const mergeMode = /(병합|merge|업데이트|반영)/i.test(text)
      return {
        mode: 'execute',
        reply: mergeMode
          ? i18n.t('Visio(.vsdx) 가져오기 창을 현재 계획 병합 모드로 엽니다.')
          : i18n.t('Visio(.vsdx) 가져오기 창을 엽니다.'),
        actions: [{ type: 'top.open_visio_import', applyMode: mergeMode ? 'merge' : 'replace' }],
      }
    }
    const openDialog = /(옵션|설정|창|다이얼로그|모달|dialog|open)/i.test(text)
    const pageSize = /\ba4\b/i.test(text) ? 'A4'
      : /\bletter\b/i.test(text) ? 'LETTER'
        : /\b(custom|맞춤)\b/i.test(text) ? 'CUSTOM'
          : /\ba3\b/i.test(text) ? 'A3' : undefined
    const orientation = /세로|portrait/i.test(text) ? 'portrait'
      : /가로|landscape/i.test(text) ? 'landscape' : undefined
    const scaleMode = /1\s*mm\s*=\s*1\s*[uµ]?m|um\s*축척/i.test(text) ? 'visio_um'
      : /실제\s*mm|mm\s*축척/i.test(text) ? 'visio_mm' : undefined
    const noBus = /(버스|bus).*(제외|빼|없이|끄)/i.test(text)
    return {
      mode: 'execute',
      reply: openDialog
        ? i18n.t('Visio(.vsdx) 내보내기 옵션 창을 엽니다.')
        : i18n.t('현재 TOP Floorplan 계획을 Visio(.vsdx) 파일로 내보냅니다.'),
      actions: [{
        type: 'top.export_visio',
        ...(openDialog ? { openDialog: true } : {}),
        ...(pageSize ? { pageSize } : {}),
        ...(orientation ? { orientation } : {}),
        ...(scaleMode ? { scaleMode } : {}),
        ...(noBus ? { includeBuses: false } : {}),
      }],
    }
  }

  if (/(공유\s*링크|화면\s*링크|링크\s*(복사|공유|생성|만들)|share\s*link|copy\s*link|permalink)/i.test(text)) {
    return {
      mode: 'execute',
      reply: i18n.t('현재 TOP 화면의 공유 링크를 복사합니다.'),
      actions: [{ type: 'top.copy_share_link' }],
    }
  }

  if (/(계획|플랜|plan|현재).*(저장|세이브|save)|^저장해줘$/i.test(text)) {
    if (!ui.canWrite) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 계정은 읽기 전용 권한이므로 TOP 계획을 저장할 수 없습니다.'),
        unsupported: {
          reason_code: 'permission_denied',
          missing_requirement: i18n.t('프로젝트 쓰기 권한(can_write)이 필요합니다.'),
          alternatives: [{ label: i18n.t('현재 TOP 계획 진단'), prompt: '전체 진단해줘' }],
        },
      }
    }
    const titleMatch = text.match(/['"]([^'"]{2,80})['"]/)
    return {
      mode: 'execute',
      reply: i18n.t('현재 TOP Floorplan 계획을 DB에 저장하기 전 확인을 요청합니다.'),
      actions: [{ type: 'top.save_plan', title: titleMatch?.[1] }],
    }
  }

  if (/(저장된\s*)?(계획|플랜|plan).*(삭제|지워|delete)/i.test(text)) {
    if (!ui.canWrite) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 계정은 읽기 전용 권한이므로 저장된 TOP 계획을 삭제할 수 없습니다.'),
        unsupported: {
          reason_code: 'permission_denied',
          missing_requirement: i18n.t('프로젝트 쓰기 권한(can_write)이 필요합니다.'),
          alternatives: [],
        },
      }
    }
    const titleMatch = text.match(/['"]([^'"]{2,80})['"]/)
    return {
      mode: 'execute',
      reply: i18n.t('저장된 TOP 계획을 삭제하기 전 확인을 요청합니다.'),
      actions: [{ type: 'top.delete_plan', planTitle: titleMatch?.[1] }],
    }
  }

  // Reset from base DEF
  if (/(기준|원본)?\s*def.*(초기화|리셋|복원|reset)/i.test(text)) {
    if (!ui.hasBaseDef) {
      return {
        mode: 'unsupported',
        reply: i18n.t('기준 TOP DEF가 로드되지 않아 DEF 기준 초기화를 실행할 수 없습니다.'),
        unsupported: {
          reason_code: 'data_not_loaded',
          missing_requirement: i18n.t('기준 TOP DEF(baseScene)가 없습니다.'),
          alternatives: [{ label: i18n.t('3000×2400 백지 계획'), prompt: '3000x2400 백지 TOP 계획 만들어줘' }],
        },
      }
    }
    return {
      mode: 'execute',
      reply: i18n.t('기준 TOP DEF 레이아웃과 버스 연결로 초기화합니다.'),
      actions: [{ type: 'top.reset_from_base_def' }],
    }
  }

  // Create blank plan
  if (/백지|blank/i.test(text) && /(만들|생성|새로|create|new)/i.test(text)) {
    const dim = text.match(/(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)/i)
    const w = dim ? Number(dim[1]) : 3000
    const h = dim ? Number(dim[2]) : 2400
    return {
      mode: 'execute',
      reply: i18n.t('새 백지 TOP 계획 ({{value}}×{{value2}}µm)을 생성합니다.', { value: w, value2: h }),
      actions: [{ type: 'top.create_blank_plan', widthUm: w, heightUm: h, populate: !/비어|빈\s*상태|empty/i.test(text) }],
    }
  }

  // Set Die size / target util
  if (/(die|다이)\s*(크기|사이즈|폭|높이|width|height)?/i.test(text) && /\d/.test(text)) {
    const dim = text.match(/(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)/i)
    const utilM = text.match(/(?:util|유틸)\s*(\d+(?:\.\d+)?)\s*%?/i)
    if (dim || utilM) {
      return {
        mode: 'execute',
        reply: i18n.t('Die 설정을 업데이트합니다.'),
        actions: [{
          type: 'top.set_die',
          widthUm: dim ? Number(dim[1]) : undefined,
          heightUm: dim ? Number(dim[2]) : undefined,
          targetUtilPct: utilM ? Number(utilM[1]) : undefined,
        }],
      }
    }
  }

  // Protocol filter
  if (/(모든|전체|all)\s*버스|버스\s*필터\s*(해제|끄|초기화|전체)/i.test(text)) {
    return {
      mode: 'execute',
      reply: i18n.t('버스 프로토콜 필터를 전체(ALL)로 설정했습니다.'),
      actions: [{ type: 'top.set_protocol_filter', protocol: 'ALL' }],
    }
  }
  for (const proto of TOP_BUS_PROTOCOLS) {
    if (new RegExp(`\\b${proto}\\b`, 'i').test(text) && /(만\s*(보여|표시|필터)|필터|버스만|only)/i.test(text)) {
      return {
        mode: 'execute',
        reply: i18n.t('{{proto}} 버스만 표시하도록 필터를 적용했습니다.', { proto }),
        actions: [{ type: 'top.set_protocol_filter', protocol: proto }],
      }
    }
  }

  // Focus connected buses toggle
  if (/연결된\s*버스만/i.test(text)) {
    const off = /끄|해제|off|아니/i.test(text)
    return {
      mode: 'execute',
      reply: i18n.t('선택 블록 연결 버스만 보기 모드를 {{off}}.', { off: off ? i18n.t('껐습니다') : i18n.t('켰습니다') }),
      actions: [{ type: 'top.set_focus_connected', enabled: !off }],
    }
  }

  // Name display: hierarchy leaf names only or full paths (check before macroLabels so "macro hierarchy ..." routes here).
  if (/(마지막|최종|leaf)\s*(셀\s*)?(이름|name)|(계층(\s*경로)?|hierarchy|하이어라키)|(전체|풀|full)\s*(계층\s*)?(경로|path)/i.test(text)) {
    const isLeafPhrase = /(마지막|최종|leaf)\s*(셀\s*)?(이름|name)/i.test(text)
    const isFullPhrase = /(전체|풀|full)\s*(계층\s*)?(경로|path)/i.test(text)
    const isHideWord = /생략|숨|빼|안\s*보|끄|꺼|해제|off|hide/i.test(text)
    const leaf = isFullPhrase
      ? false
      : isLeafPhrase
        ? !/끄|꺼|해제|off|hide/i.test(text)
        : isHideWord
    return {
      mode: 'execute',
      reply: leaf ? i18n.t('인스턴스 이름을 마지막 셀 이름만 표시합니다.') : i18n.t('인스턴스 이름을 전체 계층 경로로 표시합니다.'),
      actions: [{ type: 'top.set_view', layers: { leafNames: leaf } }],
    }
  }
  // Name display: Hard IP / Macro names on or off.
  if (/(hard\s*ip|하드\s*ip|매크로|macro)\s*(이름|라벨|명칭|label|name)/i.test(text)) {
    const off = /끄|꺼|숨|해제|빼|off|hide/i.test(text)
    return {
      mode: 'execute',
      reply: i18n.t('Hard IP · Macro 이름을 {{off}}.', { off: off ? i18n.t('숨겼습니다') : i18n.t('표시합니다') }),
      actions: [{ type: 'top.set_view', layers: { macroLabels: !off } }],
    }
  }

  // Fit view / fullscreen / ruler / snap / tool switch
  if (/^(화면\s*맞춤|전체\s*보기|fit(\s*view)?)$/i.test(text.trim())) {
    return {
      mode: 'execute',
      reply: i18n.t('TOP 도면을 화면에 맞췄습니다.'),
      actions: [{ type: 'top.set_view', fit: true }],
    }
  }
  if (/전체\s*화면|fullscreen/i.test(text)) {
    const off = /종료|해제|끄|닫|off|exit/i.test(text)
    return {
      mode: 'execute',
      reply: off ? i18n.t('TOP 캔버스 전체화면을 종료합니다.') : i18n.t('TOP 캔버스를 전체화면으로 전환합니다.'),
      actions: [{ type: 'top.set_view', fullscreen: !off }],
    }
  }
  if (/(자|룰러|ruler).*(지우|삭제|초기화|clear)/i.test(text)) {
    return {
      mode: 'execute',
      reply: i18n.t('TOP 도면의 모든 거리 자를 지웠습니다.'),
      actions: [{ type: 'top.measure', op: 'clear' }],
    }
  }
  if (/^(자|룰러|ruler)(\s*모드|\s*도구|\s*켜)?$/i.test(text.trim())) {
    return {
      mode: 'execute',
      reply: i18n.t('거리 측정 자 도구로 전환했습니다.'),
      actions: [{ type: 'top.set_view', tool: 'ruler' }],
    }
  }
  if (/^(선택|inspect)(\s*모드|\s*도구)?$|^(배치|폴리곤|편집|버스|자)\s*(모드\s*)?(종료|나가기|해제|끄기|끄|exit)$/i.test(text.trim())) {
    return {
      mode: 'execute',
      reply: i18n.t('선택 전용 모드(블록 이동 잠금)로 전환했습니다.'),
      actions: [{ type: 'top.set_view', tool: 'inspect' }],
    }
  }
  if (/^(배치|place)(\s*모드|\s*도구)?(\s*(들어가|진입|켜|열어|전환).*)?$/i.test(text.trim())) {
    return {
      mode: 'execute',
      reply: i18n.t('Sub-block 배치 모드로 전환했습니다.'),
      actions: [{ type: 'top.set_view', tool: 'place' }],
    }
  }
  if (/^(폴리곤|polygon)(\s*모드|\s*도구|\s*편집)?(\s*(들어가|진입|켜|열어|전환).*)?$/i.test(text.trim())) {
    return {
      mode: 'execute',
      reply: i18n.t('직교 폴리곤 편집 모드로 전환했습니다.'),
      actions: [{ type: 'top.set_view', tool: 'polygon' }],
    }
  }
  if (/^(버스|bus)\s*(모드|도구|집중)(\s*(들어가|진입|켜|전환).*)?$/i.test(text.trim())) {
    return {
      mode: 'execute',
      reply: i18n.t('버스 집중 검토 모드로 전환했습니다.'),
      actions: [{ type: 'top.set_view', tool: 'bus' }],
    }
  }
  if (/(자석\s*스냅|스냅)\s*(켜|끄|on|off)/i.test(text)) {
    const off = /끄|해제|off/i.test(text)
    return {
      mode: 'execute',
      reply: i18n.t('자석 스냅을 {{off}}.', { off: off ? i18n.t('껐습니다') : i18n.t('켰습니다') }),
      actions: [{ type: 'top.set_view', snapEnabled: !off }],
    }
  }
  if (/(전체|모든)\s*블록\s*선택|블록\s*전체\s*선택/i.test(text)) {
    return {
      mode: 'execute',
      reply: i18n.t('전체 블록을 선택했습니다.'),
      actions: [{ type: 'top.select_blocks', filter: 'all' }],
    }
  }
  if (/선택\s*(해제|초기화|취소)/i.test(text)) {
    return {
      mode: 'execute',
      reply: i18n.t('블록 선택을 해제했습니다.'),
      actions: [{ type: 'top.select_blocks', filter: 'clear' }],
    }
  }
  if (/(real\s*db|실제\s*db)\s*블록.*선택/i.test(text)) {
    return {
      mode: 'execute',
      reply: i18n.t('Real DB 블록만 선택했습니다.'),
      actions: [{ type: 'top.select_blocks', filter: 'real_db' }],
    }
  }
  if (/(black[\s-]?box|블랙박스)\s*블록.*선택/i.test(text)) {
    return {
      mode: 'execute',
      reply: i18n.t('Black-box 블록만 선택했습니다.'),
      actions: [{ type: 'top.select_blocks', filter: 'blackbox' }],
    }
  }

  // Bus auto-matching was removed: connectivity comes only from the corporate VWP TopBusResolver
  if (/(포트|버스).*(자동\s*매칭|매칭|auto\s*match)|auto\s*match/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: i18n.t('포트명 자동 매칭은 제공하지 않습니다. TOP 버스 연결은 VWP 사내 버스 resolver가 기준 DEF 업로드 시 생성하며, 필요하면 버스를 직접 추가하거나 CSV로 가져오세요.'),
    }
  }

  // Add bus link
  if (/(버스|bus).*(추가|연결|add|link)/i.test(text) && plan) {
    const matchedBlocks = plan.subblocks.filter(sb => {
      const low = text.toLowerCase()
      return low.includes(sb.inst_name.toLowerCase()) || low.includes(sb.inst_name.toLowerCase().replace(/^u_/, ''))
    })
    if (matchedBlocks.length >= 2) {
      const bw = text.match(/(\d+)\s*(?:bit|비트|b\b)/i)
      const proto = TOP_BUS_PROTOCOLS.find(p => new RegExp(`\\b${p}\\b`, 'i').test(text)) || 'AXI'
      const nameM = text.match(/['"]([^'"]+)['"]/)
      const busName = nameM?.[1] || `${proto.toLowerCase()}_${matchedBlocks[0].inst_name.replace(/^u_/, '')}_to_${matchedBlocks[1].inst_name.replace(/^u_/, '')}`
      return {
        mode: 'execute',
        reply: i18n.t('{{instName}} ↔ {{instName2}} {{proto}} 버스 연결을 추가합니다.', { instName: matchedBlocks[0].inst_name, instName2: matchedBlocks[1].inst_name, proto }),
        actions: [{
          type: 'top.add_bus_link',
          srcInst: matchedBlocks[0].inst_name,
          dstInst: matchedBlocks[1].inst_name,
          busName,
          protocol: proto,
          bitWidth: bw ? Number(bw[1]) : 64,
        }],
      }
    }
  }

  // Add blackbox
  if (/(블랙박스|black\s*box|새\s*블록|블록\s*추가|add\s*block)/i.test(text) && /(추가|생성|만들|넣|add|create)/i.test(text)) {
    const dim = text.match(/(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)/i)
    const quoted = text.match(/['"`]([a-zA-Z0-9_.-]+)['"`]/)
    const tokenName = !quoted
      ? text.match(/\b(u_[a-zA-Z0-9_]+|[a-zA-Z][a-zA-Z0-9_]{2,24})\b/i)?.[1]
      : undefined
    const ignored = new Set(['blackbox', 'add', 'create', 'block', 'subblock'])
    const instName = quoted?.[1] || (tokenName && !ignored.has(tokenName.toLowerCase()) ? tokenName : '')
    if (!instName || !dim) {
      return {
        mode: 'clarify',
        reply: i18n.t('추가할 블랙박스 이름과 크기(W×H µm)를 알려주세요.'),
        clarification: {
          question: i18n.t('새 블랙박스의 이름과 크기(예: 600×500µm)를 선택하거나 입력해 주세요.'),
          reason: 'missing_parameter',
          options: [
            { label: "u_new_blk (600×500µm)", value: "블랙박스 'u_new_blk' 600x500 추가해줘" },
            { label: "u_npu (800×600µm)", value: "블랙박스 'u_npu' 800x600 추가해줘" },
          ],
          allow_free_text: true,
        },
      }
    }
    return {
      mode: 'execute',
      reply: i18n.t('블랙박스 \'{{instName}}\' ({{dim}}×{{dim2}}µm)를 추가합니다.', { instName, dim: dim[1], dim2: dim[2] }),
      actions: [{
        type: 'top.add_blackbox',
        inst: instName,
        widthUm: Number(dim[1]),
        heightUm: Number(dim[2]),
      }],
    }
  }

  // Inspector tab switch
  if (/(버스|bus)\s*탭/i.test(text)) {
    return { mode: 'execute', reply: i18n.t('인스펙터를 버스 탭으로 전환했습니다.'), actions: [{ type: 'top.set_inspector_tab', tab: 'buses' }] }
  }
  if (/(요약|계획|플랜|summary|plan)\s*탭/i.test(text)) {
    return { mode: 'execute', reply: i18n.t('인스펙터를 요약/계획 탭으로 전환했습니다.'), actions: [{ type: 'top.set_inspector_tab', tab: 'summary' }] }
  }

  // Align / Stack blocks
  if (/정렬|align/i.test(text)) {
    const edge: 'left' | 'right' | 'top' | 'bottom' | 'hcenter' | 'vcenter' =
      /왼쪽|좌측|left/i.test(text) ? 'left'
        : /오른쪽|우측|right/i.test(text) ? 'right'
          : /위|상단|top/i.test(text) ? 'top'
            : /아래|하단|bottom/i.test(text) ? 'bottom'
              : /세로\s*중앙|vcenter/i.test(text) ? 'vcenter'
                : 'hcenter'
    const targets = /전체|모든|all/i.test(text)
      ? ['*']
      : (plan?.subblocks || []).filter(sb => {
          const low = text.toLowerCase()
          return low.includes(sb.inst_name.toLowerCase()) || low.includes(sb.inst_name.toLowerCase().replace(/^u_/, ''))
        }).map(s => s.inst_name)
    if (targets.length === 0 || (targets.length === 1 && targets[0] !== '*')) {
      return {
        mode: 'clarify',
        reply: i18n.t('정렬할 대상 블록이 2개 이상 필요합니다.'),
        clarification: {
          question: i18n.t('어떤 블록들을 정렬할까요?'),
          reason: 'ambiguous_target',
          options: [
            { label: i18n.t('전체 잠금 해제 블록 {{edge}} 정렬', { edge }), value: `전체 블록 ${edge} 정렬해줘` },
          ],
          allow_free_text: true,
        },
      }
    }
    return {
      mode: 'execute',
      reply: i18n.t('블록을 {{edge}} 기준으로 정렬합니다.', { edge }),
      actions: [{ type: 'top.align_blocks', targets, edge }],
    }
  }

  if (/(쌓아|나란히|stack)/i.test(text)) {
    const axis: 'x' | 'y' = /세로|수직|\by\b|위로|아래로|vertical/i.test(text) ? 'y' : 'x'
    const gapM = text.match(/(\d+(?:\.\d+)?)\s*(?:um|µm)?\s*간격/i) || text.match(/gap\s*(\d+(?:\.\d+)?)/i)
    const gapUm = gapM ? Number(gapM[1]) : 20
    const targets = /전체|모든|all/i.test(text)
      ? ['*']
      : (plan?.subblocks || []).filter(sb => {
          const low = text.toLowerCase()
          return low.includes(sb.inst_name.toLowerCase()) || low.includes(sb.inst_name.toLowerCase().replace(/^u_/, ''))
        }).map(s => s.inst_name)
    if (targets.length === 0 || (targets.length === 1 && targets[0] !== '*')) {
      return {
        mode: 'clarify',
        reply: i18n.t('쌓을 대상 블록을 2개 이상 지정해 주세요.'),
        clarification: {
          question: i18n.t('어떤 블록들을 쌓을까요?'),
          reason: 'ambiguous_target',
          options: [
            { label: i18n.t('전체 블록 {{axis}} {{gapUm}}µm 간격 쌓기', { axis: axis === 'x' ? i18n.t('가로') : i18n.t('세로'), gapUm }), value: `전체 블록 ${axis === 'x' ? '가로' : '세로'}로 ${gapUm}um 간격으로 쌓아줘` },
          ],
          allow_free_text: true,
        },
      }
    }
    return {
      mode: 'execute',
      reply: i18n.t('블록을 {{axis}}축 {{gapUm}}µm 간격으로 쌓습니다.', { axis: axis.toUpperCase(), gapUm }),
      actions: [{ type: 'top.stack_blocks', targets, axis, gapUm }],
    }
  }

  // Block-targeted actions: resolve block mention (fallback to selectedInst only if explicit pronoun like "선택한/이 블록")
  const mention = extractBlockMention(text, plan)
  const useSelected = !mention.exact && mention.matches.length === 0 && /(선택한|이\s*블록|현재\s*블록)/i.test(text) && ui.selectedInst
  const targetSb = mention.exact || (useSelected ? plan?.subblocks.find(s => s.inst_name === ui.selectedInst) : undefined)

  // L-notch carve or reset to rectangle
  if (/(l자|노치|notch|깎|모서리\s*제거|사각형\s*(복원|초기화|되돌))/i.test(text)) {
    const resetToRect = /사각형|직사각형|복원|원래대로|rect/i.test(text)
    if (!targetSb) {
      const opts = (plan?.subblocks || []).slice(0, 5).map(s => ({
        label: `${s.inst_name} ${resetToRect ? i18n.t('사각형 복원') : i18n.t('우상단 L자 깎기')}`,
        value: resetToRect ? i18n.t('{{instName}} 사각형으로 복원해줘', { instName: s.inst_name }) : i18n.t('{{instName}} 우상단 L자 깎아줘', { instName: s.inst_name }),
      }))
      return {
        mode: 'clarify',
        reply: i18n.t('L자 깎기(또는 사각형 복원)할 블록을 지정해 주세요.'),
        clarification: {
          question: i18n.t('어느 Sub-block을 편집할까요?'),
          reason: 'ambiguous_target',
          options: opts,
          allow_free_text: true,
        },
      }
    }
    const corner = extractCorner(text) || 'ne'
    return {
      mode: 'execute',
      reply: resetToRect
        ? i18n.t('{{instName}}을(를) 직사각형으로 복원합니다.', { instName: targetSb.inst_name })
        : i18n.t('{{instName}}의 {{corner}} 코너를 내부 매크로 보호 상태로 L자 깎기합니다.', { instName: targetSb.inst_name, corner: corner.toUpperCase() }),
      actions: [{
        type: 'top.carve_l_notch',
        inst: targetSb.inst_name,
        corner: resetToRect ? undefined : corner,
        resetToRect,
      }],
    }
  }

  // Auto-fit by target utilization
  if (/(자동\s*맞춤|autofit|auto[\s-]?fit|target\s*util|목표\s*util|유틸.*맞춰|util.*맞춰)/i.test(text)) {
    const utilM = text.match(/(\d+(?:\.\d+)?)\s*%/)
    const axis: 'both' | 'width' | 'height' = /가로|폭|width/i.test(text) ? 'width' : /세로|높이|height/i.test(text) ? 'height' : 'both'
    if (!targetSb) {
      const pct = utilM ? Number(utilM[1]) : (plan?.target_util_pct || 70)
      return {
        mode: 'clarify',
        reply: i18n.t('목표 Util({{pct}}%)로 자동 맞춤할 블록을 지정해 주세요.', { pct }),
        clarification: {
          question: i18n.t('어느 블록의 크기를 자동 맞춤할까요?'),
          reason: 'ambiguous_target',
          options: (plan?.subblocks || []).slice(0, 5).map(s => ({
            label: i18n.t('{{instName}} ({{pct}}% 자동 맞춤)', { instName: s.inst_name, pct }),
            value: `${s.inst_name} target util ${pct}%로 자동 맞춤해줘`,
          })),
          allow_free_text: true,
        },
      }
    }
    return {
      mode: 'execute',
      reply: i18n.t('{{instName}}을(를) 목표 Util{{utilM}}에 맞게 매크로 한계 내에서 자동 맞춤합니다.', { instName: targetSb.inst_name, utilM: utilM ? ` ${utilM[1]}%` : '' }),
      actions: [{
        type: 'top.autofit_block',
        inst: targetSb.inst_name,
        targetUtilPct: utilM ? Number(utilM[1]) : undefined,
        axis,
      }],
    }
  }

  // Swap real DB / switch to blackbox
  if (/(실제\s*db|real\s*db|db.*교체|갈아끼|스왑|swap)/i.test(text)) {
    if (!targetSb && /(전체|모든|전부|all|\*)/i.test(text)) {
      return {
        mode: 'execute',
        reply: i18n.t('실제 Floorplan DB가 존재하는 모든 Sub-block을 실제 DB로 연결합니다.'),
        actions: [{ type: 'top.swap_real_db', inst: '*' }],
      }
    }
    if (!targetSb) {
      return {
        mode: 'clarify',
        reply: i18n.t('실제 Floorplan DB로 교체할 블록을 선택해 주세요.'),
        clarification: {
          question: i18n.t('어느 블록을 실제 DB로 교체할까요?'),
          reason: 'ambiguous_target',
          options: [
            { label: i18n.t('실제 DB 있는 전체 Sub-block 일괄 교체'), value: '전체 블록 실제 DB로 교체해줘' },
            ...(plan?.subblocks || []).filter(s => s.kind === 'subblock').slice(0, 4).map(s => ({
              label: i18n.t('{{instName}} 실제 DB 교체', { instName: s.inst_name }),
              value: `${s.inst_name} 실제 DB로 교체해줘`,
            })),
          ],
          allow_free_text: true,
        },
      }
    }
    return {
      mode: 'execute',
      reply: i18n.t('{{instName}}을(를) 카탈로그의 실제 Floorplan DB로 교체합니다.', { instName: targetSb.inst_name }),
      actions: [{ type: 'top.swap_real_db', inst: targetSb.inst_name }],
    }
  }

  if (/(블랙박스|black\s*box).*(전환|변경|바꿔|switch)/i.test(text)) {
    if (!targetSb && /(전체|모든|전부|all|\*)/i.test(text)) {
      return {
        mode: 'execute',
        reply: i18n.t('모든 Sub-block을 Black-box 모드로 전환합니다.'),
        actions: [{ type: 'top.switch_to_blackbox', inst: '*' }],
      }
    }
    if (targetSb) {
      return {
        mode: 'execute',
        reply: i18n.t('{{instName}}을(를) Black-box 모드로 전환합니다.', { instName: targetSb.inst_name }),
        actions: [{ type: 'top.switch_to_blackbox', inst: targetSb.inst_name }],
      }
    }
  }

  // Remove block
  if (/(삭제|제거|지워|remove|delete)/i.test(text) && targetSb) {
    return {
      mode: 'execute',
      reply: i18n.t('{{instName}} 블록을 계획에서 제거합니다.', { instName: targetSb.inst_name }),
      actions: [{ type: 'top.remove_block', inst: targetSb.inst_name }],
    }
  }

  // Lock / Unlock
  if (/(잠금|잠궈|잠가|lock|고정)/i.test(text) && targetSb) {
    const unlock = /(해제|풀어|unlock|끄)/i.test(text)
    return {
      mode: 'execute',
      reply: i18n.t('{{instName}}을(를) {{unlock}}합니다.', { instName: targetSb.inst_name, unlock: unlock ? i18n.t('잠금 해제') : i18n.t('잠금') }),
      actions: [{ type: 'top.toggle_lock', inst: targetSb.inst_name, locked: !unlock }],
    }
  }

  // Orient / Rotate / Flip
  if (/(회전|반전|돌려|rotate|flip|orient)/i.test(text)) {
    if (!targetSb) {
      return {
        mode: 'clarify',
        reply: i18n.t('방향을 변경할 블록을 알려주세요.'),
        clarification: {
          question: i18n.t('어느 블록을 회전/반전할까요?'),
          reason: 'ambiguous_target',
          options: (plan?.subblocks || []).slice(0, 5).map(s => ({
            label: i18n.t('{{instName}} 90° 회전', { instName: s.inst_name }),
            value: `${s.inst_name} 90도 회전해줘`,
          })),
          allow_free_text: true,
        },
      }
    }
    const op = /좌우\s*반전|수평\s*반전|flip_?x|\bmy\b/i.test(text)
      ? 'flip_x'
      : /상하\s*반전|수직\s*반전|flip_?y|\bmx\b/i.test(text)
        ? 'flip_y'
        : /180도|180|r180/i.test(text)
          ? 'rotate_180'
          : /(?:시계\s*방향|시계|\bcw\b|r270)/i.test(text) && !/반시계|ccw/i.test(text)
            ? 'rotate_cw'
            : 'rotate_90'
    return {
      mode: 'execute',
      reply: i18n.t('{{instName}}의 방향을 변경({{value}})합니다.', { instName: targetSb.inst_name, value: op }),
      actions: [{ type: 'top.orient_block', inst: targetSb.inst_name, op }],
    }
  }

  // Move block
  if (/(이동|옮겨|밀어|move|shift)/i.test(text)) {
    const absM = text.match(/\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?/)
    const distM = text.match(/(\d+(?:\.\d+)?)\s*(?:um|µm)?/)
    const hasDir = /오른쪽|우측|동쪽|right|왼쪽|좌측|서쪽|left|위로|위쪽|상단|북쪽|up|아래|하단|남쪽|down/i.test(text)
    if (!targetSb || (!absM && (!distM || !hasDir))) {
      const opts = targetSb
        ? [
            { label: i18n.t('{{instName}} 오른쪽 +100µm', { instName: targetSb.inst_name }), value: `${targetSb.inst_name} 오른쪽으로 100um 이동해줘` },
            { label: i18n.t('{{instName}} 위로 +100µm', { instName: targetSb.inst_name }), value: `${targetSb.inst_name} 위로 100um 이동해줘` },
          ]
        : (plan?.subblocks || []).slice(0, 4).map(s => ({
            label: i18n.t('{{instName}} 오른쪽 +100µm', { instName: s.inst_name }),
            value: `${s.inst_name} 오른쪽으로 100um 이동해줘`,
          }))
      return {
        mode: 'clarify',
        reply: i18n.t('이동할 블록 이름과 방향·거리(또는 목표 좌표)를 알려주세요.'),
        clarification: {
          question: targetSb
            ? i18n.t('{{instName}}을(를) 어느 방향으로 얼마만큼 이동할까요?', { instName: targetSb.inst_name })
            : i18n.t('어느 블록을 어디로 이동할까요?'),
          reason: targetSb ? 'missing_parameter' : 'ambiguous_target',
          options: opts,
          allow_free_text: true,
        },
      }
    }
    if (absM) {
      return {
        mode: 'execute',
        reply: i18n.t('{{instName}}을(를) ({{absM}}, {{absM2}}) 좌표로 이동합니다.', { instName: targetSb.inst_name, absM: absM[1], absM2: absM[2] }),
        actions: [{ type: 'top.move_block', inst: targetSb.inst_name, llx: Number(absM[1]), lly: Number(absM[2]) }],
      }
    }
    const dist = Number(distM![1])
    let dx = 0
    let dy = 0
    if (/오른쪽|우측|동쪽|right/i.test(text)) dx = dist
    else if (/왼쪽|좌측|서쪽|left/i.test(text)) dx = -dist
    else if (/위로|위쪽|상단|북쪽|up/i.test(text)) dy = dist
    else if (/아래|하단|남쪽|down/i.test(text)) dy = -dist
    return {
      mode: 'execute',
      reply: i18n.t('{{instName}}을(를) ({{value}}, {{value2}})µm 이동합니다.', { instName: targetSb.inst_name, value: dx >= 0 ? `+${dx}` : dx, value2: dy >= 0 ? `+${dy}` : dy }),
      actions: [{ type: 'top.move_block', inst: targetSb.inst_name, dx, dy }],
    }
  }

  // Resize block
  if (/(크기|사이즈|폭|높이|키워|줄여|축소|확대|resize|scale)/i.test(text)) {
    const dim = text.match(/(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)/i)
    const scaleM = text.match(/(\d+(?:\.\d+)?)\s*배/i)
    if (!targetSb || (!dim && !scaleM)) {
      return {
        mode: 'clarify',
        reply: i18n.t('크기를 변경할 블록과 목표 치수(예: 800x600) 또는 배율을 알려주세요.'),
        clarification: {
          question: targetSb
            ? i18n.t('{{instName}}의 목표 크기(W×H µm)를 알려주세요.', { instName: targetSb.inst_name })
            : i18n.t('어느 블록의 크기를 변경할까요?'),
          reason: targetSb ? 'missing_parameter' : 'ambiguous_target',
          options: (plan?.subblocks || []).slice(0, 4).map(s => ({
            label: i18n.t('{{instName}} 1.1배 확대', { instName: s.inst_name }),
            value: `${s.inst_name} 1.1배 키워줘`,
          })),
          allow_free_text: true,
        },
      }
    }
    if (dim) {
      return {
        mode: 'execute',
        reply: i18n.t('{{instName}} 크기를 {{dim}}×{{dim2}}µm로 조정합니다(내부 매크로 자동 보호).', { instName: targetSb.inst_name, dim: dim[1], dim2: dim[2] }),
        actions: [{ type: 'top.resize_block', inst: targetSb.inst_name, widthUm: Number(dim[1]), heightUm: Number(dim[2]) }],
      }
    }
    const factor = Number(scaleM![1])
    return {
      mode: 'execute',
      reply: i18n.t('{{instName}} 크기를 {{factor}}배로 조정합니다.', { instName: targetSb.inst_name, factor }),
      actions: [{ type: 'top.resize_block', inst: targetSb.inst_name, scaleX: factor, scaleY: factor }],
    }
  }

  // Select / Focus block
  if (targetSb && /(선택|보여|찾아|포커스|이동해서|select|focus|show)/i.test(text)) {
    return {
      mode: 'execute',
      reply: i18n.t('{{instName}} 블록을 선택하고 포커스합니다.', { instName: targetSb.inst_name }),
      actions: [{ type: 'top.select_block', inst: targetSb.inst_name }],
    }
  }

  // Fallback: ask clarification with concrete TOP quick actions
  return {
    mode: 'clarify',
    reply: i18n.t('요청을 정확히 실행하기 위해 원하는 TOP 작업을 선택하거나 구체적으로 알려주세요.'),
    clarification: {
      question: i18n.t('어떤 TOP Planning 작업을 실행할까요?'),
      reason: 'ambiguous_target',
      options: [
        { label: i18n.t('현재 TOP 계획 전체 진단'), value: '전체 진단해줘' },
        { label: i18n.t('포트 자동 매칭 실행'), value: '포트 자동 매칭 돌려줘' },
        { label: i18n.t('AXI 버스만 보기'), value: 'AXI 버스만 보여줘' },
      ],
      allow_free_text: true,
    },
  }
}
