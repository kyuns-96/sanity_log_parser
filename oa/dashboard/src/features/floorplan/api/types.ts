import type { UserFloorplanBound } from '../boundCommands'
import type { CtsClockSummary, CtsPackSummary, CtsViewState } from '../ctsPack'
import type { PmkPackSummary } from '../pmkPack'
import type { RoutingPackSummary } from '../routingPack'
import type { ScanPackSummary } from '../scanPack'
import type { CellNamePackSummary } from '../cellNamePack'
import type { TopBusLink, TopBusProtocol } from '../topFloorplan'
import type { DensityMapMode } from '../densityMap'
import type { DesignStep } from '../designSteps'
import type { ChecklistCopiedFrom, DataChainGroupRule } from '../checklistReuse'
import type { DataFlowEdge, FlowStepMode, FlowStepUnit, FlowView } from '../mermaidDataPath'
import i18n from '@/lib/i18n'

export type Orient = 'N' | 'S' | 'E' | 'W' | 'FN' | 'FS' | 'FE' | 'FW'

export const DEF_TO_ICC2: Record<Orient, string> = {
  N: 'R0', S: 'R180', FN: 'MY', FS: 'MX', W: 'R90', E: 'R270', FW: 'MX90', FE: 'MY90',
}

export const OPENROAD_TO_DEF: Record<string, Orient> = {
  R0: 'N', R180: 'S', MY: 'FN', MX: 'FS', R90: 'W', R270: 'E', MX90: 'FW', MY90: 'FE',
  N: 'N', S: 'S', FN: 'FN', FS: 'FS', W: 'W', E: 'E', FW: 'FW', FE: 'FE',
}

export const BIST_PALETTE = [
  '#2563eb', '#dc2626', '#16a34a', '#d97706', '#9333ea',
  '#0891b2', '#db2777', '#4f46e5', '#65a30d', '#ea580c',
]

export interface MacroBox {
  inst_name: string
  master: string
  kind: 'sram' | 'subblock' | 'macro'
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

export type BlockageKind = 'soft_blockage' | 'blockage' | 'partial_blockage'

export interface EditableBlockage {
  id: string
  /** Source key if derived from DEF `scene.regions` (`def:<idx>:<name>`), or null if user-created. */
  source_key?: string | null
  name: string
  kind: BlockageKind
  points: [number, number][]
  /** For `partial_blockage`: maximum allowed cell density % (1..99). */
  max_density_pct?: number | null
  /** Tombstone when a DEF-imported blockage is deleted by the user. */
  deleted?: boolean
  /** True for user-created or modified DEF blockages. */
  modified?: boolean
  note?: string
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

export type BlockBusRole = 'async_bridge' | 'ahb_bridge' | 'bus_if' | 'bus_master' | 'bus_slave' | 'xbar' | 'other'

export interface BlockBusInstance {
  id: string
  hier_path: string
  is_macro?: boolean
  label?: string
  bus_name?: string
  protocol?: TopBusProtocol
  role?: BlockBusRole
  pins?: string[]
  related_srams?: string[]
  source?: 'corporate'
  note?: string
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
  drive_density_grids?: Partial<Record<'sub1x' | 'd1_d3' | 'd4_plus' | 'd8_plus' | 'mean_x10' | 'logic_d4_plus' | 'logic_d8_plus', number[]>>
  module_regions: ModuleRegionSummary[]
  bist_summary: BistGroupSummary[]
  top_bus_links?: TopBusLink[]
  bus_instances?: BlockBusInstance[]
  stats: Record<string, number>
}

export interface MacroOverride {
  inst_name: string
  llx: number
  lly: number
  orient: Orient
  halo_um?: [number, number, number, number] | null
  locked?: boolean
  unplaced?: boolean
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
  width_px?: number
  height_px?: number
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
  ff_only?: boolean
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
  moduleLayers: { path: string; color: string; groupId?: string; groupName?: string; isMacro?: boolean; isPin?: boolean; matchPattern?: string; fillStyle?: 'outline' | 'fill' }[]
  groupRules?: DataChainGroupRule[]
  mermaidSource?: string
  flowEdges?: DataFlowEdge[]
  flowView?: FlowView | null
  flowStepMode?: FlowStepMode | null
  flowStepUnit?: FlowStepUnit | null
  flowStep?: number | null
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
    user_blockages?: EditableBlockage[]
    checklist_views?: Record<string, ChecklistViewConfig[]>
    custom_views?: ChecklistViewConfig[]
  } | null
  active_instances_summary: ConfluenceInstanceSummary[]
  cts_clocks_summary?: CtsClockSummary[]
  user_bounds_summary?: ConfluenceUserBoundSummary[]
}

// Saved with a project, so it stays Korean here and is translated with dataText where it is shown.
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
    description: 'Cell 뷰어에 각 Hard Macro(SRAM · Macro · Sub-block)의 위치와 이름이 식별되도록 뷰를 구성합니다(+ 뷰 추가로 확대 뷰 구성 가능).',
    active: true,
  },
]

