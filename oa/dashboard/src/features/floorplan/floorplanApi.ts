import type { AtlasCatalog } from '@/features/atlas/atlasContext'
import type { UserFloorplanBound } from './boundCommands'
import type { CtsClockSummary, CtsPackSummary, CtsViewState } from './ctsPack'
import type { RoutingPackSummary } from './routingPack'
import type { CellNamePackSummary } from './cellNamePack'
import type { TopBusLink, TopCatalogData, TopFloorplanPlan, TopSubblockBundle } from './topFloorplan'
import { normalizeDensityMapMode, type DensityMapMode } from './densityMap'
import { compareStageKeys, type DesignStep, getStageSpec, normalizeDesignStep } from './designSteps'
import {
  summarizeChecklistViewsClient,
  type ChecklistCopiedFrom,
  type ChecklistPreset,
  type ChecklistPresetScope,
  type ChecklistPresetsResponse,
  type DataChainGroupRule,
  type ReusableProjectSource,
  type ReusableReviewSettingsResponse,
  type ReusableSourcesResponse,
} from './checklistReuse'
import {
  normalizeViewerCtsPanelTab,
  normalizeViewerInspectorTab,
  summarizeViewerPresetViews,
  type ViewerPreset,
  type ViewerPresetKind,
  type ViewerPresetViewEntry,
  type ViewerPresetsResponse,
} from './viewerPresets'

export type Orient = 'N' | 'S' | 'E' | 'W' | 'FN' | 'FS' | 'FE' | 'FW'

export const DEF_TO_ICC2: Record<Orient, string> = {
  N: 'R0', S: 'R180', FN: 'MY', FS: 'MX', W: 'R90', E: 'R270', FW: 'MX90', FE: 'MY90',
}

export const BIST_PALETTE = [
  '#2563eb', '#dc2626', '#16a34a', '#d97706', '#9333ea',
  '#0891b2', '#db2777', '#4f46e5', '#65a30d', '#ea580c',
]

export interface MacroBox {
  inst_name: string
  master: string
  kind: 'sram' | 'ip' | 'subblock' | 'macro'
  llx: number
  lly: number
  width: number
  height: number
  orient: Orient
  status: 'FIXED' | 'PLACED'
  halo_um: [number, number, number, number]
  bist_group?: string | null
  bist_controller?: string | null
  hier_prefix?: string
  polygon?: [number, number][] | null
  attributes?: Record<string, string | number | boolean>
}

export interface PinMarker {
  name: string
  direction: 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU'
  x: number
  y: number
  layer?: string | null
  side: 'L' | 'R' | 'B' | 'T'
}

export interface RegionBox {
  name: string
  kind: 'region' | 'group' | 'blockage' | 'soft_blockage'
  points: [number, number][]
  bound_type?: 'fence' | 'guide' | 'soft' | 'exclusive' | 'movebound' | 'region' | 'blockage' | 'soft_blockage' | null
  member_patterns?: string[]
}

export interface ModuleRegionSummary {
  hier_path: string
  cell_count: number
  area_um2: number
  cx: number
  cy: number
  p10_x: number
  p10_y: number
  p90_x: number
  p90_y: number
  bins: [number, number, number][]
  bins_grid_size?: number
  bin_metric?: 'rel_pct' | 'occ_permille'
  sample_points_b64?: string | null
  sample_point_count?: number
}

export interface BistGroupSummary {
  bist_group: string
  controller?: string | null
  member_count: number
  bbox_um: [number, number, number, number]
  max_manhattan_span_um: number
  dispersed_warning: boolean
}

export interface FloorplanScene {
  schema_version: number
  scope_kind: 'top' | 'subblock'
  design_name: string
  fp_ver: string
  prev_fp_ver?: string | null
  design_stage?: DesignStep | string | null
  tool_name?: string | null
  net_ver?: string | null
  revision?: string | null
  layout?: 'PRE' | 'POST' | null
  eco_num?: string | null
  die_bbox: [number, number, number, number]
  die_polygon: [number, number][]
  macros: MacroBox[]
  pins: PinMarker[]
  regions: RegionBox[]
  density_grid_size: number
  density_grid: number[]
  vt_density_grids?: Partial<Record<'lvt' | 'rvt' | 'hvt' | 'lvt_llp' | 'rvt_llp' | 'hvt_llp', number[]>>
  drive_density_grids?: Partial<Record<'sub1x' | 'd1_d3' | 'd4_plus', number[]>>
  module_regions: ModuleRegionSummary[]
  bist_summary: BistGroupSummary[]
  top_bus_links?: TopBusLink[]
  stats: Record<string, number>
}

export interface MacroOverride {
  inst_name: string
  llx: number
  lly: number
  orient: Orient
  halo_um?: [number, number, number, number] | null
  locked?: boolean
}

export interface ReviewPin {
  id: string
  number: number
  x: number
  y: number
  severity: 'PASS' | 'WARN' | 'ACTION'
  title: string
  comment: string
  resolved: boolean
  carried_from_fp_ver?: string | null
  author?: string
}

export interface DatapathWaypoint {
  label: string
  x: number
  y: number
}

export interface DatapathFlow {
  id: string
  name: string
  color: string
  waypoints: DatapathWaypoint[]
  note: string
}

export interface ChecklistTemplateItem {
  id: string
  title: string
  description: string
  active: boolean
}

export interface ChecklistVerdict {
  item_id: string
  title: string
  description?: string
  verdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION' | 'N/A'
  comment: string
  include_in_export?: boolean
}

export interface CapturedCanvasSnapshot {
  id: string
  filename: string
  caption: string
  mime_type: 'image/png' | 'image/webp'
  content_base64: string
  data_url: string
  byte_length: number
  checklist_item_id?: string | null
  captured_at: string
}

export type ColorBy = 'kind' | 'bist'

export interface ConfluenceInstanceSummary {
  path: string
  color: string
  cell_count: number
  area_um2: number
  macro_count: number
}

export interface ConfluenceUserBoundSummary {
  id: string
  name: string
  inside_pct: number | null
  total_cells: number
  outside_cells: number
  outside_macros: string[]
}

export interface AhbSramEntry {
  inst_name: string
  master?: string
  note?: string
}

export interface ChecklistViewConfig {
  id: string
  caption: string
  colorBy: ColorBy | 'memgroup'
  layers: Partial<Record<'density' | 'cellOutline' | 'halo' | 'bounds' | 'notches' | 'labels' | 'pins' | 'pinLabels' | 'datapaths' | 'reviewPins' | 'diffOverlay', boolean>>
  densityMap?: DensityMapMode
  moduleLayers: { path: string; color: string; groupId?: string; groupName?: string; isMacro?: boolean; matchPattern?: string }[]
  groupRules?: DataChainGroupRule[]
  selectedModule?: string
  selectedInst?: string
  selectedBistGroup?: string
  highlightAhb: boolean
  zoom: number
  panX: number
  panY: number
  cellOpacity?: number
  cellBlurStrength?: number
  cellLabelMode?: 'auto' | 'number' | 'focus' | 'off'
  groupPillOffsets?: Record<string, [number, number]>
  groupFlowArcOffsets?: Record<string, [number, number]>
  cts?: CtsViewState
}

export const BIST_CHECKLIST_ITEM_ID = 'chk_bist_group_mem'
export const CMU_CHECKLIST_ITEM_ID = 'chk_cmu_clock_skew'
export const AHB_CHECKLIST_ITEM_ID = 'chk_async_ahb_sram'
export const MACRO_SCREENSHOT_CHECKLIST_ITEM_ID = 'chk_macro_screenshots'

export interface CmuHierarchyTreeNode {
  node: { name: string; path: string; depth: number }
  children: CmuHierarchyTreeNode[]
  subtreeAreaUm2?: number
}

export interface DetectedCmuTarget {
  path: string
  isMacro?: boolean
  groupId?: string
  groupName?: string
}

const CMU_BLOCK_IGNORE = new Set(['block', 'subblock', 'design', 'default', 'blk', 'sub'])
const CMU_AUX_ONLY_RE = /^(?:if|intf|apb|ahb|axi|reg|regs|csr|bridge|sync|req|ack|mon|dbg|debug|dft|bist|test|stub|dummy|mux|div|gate|buf|inv|pll|clk|clock)\d*$/i
const CMU_AUX_SUFFIX_RE = /_(?:if|intf|apb|ahb|axi|reg|regs|csr|bridge|sync|req|ack|mon|dbg|debug|dft|bist|test|stub|dummy|mux|div|gate|buf|inv|pll)\d*$/i
const CMU_WRAP_SUFFIX_RE = /^(?:_\d+|\d+|_(?:top|wrap|wrapper|inst|core|main|blk)\d*)$/i

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeCmuInstSegment(seg: string): string {
  return seg
    .trim()
    .replace(/^(?:(?:u|i|inst)\d*_)+/i, '')
    .replace(/\[\d+\]$/, '')
    .toLowerCase()
}

export function extractCmuBlockTokens(
  rawNames: Array<string | null | undefined>,
  scopeKind?: 'top' | 'subblock',
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (val: string) => {
    const clean = val.replace(/^_+|_+$/g, '').toLowerCase()
    if (!clean || CMU_BLOCK_IGNORE.has(clean) || clean.startsWith('cmu_') || clean === 'cmu') return
    if (seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  for (const raw of rawNames) {
    const norm = String(raw || '').trim().replace(/[\s-]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase()
    if (!norm) continue
    const noPrefix = norm.replace(/^(?:(?:blk|block|sub|subblk|subblock|ip|mod)_+)+/, '')
    const noSuffix = norm.replace(/_+(?:top|wrap|wrapper|blk|block)$/, '')
    const stripped = noPrefix.replace(/_+(?:top|wrap|wrapper|blk|block)$/, '')
    push(stripped)
    push(noPrefix)
    push(noSuffix)
    push(norm)
  }
  if (scopeKind === 'top') push('top')
  return out
}

interface CmuCandidateItem<T> {
  item: T
  seg: string
  depth: number
}

function matchExactBlockCmu(cleanSeg: string, tokens: string[]): { subRank: number; tokenIdx: number } | null {
  if (!cleanSeg.startsWith('cmu_')) return null
  const rest = cleanSeg.slice(4)
  if (!rest) return null
  const restNoBlk = rest.replace(/^blk_/, '')
  const restCompact = rest.replace(/_/g, '')
  const restNoBlkCompact = restNoBlk.replace(/_/g, '')
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (rest === tok || restNoBlk === tok) return { subRank: 0, tokenIdx: i }
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok.length < 2) continue
    const tokCompact = tok.replace(/_/g, '')
    if (restCompact === tokCompact || restNoBlkCompact === tokCompact) return { subRank: 1, tokenIdx: i }
  }
  return null
}

function matchSuffixedBlockCmu(cleanSeg: string, tokens: string[]): number {
  if (!cleanSeg.startsWith('cmu_')) return -1
  const rest = cleanSeg.slice(4)
  if (!rest) return -1
  const restNoBlk = rest.replace(/^blk_/, '')
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    const re = new RegExp(`^${escapeRegexLiteral(tok)}(.+)$`, 'i')
    const m1 = re.exec(rest)
    if (m1 && CMU_WRAP_SUFFIX_RE.test(m1[1])) return i
    if (restNoBlk !== rest) {
      const m2 = re.exec(restNoBlk)
      if (m2 && CMU_WRAP_SUFFIX_RE.test(m2[1])) return i
    }
  }
  return -1
}

function matchGenericCmu(cleanSeg: string, tokens: string[]): number {
  if (!cleanSeg.startsWith('cmu_')) return -1
  const rest = cleanSeg.slice(4)
  if (!rest || !/^[a-z0-9_]+$/.test(rest)) return -1
  if (CMU_AUX_ONLY_RE.test(rest) || CMU_AUX_SUFFIX_RE.test(rest)) return -1
  const restNoBlk = rest.replace(/^blk_/, '')
  if (restNoBlk.length >= 2 && tokens.some(tok => tok.startsWith(restNoBlk) || tok.includes(restNoBlk))) {
    return 0
  }
  return 1
}

function matchBareCmu(cleanSeg: string): boolean {
  return /^cmu\d*$/.test(cleanSeg)
}

function selectTopCmuFromLevels<T>(
  levels: CmuCandidateItem<T>[][],
  tokens: string[],
  allowSingleWrapperDepth2: boolean,
): T[] {
  if (!levels.length) return []

  // Tier 1: Exact CMU_{BLK} (shallowest matching depth only; never descends into children)
  if (tokens.length > 0) {
    for (const level of levels) {
      let bestSub = Number.POSITIVE_INFINITY
      let bestTok = Number.POSITIVE_INFINITY
      const hits: { item: T; subRank: number; tokenIdx: number }[] = []
      for (const c of level) {
        const res = matchExactBlockCmu(normalizeCmuInstSegment(c.seg), tokens)
        if (!res) continue
        hits.push({ item: c.item, subRank: res.subRank, tokenIdx: res.tokenIdx })
        if (res.subRank < bestSub || (res.subRank === bestSub && res.tokenIdx < bestTok)) {
          bestSub = res.subRank
          bestTok = res.tokenIdx
        }
      }
      if (hits.length > 0) {
        return hits.filter(h => h.subRank === bestSub && h.tokenIdx === bestTok).map(h => h.item)
      }
    }

    // Tier 2: CMU_{BLK} with wrapper/index suffix (e.g. CMU_GPU_0, CMU_GPU_WRAP) at shallowest depth
    for (const level of levels) {
      let bestTok = Number.POSITIVE_INFINITY
      const hits: { item: T; tokenIdx: number }[] = []
      for (const c of level) {
        const tokIdx = matchSuffixedBlockCmu(normalizeCmuInstSegment(c.seg), tokens)
        if (tokIdx < 0) continue
        hits.push({ item: c.item, tokenIdx: tokIdx })
        if (tokIdx < bestTok) bestTok = tokIdx
      }
      if (hits.length > 0) {
        return hits.filter(h => h.tokenIdx === bestTok).map(h => h.item)
      }
    }
  }

  // Tiers 3 & 4 are restricted to effective top level only (depth 1, or depth 2 under a single depth-1 wrapper root)
  const effectiveLevels: CmuCandidateItem<T>[][] = []
  if (levels[0]?.[0]?.depth === 1) {
    effectiveLevels.push(levels[0])
    if (allowSingleWrapperDepth2 && levels[0].length === 1 && levels[1]?.[0]?.depth === 2) {
      effectiveLevels.push(levels[1])
    }
  }

  // Tier 3: Generic top-level CMU_<name> (excludes auxiliary/interface submodules and never matches clk/pll)
  for (const level of effectiveLevels) {
    let bestPrio = Number.POSITIVE_INFINITY
    const hits: { item: T; prio: number }[] = []
    for (const c of level) {
      const prio = matchGenericCmu(normalizeCmuInstSegment(c.seg), tokens)
      if (prio < 0) continue
      hits.push({ item: c.item, prio })
      if (prio < bestPrio) bestPrio = prio
    }
    if (hits.length > 0) {
      return hits.filter(h => h.prio === bestPrio).slice(0, 4).map(h => h.item)
    }
  }

  // Tier 4: Bare top-level CMU / u_cmu
  for (const level of effectiveLevels) {
    const hits = level.filter(c => matchBareCmu(normalizeCmuInstSegment(c.seg))).map(c => c.item)
    if (hits.length > 0) return hits.slice(0, 4)
  }

  return []
}

function groupByDepthAscending<T>(items: CmuCandidateItem<T>[]): CmuCandidateItem<T>[][] {
  const byDepth = new Map<number, CmuCandidateItem<T>[]>()
  for (const item of items) {
    const bucket = byDepth.get(item.depth)
    if (bucket) bucket.push(item)
    else byDepth.set(item.depth, [item])
  }
  return Array.from(byDepth.keys())
    .sort((a, b) => a - b)
    .map(d => byDepth.get(d)!)
}

/**
 * Detect the top-most CMU_{BLK} instance(s) for Checklist #3 initial coloring.
 * Never falls back to broad `clk` / `clock` / `pll` instance matching.
 */
export function detectTopCmuTargets(opts: {
  treeRoots?: CmuHierarchyTreeNode[] | null
  hierSeparator?: string
  scene?: FloorplanScene | null
  blockName?: string | null
  designName?: string | null
}): DetectedCmuTarget[] {
  const sep = opts.hierSeparator || '/'
  const tokens = extractCmuBlockTokens(
    [opts.blockName, opts.scene?.design_name, opts.designName],
    opts.scene?.scope_kind,
  )

  // 1. Primary source: Std-cell hierarchy tree (`cellPackStore.treeRoots`)
  if (opts.treeRoots && opts.treeRoots.length > 0) {
    const allNodes: CmuCandidateItem<CmuHierarchyTreeNode>[] = []
    const visit = (nodes: CmuHierarchyTreeNode[]) => {
      for (const n of nodes) {
        if (n.node.depth >= 1 && n.node.path !== '(top)') {
          allNodes.push({ item: n, seg: n.node.name, depth: n.node.depth })
        }
        if (n.children.length > 0) visit(n.children)
      }
    }
    visit(opts.treeRoots)
    const levels = groupByDepthAscending(allNodes)
    const hits = selectTopCmuFromLevels(levels, tokens, true)
    if (hits.length > 0) {
      return hits.map(h => ({ path: h.node.path }))
    }
  }

  // 2. Legacy fallback (only when cellPackStore is unavailable): `scene.module_regions`
  if ((!opts.treeRoots || opts.treeRoots.length === 0) && opts.scene?.module_regions?.length) {
    const directItems: CmuCandidateItem<string>[] = []
    const regionsByRoot = new Map<string, string[]>()
    for (const mr of opts.scene.module_regions) {
      if (!mr.hier_path || mr.hier_path === '(top)') continue
      const segs = mr.hier_path.split(sep).filter(Boolean)
      if (!segs.length) continue
      directItems.push({ item: mr.hier_path, seg: segs[segs.length - 1], depth: segs.length })
      const rootSeg = segs[0]
      const list = regionsByRoot.get(rootSeg)
      if (list) list.push(mr.hier_path)
      else regionsByRoot.set(rootSeg, [mr.hier_path])
    }
    const directLevels = groupByDepthAscending(directItems)
    const directHits = selectTopCmuFromLevels(directLevels, tokens, false)
    if (directHits.length > 0) {
      return directHits.map(path => ({ path }))
    }
    // `module_regions` may store depth-2 paths (`CMU_GPU/u_pll`) without a depth-1 `CMU_GPU` entry
    const rootItems: CmuCandidateItem<string>[] = Array.from(regionsByRoot.keys()).map(rootSeg => ({
      item: rootSeg,
      seg: rootSeg,
      depth: 1,
    }))
    const rootHits = selectTopCmuFromLevels(groupByDepthAscending(rootItems), tokens, false)
    if (rootHits.length > 0) {
      const out: DetectedCmuTarget[] = []
      for (const rootSeg of rootHits) {
        const members = regionsByRoot.get(rootSeg) || []
        if (members.length === 1 && members[0] === rootSeg) {
          out.push({ path: rootSeg })
        } else {
          for (const memberPath of members) {
            out.push({ path: memberPath, groupId: `cmu-top:${rootSeg}`, groupName: rootSeg })
          }
        }
      }
      if (out.length > 0) return out
    }
  }

  // 3. Hard Macro / Sub-block Macro fallback (e.g., TOP floorplan with a `CMU_TOP` subblock macro)
  if (opts.scene?.macros?.length) {
    const macroItems: CmuCandidateItem<string>[] = []
    for (const m of opts.scene.macros) {
      if (!m.inst_name) continue
      const segs = m.inst_name.split(sep).filter(Boolean)
      if (!segs.length) continue
      macroItems.push({ item: m.inst_name, seg: segs[segs.length - 1], depth: segs.length })
    }
    const macroHits = selectTopCmuFromLevels(groupByDepthAscending(macroItems), tokens, false)
    if (macroHits.length > 0) {
      return macroHits.map(path => ({ path, isMacro: true }))
    }
  }

  return []
}

export function detectAhbSramsFromScene(scene: FloorplanScene | null | undefined): AhbSramEntry[] {
  if (!scene?.macros?.length) return []
  const out: AhbSramEntry[] = []
  for (const m of scene.macros) {
    const attrs = m.attributes || {}
    const isAhb = Object.entries(attrs).some(([k, v]) => {
      const kl = k.toLowerCase()
      const vl = String(v ?? '').toLowerCase()
      if (kl.includes('ahb') && (v === true || vl === 'true' || vl === '1' || vl === 'y' || vl === 'yes' || vl.includes('ahb'))) {
        return true
      }
      if ((kl.includes('bus') || kl.includes('access') || kl.includes('interface')) && vl.includes('ahb')) {
        return true
      }
      return false
    })
    if (isAhb) {
      out.push({ inst_name: m.inst_name, master: m.master, note: '사내 속성 자동 감지 (AHB)' })
    }
  }
  return out
}

export interface ConfluencePublishOptions {
  include_overview: boolean
  include_bist: boolean
  include_datapath: boolean
  include_metrics: boolean
  include_memory_groups?: boolean
  include_instances: boolean
  include_cts_summary?: boolean
  include_step_progression?: boolean
  include_pins: boolean
  screenshot_layout: 'grid' | 'stack'
  proposal_id: string | null
  extra_artifact_ids: string[]
  title_suffix: string
  captured_snapshots: {
    filename: string
    caption: string
    mime_type: 'image/png' | 'image/webp'
    content_base64: string
    checklist_item_id?: string | null
  }[]
  live_review?: {
    overall_verdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
    summary_note: string
    checklist: ChecklistVerdict[]
    review_pins: ReviewPin[]
    datapaths: DatapathFlow[]
    ahb_sram_list: AhbSramEntry[]
    user_bounds?: UserFloorplanBound[]
    checklist_views?: Record<string, ChecklistViewConfig[]>
    custom_views?: ChecklistViewConfig[]
  } | null
  active_instances_summary: ConfluenceInstanceSummary[]
  cts_clocks_summary?: CtsClockSummary[]
  user_bounds_summary?: ConfluenceUserBoundSummary[]
}

const DEFAULT_CORPORATE_CHECKLIST_ITEMS: ChecklistTemplateItem[] = [
  {
    id: 'chk_data_chain_mem',
    title: 'Data chain에 맞게 Memory가 잘 배치되어 있는가',
    description: 'Data chain(입력 → 연산/로직 → 메모리 → 출력) 흐름에 맞게 Memory와 Instance 그룹이 역류·우회 없이 순서대로 배치되어 있는지 확인하고 근거를 작성합니다.',
    active: true,
  },
  {
    id: 'chk_bist_group_mem',
    title: 'Memory들은 BIST Group 별로 가깝게 잘 배치되어 있는가',
    description: '동일 Memory BIST Group 소속 SRAM들이 서로 가깝게 응집 배치되어 있는지(최대 이격 거리·분산 경고 여부) 확인하고 근거를 작성합니다.',
    active: true,
  },
  {
    id: 'chk_cmu_clock_skew',
    title: 'CMU는 Clock Skew가 최소화되게 배치가 잘 되어 있는가',
    description: 'CMU(Clock Management Unit)가 주요 클럭 도메인·하위 모듈·메모리까지의 배선 균형과 Clock Skew 최소화에 유리하게 배치되어 있는지 확인하고 근거를 작성합니다.',
    active: true,
  },
  {
    id: 'chk_async_ahb_sram',
    title: 'Async Bridge 포트 배치 및 AHB Bus Access 필요 SRAM 근접 배치 여부',
    description: 'Async Bridge들의 포트 배치가 적절한지, Async Bridge와 AHB Bus Access가 필요한 SRAM들이 포트에 가깝게 배치되었는지 확인합니다. AHB Access가 필요한 SRAM은 Memory List 정보를 함께 등록합니다.',
    active: true,
  },
  {
    id: 'chk_macro_screenshots',
    title: '각 Hard Macro 위치가 첨부된 Screenshot 첨부',
    description: 'Cell 뷰어에 각 Hard Macro(SRAM · Hard IP · Custom Macro · Sub-block)의 위치와 이름이 식별되도록 뷰를 구성합니다(+ 뷰 추가로 확대 뷰 구성 가능).',
    active: true,
  },
]

