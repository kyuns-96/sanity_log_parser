export type TimingCheckType =
  | 'setup'
  | 'hold'
  | 'recovery'
  | 'removal'
  | 'drv_tran'
  | 'drv_cap'
  | 'drv_fanout'
  | 'mpw'
  | 'clock_gating'

export interface TimingPathGroupQor {
  scenario: string
  mode?: string | null
  corner?: string | null
  check_type: TimingCheckType
  path_group: string
  clock_name?: string | null
  target_period_ps?: number | null
  wns_ps: number
  tns_ps: number
  nvp: number
  total_endpoints?: number | null
  histogram?: number[] | null
}

export interface TimingDrvSummary {
  scenario: string
  max_tran_worst_ps?: number | null
  max_tran_tns_ps?: number | null
  max_tran_count: number
  max_cap_worst_ff?: number | null
  max_cap_count: number
  max_fanout_worst?: number | null
  max_fanout_count: number
  mpw_worst_ps?: number | null
  mpw_count: number
}

export interface TimingKpi {
  scenario_count: number
  scenarios: string[]
  path_group_count: number
  path_groups: string[]
  setup_wns_ps: number | null
  setup_tns_ps: number | null
  setup_nvp: number
  worst_setup_scenario?: string | null
  worst_setup_group?: string | null
  hold_wns_ps: number | null
  hold_tns_ps: number | null
  hold_nvp: number
  worst_hold_scenario?: string | null
  worst_hold_group?: string | null
  target_freq_mhz?: number | null
  effective_freq_mhz?: number | null
  drv_tran_count: number
  drv_cap_count: number
  drv_fanout_count: number
  mpw_count: number
  drv_total_count: number
  histogram_labels: string[]
  setup_histogram: number[]
  hold_histogram: number[]
}

export interface TimingSpec {
  target_freq_mhz?: number | null
  target_period_ps?: number | null
  setup_wns_limit_ps: number
  setup_tns_limit_ps: number
  setup_nvp_limit: number
  hold_wns_limit_ps: number
  hold_tns_limit_ps: number
  hold_nvp_limit: number
  max_tran_limit_count: number
  max_cap_limit_count: number
  max_fanout_limit_count: number
  mpw_limit_count: number
  notes?: string
}

export interface TimingSpecViolation {
  metric: string
  actual: number
  limit: number
  unit: string
}

export interface TimingSpecEval {
  status: 'PASS' | 'FAIL'
  violations: TimingSpecViolation[]
  has_spec: boolean
}

export interface TimingPackPartRef {
  part_no: number
  artifact_id: string
  sha256: string
  byte_length: number
  endpoint_count?: number
  trace_count?: number
  scenario?: string
  check_type?: string
  path_group?: string
  is_envelope?: boolean
}

export interface TimingPackRef {
  format?: 'DATIM1' | 'DATIM2'
  artifact_id: string
  sha256: string
  compressed_bytes: number
  uncompressed_bytes: number
  endpoint_count: number
  trace_count: number
  scenarios: string[]
  check_types: string[]
  path_groups: string[]
  deduplicated?: boolean
  part_count?: number
  envelope_part_count?: number
  envelope_endpoint_count?: number
  parts?: TimingPackPartRef[]
}

export interface TimingScenarioMeta {
  mode: string
  corner: string
  pvt?: string
  rc?: string
}

export interface TimingLinkedPpa {
  total_area?: string | number | null
  logic_area?: string | number | null
  total_cells?: string | number | null
  pwr_all_total_mw?: string | number | null
  pwr_all_leakage_mw?: string | number | null
}

export interface TimingVersionItem {
  id: string
  project_id: string
  block_id: string
  block_name: string
  version_id: string
  native_version_id?: string | null
  net_ver?: string | null
  revision?: string | null
  layout?: string | null
  eco_num?: string | null
  design_stage: string
  version_label: string
  tool_name: string
  tool_version?: string | null
  record_revision: number
  kpi: TimingKpi
  spec_eval: TimingSpecEval
  timing_pack?: TimingPackRef | null
  ppa?: TimingLinkedPpa | null
  created_at?: string | null
  updated_at?: string | null
}

export interface TimingVersionDetail {
  id: string
  project_id: string
  block_id?: string | null
  version_id?: string | null
  native_project_id?: string | null
  native_block_id?: string | null
  native_version_id?: string | null
  net_ver?: string | null
  revision?: string | null
  layout?: string | null
  eco_num?: string | null
  design_stage?: string | null
  version_label?: string | null
  tool_name: string
  tool_version?: string | null
  kpi: TimingKpi
  spec?: TimingSpec | null
  spec_eval: TimingSpecEval
  qor_rows: TimingPathGroupQor[]
  drv_rows: TimingDrvSummary[]
  timing_pack?: TimingPackRef | null
  metadata?: {
    scenario_meta?: Record<string, TimingScenarioMeta>
    [key: string]: unknown
  }
  updated_at?: string | null
}

export interface TimingFloorplanMatchVersionOption {
  id: string
  version_id: string
  version_label: string
  net_ver?: string | null
  revision?: string | null
  layout?: string | null
  eco_num?: string | null
  design_stage?: string | null
  kpi?: TimingKpi | null
  has_pack?: boolean
  updated_at?: string | null
}

export interface TimingFloorplanMatchResponse {
  matched: boolean
  match_kind: 'exact_version' | 'exact_eco' | 'same_revision' | 'latest_block' | 'none'
  available_versions: TimingFloorplanMatchVersionOption[]
  detail: TimingVersionDetail | null
}

export interface TimingWorkspaceResponse {
  project_id: string
  project_name: string
  can_write: boolean
  blocks: { id: string; name: string }[]
  specs: Record<string, { id: string; block_id: string; revision: number; spec: TimingSpec; updated_at?: string | null }>
  versions: TimingVersionItem[]
}

export interface DecodedTimingEndpoint {
  index: number
  scenario: string
  check_type: TimingCheckType
  path_group: string
  startpoint: string
  endpoint: string
  launch_clock: string
  capture_clock: string
  slack_ps: number
  arrival_ps: number
  required_ps: number
  cell_delay_ps: number
  net_delay_ps: number
  skew_ps: number
  uncertainty_ps: number
  crpr_ps: number
  logic_depth: number
  trace_index: number | null
}

export interface DecodedTimingStage {
  pin: string
  cell_ref: string
  cell_delay_ps: number
  net_delay_ps: number
  arrival_ps: number
  tran_ps: number
  cap_ff: number
  fanout: number
  is_clock_path: boolean
  is_rising: boolean
  x_um: number | null
  y_um: number | null
  is_capture_clock: boolean
  is_common_point: boolean
}

export interface DecodedTimingTrace {
  endpoint_index: number
  stages: DecodedTimingStage[]
}

export interface DecodedTimingPack {
  compressedBytes: number
  uncompressedBytes: number
  decodeMs: number
  scenarios: string[]
  checkTypes: string[]
  pathGroups: string[]
  endpoints: DecodedTimingEndpoint[]
  traces: DecodedTimingTrace[]
  isEnvelope?: boolean
  loadedScenario?: string | null
}

export interface TimingSdcSnippet {
  segment_id: string
  source_id: string
  source_label: string
  line_start: number
  line_end: number
  text: string
  score: number
}