export const DEFAULT_TOP_CHECKLIST_ITEMS: ChecklistTemplateItem[] = DEFAULT_CORPORATE_CHECKLIST_ITEMS.map(x => ({ ...x }))
export const DEFAULT_SUBBLOCK_CHECKLIST_ITEMS: ChecklistTemplateItem[] = DEFAULT_CORPORATE_CHECKLIST_ITEMS.map(x => ({ ...x }))

export interface CellCompositionVth {
  classified_pct?: number
  lvt_all_pct?: number
  lvt_pct?: number
  rvt_pct?: number
  hvt_pct?: number
  slvt_pct?: number
  lvt_llp_pct?: number
  rvt_llp_pct?: number
  hvt_llp_pct?: number
  slvt_llp_pct?: number
}

export interface CellCompositionDrive {
  classified_pct?: number
  sub1x_pct?: number
  d1_d3_pct?: number
  d4_plus_pct?: number
  d8_plus_pct?: number
}

export interface CellCompositionBucket {
  count: number
  area_um2: number | null
  pct_of_std: number | null
  pct_of_total_cell: number | null
  pct_of_die: number | null
  vth?: CellCompositionVth
  drive?: CellCompositionDrive
}

export interface CellCompositionDenominators {
  std_cell_area_um2: number
  macro_area_um2: number
  total_cell_area_um2: number
  die_area_um2: number
}

export interface CellCompositionModuleRow {
  path: string
  name: string
  depth: number
  cell_count: number
  cell_area_um2: number
  comb_count: number
  comb_area_um2: number
  ff_count: number
  ff_area_um2: number
  lat_count: number
  lat_area_um2: number
  clk_count: number
  clk_area_um2: number
  seq_count: number
  seq_area_um2: number
  comb_area_pct: number | null
  ff_area_pct: number | null
  seq_area_pct: number | null
  clk_area_pct: number | null
  share_of_block_std_pct: number | null
  share_of_block_ff_pct: number | null
  comb_lvt_pct?: number | null
  ff_lvt_pct?: number | null
  comb_d4_plus_pct?: number | null
  ff_d4_plus_pct?: number | null
}

export interface FloorplanCellCompositionData {
  fp_version_id: string
  source: 'scene_and_index' | 'scene_stats' | 'cell_pack_scan' | 'scene_counts_only'
  has_area_breakdown: boolean
  has_clock_split: boolean
  has_attr_breakdown: boolean
  denominators: CellCompositionDenominators
  totals: {
    comb: CellCompositionBucket
    ff: CellCompositionBucket
    lat: CellCompositionBucket
    clk: CellCompositionBucket
    seq: CellCompositionBucket
    all: CellCompositionBucket
  }
  modules: CellCompositionModuleRow[]
  total_modules?: number
  hier_depth: number
}