export const DEFAULT_TOP_CHECKLIST_ITEMS: ChecklistTemplateItem[] = DEFAULT_CORPORATE_CHECKLIST_ITEMS.map(x => ({ ...x }))
export const DEFAULT_SUBBLOCK_CHECKLIST_ITEMS: ChecklistTemplateItem[] = DEFAULT_CORPORATE_CHECKLIST_ITEMS.map(x => ({ ...x }))

export const DEFAULT_CTS_CHECKLIST_ITEMS: ChecklistTemplateItem[] = [
  {
    id: 'cts_bound_compliance',
    title: '[CTS] Floorplan Bound별 Clock Sink·Cell 이탈 여부 확인',
    description: '각 Floorplan Bound(FENCE · GUIDE · EXCLUSIVE · SOFT)에 소속된 Clock Sink 및 Clock Cell이 경계를 벗어나 배치되지 않았는지 확인합니다.',
    active: true,
  },
  {
    id: 'cts_depth_balance',
    title: '[CTS] Clock Cell Depth(Level) 균형 및 버퍼 체인 적절성',
    description: '각 Clock 도메인의 Root→ICG→Sink Depth(Level) 분포가 균일하고 과도한 버퍼 체인(Christmas Tree)이나 편중 구간이 없는지 확인합니다.',
    active: true,
  },
  {
    id: 'cts_routing_layout',
    title: '[CTS] Clock Routing 배치 (Trunk·Leaf · Metal Layer · NDR/Shield)',
    description: 'Clock Trunk/H-Tree 및 Leaf 배선의 상위 메탈 활용, 우회(Detour)/Snaking 여부, NDR·Shield 적용 상태를 확인합니다.',
    active: true,
  },
  {
    id: 'cts_skew_latency',
    title: '[CTS] Clock별 Sink Latency · Global/Local Skew · Macro CLK 분포',
    description: '각 Clock의 Insertion Delay(Latency), Global/Local Skew Outlier, Hard Macro(SRAM) CLK 핀의 Latency 균형을 확인합니다.',
    active: true,
  },
]

export interface MetricSlice {
  area: Record<string, string | number | null | undefined>
  vth: Record<string, string | number | null | undefined>
  drive: {
    drv_sub1x_pct?: string | number | null
    drv_d1_d3_pct?: string | number | null
    drv_d4_plus_pct?: string | number | null
    bins?: Record<string, string | number>
  }
}

export interface FloorplanMetricsData {
  upload_id: string
  version_id: string
  original_filename?: string
  process_label?: string
  root: MetricSlice
  instances: (MetricSlice & { path: string; name: string; depth: number })[]
}

export interface PlacementProposal {
  id: string
  entity_id?: string
  row_version?: number
  title: string
  note: string
  overrides: MacroOverride[]
  changed_count: number
  out_of_bounds_count: number
  overlap_count: number
  created_by?: string
  created_at?: string
}

export interface StepKpiSummary {
  std_cell_count?: number
  macro_count?: number
  sram_count?: number
  ignored_cell_count?: number
  die_area_um2?: number
  density_peak_pct?: number
  density_mean_pct?: number
  density_hotspot_bins?: number
  has_cell_pack?: boolean
  has_cell_name_pack?: boolean
  has_cts_pack?: boolean
  has_routing_pack?: boolean
  cell_pack_cell_count?: number
  cell_pack_total_bytes?: number
  cts_clock_count?: number
  cts_node_count?: number
  cts_sink_count?: number
  cts_max_depth?: number
  cts_worst_skew_ps?: number | null
  cts_out_of_bound_sinks?: number
  cts_routing_mode?: string | null
}

export interface SiblingStepSummary {
  id: string
  step: DesignStep
  eco_num?: string | null
  native_version_id?: string | null
  area_version_id?: string | null
  fp_ver: string
  tool_name?: string | null
  overall_verdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  open_action_pins: number
  has_cell_pack: boolean
  has_cell_name_pack?: boolean
  has_cts_pack: boolean
  has_routing_pack?: boolean
  linked_area_upload_id?: string | null
  step_kpi?: StepKpiSummary | null
  updated_at?: string | null
}

export interface FloorplanVersionSummary {
  id: string
  project_id: string
  block_id: string
  fp_ver: string
  prev_fp_ver?: string | null
  step?: DesignStep | string | null
  design_stage?: DesignStep | string | null
  tool_name?: string | null
  area_version_id?: string | null
  native_version_id?: string | null
  net_ver?: string | null
  revision?: string | null
  layout?: string | null
  eco_num?: string | null
  scope_kind: 'top' | 'subblock'
  title: string
  design_name: string
  master_artifact_id?: string | null
  linked_net_ver?: string | null
  linked_revision?: string | null
  linked_layout?: string | null
  linked_eco_num?: string | null
  linked_area_upload_id?: string | null
  stats: Record<string, number>
  step_kpi?: StepKpiSummary | null
  has_cell_pack?: boolean
  has_cell_name_pack?: boolean
  has_cts_pack?: boolean
  has_routing_pack?: boolean
  overall_verdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  open_action_pins: number
  created_at?: string
  updated_at?: string
}

export interface ConfluenceTargetConfig {
  space_key: string
  parent_page_id: string
  raw_url: string
}

export interface BlockFloorplanSettings {
  target_lvt_pct: number | null
}

export interface FloorplanWorkspaceData {
  project_id: string
  project_name: string
  artifact_table_ready: boolean
  storage_mode?: 'di_design_artifact' | 'temp_tracking_fallback' | 'unavailable' // [TEMP_ARTIFACT_FALLBACK]
  versions: FloorplanVersionSummary[]
  checklist_template: {
    top_items: ChecklistTemplateItem[]
    subblock_items: ChecklistTemplateItem[]
    copied_from?: ChecklistCopiedFrom | null
  }
  project_confluence: ConfluenceTargetConfig
  block_confluence: Record<string, ConfluenceTargetConfig>
  block_settings?: Record<string, BlockFloorplanSettings>
  available_area_uploads: {
    id: string
    block_id: string
    version_id: string
    original_filename: string
    process_label: string
    design_stage?: string | null
    step?: DesignStep | null
    created_at?: string
  }[]
  confluence_pat: { registered: boolean; revision: number; updated_at?: string | null }
}

export interface CellPackPartSummary {
  part_no: number
  artifact_id: string
  byte_length: number
}

export interface CellPackSummary {
  pack_id: string
  format_version: number
  design_stage?: string | null
  index_artifact_id: string
  parts: CellPackPartSummary[]
  cell_count: number
  ff_count?: number
  lat_count?: number
  total_bytes: number
  hier_depth: number
}

export type { CellNamePackSummary }

export interface FloorplanVersionDetail {
  fp_version: FloorplanVersionSummary
  scene: FloorplanScene | null
  compare_scene: FloorplanScene | null
  compare_fp_version?: (FloorplanVersionSummary & { cell_pack?: CellPackSummary | null; cell_name_pack?: CellNamePackSummary | null; cts_pack?: CtsPackSummary | null; routing_pack?: RoutingPackSummary | null }) | null
  cell_pack?: CellPackSummary | null
  cell_name_pack?: CellNamePackSummary | null
  cts_pack?: CtsPackSummary | null
  routing_pack?: RoutingPackSummary | null
  sibling_steps?: SiblingStepSummary[]
  attachments: { id: string; artifact_kind: string; view_name: string; title: string; caption: string; mime_type: string; byte_length: number; created_at?: string }[]
  review: {
    overall_verdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
    summary_note: string
    checklist: ChecklistVerdict[]
    review_pins: ReviewPin[]
    datapaths: DatapathFlow[]
    ahb_sram_list?: AhbSramEntry[]
    user_bounds?: UserFloorplanBound[]
    checklist_views?: Record<string, ChecklistViewConfig[]>
    custom_views?: ChecklistViewConfig[]
  }
  carried_over: { prev_fp_ver?: string | null; pins: ReviewPin[]; checklist_issues: ChecklistVerdict[] }
  proposals: PlacementProposal[]
  metrics: FloorplanMetricsData | null
  publishes: { id: string; publish_rev: number; title: string; space_key: string; parent_page_id: string; page_id: string; page_url?: string | null; attachment_count: number; total_attachment_bytes: number; created_at?: string }[]
}

export interface ConfluencePreviewData {
  title: string
  publish_rev: number
  space_key: string
  parent_page_id: string
  attachment_count: number
  total_attachment_bytes: number
  attachments: { filename: string; byte_length: number; comment: string }[]
  storage_xhtml: string
  standalone_html: string
}

export function orientedSize(width: number, height: number, orient: Orient): [number, number] {
  return orient === 'E' || orient === 'W' || orient === 'FE' || orient === 'FW' ? [height, width] : [width, height]
}

export function pin1Offset(width: number, height: number, orient: Orient): [number, number] {
  const [ow, oh] = orientedSize(width, height, orient)
  switch (orient) {
    case 'N': return [0, 0]
    case 'S': return [ow, oh]
    case 'FN': return [ow, 0]
    case 'FS': return [0, oh]
    case 'W': return [ow, 0]
    case 'E': return [0, oh]
    case 'FW': return [0, 0]
    case 'FE': return [ow, oh]
  }
}

export function flipOrientX(orient: Orient): Orient {
  const map: Record<Orient, Orient> = { N: 'FN', FN: 'N', S: 'FS', FS: 'S', E: 'FE', FE: 'E', W: 'FW', FW: 'W' }
  return map[orient]
}

export function flipOrientY(orient: Orient): Orient {
  const map: Record<Orient, Orient> = { N: 'FS', FS: 'N', S: 'FN', FN: 'S', E: 'FW', FW: 'E', W: 'FE', FE: 'W' }
  return map[orient]
}

export function rotateOrient90(orient: Orient): Orient {
  const map: Record<Orient, Orient> = { N: 'W', W: 'S', S: 'E', E: 'N', FN: 'FE', FE: 'FS', FS: 'FW', FW: 'FN' }
  return map[orient]
}

export function transformLocalPoint(
  u: number,
  v: number,
  width: number,
  height: number,
  orient: Orient,
  llx = 0,
  lly = 0,
): [number, number] {
  switch (orient) {
    case 'N': return [llx + u, lly + v]
    case 'S': return [llx + width - u, lly + height - v]
    case 'FN': return [llx + width - u, lly + v]
    case 'FS': return [llx + u, lly + height - v]
    case 'W': return [llx + height - v, lly + u]
    case 'E': return [llx + v, lly + width - u]
    case 'FW': return [llx + v, lly + u]
    case 'FE': return [llx + height - v, lly + width - u]
  }
}

export function polygonSignedArea(pts: [number, number][]): number {
  const n = pts.length
  if (n < 3) return 0
  let acc = 0
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i]
    const [x2, y2] = pts[(i + 1) % n]
    acc += x1 * y2 - x2 * y1
  }
  return 0.5 * acc
}

export function polygonArea(pts: [number, number][]): number {
  return Math.abs(polygonSignedArea(pts))
}

export function ensureCcw(pts: [number, number][]): [number, number][] {
  return pts.length >= 3 && polygonSignedArea(pts) < 0 ? [...pts].reverse() : [...pts]
}

export function simplifyPolygon(pts: [number, number][], eps = 1e-4): [number, number][] {
  const dedup: [number, number][] = []
  for (const [x, y] of pts) {
    const rx = Number(x.toFixed(4))
    const ry = Number(y.toFixed(4))
    if (!dedup.length || Math.abs(rx - dedup[dedup.length - 1][0]) > eps || Math.abs(ry - dedup[dedup.length - 1][1]) > eps) {
      dedup.push([rx, ry])
    }
  }
  while (dedup.length >= 2 && Math.abs(dedup[0][0] - dedup[dedup.length - 1][0]) <= eps && Math.abs(dedup[0][1] - dedup[dedup.length - 1][1]) <= eps) {
    dedup.pop()
  }
  if (dedup.length < 3) return dedup
  let out = dedup
  for (let pass = 0; pass < 3; pass++) {
    const n = out.length
    if (n < 3) break
    const nxt: [number, number][] = []
    for (let i = 0; i < n; i++) {
      const [ax, ay] = out[(i - 1 + n) % n]
      const [bx, by] = out[i]
      const [cx, cy] = out[(i + 1) % n]
      const abx = bx - ax, aby = by - ay
      const bcx = cx - bx, bcy = cy - by
      const cross = abx * bcy - aby * bcx
      const dot = abx * bcx + aby * bcy
      const scale = Math.max(Math.abs(abx) + Math.abs(aby), Math.abs(bcx) + Math.abs(bcy), 1)
      if (Math.abs(cross) <= eps * scale && dot >= -eps) continue
      nxt.push([bx, by])
    }
    if (nxt.length === out.length) break
    out = nxt
  }
  return out
}

export function macroWorldPolygon(m: Pick<MacroBox, 'llx' | 'lly' | 'width' | 'height' | 'orient' | 'polygon'>): [number, number][] {
  if (m.polygon && m.polygon.length >= 3) {
    return ensureCcw(m.polygon.map(([u, v]) => transformLocalPoint(u, v, m.width, m.height, m.orient, m.llx, m.lly)))
  }
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  return [[m.llx, m.lly], [m.llx + ow, m.lly], [m.llx + ow, m.lly + oh], [m.llx, m.lly + oh]]
}

function segIntersectStrict(a1: [number, number], a2: [number, number], b1: [number, number], b2: [number, number], eps = 1e-4): boolean {
  const ori = (p: [number, number], q: [number, number], r: [number, number]) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  const o1 = ori(a1, a2, b1), o2 = ori(a1, a2, b2)
  const o3 = ori(b1, b2, a1), o4 = ori(b1, b2, a2)
  return ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))
}

function distPointToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 <= 1e-12) return Math.hypot(px - ax, py - ay)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

export function pointInPolygon(px: number, py: number, poly: [number, number][], includeBoundary = true, eps = 0.01): boolean {
  const n = poly.length
  if (n < 3) return false
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    if (distPointToSeg(px, py, ax, ay, bx, by) <= eps) return includeBoundary
  }
  let inside = false
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if ((yi > py) !== (yj > py)) {
      const xInt = ((xj - xi) * (py - yi)) / (yj - yi) + xi
      if (px < xInt) inside = !inside
    }
  }
  return inside
}

export function largestInteriorRect(poly: [number, number][]): [number, number, number, number] {
  const n = poly.length
  if (n < 3) return [0, 0, 0, 0]
  const ys = [...new Set(poly.map(p => Number(p[1].toFixed(4))))].sort((a, b) => a - b)
  if (ys.length < 2) {
    const xs = poly.map(p => p[0])
    return [Math.min(...xs), ys[0], Math.max(...xs), ys[0]]
  }
  const slabs: { y0: number; y1: number; runs: [number, number][] }[] = []
  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = ys[si], y1 = ys[si + 1]
    if (y1 - y0 <= 1e-4) continue
    const ym = 0.5 * (y0 + y1)
    const hits: number[] = []
    for (let i = 0; i < n; i++) {
      const [ax, ay] = poly[i]
      const [bx, by] = poly[(i + 1) % n]
      if ((ay <= ym && ym < by) || (by <= ym && ym < ay)) {
        hits.push(ax + ((ym - ay) * (bx - ax)) / (by - ay))
      }
    }
    hits.sort((a, b) => a - b)
    const runs: [number, number][] = []
    for (let k = 0; k < hits.length - 1; k += 2) {
      if (hits[k + 1] - hits[k] > 1e-4) runs.push([hits[k], hits[k + 1]])
    }
    if (runs.length) slabs.push({ y0, y1, runs })
  }
  if (!slabs.length) {
    const xs = poly.map(p => p[0])
    return [Math.min(...xs), ys[0], Math.max(...xs), ys[ys.length - 1]]
  }
  let best: [number, number, number, number] = [slabs[0].runs[0][0], slabs[0].y0, slabs[0].runs[0][1], slabs[0].y1]
  let bestScore = -1
  for (let i = 0; i < slabs.length; i++) {
    const yLo = slabs[i].y0
    for (const [xa, xb] of slabs[i].runs) {
      let curL = xa, curR = xb
      for (let j = i; j < slabs.length; j++) {
        let bestW = 0
        let bestOv: [number, number] | null = null
        for (const [rx0, rx1] of slabs[j].runs) {
          const ol = Math.max(curL, rx0), orr = Math.min(curR, rx1)
          if (orr - ol > bestW) { bestW = orr - ol; bestOv = [ol, orr] }
        }
        if (!bestOv || bestW <= 1e-4) break
        curL = bestOv[0]; curR = bestOv[1]
        const yHi = slabs[j].y1
        const score = (curR - curL) * (yHi - yLo)
        if (score > bestScore) { bestScore = score; best = [curL, yLo, curR, yHi] }
      }
    }
  }
  return best
}

function polygonSelfIntersects(poly: [number, number][]): boolean {
  const n = poly.length
  if (n < 4) return false
  for (let i = 0; i < n; i++) {
    const a1 = poly[i], a2 = poly[(i + 1) % n]
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      if (segIntersectStrict(a1, a2, poly[j], poly[(j + 1) % n], 1e-4)) return true
    }
  }
  return false
}

export function offsetPolygonHalo(worldPts: [number, number][], haloUm: [number, number, number, number]): [number, number][] {
  const [hl, hb, hr, ht] = haloUm
  if (hl <= 0 && hb <= 0 && hr <= 0 && ht <= 0) return worldPts
  const pts = ensureCcw(simplifyPolygon(worldPts))
  const n = pts.length
  if (n < 3) return pts
  const lines: [number, number, number, number][] = []
  for (let i = 0; i < n; i++) {
    const [ax, ay] = pts[i]
    const [bx, by] = pts[(i + 1) % n]
    const dx = bx - ax, dy = by - ay
    const len = Math.hypot(dx, dy)
    if (len <= 1e-6) continue
    const nx = dy / len, ny = -dx / len
    const dist = Math.abs(nx) * (nx > 0 ? hr : hl) + Math.abs(ny) * (ny > 0 ? ht : hb)
    lines.push([ax + nx * dist, ay + ny * dist, dx / len, dy / len])
  }
  const m = lines.length
  if (m < 3) return pts
  const out: [number, number][] = []
  for (let i = 0; i < m; i++) {
    const [p1x, p1y, d1x, d1y] = lines[(i - 1 + m) % m]
    const [p2x, p2y, d2x, d2y] = lines[i]
    const denom = d1x * d2y - d1y * d2x
    if (Math.abs(denom) <= 1e-6) {
      out.push([Number(p2x.toFixed(4)), Number(p2y.toFixed(4))])
    } else {
      const t = ((p2x - p1x) * d2y - (p2y - p1y) * d2x) / denom
      out.push([Number((p1x + t * d1x).toFixed(4)), Number((p1y + t * d1y).toFixed(4))])
    }
  }
  const clean = simplifyPolygon(out)
  if (clean.length >= 3 && polygonSignedArea(clean) > polygonArea(pts) * 0.99 && !polygonSelfIntersects(clean)) {
    return clean
  }
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1])
  return [
    [Math.min(...xs) - hl, Math.min(...ys) - hb],
    [Math.max(...xs) + hr, Math.min(...ys) - hb],
    [Math.max(...xs) + hr, Math.max(...ys) + ht],
    [Math.min(...xs) - hl, Math.max(...ys) + ht],
  ]
}

export function polygonsOverlap(polyA: [number, number][], polyB: [number, number][], eps = 0.01): boolean {
  if (polyA.length < 3 || polyB.length < 3) return false
  let ax0 = Infinity, ax1 = -Infinity, ay0 = Infinity, ay1 = -Infinity
  for (const [x, y] of polyA) { if (x < ax0) ax0 = x; if (x > ax1) ax1 = x; if (y < ay0) ay0 = y; if (y > ay1) ay1 = y }
  let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity
  for (const [x, y] of polyB) { if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y }
  if (ax0 >= bx1 - eps || ax1 <= bx0 + eps || ay0 >= by1 - eps || ay1 <= by0 + eps) return false

  const na = polyA.length, nb = polyB.length
  for (let i = 0; i < na; i++) {
    const a1 = polyA[i], a2 = polyA[(i + 1) % na]
    for (let j = 0; j < nb; j++) {
      if (segIntersectStrict(a1, a2, polyB[j], polyB[(j + 1) % nb], eps * 0.1)) return true
    }
  }
  for (const [px, py] of polyA) if (pointInPolygon(px, py, polyB, false, eps)) return true
  for (const [px, py] of polyB) if (pointInPolygon(px, py, polyA, false, eps)) return true
  for (let i = 0; i < na; i++) {
    const mx = 0.5 * (polyA[i][0] + polyA[(i + 1) % na][0])
    const my = 0.5 * (polyA[i][1] + polyA[(i + 1) % na][1])
    if (pointInPolygon(mx, my, polyB, false, eps)) return true
  }
  for (let j = 0; j < nb; j++) {
    const mx = 0.5 * (polyB[j][0] + polyB[(j + 1) % nb][0])
    const my = 0.5 * (polyB[j][1] + polyB[(j + 1) % nb][1])
    if (pointInPolygon(mx, my, polyA, false, eps)) return true
  }
  const ra = largestInteriorRect(polyA)
  if (pointInPolygon(0.5 * (ra[0] + ra[2]), 0.5 * (ra[1] + ra[3]), polyB, false, eps)) return true
  const rb = largestInteriorRect(polyB)
  if (pointInPolygon(0.5 * (rb[0] + rb[2]), 0.5 * (rb[1] + rb[3]), polyA, false, eps)) return true
  return false
}

export interface EffectiveMacroBox extends MacroBox {
  locked: boolean
  changed: boolean
}

export function isMacroModified(orig: MacroBox, ov?: MacroOverride): boolean {
  if (!ov) return false
  if (Math.abs(ov.llx - orig.llx) > 1e-3 || Math.abs(ov.lly - orig.lly) > 1e-3 || ov.orient !== orig.orient) {
    return true
  }
  if (ov.halo_um && ov.halo_um.some((v, idx) => Math.abs(v - orig.halo_um[idx]) > 1e-3)) {
    return true
  }
  return false
}

export function evaluateSandboxState(scene: FloorplanScene, overrideMap: Map<string, MacroOverride>) {
  const [x0, y0, x1, y1] = scene.die_bbox
  const outOfBounds = new Set<string>()
  const overlapping = new Set<string>()
  let changedCount = 0
  let lockedCount = 0
  const effectiveMacros: EffectiveMacroBox[] = scene.macros.map(m => {
    const ov = overrideMap.get(m.inst_name)
    const changed = isMacroModified(m, ov)
    const locked = Boolean(ov?.locked)
    if (changed) changedCount++
    if (locked) lockedCount++
    return ov
      ? { ...m, llx: ov.llx, lly: ov.lly, orient: ov.orient, halo_um: ov.halo_um ?? m.halo_um, locked, changed }
      : { ...m, locked: false, changed: false }
  })

  const hasPolyDie = scene.die_polygon.length > 4
  const boxes = effectiveMacros.map(m => {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const urx = m.llx + ow
    const ury = m.lly + oh
    const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
    const worldPoly = macroWorldPolygon(m)
    if (hasPolyDie) {
      if (worldPoly.some(([px, py]) => !pointInPolygon(px, py, scene.die_polygon, true, 0.02))) {
        outOfBounds.add(m.inst_name)
      }
    } else if (m.llx < x0 - 0.01 || m.lly < y0 - 0.01 || urx > x1 + 0.01 || ury > y1 + 0.01) {
      outOfBounds.add(m.inst_name)
    }
    const [hl, hb, hr, ht] = m.halo_um
    const hasHalo = hl > 0 || hb > 0 || hr > 0 || ht > 0
    const haloPoly: [number, number][] = isPoly
      ? (hasHalo ? offsetPolygonHalo(worldPoly, m.halo_um) : worldPoly)
      : [[m.llx - hl, m.lly - hb], [urx + hr, m.lly - hb], [urx + hr, ury + ht], [m.llx - hl, ury + ht]]
    return { name: m.inst_name, ax0: m.llx - hl, ay0: m.lly - hb, ax1: urx + hr, ay1: ury + ht, isPoly, haloPoly }
  })

  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      if (a.ax0 < b.ax1 - 0.01 && a.ax1 > b.ax0 + 0.01 && a.ay0 < b.ay1 - 0.01 && a.ay1 > b.ay0 + 0.01) {
        if ((a.isPoly || b.isPoly) && !polygonsOverlap(a.haloPoly, b.haloPoly, 0.01)) continue
        overlapping.add(a.name)
        overlapping.add(b.name)
      }
    }
  }

  // Live recomputed BIST group spans
  const byGroup = new Map<string, MacroBox[]>()
  for (const m of effectiveMacros) {
    if (m.bist_group) {
      const arr = byGroup.get(m.bist_group) || []
      arr.push(m)
      byGroup.set(m.bist_group, arr)
    }
  }
  const diag = Math.max((x1 - x0) + (y1 - y0), 1)
  const liveBist: BistGroupSummary[] = [...byGroup.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([grp, members]) => {
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
    const centers: [number, number][] = []
    for (const m of members) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      bx0 = Math.min(bx0, m.llx); by0 = Math.min(by0, m.lly)
      bx1 = Math.max(bx1, m.llx + ow); by1 = Math.max(by1, m.lly + oh)
      centers.push([m.llx + ow * 0.5, m.lly + oh * 0.5])
    }
    let maxSpan = 0
    for (let i = 0; i < centers.length; i++) {
      for (let j = i + 1; j < centers.length; j++) {
        const d = Math.abs(centers[i][0] - centers[j][0]) + Math.abs(centers[i][1] - centers[j][1])
        if (d > maxSpan) maxSpan = d
      }
    }
    return {
      bist_group: grp,
      controller: members.find(m => m.bist_controller)?.bist_controller || null,
      member_count: members.length,
      bbox_um: [Number(bx0.toFixed(2)), Number(by0.toFixed(2)), Number(bx1.toFixed(2)), Number(by1.toFixed(2))],
      max_manhattan_span_um: Number(maxSpan.toFixed(1)),
      dispersed_warning: members.length > 1 && maxSpan / diag > 0.45,
    }
  })

  return { effectiveMacros, outOfBounds, overlapping, liveBist, changedCount, lockedCount }
}

export function generateClientTcl(
  scene: FloorplanScene,
  overrideMap: Map<string, MacroOverride>,
  format: 'innovus' | 'icc2' | 'csv',
  title: string,
  onlyChanged = false,
): string {
  const { outOfBounds, overlapping } = evaluateSandboxState(scene, overrideMap)
  if (format === 'csv') {
    const rows = ['inst_name,master,kind,bist_group,orig_llx_um,orig_lly_um,orig_orient,orig_halo_um,new_llx_um,new_lly_um,new_orient,new_halo_um,dx_um,dy_um,locked,changed']
    for (const m of scene.macros) {
      const ov = overrideMap.get(m.inst_name)
      const ch = isMacroModified(m, ov)
      if (onlyChanged && !ch) continue
      const nx = ov ? ov.llx : m.llx, ny = ov ? ov.lly : m.lly, no = ov ? ov.orient : m.orient
      const nh = ov?.halo_um ?? m.halo_um
      const dx = nx - m.llx, dy = ny - m.lly
      rows.push(`${m.inst_name},${m.master},${m.kind},${m.bist_group || ''},${m.llx.toFixed(3)},${m.lly.toFixed(3)},${m.orient},${m.halo_um.join('/')},${nx.toFixed(3)},${ny.toFixed(3)},${no},${nh.join('/')},${dx.toFixed(3)},${dy.toFixed(3)},${ov?.locked ? 'Y' : 'N'},${ch ? 'Y' : 'N'}`)
    }
    return rows.join('\n')
  }
  const lines = [
    `# Design Atlas — ${format === 'innovus' ? 'Cadence Innovus' : 'Synopsys ICC2 / FC'} Hard Macro Placement Script (SRAM / IP / Macro / Sub-block)`,
    `# Design: ${scene.design_name} | FP_VER: ${scene.fp_ver} | Proposal: ${title} | Mode: ${onlyChanged ? 'MODIFIED_ONLY' : 'ALL_HARD_MACROS'}`,
    `# Out-of-bounds: ${outOfBounds.size} | Overlaps: ${overlapping.size}`,
    '',
  ]
  for (const m of scene.macros) {
    const ov = overrideMap.get(m.inst_name)
    const ch = isMacroModified(m, ov)
    if (onlyChanged && !ch) continue
    const nx = ov ? ov.llx : m.llx, ny = ov ? ov.lly : m.lly, no = ov ? ov.orient : m.orient
    const nh = ov?.halo_um ?? m.halo_um
    const haloChanged = Boolean(ov?.halo_um && ov.halo_um.some((v, idx) => Math.abs(v - m.halo_um[idx]) > 1e-3))
    const hasHalo = nh.some(v => v > 0)
    if (format === 'innovus') {
      lines.push(`placeInstance {${m.inst_name}} ${nx.toFixed(4)} ${ny.toFixed(4)} ${no} -fixed ;# [${m.kind.toUpperCase()}]${ch ? ' MODIFIED' : ''}`)
      if (hasHalo || haloChanged) {
        lines.push(`deleteHaloFromBlock {${m.inst_name}}`)
        if (hasHalo) lines.push(`addHaloToBlock ${nh[0].toFixed(3)} ${nh[1].toFixed(3)} ${nh[2].toFixed(3)} ${nh[3].toFixed(3)} {${m.inst_name}}`)
      }
    } else {
      lines.push(
        `# [${m.kind.toUpperCase()}] ${m.master}${ch ? ' (MODIFIED)' : ''}`,
        `set _da_cell [get_cells -quiet {${m.inst_name}}]`,
        `if {[sizeof_collection $_da_cell] > 0} {`,
        `  set_attribute $_da_cell orientation ${DEF_TO_ICC2[no]}`,
        `  set_attribute $_da_cell origin {${nx.toFixed(4)} ${ny.toFixed(4)}}`,
        `  set_attribute $_da_cell physical_status fixed`,
      )
      if (hasHalo || haloChanged) {
        lines.push(`  remove_keepout_margins -quiet [get_keepout_margins -quiet -of_objects $_da_cell]`)
        if (hasHalo) lines.push(`  create_keepout_margin -type hard -outer {${nh[0].toFixed(3)} ${nh[1].toFixed(3)} ${nh[2].toFixed(3)} ${nh[3].toFixed(3)}} $_da_cell`)
      }
      lines.push(`}`)
    }
  }
  if (format === 'icc2') lines.push('unset -nocomplain _da_cell')
  return lines.join('\n') + '\n'
}

// Synthetic in-memory demo store for /?demo=1
const demoState: {
  patRegistered: boolean
  patRevision: number
  reviews: Record<string, FloorplanVersionDetail['review']>
  proposals: Record<string, PlacementProposal[]>
  publishes: Record<string, FloorplanVersionDetail['publishes']>
  confluenceCfg: Record<string, ConfluenceTargetConfig>
  blockSettings: Record<string, BlockFloorplanSettings>
  templates: Record<string, FloorplanWorkspaceData['checklist_template']>
  presetsInitialized: boolean
  personalPresets: ChecklistPreset[]
  sharedPresets: ChecklistPreset[]
  personalPresetRev: number
  sharedPresetRev: number
  viewerPresetsInitialized: boolean
  personalViewerPresets: ViewerPreset[]
  sharedViewerPresets: ViewerPreset[]
  personalViewerPresetRev: number
  sharedViewerPresetRev: number
  topPlans: Record<string, TopFloorplanPlan[]>
} = {
  patRegistered: true,
  patRevision: 1,
  reviews: {},
  proposals: {},
  publishes: {},
  confluenceCfg: {},
  blockSettings: {},
  templates: {},
  presetsInitialized: false,
  personalPresets: [],
  sharedPresets: [],
  personalPresetRev: 1,
  sharedPresetRev: 1,
  viewerPresetsInitialized: false,
  personalViewerPresets: [],
  sharedViewerPresets: [],
  personalViewerPresetRev: 1,
  sharedViewerPresetRev: 1,
  topPlans: {},
}

function ensureDemoPresets() {
  if (demoState.presetsInitialized) return
  demoState.presetsInitialized = true
  const now = new Date().toISOString()
  const stdItems: ChecklistTemplateItem[] = [
    ...DEFAULT_SUBBLOCK_CHECKLIST_ITEMS.map(x => ({ ...x })),
    ...DEFAULT_CTS_CHECKLIST_ITEMS.map(x => ({ ...x })),
    {
      id: 'std_power_grid_halo',
      title: 'Hard Macro 주변 Power Mesh · Halo 간격 적절성 확인',
      description: '고전류 SRAM 및 Hard IP 주변 Keepout Halo와 IR-drop 취약 채널 간격이 확보되어 있는지 확인합니다.',
      active: true,
    },
  ]
  const stdViews: Record<string, ChecklistViewConfig[]> = {
    chk_data_chain_mem: [
      {
        id: 'v1',
        caption: 'Data chain · 기본 그룹 패턴',
        colorBy: 'kind',
        layers: { density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: true, reviewPins: false, diffOverlay: false },
        moduleLayers: [],
        groupRules: [
          { groupId: 'std-dc-1', groupName: 'L1 / Input', color: '#2f7ed8', order: 0, patterns: ['*l1*'], target: 'both' },
          { groupId: 'std-dc-2', groupName: 'ALU / Core', color: '#e0663a', order: 1, patterns: ['*alu*'], target: 'instance' },
          { groupId: 'std-dc-3', groupName: 'TEX / Output', color: '#2a9d6f', order: 2, patterns: ['*tex*'], target: 'both' },
        ],
        highlightAhb: false,
        zoom: 1,
        panX: 0,
        panY: 0,
        cellOpacity: 1,
        cellBlurStrength: 1,
        cellLabelMode: 'auto',
      },
    ],
  }
  demoState.sharedPresets = [
    {
      id: 'demo-shared-std-cts',
      scope: 'shared',
      name: 'SoC Sub-block 표준 + CTS + DataChain 패턴',
      description: '사내 기본 5항목 + CTS 4항목 + Power Mesh 확인 및 Data Chain 와일드카드 패턴이 포함된 팀 표준 프리셋입니다.',
      scope_kind: 'both',
      checklist_template: {
        top_items: DEFAULT_TOP_CHECKLIST_ITEMS.map(x => ({ ...x })),
        subblock_items: stdItems,
      },
      checklist_views: stdViews,
      custom_views: [],
      ahb_sram_list: [],
      summary: summarizeChecklistViewsClient(stdViews, [], []),
      design_stripped: true,
      created_by: 'SoC 방법론팀',
      updated_by: 'SoC 방법론팀',
      created_at: now,
      updated_at: now,
    },
  ]
  demoState.personalPresets = []
}

function ensureDemoViewerPresets() {
  if (demoState.viewerPresetsInitialized) return
  demoState.viewerPresetsInitialized = true
  const now = new Date().toISOString()

  const bistView: ViewerPresetViewEntry = {
    title: 'BIST 그룹 점검',
    inspector_tab: 'layout',
    cts_panel_tab: 'overview',
    config: {
      id: 'vp-bist-1',
      caption: 'BIST 그룹 점검',
      colorBy: 'bist',
      layers: {
        cellOutline: true,
        density: false,
        halo: true,
        bounds: true,
        notches: true,
        labels: true,
        pins: true,
        pinLabels: false,
        datapaths: false,
        reviewPins: false,
        diffOverlay: false,
      },
      densityMap: 'off',
      moduleLayers: [],
      selectedModule: '',
      selectedInst: '',
      selectedBistGroup: '',
      highlightAhb: false,
      zoom: 1,
      panX: 0,
      panY: 0,
      cellOpacity: 1,
      cellBlurStrength: 1,
      cellLabelMode: 'auto',
    },
  }

  const densityView: ViewerPresetViewEntry = {
    title: 'Cell Density · Halo',
    inspector_tab: 'layout',
    cts_panel_tab: 'overview',
    config: {
      id: 'vp-density-1',
      caption: 'Cell Density · Halo',
      colorBy: 'kind',
      layers: {
        cellOutline: true,
        density: true,
        halo: true,
        bounds: true,
        notches: true,
        labels: false,
        pins: true,
        pinLabels: false,
        datapaths: false,
        reviewPins: false,
        diffOverlay: false,
      },
      densityMap: 'cell_fc',
      moduleLayers: [],
      selectedModule: '',
      selectedInst: '',
      selectedBistGroup: '',
      highlightAhb: false,
      zoom: 1,
      panX: 0,
      panY: 0,
      cellOpacity: 1,
      cellBlurStrength: 1,
      cellLabelMode: 'auto',
    },
  }

  const normalView: ViewerPresetViewEntry = {
    title: '기본 Floorplan',
    inspector_tab: 'layout',
    cts_panel_tab: 'overview',
    config: {
      id: 'vp-normal-1',
      caption: '기본 Floorplan',
      colorBy: 'kind',
      layers: {
        cellOutline: true,
        density: false,
        halo: true,
        bounds: true,
        notches: true,
        labels: false,
        pins: true,
        pinLabels: false,
        datapaths: false,
        reviewPins: false,
        diffOverlay: true,
      },
      densityMap: 'off',
      moduleLayers: [],
      selectedModule: '',
      selectedInst: '',
      selectedBistGroup: '',
      highlightAhb: false,
      zoom: 1,
      panX: 0,
      panY: 0,
      cellOpacity: 1,
      cellBlurStrength: 1,
      cellLabelMode: 'auto',
    },
  }

  const multiViews = [normalView, bistView, densityView]
  demoState.sharedViewerPresets = [
    {
      id: 'demo-vp-bist',
      scope: 'shared',
      preset_kind: 'single',
      name: 'BIST 그룹 + Macro 레이블',
      description: 'Memory BIST 그룹 색상과 매크로 이름·Halo를 함께 확인하는 기본 뷰입니다.',
      views: [bistView],
      active_view_index: 0,
      summary: summarizeViewerPresetViews([bistView]),
      design_stripped: true,
      created_by: 'SoC 방법론팀',
      updated_by: 'SoC 방법론팀',
      created_at: now,
      updated_at: now,
    },
    {
      id: 'demo-vp-density',
      scope: 'shared',
      preset_kind: 'single',
      name: 'Cell Density 집중 점검',
      description: 'Std-cell 밀도 맵과 Halo/Bounds를 켜고 혼잡 채널을 확인합니다.',
      views: [densityView],
      active_view_index: 0,
      summary: summarizeViewerPresetViews([densityView]),
      design_stripped: true,
      created_by: 'SoC 방법론팀',
      updated_by: 'SoC 방법론팀',
      created_at: now,
      updated_at: now,
    },
    {
      id: 'demo-vp-3tab-workspace',
      scope: 'shared',
      preset_kind: 'tabset',
      name: '3탭 기본 분석 세트 (기본 · BIST · 밀도)',
      description: '기본 도면, BIST 그룹, Cell Density 3개 Window 탭을 한 번에 열어 비교합니다.',
      views: multiViews,
      active_view_index: 0,
      summary: summarizeViewerPresetViews(multiViews),
      design_stripped: true,
      created_by: 'SoC 방법론팀',
      updated_by: 'SoC 방법론팀',
      created_at: now,
      updated_at: now,
    },
  ]
  demoState.personalViewerPresets = []
}

const DEMO_STEP_PROFILE: Record<string, {
  cellScale: number
  densityBoost: number
  ctsAreaPct: number
  lvtDelta: number
  slvtDelta: number
  ctsBuffers: number
  ctsSkewPs: number | null
  ctsOob: number
}> = {
  syn: { cellScale: 0.94, densityBoost: -6, ctsAreaPct: 0.0, lvtDelta: -4.2, slvtDelta: -2.0, ctsBuffers: 0, ctsSkewPs: null, ctsOob: 0 },
  place: { cellScale: 1.0, densityBoost: 0, ctsAreaPct: 0.0, lvtDelta: -1.8, slvtDelta: -0.9, ctsBuffers: 0, ctsSkewPs: null, ctsOob: 0 },
  cts: { cellScale: 1.05, densityBoost: 4, ctsAreaPct: 4.1, lvtDelta: 0.0, slvtDelta: 0.0, ctsBuffers: 1840, ctsSkewPs: 34.2, ctsOob: 18 },
  psyn: { cellScale: 1.11, densityBoost: 8, ctsAreaPct: 4.35, lvtDelta: 3.1, slvtDelta: 1.4, ctsBuffers: 1920, ctsSkewPs: 29.8, ctsOob: 11 },
  route: { cellScale: 1.12, densityBoost: 9, ctsAreaPct: 4.4, lvtDelta: 3.4, slvtDelta: 1.6, ctsBuffers: 1945, ctsSkewPs: 31.5, ctsOob: 9 },
  route_opt: { cellScale: 1.15, densityBoost: 11, ctsAreaPct: 4.52, lvtDelta: 5.2, slvtDelta: 2.3, ctsBuffers: 2010, ctsSkewPs: 24.6, ctsOob: 4 },
  chip_finish: { cellScale: 1.16, densityBoost: 12, ctsAreaPct: 4.55, lvtDelta: 5.4, slvtDelta: 2.4, ctsBuffers: 2018, ctsSkewPs: 24.1, ctsOob: 4 },
  eco00: { cellScale: 1.165, densityBoost: 12, ctsAreaPct: 4.56, lvtDelta: 5.5, slvtDelta: 2.4, ctsBuffers: 2022, ctsSkewPs: 23.8, ctsOob: 3 },
  eco01: { cellScale: 1.17, densityBoost: 13, ctsAreaPct: 4.58, lvtDelta: 5.6, slvtDelta: 2.5, ctsBuffers: 2028, ctsSkewPs: 22.9, ctsOob: 2 },
  eco02: { cellScale: 1.175, densityBoost: 13, ctsAreaPct: 4.6, lvtDelta: 5.8, slvtDelta: 2.6, ctsBuffers: 2034, ctsSkewPs: 22.1, ctsOob: 1 },
}

function getDemoStageProfile(stage: string) {
  return DEMO_STEP_PROFILE[stage] || DEMO_STEP_PROFILE.chip_finish
}

function buildDemoVtDensityGrids(
  gridSize: number,
  lvtDelta: number,
  isTop: boolean,
): Record<'lvt' | 'rvt' | 'hvt' | 'lvt_llp' | 'rvt_llp' | 'hvt_llp', number[]> {
  const n = gridSize * gridSize
  const lvt = new Array<number>(n)
  const rvt = new Array<number>(n)
  const hvt = new Array<number>(n)
  const lvt_llp = new Array<number>(n)
  const rvt_llp = new Array<number>(n)
  const hvt_llp = new Array<number>(n)
  for (let i = 0; i < n; i++) {
    const gx = i % gridSize
    const gy = Math.floor(i / gridSize)
    const nx = (gx + 0.5) / gridSize
    const ny = (gy + 0.5) / gridSize
    // Realistic std-cell-only 6-class Vth distribution (regular + LLP, mutually exclusive summing to 100%):
    // - High regular-LVT hotspot around ALU critical core
    // - Warm LVT_LLP-heavy pocket near L1/datapath
    // - Distinct RVT / RVT_LLP mid-bands and HVT / HVT_LLP quiet outer corners
    const aluDist = Math.hypot((nx - 0.52) / 0.21, (ny - 0.56) / 0.21)
    const aluHot = Math.exp(-aluDist * aluDist)
    const l1Dist = Math.hypot((nx - 0.26) / 0.20, (ny - 0.64) / 0.20)
    const l1Warm = Math.exp(-l1Dist * l1Dist)
    const hvtCornerDist = Math.hypot((nx - 0.84) / 0.34, (ny - 0.18) / 0.34)
    const hvtPocket = Math.exp(-hvtCornerDist * hvtCornerDist)
    const rvtLlpDist = Math.hypot((nx - 0.72) / 0.28, (ny - 0.72) / 0.28)
    const rvtLlpPocket = Math.exp(-rvtLlpDist * rvtLlpDist)
    const edgeDist = Math.min(nx, 1 - nx, ny, 1 - ny)
    const rawLvt = isTop
      ? 10 + 48 * aluHot + 18 * l1Warm + lvtDelta * 0.7
      : 8 + 64 * aluHot + 20 * l1Warm + lvtDelta * 0.7
    const lvtTotal = Math.max(4, Math.min(86, Math.round(rawLvt)))
    const rem = 100 - lvtTotal
    const hvtShare = Math.max(0.08, Math.min(0.84, 0.16 + 0.58 * hvtPocket + (1 - Math.min(1, edgeDist * 3.4)) * 0.22 - aluHot * 0.18))
    const hvtTotal = Math.min(rem, Math.round(rem * hvtShare))
    const rvtTotal = Math.max(0, rem - hvtTotal)

    // Split each family into regular vs LLP while keeping total family ratio exact
    const lvtLlpShare = Math.max(0.14, Math.min(0.72, 0.34 + 0.34 * l1Warm - 0.20 * aluHot))
    const lvtLlpVal = Math.min(lvtTotal, Math.round(lvtTotal * lvtLlpShare))
    const lvtRegVal = Math.max(0, lvtTotal - lvtLlpVal)

    const rvtLlpShare = Math.max(0.16, Math.min(0.68, 0.26 + 0.38 * rvtLlpPocket))
    const rvtLlpVal = Math.min(rvtTotal, Math.round(rvtTotal * rvtLlpShare))
    const rvtRegVal = Math.max(0, rvtTotal - rvtLlpVal)

    const hvtLlpShare = Math.max(0.18, Math.min(0.66, 0.28 + 0.32 * hvtPocket))
    const hvtLlpVal = Math.min(hvtTotal, Math.round(hvtTotal * hvtLlpShare))
    const hvtRegVal = Math.max(0, hvtTotal - hvtLlpVal)

    lvt[i] = lvtRegVal
    lvt_llp[i] = lvtLlpVal
    rvt[i] = rvtRegVal
    rvt_llp[i] = rvtLlpVal
    hvt[i] = hvtRegVal
    hvt_llp[i] = hvtLlpVal
  }
  return { lvt, rvt, hvt, lvt_llp, rvt_llp, hvt_llp }
}

function buildDemoDriveDensityGrids(
  gridSize: number,
  densityBoost: number,
  isTop: boolean,
): Record<'sub1x' | 'd1_d3' | 'd4_plus', number[]> {
  const n = gridSize * gridSize
  const sub1x = new Array<number>(n)
  const d1_d3 = new Array<number>(n)
  const d4_plus = new Array<number>(n)
  const stageShift = Math.max(-4, Math.min(8, Math.round(densityBoost * 0.35)))
  for (let i = 0; i < n; i++) {
    const gx = i % gridSize
    const gy = Math.floor(i / gridSize)
    const nx = (gx + 0.5) / gridSize
    const ny = (gy + 0.5) / gridSize
    // Realistic std-cell-only Drive Strength distribution (Sub-1x <D1 / D1~D3 / D4+ >=D4):
    // - High-drive (D4+) hotspot around ALU critical datapath & clock-spine corridor (26..56% D4+)
    // - Secondary warm D4+ pocket along L1/interface bus drivers (16..28% D4+)
    // - Sub-1x (<D1) low-power pocket in non-critical control & lower/outer regions (16..38% Sub-1x)
    const aluDist = Math.hypot((nx - 0.54) / 0.20, (ny - 0.55) / 0.19)
    const aluHot = Math.exp(-aluDist * aluDist)
    const busDist = Math.hypot((nx - 0.30) / 0.18, (ny - 0.62) / 0.22)
    const busWarm = Math.exp(-busDist * busDist)
    const sub1xDist = Math.hypot((nx - 0.80) / 0.30, (ny - 0.22) / 0.28)
    const sub1xPocket = Math.exp(-sub1xDist * sub1xDist)
    const warpDist = Math.hypot((nx - 0.25) / 0.24, (ny - 0.25) / 0.22)
    const warpLow = Math.exp(-warpDist * warpDist)
    const rawD4 = isTop
      ? 6 + 34 * aluHot + 14 * busWarm + stageShift
      : 5 + 45 * aluHot + 15 * busWarm + stageShift
    const d4Val = Math.max(2, Math.min(62, Math.round(rawD4)))
    const rem = 100 - d4Val
    const rawSub1x = 6 + 26 * sub1xPocket + 14 * warpLow - 8 * aluHot
    const sub1xVal = Math.max(2, Math.min(rem - 12, Math.round(rawSub1x)))
    const d1d3Val = Math.max(0, rem - sub1xVal)
    sub1x[i] = sub1xVal
    d1_d3[i] = d1d3Val
    d4_plus[i] = d4Val
  }
  return { sub1x, d1_d3, d4_plus }
}