export interface MetricSlice {
  area: Record<string, string | number | null | undefined>
  vth: Record<string, string | number | null | undefined>
  drive: {
    drv_sub1x_pct?: string | number | null
    drv_d1_d3_pct?: string | number | null
    drv_d4_plus_pct?: string | number | null
    comb_sub1x_pct?: string | number | null
    comb_d1_d3_pct?: string | number | null
    comb_d4_plus_pct?: string | number | null
    seq_sub1x_pct?: string | number | null
    seq_d1_d3_pct?: string | number | null
    seq_d4_plus_pct?: string | number | null
    bins?: Record<string, string | number>
  }
  power?: {
    total_mw?: string | number | null
    internal_mw?: string | number | null
    switching_mw?: string | number | null
    leakage_mw?: string | number | null
    logic_mw?: string | number | null
    sram_mw?: string | number | null
    io_mw?: string | number | null
    others_mw?: string | number | null
    comb_mw?: string | number | null
    comb_internal_mw?: string | number | null
    comb_switching_mw?: string | number | null
    comb_leakage_mw?: string | number | null
    seq_mw?: string | number | null
    seq_internal_mw?: string | number | null
    seq_switching_mw?: string | number | null
    seq_leakage_mw?: string | number | null
    cts_mw?: string | number | null
    cts_internal_mw?: string | number | null
    cts_switching_mw?: string | number | null
    cts_leakage_mw?: string | number | null
  }
}

export interface FloorplanMetricsData {
  upload_id: string
  version_id: string
  original_filename?: string
  process_label?: string
  has_power?: boolean
  area_design_stage?: string | null
  fp_design_stage?: string | null
  stage_mismatch?: boolean
  fallback_block_latest?: boolean
  root_path?: string | null
  root: MetricSlice
  instances: (MetricSlice & { path: string; name: string; depth: number })[]
}

export interface FloorplanPpaFinding {
  id: string
  group_id?: string | null
  current_path?: string | null
  baseline_path?: string | null
  verdict: 'unexpected' | 'needs_review' | 'expected' | 'minor' | string
  cause: string
  explanation: string
  ranking_tags?: string[]
  reasons?: string[]
  area_delta?: number | null
  area_delta_pct?: number | null
  area_damped_pct?: number | null
  power_delta_mw?: number | null
  power_delta_pct?: number | null
  power_damped_pct?: number | null
}

export interface FloorplanPpaHierDelta {
  path: string
  depth: number
  area_current?: number | null
  area_delta?: number | null
  area_delta_pct?: number | null
  power_current_mw?: number | null
  power_delta_mw?: number | null
  power_delta_pct?: number | null
}