function buildDemoScene(
  isTop: boolean,
  blockName: string,
  fpVer: string,
  step: DesignStep = 'cts',
  meta?: { net_ver?: string; revision?: string; layout?: 'PRE' | 'POST'; eco_num?: string; revShift?: number },
): FloorplanScene {
  const prof = getDemoStageProfile(step)
  if (isTop) {
    return {
      schema_version: 1,
      scope_kind: 'top',
      design_name: blockName,
      fp_ver: fpVer,
      prev_fp_ver: null,
      design_stage: step,
      tool_name: 'fc',
      net_ver: meta?.net_ver || 'NET_02',
      revision: meta?.revision || 'rev2',
      layout: meta?.layout || 'POST',
      eco_num: meta?.eco_num || step,
      die_bbox: [0, 0, 2400, 1800],
      die_polygon: [[0, 0], [2400, 0], [2400, 1800], [0, 1800]],
      macros: [
        {
          inst_name: 'u_cpu_core', master: 'CPU_CORE', kind: 'subblock', llx: 120, lly: 920, width: 920, height: 760, orient: 'N', status: 'FIXED', halo_um: [15, 15, 15, 15],
          polygon: [[0, 0], [920, 0], [920, 520], [700, 520], [700, 760], [0, 760]],
        },
        {
          inst_name: 'u_gpu_shader', master: 'GPU_SHADER', kind: 'subblock', llx: 1120, lly: 360, width: 1140, height: 1320, orient: 'N', status: 'FIXED', halo_um: [15, 15, 15, 15],
          polygon: [[340, 0], [1140, 0], [1140, 1320], [0, 1320], [0, 360], [340, 360]],
        },
        { inst_name: 'u_npu_tile', master: 'NPU_TILE', kind: 'subblock', llx: 120, lly: 120, width: 920, height: 700, orient: 'FN', status: 'FIXED', halo_um: [15, 15, 15, 15] },
        { inst_name: 'u_ddr_phy_0', master: 'DDR5_PHY', kind: 'ip', llx: 1140, lly: 90, width: 520, height: 220, orient: 'N', status: 'FIXED', halo_um: [20, 20, 20, 20] },
        { inst_name: 'u_ddr_phy_1', master: 'DDR5_PHY', kind: 'ip', llx: 1720, lly: 90, width: 520, height: 220, orient: 'FN', status: 'FIXED', halo_um: [20, 20, 20, 20] },
        { inst_name: 'u_sys_pll', master: 'PLL_CORE', kind: 'ip', llx: 1140, lly: 380, width: 260, height: 240, orient: 'N', status: 'FIXED', halo_um: [30, 30, 30, 30] },
      ],
      pins: [
        { name: 'clk_ref_i', direction: 'INPUT', x: 0, y: 900, side: 'L' },
        { name: 'pcie_rx[0]', direction: 'INPUT', x: 0, y: 450, side: 'L' },
        { name: 'ddr_dq[0]', direction: 'INOUT', x: 1400, y: 0, side: 'B' },
        { name: 'dp_tx[0]', direction: 'OUTPUT', x: 2400, y: 1200, side: 'R' },
      ],
      regions: [{ name: 'TOP_CHANNEL_SPINE', kind: 'region', points: [[1050, 100], [1110, 100], [1110, 1700], [1050, 1700]] }],
      density_grid_size: 16,
      density_grid: Array.from({ length: 256 }, (_, i) => Math.max(8, Math.min(95, ((i * 17) % 45) + 15 + prof.densityBoost))),
      vt_density_grids: buildDemoVtDensityGrids(16, prof.lvtDelta, true),
      drive_density_grids: buildDemoDriveDensityGrids(16, prof.densityBoost, true),
      module_regions: [],
      bist_summary: [],
      top_bus_links: [
        {
          id: 'def_bus_1',
          bus_name: 'AHB_CPU_GPU',
          protocol: 'AHB',
          src_inst: 'u_cpu_core',
          dst_inst: 'u_gpu_shader',
          bit_width: 128,
          src_local_xy: [920, 340],
          dst_local_xy: [0, 880],
          src_span: [920, 260, 920, 420],
          dst_span: [0, 800, 0, 960],
          src_side: 'R',
          dst_side: 'L',
          src_pins: ['ahb_cpu_gpu_haddr[31:0]', 'ahb_cpu_gpu_hwdata[31:0]', 'ahb_cpu_gpu_hrdata[31:0]', 'ahb_cpu_gpu_htrans[1:0]', 'ahb_cpu_gpu_hready'],
          dst_pins: ['ahb_cpu_gpu_haddr[31:0]', 'ahb_cpu_gpu_hwdata[31:0]', 'ahb_cpu_gpu_hrdata[31:0]', 'ahb_cpu_gpu_htrans[1:0]', 'ahb_cpu_gpu_hready'],
          source: 'def_net',
        },
        {
          id: 'def_bus_2',
          bus_name: 'AHB_CPU_NPU',
          protocol: 'AHB',
          src_inst: 'u_cpu_core',
          dst_inst: 'u_npu_tile',
          bit_width: 96,
          src_local_xy: [460, 0],
          dst_local_xy: [460, 700],
          src_span: [380, 0, 540, 0],
          dst_span: [380, 700, 540, 700],
          src_side: 'B',
          dst_side: 'T',
          src_pins: ['ahb_cpu_npu_haddr[31:0]', 'ahb_cpu_npu_hwdata[31:0]', 'ahb_cpu_npu_hrdata[31:0]', 'ahb_cpu_npu_hsel'],
          dst_pins: ['ahb_cpu_npu_haddr[31:0]', 'ahb_cpu_npu_hwdata[31:0]', 'ahb_cpu_npu_hrdata[31:0]', 'ahb_cpu_npu_hsel'],
          source: 'def_net',
        },
        {
          id: 'def_bus_3',
          bus_name: 'AXI_GPU_DDR0',
          protocol: 'AXI',
          src_inst: 'u_gpu_shader',
          dst_inst: 'u_ddr_phy_0',
          bit_width: 256,
          src_local_xy: [520, 0],
          dst_local_xy: [260, 220],
          src_span: [420, 0, 620, 0],
          dst_span: [180, 220, 340, 220],
          src_side: 'B',
          dst_side: 'T',
          src_pins: ['axi_ddr0_awaddr[39:0]', 'axi_ddr0_wdata[127:0]', 'axi_ddr0_rdata[127:0]'],
          dst_pins: ['axi_ddr0_awaddr[39:0]', 'axi_ddr0_wdata[127:0]', 'axi_ddr0_rdata[127:0]'],
          source: 'def_net',
        },
        {
          id: 'def_bus_4',
          bus_name: 'AXI_GPU_DDR1',
          protocol: 'AXI',
          src_inst: 'u_gpu_shader',
          dst_inst: 'u_ddr_phy_1',
          bit_width: 256,
          src_local_xy: [920, 0],
          dst_local_xy: [260, 220],
          src_span: [820, 0, 1020, 0],
          dst_span: [180, 220, 340, 220],
          src_side: 'B',
          dst_side: 'T',
          src_pins: ['axi_ddr1_awaddr[39:0]', 'axi_ddr1_wdata[127:0]', 'axi_ddr1_rdata[127:0]'],
          dst_pins: ['axi_ddr1_awaddr[39:0]', 'axi_ddr1_wdata[127:0]', 'axi_ddr1_rdata[127:0]'],
          source: 'def_net',
        },
        {
          id: 'def_bus_5',
          bus_name: 'AXI_NPU_GPU_DMA',
          protocol: 'AXI',
          src_inst: 'u_npu_tile',
          dst_inst: 'u_gpu_shader',
          bit_width: 192,
          src_local_xy: [0, 420],
          dst_local_xy: [0, 520],
          src_span: [0, 350, 0, 490],
          dst_span: [0, 450, 0, 590],
          src_side: 'L',
          dst_side: 'L',
          src_pins: ['axi_npu_gpu_awaddr[31:0]', 'axi_npu_gpu_wdata[127:0]', 'axi_npu_gpu_rdata[127:0]'],
          dst_pins: ['axi_npu_gpu_awaddr[31:0]', 'axi_npu_gpu_wdata[127:0]', 'axi_npu_gpu_rdata[127:0]'],
          source: 'def_net',
        },
        {
          id: 'def_bus_6',
          bus_name: 'APB_CPU_PLL_CFG',
          protocol: 'APB',
          src_inst: 'u_cpu_core',
          dst_inst: 'u_sys_pll',
          bit_width: 48,
          src_local_xy: [920, 110],
          dst_local_xy: [0, 120],
          src_span: [920, 80, 920, 140],
          dst_span: [0, 90, 0, 150],
          src_side: 'R',
          dst_side: 'L',
          src_pins: ['apb_pll_paddr[15:0]', 'apb_pll_pwdata[31:0]', 'apb_pll_psel'],
          dst_pins: ['apb_pll_paddr[15:0]', 'apb_pll_pwdata[31:0]', 'apb_pll_psel'],
          source: 'def_net',
        },
        {
          id: 'def_bus_7',
          bus_name: 'CLK_SYS_DIST',
          protocol: 'CLK',
          src_inst: 'u_sys_pll',
          dst_inst: 'u_cpu_core',
          bit_width: 4,
          src_local_xy: [130, 240],
          dst_local_xy: [820, 0],
          src_side: 'T',
          dst_side: 'B',
          src_pins: ['clk_cpu_out', 'clk_bus_out'],
          dst_pins: ['clk_cpu_in', 'clk_bus_in'],
          source: 'def_net',
        },
      ],
      stats: { die_width_um: 2400, die_height_um: 1800, macro_count: 6, sram_count: 0, bist_group_count: 0, pin_count: 4, std_cell_count: Math.round(48000 * prof.cellScale), top_bus_link_count: 7, top_bus_net_count: 980 },
    }
  }
  const shift = meta?.revShift ?? 0
  const scale = prof.cellScale
  const sub: FloorplanScene = {
    schema_version: 1,
    scope_kind: 'subblock',
    design_name: blockName,
    fp_ver: fpVer,
    prev_fp_ver: null,
    design_stage: step,
    tool_name: 'fc',
    net_ver: meta?.net_ver || 'NET_02',
    revision: meta?.revision || 'rev2',
    layout: meta?.layout || 'POST',
    eco_num: meta?.eco_num || step,
    die_bbox: [0, 0, 1200, 900],
    die_polygon: [[0, 0], [1200, 0], [1200, 900], [0, 900]],
    macros: [
      { inst_name: 'u_l1/sram_tag_0', master: 'SRAM_256x64', kind: 'sram', llx: 60, lly: 640, width: 150, height: 190, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6], bist_group: 'MBIST_G0', bist_controller: 'u_mbist_0', hier_prefix: 'u_l1' },
      { inst_name: 'u_l1/sram_tag_1', master: 'SRAM_256x64', kind: 'sram', llx: 230, lly: 640, width: 150, height: 190, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6], bist_group: 'MBIST_G0', bist_controller: 'u_mbist_0', hier_prefix: 'u_l1' },
      { inst_name: 'u_l1/sram_data_0', master: 'SRAM_512x128', kind: 'sram', llx: 60, lly: 380, width: 180, height: 220, orient: 'N', status: 'FIXED', halo_um: [8, 8, 8, 8], bist_group: 'MBIST_G0', bist_controller: 'u_mbist_0', hier_prefix: 'u_l1' },
      { inst_name: 'u_tex/sram_buf_0', master: 'SRAM_512x128', kind: 'sram', llx: 940, lly: 610, width: 190, height: 220, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8], bist_group: 'MBIST_G1', bist_controller: 'u_mbist_1', hier_prefix: 'u_tex' },
      { inst_name: 'u_tex/sram_buf_1', master: 'SRAM_512x128', kind: 'sram', llx: 940, lly: 350, width: 190, height: 220, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8], bist_group: 'MBIST_G1', bist_controller: 'u_mbist_1', hier_prefix: 'u_tex' },
      { inst_name: 'u_warp/rf_bank_0', master: 'RF_128x64', kind: 'sram', llx: 420, lly: 90, width: 130, height: 140, orient: 'N', status: 'FIXED', halo_um: [5, 5, 5, 5], bist_group: 'MBIST_G2', bist_controller: 'u_mbist_2', hier_prefix: 'u_warp' },
      { inst_name: 'u_warp/rf_bank_1', master: 'RF_128x64', kind: 'sram', llx: 960 + shift, lly: 90, width: 130, height: 140, orient: 'S', status: 'FIXED', halo_um: [5, 5, 5, 5], bist_group: 'MBIST_G2', bist_controller: 'u_mbist_2', hier_prefix: 'u_warp' },
      { inst_name: 'u_clk/pll_core', master: 'PLL_FRAC_N', kind: 'ip', llx: 60, lly: 90, width: 160, height: 150, orient: 'N', status: 'FIXED', halo_um: [20, 20, 20, 20], hier_prefix: 'u_clk' },
      {
        inst_name: 'u_phy/serdes_lane0', master: 'SERDES_RXTX', kind: 'ip', llx: 460, lly: 710, width: 210, height: 120, orient: 'FN', status: 'FIXED', halo_um: [15, 15, 15, 15], hier_prefix: 'u_phy',
        polygon: [[0, 0], [210, 0], [210, 62], [115, 62], [115, 120], [0, 120]],
      },
      {
        inst_name: 'u_sec/aes_crypto_macro', master: 'AES_CRYPTO_HARD', kind: 'macro', llx: 710, lly: 700, width: 170, height: 130, orient: 'N', status: 'FIXED', halo_um: [10, 10, 10, 10], hier_prefix: 'u_sec',
        polygon: [[32, 0], [138, 0], [138, 52], [170, 52], [170, 130], [0, 130], [0, 52], [32, 52]],
      },
    ],
    pins: [
      { name: 'in_cmd_valid', direction: 'INPUT', x: 0, y: 720, side: 'L' },
      { name: 'in_pkt_data[127:0]', direction: 'INPUT', x: 0, y: 520, side: 'L' },
      { name: 'out_pix_data[127:0]', direction: 'OUTPUT', x: 1200, y: 480, side: 'R' },
    ],
    regions: [
      { name: 'KEEP_OUT_CENTER', kind: 'soft_blockage', bound_type: 'soft_blockage', points: [[540, 410], [660, 410], [660, 510], [540, 510]] },
      { name: 'BND_ALU_FENCE', kind: 'region', bound_type: 'fence', member_patterns: ['u_alu_cluster/*'], points: [[360, 270], [864, 270], [864, 648], [360, 648]] },
      { name: 'BND_L1_GUIDE', kind: 'region', bound_type: 'guide', member_patterns: ['u_l1/*'], points: [[36, 342], [432, 342], [432, 864], [36, 864]] },
      { name: 'BND_CSR_SOFT', kind: 'region', bound_type: 'soft', member_patterns: ['u_csr_if/*', 'u_warp/*'], points: [[264, 45], [672, 45], [672, 288], [264, 288]] },
    ],
    density_grid_size: 16,
    density_grid: Array.from({ length: 256 }, (_, i) => {
      const gx = i % 16, gy = Math.floor(i / 16)
      const base = gx >= 5 && gx <= 11 && gy >= 4 && gy <= 12 ? 68 : 24
      return Math.max(8, Math.min(96, base + prof.densityBoost))
    }),
    vt_density_grids: buildDemoVtDensityGrids(16, prof.lvtDelta, false),
    drive_density_grids: buildDemoDriveDensityGrids(16, prof.densityBoost, false),
    module_regions: [
      { hier_path: 'u_alu_cluster', cell_count: Math.round(118400 * scale), area_um2: Math.round(164200 * scale), cx: 610, cy: 500, p10_x: 450, p10_y: 310, p90_x: 790, p90_y: 710, bins: [] },
      { hier_path: 'u_tex', cell_count: Math.round(64300 * scale), area_um2: Math.round(89200 * scale), cx: 830, cy: 510, p10_x: 720, p10_y: 340, p90_x: 930, p90_y: 730, bins: [] },
      { hier_path: 'u_l1', cell_count: Math.round(42100 * scale), area_um2: Math.round(58400 * scale), cx: 290, cy: 560, p10_x: 190, p10_y: 390, p90_x: 430, p90_y: 780, bins: [] },
      { hier_path: 'u_warp', cell_count: Math.round(38900 * scale), area_um2: Math.round(51000 * scale), cx: 620, cy: 210, p10_x: 410, p10_y: 80, p90_x: 880, p90_y: 290, bins: [] },
      { hier_path: `CMU_${(blockName || 'GPU').trim().replace(/^BLK_/i, '').toUpperCase().replace(/[^A-Z0-9_]/g, '_') || 'GPU'}`, cell_count: Math.round(2150 * scale), area_um2: Math.round(3420 * scale), cx: 446, cy: 446, p10_x: 398, p10_y: 410, p90_x: 494, p90_y: 482, bins: [] },
      { hier_path: 'u_csr_if', cell_count: Math.round(420 * scale), area_um2: Math.round(580 * scale), cx: 290, cy: 265, p10_x: 245, p10_y: 215, p90_x: 345, p90_y: 315, bins: [] },
      { hier_path: 'u_mbist_0', cell_count: Math.round(1850 * scale), area_um2: Math.round(2950 * scale), cx: 318, cy: 492, p10_x: 274, p10_y: 434, p90_x: 362, p90_y: 550, bins: [] },
      { hier_path: 'u_mbist_1', cell_count: Math.round(1620 * scale), area_um2: Math.round(2580 * scale), cx: 868, cy: 588, p10_x: 828, p10_y: 526, p90_x: 908, p90_y: 650, bins: [] },
      { hier_path: 'u_mbist_2', cell_count: Math.round(1480 * scale), area_um2: Math.round(2360 * scale), cx: 720, cy: 142, p10_x: 656, p10_y: 104, p90_x: 784, p90_y: 180, bins: [] },
    ],
    bist_summary: [
      { bist_group: 'MBIST_G0', controller: 'u_mbist_0', member_count: 3, bbox_um: [60, 380, 380, 830], max_manhattan_span_um: 415, dispersed_warning: false },
      { bist_group: 'MBIST_G1', controller: 'u_mbist_1', member_count: 2, bbox_um: [940, 350, 1130, 830], max_manhattan_span_um: 260, dispersed_warning: false },
      { bist_group: 'MBIST_G2', controller: 'u_mbist_2', member_count: 2, bbox_um: [420, 90, 1090 + shift, 230], max_manhattan_span_um: 540 + shift, dispersed_warning: shift === 0 },
    ],
    stats: { die_width_um: 1200, die_height_um: 900, macro_count: 10, sram_count: 7, ip_count: 2, custom_macro_count: 1, bist_group_count: 3, pin_count: 3, std_cell_count: Math.round(263700 * scale) },
  }
  sub.module_regions = withDemoModuleBins(sub)
  return sub
}

/** Synthetic std-cell placement histograms (64×64 absolute area occupancy + quantized cell samples). */
const DEMO_MODULE_BLOBS: Record<string, [number, number, number, number, number][]> = {
  u_alu_cluster: [[610, 500, 125, 105, 1], [500, 385, 68, 52, 0.55], [755, 625, 60, 52, 0.45]],
  u_tex: [[855, 520, 52, 105, 1], [895, 305, 58, 38, 0.5]],
  u_l1: [[305, 520, 62, 85, 1], [415, 695, 45, 52, 0.62]],
  u_warp: [[625, 195, 115, 40, 1], [810, 155, 50, 32, 0.55]],
  u_csr_if: [[290, 265, 22, 20, 1], [332, 232, 16, 15, 0.5]],
}

function encodeDemoSamplePoints(points: [number, number][], dieBbox: [number, number, number, number]): string {
  const [x0, y0, x1, y1] = dieBbox
  const invX = 65535 / Math.max(x1 - x0, 1e-6)
  const invY = 65535 / Math.max(y1 - y0, 1e-6)
  const bytes = new Uint8Array(points.length * 4)
  for (let i = 0; i < points.length; i++) {
    const qx = Math.max(0, Math.min(65535, Math.round((points[i][0] - x0) * invX)))
    const qy = Math.max(0, Math.min(65535, Math.round((points[i][1] - y0) * invY)))
    const o = i * 4
    bytes[o] = qx & 0xff
    bytes[o + 1] = (qx >> 8) & 0xff
    bytes[o + 2] = qy & 0xff
    bytes[o + 3] = (qy >> 8) & 0xff
  }
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return typeof btoa === 'function' ? btoa(bin) : ''
}

function withDemoModuleBins(scene: FloorplanScene): ModuleRegionSummary[] {
  const [x0, y0, x1, y1] = scene.die_bbox
  const g = 64
  const tw = (x1 - x0) / g
  const th = (y1 - y0) / g
  const tileArea = tw * th
  const blocked = (cx: number, cy: number) => scene.macros.some(m => {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const [hl, hb, hr, ht] = m.halo_um
    return cx > m.llx - hl && cx < m.llx + ow + hr && cy > m.lly - hb && cy < m.lly + oh + ht
  })
  return scene.module_regions.map((mr, mIdx) => {
    const blobs = DEMO_MODULE_BLOBS[mr.hier_path]
    if (!blobs) return mr
    const raw = new Float64Array(g * g)
    let rawSum = 0
    for (let gy = 0; gy < g; gy++) {
      for (let gx = 0; gx < g; gx++) {
        const cx = x0 + (gx + 0.5) * tw
        const cy = y0 + (gy + 0.5) * th
        if (blocked(cx, cy)) continue
        let v = 0
        for (const [bx, by, sx, sy, w] of blobs) {
          const d2 = ((cx - bx) / sx) ** 2 + ((cy - by) / sy) ** 2
          if (d2 < 14) v += w * Math.exp(-d2 / 2)
        }
        if (v < 0.02) continue
        const noise = Math.sin((gx + 1) * 12.9898 + (gy + 1) * 78.233 + mr.hier_path.length) * 43758.5453
        const val = v * (0.82 + 0.36 * (noise - Math.floor(noise)))
        raw[gy * g + gx] = val
        rawSum += val
      }
    }
    if (!(rawSum > 0)) return mr

    // Normalize tile areas so sum(tile_area_i) matches mr.area_um2 (capped at 88% physical utilization)
    const areaPerUnit = mr.area_um2 / rawSum
    const ranked: [number, number, number][] = []
    const cdfTiles: { gx: number; gy: number; cum: number }[] = []
    let cum = 0
    for (let idx = 0; idx < raw.length; idx++) {
      const v = raw[idx]
      if (!(v > 0)) continue
      const tileModArea = Math.min(tileArea * 0.88, v * areaPerUnit)
      const permille = Math.min(1000, Math.max(1, Math.round((tileModArea / tileArea) * 1000)))
      const gx = idx % g
      const gy = Math.floor(idx / g)
      ranked.push([gx, gy, permille])
      cum += tileModArea
      cdfTiles.push({ gx, gy, cum })
    }
    ranked.sort((a, b) => b[2] - a[2])
    const bins: [number, number, number][] = []
    for (const item of ranked.slice(0, 2048)) {
      if (item[2] < 3 && bins.length >= 64) break
      bins.push(item)
    }

    // Generate deterministic spatially-stratified cell sample points (100% for <= 1,200 cells)
    const targetPts = Math.min(mr.cell_count, 1200)
    const pts: [number, number][] = []
    let seed = (mIdx + 1) * 2654435761 + mr.hier_path.length * 1013904223
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 4294967296
    }
    if (cum > 0 && cdfTiles.length > 0) {
      for (let i = 0; i < targetPts; i++) {
        const u = ((i + nextRand()) / targetPts) * cum
        let lo = 0
        let hi = cdfTiles.length - 1
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (cdfTiles[mid].cum < u) lo = mid + 1
          else hi = mid
        }
        const t = cdfTiles[lo]
        let px = x0 + (t.gx + 0.5) * tw
        let py = y0 + (t.gy + 0.5) * th
        for (let attempt = 0; attempt < 4; attempt++) {
          const cx = x0 + (t.gx + nextRand()) * tw
          const cy = y0 + (t.gy + nextRand()) * th
          if (!blocked(cx, cy)) {
            px = cx
            py = cy
            break
          }
        }
        pts.push([px, py])
      }
    }
    const sample_points_b64 = pts.length ? encodeDemoSamplePoints(pts, scene.die_bbox) : null
    return {
      ...mr,
      bins,
      bins_grid_size: g,
      bin_metric: 'occ_permille',
      sample_points_b64,
      sample_point_count: pts.length,
    }
  })
}

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function normalizeScene(raw: FloorplanScene | null | undefined): FloorplanScene | null {
  if (!raw) return null
  const db = Array.isArray(raw.die_bbox) && raw.die_bbox.length >= 4
    ? [toNum(raw.die_bbox[0]), toNum(raw.die_bbox[1]), toNum(raw.die_bbox[2]), toNum(raw.die_bbox[3])] as [number, number, number, number]
    : [0, 0, 1000, 1000] as [number, number, number, number]
  return {
    ...raw,
    schema_version: toNum(raw.schema_version, 1),
    die_bbox: db,
    die_polygon: (raw.die_polygon || []).map(pt => [toNum(pt[0]), toNum(pt[1])] as [number, number]),
    macros: (raw.macros || []).map(m => {
      const h = Array.isArray(m.halo_um) && m.halo_um.length >= 4 ? m.halo_um : [0, 0, 0, 0]
      const poly = Array.isArray(m.polygon) && m.polygon.length >= 3
        ? m.polygon.map(pt => [toNum(pt[0]), toNum(pt[1])] as [number, number])
        : null
      return {
        ...m,
        llx: toNum(m.llx),
        lly: toNum(m.lly),
        width: toNum(m.width, 40),
        height: toNum(m.height, 40),
        halo_um: [toNum(h[0]), toNum(h[1]), toNum(h[2]), toNum(h[3])] as [number, number, number, number],
        polygon: poly,
      }
    }),
    pins: (raw.pins || []).map(p => ({ ...p, x: toNum(p.x), y: toNum(p.y) })),
    regions: (raw.regions || []).map(r => ({
      ...r,
      points: (r.points || []).map(pt => [toNum(pt[0]), toNum(pt[1])] as [number, number]),
    })),
    density_grid_size: toNum(raw.density_grid_size, 64),
    density_grid: (raw.density_grid || []).map(v => toNum(v)),
    vt_density_grids: (() => {
      const src = raw.vt_density_grids
      if (!src || typeof src !== 'object') return undefined
      const out: Partial<Record<'lvt' | 'rvt' | 'hvt' | 'lvt_llp' | 'rvt_llp' | 'hvt_llp', number[]>> = {}
      for (const k of ['lvt', 'rvt', 'hvt', 'lvt_llp', 'rvt_llp', 'hvt_llp'] as const) {
        const arr = (src as Record<string, unknown>)[k]
        if (Array.isArray(arr) && arr.length > 0) {
          out[k] = arr.map(v => Math.max(0, Math.min(100, toNum(v))))
        }
      }
      return Object.keys(out).length > 0 ? out : undefined
    })(),
    drive_density_grids: (() => {
      const src = raw.drive_density_grids
      if (!src || typeof src !== 'object') return undefined
      const out: Partial<Record<'sub1x' | 'd1_d3' | 'd4_plus', number[]>> = {}
      for (const k of ['sub1x', 'd1_d3', 'd4_plus'] as const) {
        const arr = (src as Record<string, unknown>)[k]
        if (Array.isArray(arr) && arr.length > 0) {
          out[k] = arr.map(v => Math.max(0, Math.min(100, toNum(v))))
        }
      }
      return Object.keys(out).length > 0 ? out : undefined
    })(),
    module_regions: (raw.module_regions || []).map(mr => ({
      ...mr,
      cell_count: toNum(mr.cell_count),
      area_um2: toNum(mr.area_um2),
      cx: toNum(mr.cx),
      cy: toNum(mr.cy),
      p10_x: toNum(mr.p10_x),
      p10_y: toNum(mr.p10_y),
      p90_x: toNum(mr.p90_x),
      p90_y: toNum(mr.p90_y),
      bins: (mr.bins || []).map(b => [toNum(b[0]), toNum(b[1]), toNum(b[2])] as [number, number, number]),
      bins_grid_size: toNum(mr.bins_grid_size, 32),
      bin_metric: mr.bin_metric === 'occ_permille' ? 'occ_permille' : 'rel_pct',
      sample_points_b64: typeof mr.sample_points_b64 === 'string' ? mr.sample_points_b64 : null,
      sample_point_count: toNum(mr.sample_point_count, 0),
    })),
    bist_summary: (raw.bist_summary || []).map(b => ({
      ...b,
      member_count: toNum(b.member_count),
      bbox_um: [toNum(b.bbox_um?.[0]), toNum(b.bbox_um?.[1]), toNum(b.bbox_um?.[2]), toNum(b.bbox_um?.[3])] as [number, number, number, number],
      max_manhattan_span_um: toNum(b.max_manhattan_span_um),
    })),
  }
}

export function normalizeOffsetMap(raw: unknown): Record<string, [number, number]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, [number, number]> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !Array.isArray(val) || val.length < 2) continue
    const dx = Number(val[0])
    const dy = Number(val[1])
    if (Number.isFinite(dx) && Number.isFinite(dy)) {
      out[key] = [dx, dy]
    }
  }
  return out
}

function normalizeViewConfig(raw: ChecklistViewConfig): ChecklistViewConfig {
  const cellLabelMode = raw.cellLabelMode === 'number' || raw.cellLabelMode === 'focus' || raw.cellLabelMode === 'off'
    ? raw.cellLabelMode
    : 'auto'
  return {
    ...raw,
    layers: raw.layers && typeof raw.layers === 'object' ? { ...raw.layers } : {},
    ...(raw.densityMap !== undefined ? { densityMap: normalizeDensityMapMode(raw.densityMap) } : {}),
    moduleLayers: Array.isArray(raw.moduleLayers) ? raw.moduleLayers.map(l => ({ ...l })) : [],
    highlightAhb: Boolean(raw.highlightAhb),
    zoom: toNum(raw.zoom, 1),
    panX: toNum(raw.panX, 0),
    panY: toNum(raw.panY, 0),
    cellOpacity: raw.cellOpacity !== undefined ? toNum(raw.cellOpacity, 1.0) : undefined,
    cellBlurStrength: raw.cellBlurStrength !== undefined ? toNum(raw.cellBlurStrength, 1.0) : undefined,
    cellLabelMode,
    groupPillOffsets: normalizeOffsetMap(raw.groupPillOffsets),
    groupFlowArcOffsets: normalizeOffsetMap(raw.groupFlowArcOffsets),
  }
}