export interface FloorplanPpaContext {
  has_comparison: boolean
  comparison_id?: string | null
  current_upload_id?: string | null
  baseline_upload_id?: string | null
  baseline_fp_version_id?: string | null
  root_delta?: {
    root_path?: string | null
    logic_area_baseline?: number | null
    logic_area_current?: number | null
    logic_area_delta?: number | null
    logic_area_delta_pct?: number | null
    power_baseline_mw?: number | null
    power_current_mw?: number | null
    power_delta_mw?: number | null
    power_delta_pct?: number | null
  } | null
  triage?: {
    ai_run_id: string
    state?: string | null
    counts: Record<string, number>
    findings: FloorplanPpaFinding[]
  } | null
  per_hier_deltas: FloorplanPpaHierDelta[]
  tracking?: {
    round_id: string
    net_ver?: string | null
    deadline_date?: string | null
    slot_count: number
    completed_slots: number
    counts: Record<string, number>
    needs_attention: boolean
  } | null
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
  has_pin_pack?: boolean
  has_pmk_pack?: boolean
  has_cts_pack?: boolean
  has_routing_pack?: boolean
  has_scan_pack?: boolean
  has_net_route_pack?: boolean
  net_route_net_count?: number
  net_route_segment_count?: number
  net_route_chunk_count?: number
  has_connectivity_pack?: boolean
  connectivity_net_count?: number
  connectivity_node_count?: number
  connectivity_chunk_count?: number
  cell_pack_cell_count?: number
  cell_pack_total_bytes?: number
  pin_pack_template_count?: number
  pin_pack_total_bytes?: number
  pmk_cell_count?: number
  pmk_pack_total_bytes?: number
  cts_clock_count?: number
  cts_node_count?: number
  cts_sink_count?: number
  cts_max_depth?: number
  cts_worst_skew_ps?: number | null
  cts_out_of_bound_sinks?: number
  cts_routing_mode?: string | null
  scan_occ_count?: number
  scan_occ_cluster_count?: number
  scan_chain_count?: number
  scan_cross_macro_hops?: number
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
  has_pin_pack?: boolean
  has_pmk_pack?: boolean
  has_cts_pack: boolean
  has_routing_pack?: boolean
  has_scan_pack?: boolean
  has_net_route_pack?: boolean
  has_connectivity_pack?: boolean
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
  has_pin_pack?: boolean
  has_pmk_pack?: boolean
  has_cts_pack?: boolean
  has_routing_pack?: boolean
  has_scan_pack?: boolean
  has_net_route_pack?: boolean
  net_route_net_count?: number
  net_route_segment_count?: number
  net_route_chunk_count?: number
  has_connectivity_pack?: boolean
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

export interface PinPackSummary {
  pack_id: string
  cell_pack_id?: string | null
  format_version: number
  design_stage?: string | null
  index_artifact_id: string
  parts: CellPackPartSummary[]
  pin_layers: string[]
  template_count: number
  pin_count: number
  rect_count: number
  poly_count: number
  std_cell_count: number
  mapped_cell_count: number
  macro_count: number
  mapped_macro_count: number
  total_bytes: number
}

export interface NetRoutePackSummary {
  pack_id: string
  format_version: number
  design_stage?: string | null
  index_artifact_id: string
  cas_backend?: 'cas_table' | 'design_artifact' | 'temp_fallback'
  source_tool?: string
  includes_clock_nets?: boolean
  metal_layers?: string[]
  ndr_rule_count?: number
  chunk_count: number
  net_count: number
  segment_count: number
  via_total_count?: number
  via_exception_count?: number
  ndr_net_count?: number
  taper_exception_count?: number
  compressed_chunk_bytes: number
  uncompressed_chunk_bytes: number
  index_bytes?: number
  total_bytes: number
  total_wirelength_um?: number
}

export interface ConnectivityPackSummary {
  pack_id: string
  format_version: number
  design_stage?: string | null
  index_artifact_id: string
  cas_backend?: 'cas_table' | 'design_artifact' | 'temp_fallback'
  source_kind?: 'verilog' | 'def'
  has_coords?: boolean
  include_clock_nets?: boolean
  high_fanout_threshold?: number
  chunk_count: number
  net_count: number
  node_count: number
  macro_count: number
  ff_count: number
  lat_count: number
  std_count: number
  port_count: number
  pin_conn_count: number
  compressed_bytes: number
  raw_bytes: number
  index_bytes?: number
  total_bytes: number
}

export type FlylineMode = 'through_combi' | 'direct_1hop' | 'multi_hop'
export type FlylineDirection = 'both' | 'fanin' | 'fanout'
export type FlylineNodeKind = 'macro' | 'ff' | 'lat' | 'std' | 'port'

export interface FlylineTargetNode {
  name: string
  kind: FlylineNodeKind
  x_um: number
  y_um: number
}

export interface FlylineSegment {
  direction: 'fanin' | 'fanout'
  src_name: string
  src_kind: FlylineNodeKind
  src_x_um: number
  src_y_um: number
  src_pin: string
  src_pin_dx_um: number
  src_pin_dy_um: number
  dst_name: string
  dst_kind: FlylineNodeKind
  dst_x_um: number
  dst_y_um: number
  dst_pin: string
  dst_pin_dx_um: number
  dst_pin_dy_um: number
  hops: number
  net_name: string
  distance_um: number
  weight: number
}

export interface FlylineBundle {
  direction: 'fanin' | 'fanout'
  target_name: string
  group_name: string
  src_x_um: number
  src_y_um: number
  dst_x_um: number
  dst_y_um: number
  count: number
  avg_distance_um: number
  max_distance_um: number
  sample_nets: string[]
}

export interface FlylineQueryStats {
  total_fanin: number
  total_fanout: number
  shown_lines: number
  total_lines: number
  truncated: boolean
  skipped_high_fanout_nets: number
  skipped_clock_nets: number
  unique_fanin_endpoints: number
  unique_fanout_endpoints: number
  max_distance_um: number
  avg_distance_um: number
  query_ms: number
}

export interface FlylineQueryParams {
  targets: string[]
  mode?: FlylineMode
  direction?: FlylineDirection
  max_depth?: number
  max_fanout?: number
  max_lines?: number
  include_clock?: boolean
  include_port?: boolean
  endpoint_kinds?: FlylineNodeKind[] | null
  min_distance_um?: number
  bundle_by_module?: boolean
}

export interface FlylineQueryResponse {
  mode: FlylineMode
  direction: FlylineDirection
  max_depth: number
  max_fanout: number
  resolved_targets: FlylineTargetNode[]
  missing_targets: string[]
  lines: FlylineSegment[]
  bundles: FlylineBundle[]
  stats: FlylineQueryStats
}

export interface PlacementAnchorParams {
  targets: string[]
  direction: 'fanin' | 'fanout'
  pins: 'data' | 'all'
  data_pins?: string[]
}

export interface PlacementAnchor {
  kind: 'ff' | 'macro' | 'port'
  /** Macro instance name, FF module path or port bus name. */
  name: string
  x_um: number
  y_um: number
  pin_dx_um: number
  pin_dy_um: number
  /** Number of data bits this anchor accounts for (a bit with several sources is split between them). */
  weight: number
  bits: number
}

export interface MacroPlacementAnchors {
  name: string
  data_pins: number
  traced_pins: number
  attached_ffs: number
  dedicated_far_ffs: number
  shared_ffs: number
  free_ffs: number
  unmatched_pin_samples: string[]
  anchors: PlacementAnchor[]
}

export interface PlacementAnchorResponse {
  direction: 'fanin' | 'fanout'
  data_pin_patterns: string[] | null
  macros: MacroPlacementAnchors[]
  missing_targets: string[]
}

/** Effective bits flowing from one macro or port bus to another through `ff_stages` flop stages. */
export interface MacroDataflowEdge {
  src: string
  dst: string
  src_port: boolean
  dst_port: boolean
  bits: number
  ff_stages: number
  /** `bits` halved per flop stage: how strongly the two ends want to be close. */
  weight: number
}

export interface MacroDataflowResponse {
  macros: {
    name: string
    data_in_pins: number
    data_out_pins: number
    /** True when no pin matched the known data pin names and every signal pin was used instead. */
    pattern_missed: boolean
    /** Macros with the same id read the same address sources. */
    bus_group: number
    modules_in: [module: string, bits: number][]
    modules_out: [module: string, bits: number][]
  }[]
  edges: MacroDataflowEdge[]
  ports: { name: string; pins: number; sample: string; x_um: number | null; y_um: number | null }[]
  missing_targets: string[]
}

export type { CellNamePackSummary, PmkPackSummary, ScanPackSummary }

export interface FloorplanVersionDetail {
  fp_version: FloorplanVersionSummary
  scene: FloorplanScene | null
  compare_scene: FloorplanScene | null
  compare_fp_version?: (FloorplanVersionSummary & { cell_pack?: CellPackSummary | null; cell_name_pack?: CellNamePackSummary | null; pin_pack?: PinPackSummary | null; pmk_pack?: PmkPackSummary | null; cts_pack?: CtsPackSummary | null; routing_pack?: RoutingPackSummary | null; scan_pack?: ScanPackSummary | null; net_route_pack?: NetRoutePackSummary | null; connectivity_pack?: ConnectivityPackSummary | null }) | null
  cell_pack?: CellPackSummary | null
  cell_name_pack?: CellNamePackSummary | null
  pin_pack?: PinPackSummary | null
  pmk_pack?: PmkPackSummary | null
  cts_pack?: CtsPackSummary | null
  routing_pack?: RoutingPackSummary | null
  scan_pack?: ScanPackSummary | null
  net_route_pack?: NetRoutePackSummary | null
  connectivity_pack?: ConnectivityPackSummary | null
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
    user_blockages?: EditableBlockage[]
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