export async function floorplanRequest<T>(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  demo: boolean,
  catalog: AtlasCatalog | null,
  path: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  if (!demo) {
    const res = await authRequest<T>(`/api/floorplan${path}`, body, false, signal)
    // Defensively coerce all numeric CAD coordinates so stringified numbers never concatenate in SVG math
    if (res && typeof res === 'object' && 'scene' in (res as Record<string, unknown>)) {
      const det = res as unknown as FloorplanVersionDetail
      det.scene = normalizeScene(det.scene)
      det.compare_scene = normalizeScene(det.compare_scene)
      if (det.cell_pack) {
        det.cell_pack = {
          ...det.cell_pack,
          format_version: toNum(det.cell_pack.format_version, 1),
          cell_count: toNum(det.cell_pack.cell_count, 0),
          ff_count: toNum(det.cell_pack.ff_count, 0),
          lat_count: toNum(det.cell_pack.lat_count, 0),
          total_bytes: toNum(det.cell_pack.total_bytes, 0),
          hier_depth: toNum(det.cell_pack.hier_depth, 2),
          parts: (det.cell_pack.parts || []).map(p => ({
            ...p,
            part_no: toNum(p.part_no, 0),
            byte_length: toNum(p.byte_length, 0),
          })),
        }
      }
      if (det.cell_name_pack) {
        det.cell_name_pack = {
          ...det.cell_name_pack,
          format_version: toNum(det.cell_name_pack.format_version, 1),
          cell_count: toNum(det.cell_name_pack.cell_count, 0),
          ff_count: toNum(det.cell_name_pack.ff_count, 0),
          lat_count: toNum(det.cell_name_pack.lat_count, 0),
          std_count: toNum(det.cell_name_pack.std_count, 0),
          parent_count: toNum(det.cell_name_pack.parent_count, 0),
          block_count: toNum(det.cell_name_pack.block_count, 0),
          total_bytes: toNum(det.cell_name_pack.total_bytes, 0),
          parts: (det.cell_name_pack.parts || []).map(p => ({
            ...p,
            part_no: toNum(p.part_no, 0),
            byte_length: toNum(p.byte_length, 0),
          })),
        }
      }
      if (det.review) {
        det.review.review_pins = (det.review.review_pins || []).map(p => ({ ...p, number: toNum(p.number, 1), x: toNum(p.x), y: toNum(p.y) }))
        det.review.datapaths = (det.review.datapaths || []).map(dp => ({
          ...dp,
          waypoints: (dp.waypoints || []).map(wp => ({ ...wp, x: toNum(wp.x), y: toNum(wp.y) })),
        }))
        if (det.review.checklist_views && typeof det.review.checklist_views === 'object') {
          const normalizedViews: Record<string, ChecklistViewConfig[]> = {}
          for (const [itemId, list] of Object.entries(det.review.checklist_views)) {
            if (Array.isArray(list)) {
              normalizedViews[itemId] = list.map(normalizeViewConfig)
            }
          }
          det.review.checklist_views = normalizedViews
        }
        if (Array.isArray(det.review.custom_views)) {
          det.review.custom_views = det.review.custom_views.map(normalizeViewConfig)
        }
      }
      if (det.proposals) {
        det.proposals = det.proposals.map(prop => ({
          ...prop,
          changed_count: toNum(prop.changed_count),
          out_of_bounds_count: toNum(prop.out_of_bounds_count),
          overlap_count: toNum(prop.overlap_count),
          overrides: (prop.overrides || []).map(ov => ({
            ...ov,
            llx: toNum(ov.llx),
            lly: toNum(ov.lly),
            halo_um: ov.halo_um ? [toNum(ov.halo_um[0]), toNum(ov.halo_um[1]), toNum(ov.halo_um[2]), toNum(ov.halo_um[3])] : ov.halo_um,
          })),
        }))
      }
    }
    return res
  }

  // Synthetic memory demo handler
  ensureDemoPresets()
  ensureDemoViewerPresets()
  const allCatalogProjs = catalog?.projects || []
  const resolveDemoProject = (rawId?: string | null) => {
    if (rawId) {
      const dec = decodeURIComponent(rawId)
      const hit = allCatalogProjs.find(p => (p.area_id || p.id) === dec || p.id === dec)
      if (hit) return hit
    }
    return allCatalogProjs[0]
  }
  const getDemoTemplate = (pid: string): FloorplanWorkspaceData['checklist_template'] => (
    demoState.templates[pid] || {
      top_items: DEFAULT_TOP_CHECKLIST_ITEMS.map(x => ({ ...x })),
      subblock_items: DEFAULT_SUBBLOCK_CHECKLIST_ITEMS.map(x => ({ ...x })),
    }
  )

  if (path === '/pat' && !body) {
    return { registered: demoState.patRegistered, revision: demoState.patRevision } as T
  }
  if (path === '/pat' && body) {
    demoState.patRegistered = true
    demoState.patRevision += 1
    return { registered: true, revision: demoState.patRevision } as T
  }
  if (path === '/pat/remove' && body) {
    demoState.patRegistered = false
    demoState.patRevision += 1
    return { registered: false, revision: demoState.patRevision } as T
  }

  if (path.startsWith('/checklist-reuse/sources') && !body) {
    const url = new URL(`http://demo.local${path}`)
    const targetPid = url.searchParams.get('target_project_id') || ''
    const projects: ReusableProjectSource[] = allCatalogProjs.map((p, idx) => {
      const pid = p.area_id || p.id
      const tpl = getDemoTemplate(pid)
      const pBlocks = p.blocks || []
      const subB = pBlocks[1] || pBlocks[0]
      const subVid = `demo-fp-${pid}-sub-12`
      const savedSubRev = demoState.reviews[subVid]
      const sampleViews: Record<string, ChecklistViewConfig[]> = savedSubRev?.checklist_views || (idx === 0 ? {
        chk_data_chain_mem: [{
          id: 'v1',
          caption: 'Data chain · L1 → ALU → TEX',
          colorBy: 'kind',
          layers: { density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: true, reviewPins: false, diffOverlay: false },
          moduleLayers: [
            { path: 'u_l1', color: '#2f7ed8', groupId: 'demo-g1', groupName: 'L1 Input', matchPattern: '*l1*' },
            { path: 'u_alu_cluster', color: '#e0663a', groupId: 'demo-g2', groupName: 'ALU Core', matchPattern: '*alu*' },
            { path: 'u_tex', color: '#2a9d6f', groupId: 'demo-g3', groupName: 'TEX Out', matchPattern: '*tex*' },
          ],
          groupRules: [
            { groupId: 'demo-g1', groupName: 'L1 Input', color: '#2f7ed8', order: 0, patterns: ['*l1*'], target: 'instance' },
            { groupId: 'demo-g2', groupName: 'ALU Core', color: '#e0663a', order: 1, patterns: ['*alu*'], target: 'instance' },
            { groupId: 'demo-g3', groupName: 'TEX Out', color: '#2a9d6f', order: 2, patterns: ['*tex*'], target: 'instance' },
          ],
          highlightAhb: false,
          zoom: 1,
          panX: 0,
          panY: 0,
        }],
      } : {})
      const sampleAhb: AhbSramEntry[] = savedSubRev?.ahb_sram_list || (idx === 0 ? [
        { inst_name: 'u_l1/sram_tag_0', master: 'SRAM_256x64', note: '좌측 AHB Async Bridge 포트 근접 확인' },
        { inst_name: 'u_warp/rf_bank_0', master: 'RF_128x64', note: '하단 AHB 슬레이브 포트 경유 거리 검토' },
      ] : [])
      const sampleCustom = savedSubRev?.custom_views || []
      const sum = summarizeChecklistViewsClient(sampleViews, sampleCustom, sampleAhb)
      const versions = subB && (sum.total_view_count || sum.custom_view_count || sum.ahb_sram_count) ? [{
        fp_version_id: subVid,
        block_id: subB.area_id || subB.id,
        block_name: subB.name,
        fp_ver: 'FP_v1.2',
        scope_kind: 'subblock' as const,
        summary: sum,
        updated_at: new Date().toISOString(),
        updated_by: 'demo_user',
      }] : []
      return {
        project_id: pid,
        project_name: p.name,
        is_baseline: idx === 0 && Boolean(targetPid && targetPid !== pid),
        is_current: pid === targetPid,
        has_custom_template: Boolean(demoState.templates[pid]),
        template_updated_at: demoState.templates[pid] ? new Date().toISOString() : null,
        template_updated_by: demoState.templates[pid] ? 'demo_user' : '',
        checklist_template: tpl,
        versions,
      }
    })
    return { projects, baseline_project_id: allCatalogProjs[0] ? (allCatalogProjs[0].area_id || allCatalogProjs[0].id) : null } as ReusableSourcesResponse as T
  }

  const reusableVerMatch = /^\/versions\/([^/]+)\/reusable-settings$/.exec(path)
  if (reusableVerMatch && !body) {
    const vid = decodeURIComponent(reusableVerMatch[1])
    const matchedProj = allCatalogProjs.find(p => vid.includes(p.area_id || p.id)) || allCatalogProjs[0]
    const pid = matchedProj?.area_id || matchedProj?.id || 'demo-proj'
    const blk = matchedProj?.blocks?.[1] || matchedProj?.blocks?.[0]
    const saved = demoState.reviews[vid]
    const cviews: Record<string, ChecklistViewConfig[]> = saved?.checklist_views || {
      chk_data_chain_mem: [{
        id: 'v1',
        caption: 'Data chain · L1 → ALU → TEX',
        colorBy: 'kind',
        layers: { density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: true, reviewPins: false, diffOverlay: false },
        moduleLayers: [
          { path: 'u_l1', color: '#2f7ed8', groupId: 'demo-g1', groupName: 'L1 Input', matchPattern: '*l1*' },
          { path: 'u_alu_cluster', color: '#e0663a', groupId: 'demo-g2', groupName: 'ALU Core', matchPattern: '*alu*' },
          { path: 'u_tex', color: '#2a9d6f', groupId: 'demo-g3', groupName: 'TEX Out', matchPattern: '*tex*' },
        ],
        groupRules: [
          { groupId: 'demo-g1', groupName: 'L1 Input', color: '#2f7ed8', order: 0, patterns: ['*l1*'], target: 'instance' },
          { groupId: 'demo-g2', groupName: 'ALU Core', color: '#e0663a', order: 1, patterns: ['*alu*'], target: 'instance' },
          { groupId: 'demo-g3', groupName: 'TEX Out', color: '#2a9d6f', order: 2, patterns: ['*tex*'], target: 'instance' },
        ],
        highlightAhb: false,
        zoom: 1,
        panX: 0,
        panY: 0,
      }],
    }
    const custom = saved?.custom_views || []
    const ahb: AhbSramEntry[] = saved?.ahb_sram_list || [
      { inst_name: 'u_l1/sram_tag_0', master: 'SRAM_256x64', note: '좌측 AHB Async Bridge 포트 근접 확인' },
      { inst_name: 'u_warp/rf_bank_0', master: 'RF_128x64', note: '하단 AHB 슬레이브 포트 경유 거리 검토' },
    ]
    const resp: ReusableReviewSettingsResponse = {
      source_meta: {
        project_id: pid,
        project_name: matchedProj?.name || 'DemoProject',
        block_id: blk?.area_id || blk?.id || 'blk',
        block_name: blk?.name || 'SUB_BLK',
        fp_version_id: vid,
        fp_ver: vid.includes('top') || vid.endsWith('11') ? 'FP_v1.1' : 'FP_v1.2',
        scope_kind: vid.includes('top') ? 'top' : 'subblock',
      },
      checklist_template: getDemoTemplate(pid),
      checklist_views: cviews,
      custom_views: custom,
      ahb_sram_list: ahb,
      summary: summarizeChecklistViewsClient(cviews, custom, ahb),
    }
    return resp as T
  }

  if (path === '/checklist-presets' && !body) {
    const resp: ChecklistPresetsResponse = {
      personal: demoState.personalPresets,
      shared: demoState.sharedPresets,
      can_manage_shared: true,
      personal_revision: demoState.personalPresetRev,
      shared_revision: demoState.sharedPresetRev,
    }
    return resp as T
  }

  if (path === '/checklist-presets' && body) {
    const scope: ChecklistPresetScope = body.scope === 'shared' ? 'shared' : 'personal'
    const strip = scope === 'shared'
    const now = new Date().toISOString()
    const id = typeof body.preset_id === 'string' && body.preset_id ? body.preset_id : `preset-${Date.now().toString(36)}`
    const cviews = (body.checklist_views as Record<string, ChecklistViewConfig[]>) || {}
    const custom = (body.custom_views as ChecklistViewConfig[]) || []
    const ahb = strip ? [] : ((body.ahb_sram_list as AhbSramEntry[]) || [])
    const rec: ChecklistPreset = {
      id,
      scope,
      name: String(body.name || '새 프리셋').trim(),
      description: String(body.description || '').trim(),
      scope_kind: (body.scope_kind as 'both' | 'top' | 'subblock') || 'both',
      checklist_template: (body.checklist_template as ChecklistPreset['checklist_template']) || null,
      checklist_views: cviews,
      custom_views: custom,
      ahb_sram_list: ahb,
      summary: summarizeChecklistViewsClient(cviews, custom, ahb),
      design_stripped: strip,
      source_project_name: strip ? '' : String(body.source_project_name || ''),
      source_block_name: strip ? '' : String(body.source_block_name || ''),
      created_by: 'demo_user',
      updated_by: 'demo_user',
      created_at: now,
      updated_at: now,
    }
    if (scope === 'shared') {
      demoState.sharedPresets = [rec, ...demoState.sharedPresets.filter(p => p.id !== id)]
      demoState.sharedPresetRev += 1
      return { preset: rec, revision: demoState.sharedPresetRev } as T
    }
    demoState.personalPresets = [rec, ...demoState.personalPresets.filter(p => p.id !== id)]
    demoState.personalPresetRev += 1
    return { preset: rec, revision: demoState.personalPresetRev } as T
  }

  const delPresetMatch = /^\/checklist-presets\/([^/]+)\/delete$/.exec(path)
  if (delPresetMatch && body) {
    const pid = decodeURIComponent(delPresetMatch[1])
    if (body.scope === 'shared') {
      demoState.sharedPresets = demoState.sharedPresets.filter(p => p.id !== pid)
      demoState.sharedPresetRev += 1
      return { deleted_id: pid, revision: demoState.sharedPresetRev } as T
    }
    demoState.personalPresets = demoState.personalPresets.filter(p => p.id !== pid)
    demoState.personalPresetRev += 1
    return { deleted_id: pid, revision: demoState.personalPresetRev } as T
  }

  if (path === '/viewer-presets' && !body) {
    const resp: ViewerPresetsResponse = {
      personal: demoState.personalViewerPresets,
      shared: demoState.sharedViewerPresets,
      can_manage_shared: true,
      personal_revision: demoState.personalViewerPresetRev,
      shared_revision: demoState.sharedViewerPresetRev,
    }
    return resp as T
  }

  if (path === '/viewer-presets' && body) {
    const scope: ChecklistPresetScope = body.scope === 'shared' ? 'shared' : 'personal'
    const strip = scope === 'shared'
    const now = new Date().toISOString()
    const id = typeof body.preset_id === 'string' && body.preset_id ? body.preset_id : `vpreset-${Date.now().toString(36)}`
    const presetKind: ViewerPresetKind = body.preset_kind === 'tabset' ? 'tabset' : 'single'
    const rawViews = Array.isArray(body.views) ? (body.views as ViewerPresetViewEntry[]) : []
    const bounded = (presetKind === 'single' ? rawViews.slice(0, 1) : rawViews.slice(0, 12)).map((entry, idx) => ({
      title: String(entry?.title || entry?.config?.caption || `Window ${idx + 1}`).trim().slice(0, 60) || `Window ${idx + 1}`,
      inspector_tab: normalizeViewerInspectorTab(entry?.inspector_tab),
      cts_panel_tab: normalizeViewerCtsPanelTab(entry?.cts_panel_tab),
      config: {
        ...(entry?.config || {}),
        layers: {
          ...(entry?.config?.layers || {}),
          datapaths: false,
          reviewPins: false,
        },
        moduleLayers: strip ? [] : (entry?.config?.moduleLayers || []),
        selectedModule: strip ? '' : (entry?.config?.selectedModule || ''),
        selectedInst: strip ? '' : (entry?.config?.selectedInst || ''),
        selectedBistGroup: strip ? '' : (entry?.config?.selectedBistGroup || ''),
        zoom: strip ? 1 : (entry?.config?.zoom ?? 1),
        panX: strip ? 0 : (entry?.config?.panX ?? 0),
        panY: strip ? 0 : (entry?.config?.panY ?? 0),
      } as ChecklistViewConfig,
    }))
    const rawIdx = typeof body.active_view_index === 'number' ? Math.trunc(body.active_view_index) : 0
    const activeIdx = Math.max(0, Math.min(Math.max(0, bounded.length - 1), rawIdx))
    const rec: ViewerPreset = {
      id,
      scope,
      preset_kind: presetKind,
      name: String(body.name || '새 뷰 프리셋').trim().slice(0, 120),
      description: String(body.description || '').trim().slice(0, 500),
      views: bounded,
      active_view_index: activeIdx,
      summary: summarizeViewerPresetViews(bounded),
      design_stripped: strip,
      source_project_name: strip ? '' : String(body.source_project_name || ''),
      source_block_name: strip ? '' : String(body.source_block_name || ''),
      created_by: 'demo_user',
      updated_by: 'demo_user',
      created_at: now,
      updated_at: now,
    }
    if (scope === 'shared') {
      demoState.sharedViewerPresets = [rec, ...demoState.sharedViewerPresets.filter(p => p.id !== id)]
      demoState.sharedViewerPresetRev += 1
      return { preset: rec, revision: demoState.sharedViewerPresetRev } as T
    }
    demoState.personalViewerPresets = [rec, ...demoState.personalViewerPresets.filter(p => p.id !== id)]
    demoState.personalViewerPresetRev += 1
    return { preset: rec, revision: demoState.personalViewerPresetRev } as T
  }

  const delViewerPresetMatch = /^\/viewer-presets\/([^/]+)\/delete$/.exec(path)
  if (delViewerPresetMatch && body) {
    const pid = decodeURIComponent(delViewerPresetMatch[1])
    if (body.scope === 'shared') {
      demoState.sharedViewerPresets = demoState.sharedViewerPresets.filter(p => p.id !== pid)
      demoState.sharedViewerPresetRev += 1
      return { deleted_id: pid, revision: demoState.sharedViewerPresetRev } as T
    }
    demoState.personalViewerPresets = demoState.personalViewerPresets.filter(p => p.id !== pid)
    demoState.personalViewerPresetRev += 1
    return { deleted_id: pid, revision: demoState.personalViewerPresetRev } as T
  }

  const wsMatch = /^\/projects\/([^/]+)\/workspace/.exec(path)
  const tplMatch = /^\/projects\/([^/]+)\/checklist-template$/.exec(path)
  const cfgMatch = /^\/projects\/([^/]+)\/confluence-config$/.exec(path)
  const blkSettingsMatch = /^\/projects\/([^/]+)\/block-settings$/.exec(path)
  const proj = resolveDemoProject(wsMatch?.[1] || tplMatch?.[1] || cfgMatch?.[1] || blkSettingsMatch?.[1])
  const areaProjId = proj?.area_id || proj?.id || 'demo-proj'
  const blocks = proj?.blocks || []
  const topBlk = blocks[0]
  const subBlk = blocks[1] || blocks[0]
  const defaultTpl = getDemoTemplate(areaProjId)

  const buildDemoStepSummaries = (
    targetProj: typeof proj,
    targetBlk: typeof topBlk,
    isTop: boolean,
  ): FloorplanVersionSummary[] => {
    if (!targetBlk) return []
    const tProjId = targetProj?.area_id || targetProj?.id || 'demo-proj'
    const tBlkId = targetBlk.area_id || targetBlk.id
    const blkVers = targetBlk.versions || []
    const seenSeries = new Set<string>()
    const seriesSpecs: {
      baseVid: string
      netVer: string
      revision: string
      layout: 'PRE' | 'POST'
      stages: string[]
      revShift: number
    }[] = []
    for (const av of blkVers) {
      const nv = av.net_ver || 'NET_02'
      const rv = av.revision || 'rev2'
      const ly: 'PRE' | 'POST' = av.layout === 'PRE' ? 'PRE' : 'POST'
      const sk = `${nv}|${rv}|${ly}`
      if (seenSeries.has(sk)) continue
      seenSeries.add(sk)
      const idx = seriesSpecs.length
      seriesSpecs.push({
        baseVid: av.area_id || av.id,
        netVer: nv,
        revision: rv,
        layout: ly,
        stages: isTop
          ? ['syn', 'place', 'cts', 'route_opt', 'chip_finish', 'eco01']
          : idx === 0
            ? ['syn', 'place', 'cts', 'psyn', 'route', 'route_opt', 'chip_finish', 'eco01', 'eco02']
            : ['syn', 'place', 'cts', 'route_opt', 'chip_finish'],
        revShift: idx === 0 ? 0 : -60,
      })
      if (seriesSpecs.length >= 2) break
    }
    if (!seriesSpecs.length) {
      seriesSpecs.push({
        baseVid: `demo-ver-${tBlkId}-r2`,
        netVer: 'NET_02',
        revision: 'rev2',
        layout: 'POST',
        stages: isTop
          ? ['syn', 'place', 'cts', 'route_opt', 'chip_finish', 'eco01']
          : ['syn', 'place', 'cts', 'psyn', 'route', 'route_opt', 'chip_finish', 'eco01', 'eco02'],
        revShift: 0,
      })
    }

    const list: FloorplanVersionSummary[] = []
    for (const vs of seriesSpecs) {
      for (const st of vs.stages) {
        const prof = getDemoStageProfile(st)
        const stageVid = `${vs.baseVid}-${st}`
        const id = `demo-fp::${tProjId}::${tBlkId}::${stageVid}::${st}::${isTop ? 'top' : 'sub'}::${vs.revShift}`
        const fpVer = `${vs.netVer}/${vs.revision}/${vs.layout}/${st}`
        const hasCts = st !== 'syn' && st !== 'place'
        const saved = demoState.reviews[id]
        const defaultVerdict: FloorplanVersionSummary['overall_verdict'] =
          saved?.overall_verdict || (isTop ? 'PASS' : (st === 'syn' || st === 'place' || st === 'eco02' ? 'PASS' : st === 'cts' || st === 'psyn' ? 'WARN' : 'PENDING'))
        const cellCount = Math.round((isTop ? 48000 : 263700) * prof.cellScale)
        const peakPct = Math.min(96, (isTop ? 60 : 68) + prof.densityBoost)
        const meanPct = Math.round(((isTop ? 36 : 44) + prof.densityBoost * 0.65) * 10) / 10
        const hotspots = peakPct >= 85 ? Math.max(2, Math.round((peakPct - 82) * 3)) : 0
        list.push({
          id,
          project_id: tProjId,
          block_id: tBlkId,
          fp_ver: fpVer,
          prev_fp_ver: null,
          step: st,
          design_stage: st,
          tool_name: 'fc',
          area_version_id: stageVid,
          native_version_id: stageVid,
          net_ver: vs.netVer,
          revision: vs.revision,
          layout: vs.layout,
          eco_num: st,
          scope_kind: isTop ? 'top' : 'subblock',
          title: `${isTop ? (targetProj?.name || 'SOC_TOP') : targetBlk.name} · ${vs.netVer} · ${vs.revision} · ${st.toUpperCase()}`,
          design_name: isTop ? (targetProj?.name || 'SOC_TOP') : targetBlk.name,
          linked_net_ver: vs.netVer,
          linked_revision: vs.revision,
          linked_layout: vs.layout,
          linked_eco_num: st,
          linked_area_upload_id: `demo-up-${tBlkId}-${stageVid}`,
          stats: {
            die_width_um: isTop ? 2400 : 1200,
            die_height_um: isTop ? 1800 : 900,
            macro_count: isTop ? 6 : 10,
            sram_count: isTop ? 0 : 7,
            std_cell_count: cellCount,
          },
          step_kpi: {
            std_cell_count: cellCount,
            macro_count: isTop ? 6 : 10,
            sram_count: isTop ? 0 : 7,
            ignored_cell_count: st === 'chip_finish' || st.startsWith('eco') ? 42800 : 3200,
            die_area_um2: isTop ? 4320000 : 1080000,
            density_peak_pct: peakPct,
            density_mean_pct: meanPct,
            density_hotspot_bins: hotspots,
            has_cell_pack: !isTop,
            has_cts_pack: hasCts,
            cell_pack_cell_count: !isTop ? cellCount : undefined,
            cts_clock_count: hasCts ? 11 : undefined,
            cts_node_count: hasCts ? prof.ctsBuffers : undefined,
            cts_sink_count: hasCts ? 14200 : undefined,
            cts_max_depth: hasCts ? 9 : undefined,
            cts_worst_skew_ps: hasCts ? prof.ctsSkewPs : undefined,
            cts_out_of_bound_sinks: hasCts ? prof.ctsOob : undefined,
            cts_routing_mode: hasCts ? (st === 'cts' ? 'trunk' : 'full') : undefined,
          },
          has_cell_pack: !isTop,
          has_cts_pack: hasCts,
          has_routing_pack: !isTop && hasCts,
          overall_verdict: defaultVerdict,
          open_action_pins: saved ? saved.review_pins.filter(p => !p.resolved && p.severity === 'ACTION').length : (!isTop && st === 'cts' ? 1 : 0),
        })
      }
    }
    return list
  }

  if (wsMatch && !body) {
    const url = new URL(`http://demo.local${path}`)
    const bid = url.searchParams.get('block_id') || ''
    const allVers: FloorplanVersionSummary[] = [
      ...buildDemoStepSummaries(proj, topBlk, true),
      ...(subBlk && subBlk !== topBlk ? buildDemoStepSummaries(proj, subBlk, false) : []),
    ]
    const filteredVers = bid ? allVers.filter(v => v.block_id === bid) : allVers
    const areaUploads = filteredVers.map(v => ({
      id: v.linked_area_upload_id || `demo-up-${v.id}`,
      block_id: v.block_id,
      version_id: v.area_version_id || 'demo-ver-1',
      original_filename: `area_power_${v.net_ver || 'net02'}_${v.revision || 'rev2'}_${v.step || 'cts'}.csv`,
      process_label: 'TT',
      design_stage: (v.step as DesignStep) || 'cts',
      step: (normalizeDesignStep(v.step) || 'cts') as DesignStep,
    }))
    return {
      project_id: areaProjId,
      project_name: proj?.name || 'DemoProject',
      artifact_table_ready: true,
      storage_mode: 'di_design_artifact',
      versions: filteredVers,
      checklist_template: defaultTpl,
      project_confluence: demoState.confluenceCfg['project'] || { space_key: 'SOCFP', parent_page_id: '102030', raw_url: 'https://confluence.example/pages/viewpage.action?pageId=102030' },
      block_confluence: demoState.confluenceCfg,
      block_settings: { ...demoState.blockSettings },
      available_area_uploads: areaUploads,
      confluence_pat: { registered: demoState.patRegistered, revision: demoState.patRevision },
    } as T
  }

  if (tplMatch && body) {
    demoState.templates[areaProjId] = body as unknown as FloorplanWorkspaceData['checklist_template']
    return demoState.templates[areaProjId] as T
  }

  if (cfgMatch && body) {
    const raw = String(body.parent_url_or_id || '')
    const m = /pageId=(\d+)|\/pages\/(\d+)|^(\d+)$/.exec(raw.trim())
    const pid = m ? (m[1] || m[2] || m[3]) : '102030'
    const key = body.block_id ? String(body.block_id) : 'project'
    demoState.confluenceCfg[key] = { space_key: String(body.space_key || 'SOCFP'), parent_page_id: pid, raw_url: raw }
    return demoState.confluenceCfg[key] as T
  }

  if (blkSettingsMatch && body) {
    const key = String(body.block_id || '')
    const rawTarget = body.target_lvt_pct
    let targetLvt: number | null = null
    if (rawTarget !== null && rawTarget !== undefined && rawTarget !== '') {
      const n = Number(rawTarget)
      if (Number.isFinite(n) && n >= 0.1 && n <= 100) {
        targetLvt = Math.round(n * 10) / 10
      }
    }
    if (key) {
      demoState.blockSettings[key] = { target_lvt_pct: targetLvt }
    }
    return { block_id: key, target_lvt_pct: targetLvt } as T
  }

  const verMatch = /^\/versions\/([^/?]+)$/.exec(path.split('?')[0])
  if (verMatch && !body) {
    const vid = decodeURIComponent(verMatch[1])
    const url = new URL(`http://demo.local${path}`)
    const cmpVid = url.searchParams.get('compare_fp_version_id')
    const allDemoVers: FloorplanVersionSummary[] = []
    for (const cp of allCatalogProjs) {
      const cTop = cp.blocks?.[0]
      const cSub = cp.blocks?.[1]
      allDemoVers.push(...buildDemoStepSummaries(cp, cTop, true))
      if (cSub && cSub !== cTop) allDemoVers.push(...buildDemoStepSummaries(cp, cSub, false))
    }
    const matched = allDemoVers.find(v => v.id === vid) || buildDemoStepSummaries(proj, subBlk, false)[0]
    const step = (normalizeDesignStep(matched?.eco_num || matched?.design_stage || matched?.step) || 'cts') as DesignStep
    const isTop = matched?.scope_kind === 'top'
    const blkName = matched?.design_name || (isTop ? (proj?.name || 'SOC_TOP') : (subBlk?.name || 'SUB_BLK'))
    const fpVer = matched?.fp_ver || `NET_02/rev2/POST/${step}`
    const revShift = vid.endsWith('::-60') ? -60 : 0
    const scene = buildDemoScene(isTop, blkName, fpVer, step, {
      net_ver: matched?.net_ver || 'NET_02',
      revision: matched?.revision || 'rev2',
      layout: matched?.layout === 'PRE' ? 'PRE' : 'POST',
      eco_num: matched?.eco_num || step,
      revShift,
    })

    let compareScene: FloorplanScene | null = null
    let compareFpVer: (FloorplanVersionSummary & { cell_pack?: CellPackSummary | null; cts_pack?: CtsPackSummary | null }) | null = null
    if (cmpVid) {
      const cmpItem = allDemoVers.find(v => v.id === cmpVid)
      const cmpStep = (normalizeDesignStep(cmpItem?.eco_num || cmpItem?.design_stage || cmpItem?.step) || 'place') as DesignStep
      const cmpShift = cmpVid.endsWith('::-60') ? -60 : 0
      const cmpIsTop = cmpItem?.scope_kind === 'top'
      compareScene = buildDemoScene(
        cmpIsTop,
        cmpItem?.design_name || blkName,
        cmpItem?.fp_ver || `NET_02/rev1/POST/${cmpStep}`,
        cmpStep,
        {
          net_ver: cmpItem?.net_ver || 'NET_02',
          revision: cmpItem?.revision || 'rev1',
          layout: cmpItem?.layout === 'PRE' ? 'PRE' : 'POST',
          eco_num: cmpItem?.eco_num || cmpStep,
          revShift: cmpShift,
        },
      )
      if (cmpItem) {
        compareFpVer = {
          ...cmpItem,
          stats: compareScene.stats,
          cell_pack: cmpIsTop ? null : {
            pack_id: `demo-${cmpItem.design_name}-${cmpItem.fp_ver}`,
            format_version: 1,
            design_stage: cmpStep,
            index_artifact_id: `demo-idx-${cmpItem.design_name}-${cmpItem.fp_ver}`,
            parts: [{ part_no: 0, artifact_id: `demo-part0-${cmpItem.design_name}-${cmpItem.fp_ver}`, byte_length: 0 }],
            cell_count: compareScene.stats.std_cell_count || 0,
            total_bytes: 0,
            hier_depth: 2,
          },
          cts_pack: null,
        }
      }
    }

    const siblings = allDemoVers
      .filter(v => (
        v.project_id === matched.project_id
        && v.block_id === matched.block_id
        && v.net_ver === matched.net_ver
        && v.revision === matched.revision
        && v.layout === matched.layout
        && (v.eco_num || v.step)
      ))
      .sort((a, b) => compareStageKeys(a.eco_num || a.step, b.eco_num || b.step))
      .map(s => ({
        id: s.id,
        step: normalizeDesignStep(s.eco_num || s.step) || s.step || 'cts',
        eco_num: s.eco_num || s.step || null,
        native_version_id: s.native_version_id || null,
        area_version_id: s.area_version_id || null,
        fp_ver: s.fp_ver,
        tool_name: s.tool_name,
        overall_verdict: s.overall_verdict,
        open_action_pins: s.open_action_pins,
        has_cell_pack: Boolean(s.has_cell_pack),
        has_cts_pack: Boolean(s.has_cts_pack),
        linked_area_upload_id: s.linked_area_upload_id,
        step_kpi: s.step_kpi,
      }))

    const savedRev = demoState.reviews[vid] || {
      overall_verdict: matched.overall_verdict,
      summary_note: isTop ? 'Sub-block 채널 간격 양호' : `${getStageSpec(step).label} 단계 물리 리뷰 메모 — MBIST_G2 rf_bank_1 이격 및 밀집 구간 확인`,
      checklist: [],
      review_pins: !isTop && step === 'cts'
        ? [{ id: 'p1', number: 1, x: 1020, y: 160, severity: 'ACTION' as const, title: 'MBIST_G2 rf_bank_1 이격 과다', comment: 'rf_bank_0 옆으로 이동 검토 (Designer 배치 툴 확인)', resolved: false }]
        : [],
      datapaths: isTop ? [] : [{ id: 'dp1', name: 'Main Shader Pipe', color: '#2563eb', waypoints: [{ label: 'in_pkt_data', x: 10, y: 520 }, { label: 'u_l1', x: 290, y: 560 }, { label: 'u_alu_cluster', x: 610, y: 500 }, { label: 'u_tex', x: 830, y: 510 }, { label: 'out_pix_data', x: 1190, y: 480 }], note: '좌→우 직선 플로우' }],
      ahb_sram_list: isTop ? [] : [
        { inst_name: 'u_l1/sram_tag_0', master: 'SRAM_256x64', note: '좌측 AHB Async Bridge 포트 근접 확인' },
        { inst_name: 'u_warp/rf_bank_0', master: 'RF_128x64', note: '하단 AHB 슬레이브 포트 경유 거리 검토' },
      ],
    }

    const prof = getDemoStageProfile(step)
    const scale = prof.cellScale
    const totalArea = Math.round(482600 * scale)
    const logicArea = Math.round(362800 * scale)
    const ctsArea = Math.round(totalArea * (prof.ctsAreaPct / 100))
    const slvtPct = 0.0
    const lvtTotalPct = Math.max(10, +(34.2 + prof.lvtDelta).toFixed(1))
    const rvtTotalPct = Math.max(20, +(49.6 - prof.lvtDelta * 0.7).toFixed(1))
    const hvtTotalPct = Math.max(4, +(100 - lvtTotalPct - rvtTotalPct).toFixed(1))
    const lvtLlpPct = +(lvtTotalPct * 0.34).toFixed(1)
    const lvtRegPct = +(lvtTotalPct - lvtLlpPct).toFixed(1)
    const rvtLlpPct = +(rvtTotalPct * 0.29).toFixed(1)
    const rvtRegPct = +(rvtTotalPct - rvtLlpPct).toFixed(1)
    const hvtLlpPct = +(hvtTotalPct * 0.33).toFixed(1)
    const hvtRegPct = +(hvtTotalPct - hvtLlpPct).toFixed(1)

    return {
      fp_version: {
        ...matched,
        stats: scene.stats,
        overall_verdict: savedRev.overall_verdict,
        open_action_pins: savedRev.review_pins.filter(p => !p.resolved && p.severity === 'ACTION').length,
      },
      scene,
      compare_scene: compareScene,
      compare_fp_version: compareFpVer,
      cell_pack: isTop ? null : {
        pack_id: `demo-${blkName}-${fpVer}`,
        format_version: 2,
        design_stage: step,
        index_artifact_id: `demo-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        cell_count: scene.stats.std_cell_count || 0,
        total_bytes: 0,
        hier_depth: 2,
      },
      cell_name_pack: isTop ? null : {
        pack_id: `demo-names-${blkName}-${fpVer}`,
        format_version: 1,
        design_stage: step,
        index_artifact_id: `demo-names-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-names-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        cell_count: scene.stats.std_cell_count || 0,
        ff_count: Math.round((scene.stats.std_cell_count || 0) * 0.16),
        lat_count: Math.round((scene.stats.std_cell_count || 0) * 0.035),
        std_count: Math.round((scene.stats.std_cell_count || 0) * 0.805),
        parent_count: 16,
        block_count: 1,
        total_bytes: 0,
      },
      cts_pack: matched.has_cts_pack ? {
        pack_id: `demo-cts-${blkName}-${fpVer}`,
        format_version: 1,
        index_artifact_id: `demo-cts-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-cts-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        source_tool: 'fc',
        routing_mode: step === 'cts' ? 'trunk' : 'full',
        corner: 'TT_0p75V_25C',
        clock_count: 11,
        bound_count: 3,
        node_count: prof.ctsBuffers,
        sink_count: 14200,
        route_seg_count: step === 'cts' ? 4200 : 12800,
        max_depth: 9,
        global_worst_skew_ps: prof.ctsSkewPs,
        out_of_bound_sinks: prof.ctsOob,
        total_bytes: 0,
      } : null,
      routing_pack: matched.has_routing_pack ? {
        pack_id: `demo-rtg-${blkName}-${fpVer}`,
        format_version: 1,
        design_stage: step,
        index_artifact_id: `demo-rtg-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-rtg-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        source_tool: 'def',
        metric_kind: 'track_util_pct',
        grid_cols: 512,
        grid_rows: 512,
        bin_um_w: Math.round(((scene.die_bbox[2] - scene.die_bbox[0]) / 512) * 1000) / 1000,
        bin_um_h: Math.round(((scene.die_bbox[3] - scene.die_bbox[1]) / 512) * 1000) / 1000,
        layer_count: 11,
        metal_layer_count: 8,
        total_segments: 2_480_000,
        peak_pct: 118,
        mean_pct: 51.4,
        p95_pct: 86,
        hotspot_bins: 14200,
        overflow_bins: 1850,
        total_bytes: 1_850_000,
      } : null,
      sibling_steps: siblings,
      attachments: [],
      review: savedRev,
      carried_over: { prev_fp_ver: null, pins: [], checklist_issues: [] },
      proposals: demoState.proposals[vid] || [],
      metrics: {
        upload_id: matched.linked_area_upload_id || 'demo-up-1',
        version_id: matched.area_version_id || 'demo-ver-1',
        original_filename: `area_power_${matched.net_ver || 'net02'}_${matched.revision || 'rev2'}_${step}.csv`,
        process_label: 'TT',
        root: {
          area: {
            total_area: String(totalArea),
            logic_area: String(logicArea),
            sram_area: '98400',
            cts_area: String(ctsArea),
            cts_area_pct: prof.ctsAreaPct.toFixed(2),
            gate_count: Math.round(17276190 * scale),
          },
          vth: {
            vt_slvt_pct: String(slvtPct),
            vt_slvt_llp_pct: '0.0',
            vt_lvt_pct: String(lvtRegPct),
            vt_lvt_llp_pct: String(lvtLlpPct),
            vt_rvt_pct: String(rvtRegPct),
            vt_rvt_llp_pct: String(rvtLlpPct),
            vt_hvt_pct: String(hvtRegPct),
            vt_hvt_llp_pct: String(hvtLlpPct),
          },
          drive: { drv_sub1x_pct: '11.2', drv_d1_d3_pct: '72.5', drv_d4_plus_pct: '16.3', bins: { D0P5: '3.2', D0P7: '8.0', D1: '34.5', D2: '24.0', D3: '14.0', D4: '9.1', D6: '4.4', D8: '2.1', D12: '0.7' } },
        },
        instances: [
          { path: 'u_l1', name: 'u_l1', depth: 1, area: { total_area: String(Math.round(112000 * scale)), logic_area: String(Math.round(58400 * scale)), sram_area: '53600', cts_area_pct: prof.ctsAreaPct.toFixed(1), gate_count: Math.round(2780952 * scale) }, vth: { vt_slvt_pct: '0.0', vt_slvt_llp_pct: '0.0', vt_lvt_pct: String(Math.max(6, +(13.5 + prof.lvtDelta * 0.5).toFixed(1))), vt_lvt_llp_pct: String(Math.max(5, +(14.5 + prof.lvtDelta * 0.5).toFixed(1))), vt_rvt_pct: '39.0', vt_rvt_llp_pct: '17.0', vt_hvt_pct: String(Math.max(2, +(10.5 - prof.lvtDelta * 0.6).toFixed(1))), vt_hvt_llp_pct: String(Math.max(2, +(5.5 - prof.lvtDelta * 0.4).toFixed(1))) }, drive: { drv_sub1x_pct: '14.0', drv_d1_d3_pct: '74.0', drv_d4_plus_pct: '12.0', bins: { D1: '38.0', D2: '24.0', D4: '8.0' } } },
          { path: 'u_alu_cluster', name: 'u_alu_cluster', depth: 1, area: { total_area: String(Math.round(164200 * scale)), logic_area: String(Math.round(164200 * scale)), sram_area: '0', cts_area_pct: (prof.ctsAreaPct * 1.15).toFixed(1), gate_count: Math.round(7819047 * scale) }, vth: { vt_slvt_pct: '0.0', vt_slvt_llp_pct: '0.0', vt_lvt_pct: String(Math.max(10, +(34.2 + prof.lvtDelta * 0.7).toFixed(1))), vt_lvt_llp_pct: String(Math.max(4, +(12.0 + prof.lvtDelta * 0.3).toFixed(1))), vt_rvt_pct: '31.8', vt_rvt_llp_pct: '12.0', vt_hvt_pct: String(Math.max(2, +(6.8 - prof.lvtDelta * 0.6).toFixed(1))), vt_hvt_llp_pct: String(Math.max(2, +(3.2 - prof.lvtDelta * 0.4).toFixed(1))) }, drive: { drv_sub1x_pct: '7.5', drv_d1_d3_pct: '69.0', drv_d4_plus_pct: '23.5', bins: { D1: '30.0', D2: '25.0', D4: '13.5', D8: '6.2' } } },
          { path: 'u_tex', name: 'u_tex', depth: 1, area: { total_area: String(Math.round(131000 * scale)), logic_area: String(Math.round(89200 * scale)), sram_area: '41800', cts_area_pct: prof.ctsAreaPct.toFixed(1), gate_count: Math.round(4247619 * scale) }, vth: { vt_slvt_pct: '0.0', vt_slvt_llp_pct: '0.0', vt_lvt_pct: '18.5', vt_lvt_llp_pct: '10.5', vt_rvt_pct: '36.0', vt_rvt_llp_pct: '17.0', vt_hvt_pct: '11.5', vt_hvt_llp_pct: '6.5' }, drive: { drv_sub1x_pct: '13.2', drv_d1_d3_pct: '74.8', drv_d4_plus_pct: '12.0', bins: { D1: '36.0', D2: '25.8', D4: '8.0' } } },
          { path: 'u_warp', name: 'u_warp', depth: 1, area: { total_area: String(Math.round(75400 * scale)), logic_area: String(Math.round(51000 * scale)), sram_area: '24400', cts_area_pct: prof.ctsAreaPct.toFixed(1), gate_count: Math.round(2428571 * scale) }, vth: { vt_slvt_pct: '0.0', vt_slvt_llp_pct: '0.0', vt_lvt_pct: '15.0', vt_lvt_llp_pct: '9.0', vt_rvt_pct: '35.0', vt_rvt_llp_pct: '17.0', vt_hvt_pct: '15.0', vt_hvt_llp_pct: '9.0' }, drive: { drv_sub1x_pct: '12.0', drv_d1_d3_pct: '75.0', drv_d4_plus_pct: '13.0', bins: { D1: '35.0', D2: '26.0', D4: '9.0' } } },
        ],
      },
      publishes: demoState.publishes[vid] || [],
    } as T
  }

  const revSaveMatch = /^\/versions\/([^/]+)\/review$/.exec(path)
  if (revSaveMatch && body) {
    demoState.reviews[revSaveMatch[1]] = body as unknown as FloorplanVersionDetail['review']
    return { id: 'rev-1', ...body } as T
  }

  const propSaveMatch = /^\/versions\/([^/]+)\/proposals$/.exec(path)
  if (propSaveMatch && body) {
    const vid = propSaveMatch[1]
    const list = demoState.proposals[vid] || []
    const item: PlacementProposal = {
      id: `prop-${list.length + 1}`,
      title: String(body.title || 'Proposal'),
      note: String(body.note || ''),
      overrides: (body.overrides as MacroOverride[]) || [],
      changed_count: ((body.overrides as MacroOverride[]) || []).length,
      out_of_bounds_count: 0,
      overlap_count: 0,
      created_by: 'demo_user',
      created_at: new Date().toISOString(),
    }
    demoState.proposals[vid] = [item, ...list]
    return item as T
  }

  const prevMatch = /^\/versions\/([^/]+)\/confluence-preview$/.exec(path)
  if (prevMatch && body) {
    const vid = prevMatch[1]
    const isTop = vid.includes('top')
    const blkName = isTop ? (proj?.name || 'SOC_TOP') : (subBlk?.name || 'GPU')
    const fpVer = vid.endsWith('11') && !isTop ? 'FP_v1.1' : (isTop ? 'FP_v1.1' : 'FP_v1.2')
    const revNo = (demoState.publishes[vid]?.length || 0) + 1
    const suffix = String(body.title_suffix || '').trim()
    const title = `[${proj?.name || 'Atlas'}][${blkName}] Floorplan Review - ${fpVer}${suffix ? ` · ${suffix}` : ''} (Rev.${revNo})`
    const cfg = demoState.confluenceCfg[subBlk?.area_id || ''] || demoState.confluenceCfg['project'] || { space_key: 'SOCFP', parent_page_id: '102030', raw_url: '' }
    const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const badge = (v: string) => {
      const up = (v || 'PENDING').toUpperCase()
      const pal: Record<string, [string, string, string]> = {
        PASS: ['Green', '#dcfce7', '#166534'],
        WARN: ['Yellow', '#fef3c7', '#92400e'],
        ACTION: ['Red', '#fee2e2', '#991b1b'],
        'N/A': ['Grey', '#f1f5f9', '#475569'],
      }
      const [col, bg, fg] = pal[up] || ['Grey', '#f1f5f9', '#475569']
      const lbl = up === 'PENDING' ? '미검토' : up
      return {
        xhtml: `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${col}</ac:parameter><ac:parameter ac:name="title">${lbl}</ac:parameter></ac:structured-macro>`,
        html: `<span class="badge" style="background:${bg};color:${fg};">${lbl}</span>`,
      }
    }

    const liveRev = (body.live_review as FloorplanVersionDetail['review'] | undefined) || demoState.reviews[vid] || {
      overall_verdict: isTop ? 'PASS' : 'WARN',
      summary_note: isTop ? 'Sub-block 채널 간격 양호' : 'MBIST_G2의 rf_bank_1 우하단 이격 확인 필요',
      checklist: [],
      review_pins: [],
      datapaths: [],
      ahb_sram_list: [],
    }
    const demoScene = buildDemoScene(isTop, blkName, fpVer)
    const macroByName = new Map(demoScene.macros.map(m => [m.inst_name, m]))
    const macroByShort = new Map(demoScene.macros.map(m => [m.inst_name.split('/').pop() || m.inst_name, m]))
    const ahbRows = (liveRev.ahb_sram_list || []).filter(e => e.inst_name?.trim()).map(e => {
      const hit = macroByName.get(e.inst_name) || macroByShort.get(e.inst_name.split('/').pop() || e.inst_name)
      return {
        inst_name: hit ? hit.inst_name : e.inst_name,
        master: e.master || hit?.master || '—',
        llx: hit?.llx ?? null,
        lly: hit?.lly ?? null,
        orient: hit?.orient ?? '—',
        bist_group: hit?.bist_group ?? '—',
        note: e.note || '',
      }
    })
    const tplItems = (isTop ? defaultTpl.top_items : defaultTpl.subblock_items).filter(x => x.active)
    const vMap = new Map((liveRev.checklist || []).map(c => [c.item_id, c]))
    const mergedChecklist = tplItems.map(it => {
      const cur = vMap.get(it.id)
      return {
        item_id: it.id,
        title: cur?.title || it.title,
        description: cur?.description || it.description,
        verdict: cur?.verdict || 'PENDING',
        comment: cur?.comment || '',
        include_in_export: cur?.include_in_export !== false,
      }
    }).filter(r => r.include_in_export)

    const rawSnaps = (Array.isArray(body.captured_snapshots) ? body.captured_snapshots : []) as NonNullable<ConfluencePublishOptions['captured_snapshots']>
    const atts: { filename: string; byte_length: number; comment: string }[] = []
    const chkSnapMap = new Map<string, { filename: string; caption: string; mime: string; b64: string }[]>()
    const mainSnaps: { filename: string; caption: string; mime: string; b64: string }[] = []
    for (const s of rawSnaps) {
      const bytes = Math.floor((s.content_base64.length * 3) / 4)
      atts.push({ filename: s.filename, byte_length: bytes, comment: s.caption || '도면 캡처' })
      const rec = { filename: s.filename, caption: s.caption || s.filename, mime: s.mime_type || 'image/png', b64: s.content_base64 }
      if (s.checklist_item_id) {
        const arr = chkSnapMap.get(s.checklist_item_id) || []
        arr.push(rec)
        chkSnapMap.set(s.checklist_item_id, arr)
      } else {
        mainSnaps.push(rec)
      }
    }
    if (body.include_overview === true) atts.push({ filename: 'fp_01_overview.png', byte_length: 62400, comment: 'Floorplan Overview' })
    if (body.include_bist === true && !isTop && !chkSnapMap.has('chk_bist_group_mem')) {
      atts.push({ filename: 'fp_02_bist_groups.png', byte_length: 54800, comment: 'Memory BIST Groups' })
    }

    const useGrid = body.screenshot_layout !== 'stack'
    const activeInsts = (Array.isArray(body.active_instances_summary) ? body.active_instances_summary : []) as ConfluenceInstanceSummary[]
    const counts = { PASS: 0, WARN: 0, ACTION: 0, 'N/A': 0, PENDING: 0 }
    for (const r of mergedChecklist) counts[(r.verdict in counts ? r.verdict : 'PENDING') as keyof typeof counts]++
    const totalShots = mainSnaps.length + mergedChecklist.reduce((sum, r) => sum + (chkSnapMap.get(r.item_id)?.length || 0), 0)

    const renderSection = (forHtml: boolean) => {
      const bOf = (v: string) => (forHtml ? badge(v).html : badge(v).xhtml)
      const imgOf = (rec: { filename: string; caption: string; mime: string; b64: string }, width = 920) =>
        forHtml
          ? `<p class="fp-shot-cap"><strong>${esc(rec.caption)}</strong></p><figure class="fp-fig"><img src="data:${rec.mime};base64,${rec.b64}" alt="${esc(rec.caption)}" title="${esc(rec.filename)}" /></figure>`
          : `<p class="fp-shot-cap"><strong>${esc(rec.caption)}</strong></p><p><ac:image ac:width="${width}"><ri:attachment ri:filename="${esc(rec.filename)}"/></ac:image></p>`

      const renderShotPairs = (shots: { filename: string; caption: string; mime: string; b64: string }[]) => {
        if (!shots.length) return []
        if (!useGrid || shots.length === 1) return shots.map(s => imgOf(s, 920))
        const rows: string[] = [`<table class="fp-shot-grid"><tbody>`]
        for (let i = 0; i < shots.length; i += 2) {
          const left = shots[i]
          const right = shots[i + 1]
          if (!right) {
            rows.push(`<tr><td colspan="2" style="width:100%;vertical-align:top;">${imgOf(left, 920)}</td></tr>`)
          } else {
            rows.push(
              `<tr><td style="width:50%;vertical-align:top;">${imgOf(left, 520)}</td>` +
              `<td style="width:50%;vertical-align:top;">${imgOf(right, 520)}</td></tr>`,
            )
          }
        }
        rows.push(`</tbody></table>`)
        return rows
      }

      const renderAhbTable = () => {
        if (!ahbRows.length) return `<p style="color:#92400e;font-size:13px;"><em>※ AHB Bus Access 필요 SRAM Memory List 미등록</em></p>`
        return `<p><strong>AHB Bus Access 필요 SRAM Memory List (${ahbRows.length}개)</strong></p><table><thead><tr><th>#</th><th>SRAM Instance</th><th>Master</th><th>배치 좌표 (µm)</th><th>방향</th><th>BIST Group</th><th>Async Bridge / 포트 근접 메모</th></tr></thead><tbody>${ahbRows.map((sr, i) => `<tr><td>${i + 1}</td><td><code>${esc(sr.inst_name)}</code></td><td><code>${esc(sr.master)}</code></td><td>${sr.llx !== null && sr.lly !== null ? `<code>(${sr.llx}, ${sr.lly})</code>` : '<span style="color:#92400e;">도면 미매칭</span>'}</td><td><code>${esc(sr.orient)}</code></td><td>${esc(sr.bist_group)}</td><td>${sr.note ? esc(sr.note) : '—'}</td></tr>`).join('')}</tbody></table>`
      }

      const rawBounds = (liveRev.user_bounds || []) as UserFloorplanBound[]
      const ubSummaryArr = (Array.isArray(body.user_bounds_summary) ? body.user_bounds_summary : []) as ConfluenceUserBoundSummary[]
      const ubSummaryMap = new Map(ubSummaryArr.map(s => [s.id || s.name, s]))
      const renderUserBoundsTable = () => {
        if (!rawBounds.length) return ''
        const cmdLines: string[] = []
        const rowsHtml = rawBounds.map((ub, i) => {
          const toolLbl = ub.source_tool === 'fusion_compiler' ? 'Fusion Compiler' : 'Innovus'
          const allPts = [...(ub.points || []), ...((ub.extra_polygons || []).flat())]
          const xs = allPts.map(p => p[0])
          const ys = allPts.map(p => p[1])
          const coordStr = xs.length ? `<code>(${Math.min(...xs).toFixed(1)}, ${Math.min(...ys).toFixed(1)}) ~ (${Math.max(...xs).toFixed(1)}, ${Math.max(...ys).toFixed(1)})</code>` : '—'
          const patStr = ub.member_patterns?.length ? ub.member_patterns.slice(0, 4).map(p => `<code>${esc(p)}</code>`).join(', ') : '—'
          const sum = ubSummaryMap.get(ub.id) || ubSummaryMap.get(ub.name)
          const containStr = sum && sum.inside_pct !== null
            ? `<span style="color:${sum.inside_pct >= 99.5 && !sum.outside_macros.length ? '#166534' : sum.inside_pct >= 80 && !sum.outside_macros.length ? '#b45309' : '#dc2626'};font-weight:700;">${sum.inside_pct.toFixed(1)}% 포함</span>${sum.outside_cells > 0 ? ` (이탈 ~${sum.outside_cells.toLocaleString()} cells)` : ''}`
            : '—'
          if (ub.command?.trim()) cmdLines.push(`# [${toolLbl}] ${ub.name}\n${ub.command.trim()}`)
          return `<tr><td>${i + 1}</td><td><code>${esc(ub.name)}</code></td><td>${esc(toolLbl)}</td><td><code>${esc(ub.bound_type.toUpperCase())}</code></td><td>${coordStr}</td><td>${patStr}</td><td>${containStr}</td></tr>`
        }).join('')
        const cmdBlock = cmdLines.length
          ? `<pre style="margin:6px 0 12px;padding:9px 12px;border:1px solid #cbd5e1;border-radius:6px;background:#0f172a;color:#e2e8f0;overflow:auto;font-size:11.5px;line-height:1.45;"><code style="background:transparent;color:inherit;padding:0;font-size:inherit;">${esc(cmdLines.join('\n'))}</code></pre>`
          : ''
        return `<p><strong>CMU Floorplan Bound 설정 (${rawBounds.length}개)</strong></p><table><thead><tr><th>#</th><th>Bound 이름</th><th>Tool</th><th>유형</th><th>좌표 (µm)</th><th>대상 패턴</th><th>포함률 / 이탈</th></tr></thead><tbody>${rowsHtml}</tbody></table>${cmdBlock}`
      }

      const lines: string[] = [
        `<p><strong>Design Atlas Floorplan Review</strong> · <code>Rev.${revNo}</code></p>`,
        `<table class="fp-meta-tbl"><tbody>`,
        `<tr><th>Project / 대상</th><td><strong>${esc(proj?.name || 'Atlas')}</strong> / ${isTop ? 'TOP (Full-chip)' : `Sub-block (${esc(blkName)})`}</td><th>Floorplan 버전</th><td><strong>${esc(fpVer)}</strong></td><th>종합 판정</th><td>${bOf(liveRev.overall_verdict)}</td></tr>`,
        `<tr><th>첨부 스크린샷</th><td><strong>${totalShots}장</strong></td><th>체크리스트</th><td colspan="3">${mergedChecklist.length ? `PASS <strong>${counts.PASS}</strong> · WARN <strong>${counts.WARN}</strong> · ACTION <strong>${counts.ACTION}</strong> · 미검토 ${counts.PENDING}` : '—'}</td></tr>`,
        `</tbody></table>`,
      ]
      if (liveRev.summary_note?.trim()) {
        const noteHtml = esc(liveRev.summary_note.trim()).replace(/\n/g, '<br/>')
        lines.push(forHtml
          ? `<div class="info-box"><strong>종합 검토 의견</strong><p>${noteHtml}</p></div>`
          : `<ac:structured-macro ac:name="info"><ac:parameter ac:name="title">종합 검토 의견</ac:parameter><ac:rich-text-body><p>${noteHtml}</p></ac:rich-text-body></ac:structured-macro>`)
      }

      let secNo = 1
      if (mainSnaps.length) {
        lines.push(`<h2>${secNo++}. Floorplan 추가 뷰 스크린샷 (${mainSnaps.length}장)</h2>`)
        lines.push(...renderShotPairs(mainSnaps))
      }

      let ahbRendered = false
      let boundsRendered = false
      if (mergedChecklist.length) {
        lines.push(`<h2>${secNo++}. 체크리스트별 Floorplan 스크린샷</h2>`)
        const pendingCards: { idx: number; r: ChecklistVerdict; snaps: { filename: string; caption: string; mime: string; b64: string }[] }[] = []
        const renderCompactCard = (c: { idx: number; r: ChecklistVerdict; snaps: { filename: string; caption: string; mime: string; b64: string }[] }, imgWidth = 520) => {
          const parts = [`<p class="fp-chk-card-head"><strong>${c.idx}. ${esc(c.r.title)}</strong> ${bOf(c.r.verdict)}</p>`]
          if (c.r.comment.trim()) parts.push(`<p class="fp-chk-comment">${esc(c.r.comment.trim()).replace(/\n/g, '<br/>')}</p>`)
          if (c.snaps.length) parts.push(imgOf(c.snaps[0], imgWidth))
          return parts.join('')
        }
        const flushCards = () => {
          if (!pendingCards.length) return
          lines.push(`<table class="fp-shot-grid"><tbody>`)
          for (let i = 0; i < pendingCards.length; i += 2) {
            const left = pendingCards[i]
            const right = pendingCards[i + 1]
            if (!right) {
              lines.push(`<tr><td colspan="2" style="width:100%;vertical-align:top;">${renderCompactCard(left, 920)}</td></tr>`)
            } else {
              lines.push(
                `<tr><td style="width:50%;vertical-align:top;">${renderCompactCard(left, 520)}</td>` +
                `<td style="width:50%;vertical-align:top;">${renderCompactCard(right, 520)}</td></tr>`,
              )
            }
          }
          lines.push(`</tbody></table>`)
          pendingCards.length = 0
        }

        mergedChecklist.forEach((r, i) => {
          const idx = i + 1
          const itemSnaps = chkSnapMap.get(r.item_id) || []
          const isWide = r.item_id === AHB_CHECKLIST_ITEM_ID || (r.item_id === CMU_CHECKLIST_ITEM_ID && rawBounds.length > 0) || itemSnaps.length >= 2 || !useGrid
          if (!isWide) {
            pendingCards.push({ idx, r, snaps: itemSnaps })
            return
          }
          flushCards()
          lines.push(`<h3>${idx}. ${esc(r.title)} ${bOf(r.verdict)}</h3>`)
          if (r.comment.trim()) lines.push(`<p>${esc(r.comment.trim()).replace(/\n/g, '<br/>')}</p>`)
          if (r.item_id === CMU_CHECKLIST_ITEM_ID && rawBounds.length > 0) {
            lines.push(renderUserBoundsTable())
            boundsRendered = true
          }
          if (r.item_id === AHB_CHECKLIST_ITEM_ID) {
            lines.push(renderAhbTable())
            ahbRendered = true
          }
          if (itemSnaps.length) lines.push(...renderShotPairs(itemSnaps))
        })
        flushCards()
      }
      if (rawBounds.length && !boundsRendered) lines.push(renderUserBoundsTable())
      if (ahbRows.length && !ahbRendered) lines.push(renderAhbTable())

      if (body.include_instances === true && activeInsts.length) {
        lines.push(`<h2>${secNo++}. 표시 Instance 물리 배치 요약</h2>`)
        lines.push(`<table><thead><tr><th>Instance 경로</th><th>Std-cell 수</th><th>셀 면적 (µm²)</th><th>소속 Hard Macro</th></tr></thead><tbody>`)
        for (const inst of activeInsts) {
          lines.push(`<tr><td><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${esc(inst.color)};margin-right:6px;"></span><code>${esc(inst.path)}</code></td><td>${inst.cell_count.toLocaleString()}</td><td>${inst.area_um2.toLocaleString()}</td><td>${inst.macro_count}</td></tr>`)
        }
        lines.push(`</tbody></table>`)
      }
      const ctsClocks = (Array.isArray(body.cts_clocks_summary) ? body.cts_clocks_summary : []) as CtsClockSummary[]
      if (body.include_cts_summary === true && ctsClocks.length) {
        lines.push(`<h2>${secNo++}. CTS · Clock Tree QoR 요약</h2>`)
        lines.push(`<table><thead><tr><th>Clock</th><th>Sink 수</th><th>Clock Cell</th><th>Depth (Min~Max)</th><th>Latency (Min~Max ps)</th><th>Global Skew (ps)</th><th>Max Slew (ps)</th><th>Bound 이탈</th></tr></thead><tbody>`)
        for (const ck of ctsClocks) {
          const latStr = ck.min_latency_ps !== null && ck.max_latency_ps !== null ? `${ck.min_latency_ps} ~ ${ck.max_latency_ps}` : '—'
          const oobHtml = ck.out_of_bound_sinks > 0 ? `<span style="color:#dc2626;font-weight:700;">${ck.out_of_bound_sinks}개</span>` : '0'
          lines.push(`<tr><td><code>${esc(ck.name)}</code></td><td>${ck.sink_count.toLocaleString()}</td><td>${ck.cell_count.toLocaleString()}</td><td>L${ck.min_depth} ~ L${ck.max_depth}</td><td>${latStr}</td><td><strong>${ck.global_skew_ps ?? '—'}</strong></td><td>${ck.max_slew_ps ?? '—'}</td><td>${oobHtml}</td></tr>`)
        }
        lines.push(`</tbody></table>`)
      }
      if (body.include_step_progression === true) {
        const allDemoVers: FloorplanVersionSummary[] = [
          ...buildDemoStepSummaries(proj, topBlk, true),
          ...(subBlk && subBlk !== topBlk ? buildDemoStepSummaries(proj, subBlk, false) : []),
        ]
        const curDemo = allDemoVers.find(v => v.id === vid)
        const sibs = curDemo
          ? allDemoVers
              .filter(v => v.block_id === curDemo.block_id && v.net_ver === curDemo.net_ver && v.revision === curDemo.revision && v.layout === curDemo.layout)
              .sort((a, b) => compareStageKeys(a.eco_num || a.step, b.eco_num || b.step))
          : []
        if (sibs.length) {
          const firstLbl = getStageSpec(sibs[0].eco_num || sibs[0].step).label
          const lastLbl = getStageSpec(sibs[sibs.length - 1].eco_num || sibs[sibs.length - 1].step).label
          lines.push(`<h2>${secNo++}. 물리 단계 · ECO 추이 요약 (${esc(firstLbl)} → ${esc(lastLbl)})</h2>`)
          lines.push(`<table><thead><tr><th>ECO / 단계</th><th>판정</th><th>Std-cell 수</th><th>Density Peak / Mean</th><th>Hotspot (≥85%)</th><th>CTS Buffers</th><th>Worst Skew (ps)</th><th>Bound 이탈</th></tr></thead><tbody>`)
          for (const s of sibs) {
            const k = s.step_kpi || {}
            const stepTag = getStageSpec(s.eco_num || s.step).label
            const curMark = s.id === vid ? ' <em>(현재)</em>' : ''
            lines.push(`<tr><td><strong>${esc(stepTag)}</strong>${curMark}</td><td>${bOf(s.overall_verdict)}</td><td>${k.std_cell_count != null ? k.std_cell_count.toLocaleString() : '—'}</td><td>${k.density_peak_pct != null ? `${k.density_peak_pct}%` : '—'} / ${k.density_mean_pct != null ? `${k.density_mean_pct}%` : '—'}</td><td>${k.density_hotspot_bins ?? '—'}</td><td>${k.cts_node_count != null ? k.cts_node_count.toLocaleString() : '—'}</td><td>${k.cts_worst_skew_ps != null ? `${k.cts_worst_skew_ps} ps` : '—'}</td><td>${k.cts_out_of_bound_sinks ?? '—'}</td></tr>`)
          }
          lines.push(`</tbody></table>`)
        }
      }
      if (body.include_metrics === true) {
        lines.push(`<h2>${secNo++}. 물리 지표 요약 (Area · LVT Ratio · Drive Strength)</h2>`)
        lines.push(`<table><thead><tr><th>분류</th><th>주요 지표</th><th>수치</th></tr></thead><tbody><tr><td><strong>Area</strong></td><td>Total / Logic / SRAM / CTS</td><td>Total 482,600 · Logic 362,800 · SRAM 98,400 · CTS 4.43%</td></tr><tr><td><strong>Vth</strong></td><td>LVT / RVT / HVT</td><td><strong>LVT 34.2%</strong> · RVT 49.6% · HVT 16.2%</td></tr><tr><td><strong>Drive</strong></td><td>sub-1x / D1–D3 / D4+</td><td>sub-1x 11.2% · D1–D3 72.5% · D4+ 16.3%</td></tr></tbody></table>`)
      }
      if (body.include_pins === true && liveRev.review_pins?.length) {
        lines.push(`<h2>${secNo++}. 도면 위치별 코멘트 (Review Pins)</h2>`)
        lines.push(`<table><thead><tr><th>#</th><th>구분</th><th>좌표 (µm)</th><th>제목 및 상세 의견</th><th>상태</th></tr></thead><tbody>`)
        for (const pin of liveRev.review_pins) {
          lines.push(`<tr><td><strong>#${pin.number}</strong></td><td>${bOf(pin.severity)}</td><td><code>(${pin.x}, ${pin.y})</code></td><td><strong>${esc(pin.title)}</strong>${pin.comment ? `<br/>${esc(pin.comment)}` : ''}</td><td>${pin.resolved ? '해결됨' : '미해결'}</td></tr>`)
        }
        lines.push(`</tbody></table>`)
      }
      return lines.join('\n')
    }

    const storage_xhtml = renderSection(false)
    const standalone_html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"/><title>${esc(title)}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Pretendard","Segoe UI",sans-serif;color:#0f172a;background:#fff;max-width:1240px;margin:16px auto;padding:0 20px 32px;line-height:1.48;font-size:13.5px}h1{font-size:19px;border-bottom:2px solid #0f172a;padding-bottom:6px;margin:0 0 10px}h2{font-size:15.5px;margin:18px 0 8px;border-left:3.5px solid #2563eb;padding-left:9px}h3{font-size:14px;margin:14px 0 6px;display:flex;align-items:center;gap:8px}h4{font-size:13.5px;margin:12px 0 6px;display:flex;align-items:center;gap:8px}table{border-collapse:collapse;width:100%;margin:8px 0 14px;font-size:12.5px}th,td{border:1px solid #cbd5e1;padding:6px 9px;text-align:left;vertical-align:top}th{background:#f8fafc;font-weight:600;color:#334155;white-space:nowrap}table.fp-shot-grid{border-collapse:separate;border-spacing:10px;margin:6px -10px 14px;width:calc(100% + 20px);table-layout:fixed}table.fp-shot-grid td{border:1px solid #cbd5e1;border-radius:8px;background:#f8fafc;padding:10px}table.fp-shot-grid td:empty{border:none;background:transparent}.fp-chk-card-head{margin:0 0 5px;font-size:13px;display:flex;align-items:center;justify-content:space-between;gap:8px}.fp-chk-comment{margin:0 0 6px;font-size:12.5px;color:#334155}.fp-shot-cap{margin:0 0 6px;font-size:12.5px;color:#1e293b}code{font-family:monospace;background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:12px}.badge{display:inline-block;padding:2px 8px;border-radius:4px;font-weight:700;font-size:11px;white-space:nowrap}.info-box{margin:10px 0 14px;padding:10px 13px;border:1px solid #bfdbfe;border-left:4px solid #2563eb;border-radius:6px;background:#eff6ff}.info-box strong{display:block;margin-bottom:3px;color:#1e3a8a}.info-box p{margin:0}.fp-fig{margin:4px 0 8px;padding:6px;border:1px solid #e2e8f0;border-radius:6px;background:#fff}table.fp-shot-grid .fp-fig{margin:0;padding:4px}.fp-fig img{display:block;width:100%;height:auto;border-radius:4px;background:#fff}</style></head><body><h1>${esc(title)}</h1>${renderSection(true)}</body></html>`
    return {
      title,
      publish_rev: revNo,
      space_key: cfg.space_key || 'SOCFP',
      parent_page_id: cfg.parent_page_id || '102030',
      attachment_count: atts.length,
      total_attachment_bytes: atts.reduce((s, a) => s + a.byte_length, 0),
      attachments: atts,
      storage_xhtml,
      standalone_html,
    } as T
  }

  const pubMatch = /^\/versions\/([^/]+)\/confluence-publish$/.exec(path)
  if (pubMatch && body) {
    const vid = pubMatch[1]
    if (body.live_review) {
      demoState.reviews[vid] = body.live_review as FloorplanVersionDetail['review']
    }
    const list = demoState.publishes[vid] || []
    const revNo = list.length + 1
    const rawSnaps = Array.isArray(body.captured_snapshots) ? body.captured_snapshots : []
    const hasBistLive = rawSnaps.some((s: { checklist_item_id?: string | null }) => s.checklist_item_id === 'chk_bist_group_mem')
    const attCount = rawSnaps.length + (body.include_overview === true ? 1 : 0) + (body.include_bist === true && !hasBistLive ? 1 : 0)
    const entry = {
      id: `pub-${revNo}`,
      publish_rev: revNo,
      title: `[${proj?.name || 'Atlas'}] Floorplan Review (Rev.${revNo})`,
      space_key: 'SOCFP',
      parent_page_id: '102030',
      page_id: String(900100 + revNo),
      page_url: `https://confluence.example/pages/viewpage.action?pageId=${900100 + revNo}`,
      attachment_count: attCount,
      total_attachment_bytes: 117200 + rawSnaps.length * 95000,
      created_at: new Date().toISOString(),
    }
    demoState.publishes[vid] = [entry, ...list]
    return entry as T
  }

  // --- TOP Floorplan Review Demo APIs ---
  const topCatMatch = /^\/projects\/([^/?]+)\/top-catalog/.exec(path)
  if (topCatMatch && !body) {
    const pid = decodeURIComponent(topCatMatch[1])
    const demoSubBlocks = [
      {
        block_id: 'demo-blk-cpu',
        block_name: 'CPU_CORE',
        is_top: false,
        fp_versions: [
          {
            id: 'demo-top-sub::cpu::cts',
            block_id: 'demo-blk-cpu',
            fp_ver: 'NET_02/rev2/POST/cts',
            step: 'cts',
            design_stage: 'cts',
            net_ver: 'NET_02',
            revision: 'rev2',
            layout: 'POST',
            eco_num: 'cts',
            scope_kind: 'subblock' as const,
            design_name: 'CPU_CORE',
            title: 'CPU_CORE · NET_02 · rev2 · CTS',
            stats: { die_width_um: 920, die_height_um: 760, die_area_um2: 646400, std_cell_area_um2: 332000, macro_area_um2: 148000, sram_count: 6, macro_count: 7, pin_count: 14 },
          },
          {
            id: 'demo-top-sub::cpu::place',
            block_id: 'demo-blk-cpu',
            fp_ver: 'NET_02/rev1/POST/place',
            step: 'place',
            design_stage: 'place',
            net_ver: 'NET_02',
            revision: 'rev1',
            layout: 'POST',
            eco_num: 'place',
            scope_kind: 'subblock' as const,
            design_name: 'CPU_CORE',
            title: 'CPU_CORE · NET_02 · rev1 · PLACE',
            stats: { die_width_um: 920, die_height_um: 760, die_area_um2: 646400, std_cell_area_um2: 318000, macro_area_um2: 148000, sram_count: 6, macro_count: 7, pin_count: 14 },
          },
        ],
        area_uploads: [
          {
            id: 'demo-area-cpu-cts',
            block_id: 'demo-blk-cpu',
            version_id: 'demo-ver-cpu',
            original_filename: 'cpu_core_cts_area.csv',
            process_label: 'TT',
            design_stage: 'cts',
            step: 'cts',
            total_area: 480000,
            logic_area: 332000,
            sram_area: 148000,
            total_cells: 245000,
            sram_cells: 6,
            gate_count: 1660000,
          },
        ],
      },
      {
        block_id: 'demo-blk-gpu',
        block_name: 'GPU_SHADER',
        is_top: false,
        fp_versions: [
          {
            id: 'demo-top-sub::gpu::cts',
            block_id: 'demo-blk-gpu',
            fp_ver: 'NET_02/rev2/POST/cts',
            step: 'cts',
            design_stage: 'cts',
            net_ver: 'NET_02',
            revision: 'rev2',
            layout: 'POST',
            eco_num: 'cts',
            scope_kind: 'subblock' as const,
            design_name: 'GPU_SHADER',
            title: 'GPU_SHADER · NET_02 · rev2 · CTS',
            stats: { die_width_um: 1140, die_height_um: 1320, die_area_um2: 1382400, std_cell_area_um2: 718000, macro_area_um2: 335000, sram_count: 8, macro_count: 10, pin_count: 16 },
          },
        ],
        area_uploads: [
          {
            id: 'demo-area-gpu-cts',
            block_id: 'demo-blk-gpu',
            version_id: 'demo-ver-gpu',
            original_filename: 'gpu_shader_cts_area.csv',
            process_label: 'TT',
            design_stage: 'cts',
            step: 'cts',
            total_area: 1053000,
            logic_area: 718000,
            sram_area: 335000,
            total_cells: 512000,
            sram_cells: 8,
            gate_count: 3590000,
          },
        ],
      },
      {
        block_id: 'demo-blk-npu',
        block_name: 'NPU_TILE',
        is_top: false,
        fp_versions: [
          {
            id: 'demo-top-sub::npu::cts',
            block_id: 'demo-blk-npu',
            fp_ver: 'NET_02/rev2/POST/cts',
            step: 'cts',
            design_stage: 'cts',
            net_ver: 'NET_02',
            revision: 'rev2',
            layout: 'POST',
            eco_num: 'cts',
            scope_kind: 'subblock' as const,
            design_name: 'NPU_TILE',
            title: 'NPU_TILE · NET_02 · rev2 · CTS',
            stats: { die_width_um: 920, die_height_um: 700, die_area_um2: 644000, std_cell_area_um2: 356000, macro_area_um2: 142000, sram_count: 6, macro_count: 6, pin_count: 12 },
          },
        ],
        area_uploads: [
          {
            id: 'demo-area-npu-cts',
            block_id: 'demo-blk-npu',
            version_id: 'demo-ver-npu',
            original_filename: 'npu_tile_cts_area.csv',
            process_label: 'TT',
            design_stage: 'cts',
            step: 'cts',
            total_area: 498000,
            logic_area: 356000,
            sram_area: 142000,
            total_cells: 268000,
            sram_cells: 6,
            gate_count: 1780000,
          },
        ],
      },
      {
        block_id: 'demo-blk-isp',
        block_name: 'ISP_DMA',
        is_top: false,
        fp_versions: [],
        area_uploads: [
          {
            id: 'demo-area-isp-syn',
            block_id: 'demo-blk-isp',
            version_id: 'demo-ver-isp',
            original_filename: 'isp_dma_syn_area.csv',
            process_label: 'TT',
            design_stage: 'syn',
            step: 'syn',
            total_area: 218000,
            logic_area: 168000,
            sram_area: 50000,
            total_cells: 124000,
            sram_cells: 4,
            gate_count: 840000,
          },
        ],
      },
    ]
    const out: TopCatalogData = {
      project_id: pid,
      project_name: proj?.name || 'SOC_TOP',
      unit_area: 0.2,
      blocks: demoSubBlocks,
      top_plans: demoState.topPlans[pid] || [],
    }
    return out as T
  }

  const topBundleMatch = /^\/versions\/([^/?]+)\/top-subblock-bundle/.exec(path)
  if (topBundleMatch && !body) {
    const fvid = decodeURIComponent(topBundleMatch[1])
    if (fvid.includes('::cpu::')) {
      const bundle: TopSubblockBundle = {
        fp_version_id: fvid,
        block_id: 'demo-blk-cpu',
        block_name: 'CPU_CORE',
        fp_ver: fvid.endsWith('place') ? 'NET_02/rev1/POST/place' : 'NET_02/rev2/POST/cts',
        step: fvid.endsWith('place') ? 'place' : 'cts',
        design_name: 'CPU_CORE',
        die_bbox: [0, 0, 920, 760],
        die_polygon: [[0, 0], [920, 0], [920, 520], [700, 520], [700, 760], [0, 760]],
        macros: [
          { inst_name: 'u_l1i/sram_0', master: 'SRAM_256x64', kind: 'sram', llx: 40, lly: 540, width: 150, height: 170, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_l1i/sram_1', master: 'SRAM_256x64', kind: 'sram', llx: 210, lly: 540, width: 150, height: 170, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_l1d/sram_0', master: 'SRAM_256x64', kind: 'sram', llx: 380, lly: 540, width: 150, height: 170, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_l2/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 40, lly: 280, width: 180, height: 210, orient: 'N', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 40, lly: 40, width: 180, height: 210, orient: 'N', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_btb/rf_0', master: 'RF_128x64', kind: 'sram', llx: 720, lly: 290, width: 140, height: 180, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_dbg/rom_0', master: 'BOOT_ROM', kind: 'macro', llx: 720, lly: 60, width: 140, height: 140, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        ],
        pins: [
          { name: 'ahb_cpu_gpu_haddr[31:0]', direction: 'OUTPUT', x: 920, y: 390, side: 'R' },
          { name: 'ahb_cpu_gpu_hwdata[31:0]', direction: 'OUTPUT', x: 920, y: 350, side: 'R' },
          { name: 'ahb_cpu_gpu_hrdata[31:0]', direction: 'INPUT', x: 920, y: 310, side: 'R' },
          { name: 'ahb_cpu_gpu_htrans[1:0]', direction: 'OUTPUT', x: 920, y: 280, side: 'R' },
          { name: 'ahb_cpu_gpu_hready', direction: 'INPUT', x: 920, y: 260, side: 'R' },
          { name: 'apb_pll_paddr[15:0]', direction: 'OUTPUT', x: 920, y: 130, side: 'R' },
          { name: 'apb_pll_pwdata[31:0]', direction: 'OUTPUT', x: 920, y: 95, side: 'R' },
          { name: 'ahb_cpu_npu_haddr[31:0]', direction: 'OUTPUT', x: 420, y: 0, side: 'B' },
          { name: 'ahb_cpu_npu_hwdata[31:0]', direction: 'OUTPUT', x: 465, y: 0, side: 'B' },
          { name: 'ahb_cpu_npu_hrdata[31:0]', direction: 'INPUT', x: 510, y: 0, side: 'B' },
          { name: 'ahb_cpu_npu_hsel', direction: 'OUTPUT', x: 550, y: 0, side: 'B' },
          { name: 'irq_gpu_done', direction: 'INPUT', x: 920, y: 450, side: 'R' },
          { name: 'irq_npu_done', direction: 'INPUT', x: 320, y: 0, side: 'B' },
          { name: 'clk_cpu_in', direction: 'INPUT', x: 820, y: 0, side: 'B' },
        ],
        stats: { die_width_um: 920, die_height_um: 760, die_area_um2: 646400, std_cell_area_um2: fvid.endsWith('place') ? 318000 : 332000, macro_area_um2: 148000, sram_count: 6, macro_count: 7 },
      }
      return bundle as T
    }
    if (fvid.includes('::gpu::')) {
      const bundle: TopSubblockBundle = {
        fp_version_id: fvid,
        block_id: 'demo-blk-gpu',
        block_name: 'GPU_SHADER',
        fp_ver: 'NET_02/rev2/POST/cts',
        step: 'cts',
        design_name: 'GPU_SHADER',
        die_bbox: [0, 0, 1140, 1320],
        die_polygon: [[340, 0], [1140, 0], [1140, 1320], [0, 1320], [0, 360], [340, 360]],
        macros: [
          { inst_name: 'u_tex/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 60, lly: 1020, width: 200, height: 240, orient: 'N', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_tex/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 290, lly: 1020, width: 200, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 860, lly: 1020, width: 220, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 860, lly: 740, width: 220, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_2', master: 'SRAM_512x128', kind: 'sram', llx: 860, lly: 460, width: 220, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_3', master: 'SRAM_512x128', kind: 'sram', llx: 860, lly: 180, width: 220, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_rf/bank_0', master: 'RF_256x64', kind: 'sram', llx: 400, lly: 80, width: 180, height: 220, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_rf/bank_1', master: 'RF_256x64', kind: 'sram', llx: 610, lly: 80, width: 180, height: 220, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_disp/phy_tx', master: 'DP_TX_PHY', kind: 'ip', llx: 900, lly: 40, width: 190, height: 110, orient: 'N', status: 'FIXED', halo_um: [10, 10, 10, 10] },
        ],
        pins: [
          { name: 'ahb_cpu_gpu_haddr[31:0]', direction: 'INPUT', x: 0, y: 940, side: 'L' },
          { name: 'ahb_cpu_gpu_hwdata[31:0]', direction: 'INPUT', x: 0, y: 900, side: 'L' },
          { name: 'ahb_cpu_gpu_hrdata[31:0]', direction: 'OUTPUT', x: 0, y: 860, side: 'L' },
          { name: 'ahb_cpu_gpu_htrans[1:0]', direction: 'INPUT', x: 0, y: 830, side: 'L' },
          { name: 'ahb_cpu_gpu_hready', direction: 'OUTPUT', x: 0, y: 805, side: 'L' },
          { name: 'irq_gpu_done', direction: 'OUTPUT', x: 0, y: 1010, side: 'L' },
          { name: 'axi_npu_gpu_awaddr[31:0]', direction: 'INPUT', x: 0, y: 560, side: 'L' },
          { name: 'axi_npu_gpu_wdata[127:0]', direction: 'INPUT', x: 0, y: 515, side: 'L' },
          { name: 'axi_npu_gpu_rdata[127:0]', direction: 'OUTPUT', x: 0, y: 470, side: 'L' },
          { name: 'axi_ddr0_awaddr[39:0]', direction: 'OUTPUT', x: 460, y: 0, side: 'B' },
          { name: 'axi_ddr0_wdata[127:0]', direction: 'OUTPUT', x: 520, y: 0, side: 'B' },
          { name: 'axi_ddr0_rdata[127:0]', direction: 'INPUT', x: 580, y: 0, side: 'B' },
          { name: 'axi_ddr1_awaddr[39:0]', direction: 'OUTPUT', x: 860, y: 0, side: 'B' },
          { name: 'axi_ddr1_wdata[127:0]', direction: 'OUTPUT', x: 920, y: 0, side: 'B' },
          { name: 'axi_ddr1_rdata[127:0]', direction: 'INPUT', x: 980, y: 0, side: 'B' },
          { name: 'dp_tx[0]', direction: 'OUTPUT', x: 1140, y: 840, side: 'R' },
        ],
        stats: { die_width_um: 1140, die_height_um: 1320, die_area_um2: 1382400, std_cell_area_um2: 718000, macro_area_um2: 335000, sram_count: 8, macro_count: 9 },
      }
      return bundle as T
    }
    const bundle: TopSubblockBundle = {
      fp_version_id: fvid,
      block_id: 'demo-blk-npu',
      block_name: 'NPU_TILE',
      fp_ver: 'NET_02/rev2/POST/cts',
      step: 'cts',
      design_name: 'NPU_TILE',
      die_bbox: [0, 0, 920, 700],
      die_polygon: [[0, 0], [920, 0], [920, 700], [0, 700]],
      macros: [
        { inst_name: 'u_wbuf/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 60, lly: 440, width: 190, height: 210, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_wbuf/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 280, lly: 440, width: 190, height: 210, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_abuf/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 60, lly: 60, width: 190, height: 210, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_abuf/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 280, lly: 60, width: 190, height: 210, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_obuf/sram_0', master: 'SRAM_256x64', kind: 'sram', llx: 700, lly: 440, width: 160, height: 200, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_obuf/sram_1', master: 'SRAM_256x64', kind: 'sram', llx: 700, lly: 80, width: 160, height: 200, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
      ],
      pins: [
        { name: 'ahb_cpu_npu_haddr[31:0]', direction: 'INPUT', x: 420, y: 700, side: 'T' },
        { name: 'ahb_cpu_npu_hwdata[31:0]', direction: 'INPUT', x: 465, y: 700, side: 'T' },
        { name: 'ahb_cpu_npu_hrdata[31:0]', direction: 'OUTPUT', x: 510, y: 700, side: 'T' },
        { name: 'ahb_cpu_npu_hsel', direction: 'INPUT', x: 550, y: 700, side: 'T' },
        { name: 'irq_npu_done', direction: 'OUTPUT', x: 600, y: 700, side: 'T' },
        { name: 'axi_npu_gpu_awaddr[31:0]', direction: 'OUTPUT', x: 0, y: 470, side: 'L' },
        { name: 'axi_npu_gpu_wdata[127:0]', direction: 'OUTPUT', x: 0, y: 420, side: 'L' },
        { name: 'axi_npu_gpu_rdata[127:0]', direction: 'INPUT', x: 0, y: 370, side: 'L' },
      ],
      stats: { die_width_um: 920, die_height_um: 700, die_area_um2: 644000, std_cell_area_um2: 356000, macro_area_um2: 142000, sram_count: 6, macro_count: 6 },
    }
    return bundle as T
  }

  const topSaveMatch = /^\/projects\/([^/]+)\/top-plans$/.exec(path)
  if (topSaveMatch && body) {
    const pid = decodeURIComponent(topSaveMatch[1])
    const list = demoState.topPlans[pid] || []
    const existingId = typeof body.plan_id === 'string' && body.plan_id ? body.plan_id : null
    const now = new Date().toISOString()
    const saved: TopFloorplanPlan = {
      ...(body as unknown as TopFloorplanPlan),
      id: existingId || `demo-top-plan-${Date.now()}`,
      entity_id: existingId || `demo-top-plan-ent-${Date.now()}`,
      row_version: existingId ? ((list.find(x => x.id === existingId)?.row_version || 1) + 1) : 1,
      created_by: 'Demo Engineer',
      updated_at: now,
    }
    demoState.topPlans[pid] = [saved, ...list.filter(x => x.id !== saved.id)]
    return saved as T
  }

  const topDelMatch = /^\/top-plans\/([^/]+)\/delete$/.exec(path)
  if (topDelMatch && body) {
    const planId = decodeURIComponent(topDelMatch[1])
    for (const key of Object.keys(demoState.topPlans)) {
      demoState.topPlans[key] = demoState.topPlans[key].filter(x => x.id !== planId)
    }
    return { id: planId, deleted: true } as T
  }

  return {} as T
}
