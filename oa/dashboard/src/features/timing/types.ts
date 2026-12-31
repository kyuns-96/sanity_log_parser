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
  | 'setup_io'
  | 'setup_r2r'
  | 'hold_io'
  | 'hold_r2r'
  | 'clk_mttv'
  | 'data_mttv'
  | 'max_cap'
  | 'cpc'
  | 'gnoise'
  | 'min_pulse'

export type SignoffCategoryKey =
  | 'setup_io'
  | 'setup_r2r'
  | 'hold_io'
  | 'hold_r2r'
  | 'clk_mttv'
  | 'data_mttv'
  | 'max_cap'
  | 'cpc'
  | 'gnoise'
  | 'min_pulse'

export type TimingUnitMode = 'ps' | 'ns'

export interface SignoffCategorySpec {
  key: SignoffCategoryKey
  label: string
  group: 'timing' | 'drv' | 'clock_si'
  kind: 'time' | 'cap' | 'voltage'
  /** Matching check type for drilling into Endpoints tab (null for non-path DRV/SI checks). */
  endpointCheck: 'setup' | 'hold' | null
  endpointPathFilter: 'io' | 'r2r' | null
}

export const SIGNOFF_CATEGORIES: readonly SignoffCategorySpec[] = [
  { key: 'setup_io', label: 'setup(io)', group: 'timing', kind: 'time', endpointCheck: 'setup', endpointPathFilter: 'io' },
  { key: 'setup_r2r', label: 'setup(r2r)', group: 'timing', kind: 'time', endpointCheck: 'setup', endpointPathFilter: 'r2r' },
  { key: 'hold_io', label: 'hold(io)', group: 'timing', kind: 'time', endpointCheck: 'hold', endpointPathFilter: 'io' },
  { key: 'hold_r2r', label: 'hold(r2r)', group: 'timing', kind: 'time', endpointCheck: 'hold', endpointPathFilter: 'r2r' },
  { key: 'clk_mttv', label: 'clk_mttv', group: 'drv', kind: 'time', endpointCheck: null, endpointPathFilter: null },
  { key: 'data_mttv', label: 'data_mttv', group: 'drv', kind: 'time', endpointCheck: null, endpointPathFilter: null },
  { key: 'max_cap', label: 'max_cap', group: 'drv', kind: 'cap', endpointCheck: null, endpointPathFilter: null },
  { key: 'cpc', label: 'cpc', group: 'clock_si', kind: 'time', endpointCheck: null, endpointPathFilter: null },
  { key: 'gnoise', label: 'gnoise', group: 'clock_si', kind: 'voltage', endpointCheck: null, endpointPathFilter: null },
  { key: 'min_pulse', label: 'min_pulse', group: 'clock_si', kind: 'time', endpointCheck: null, endpointPathFilter: null },
] as const

export interface SignoffCellMetric {
  wns: number | null
  tns: number | null
  nvp: number | null
}

export interface SignoffRow {
  scenario: string
  mode: string
  corner: string
  pvt?: string | null
  rc?: string | null
  metrics: Partial<Record<SignoffCategoryKey, SignoffCellMetric>>
}

export interface SignoffSummaryTable {
  rows: SignoffRow[]
  total: Partial<Record<SignoffCategoryKey, SignoffCellMetric>>
  total_uniq: Partial<Record<SignoffCategoryKey, SignoffCellMetric>>
  uniq_source: 'explicit' | 'computed_endpoints' | 'unavailable'
  units?: Partial<Record<SignoffCategoryKey, string>>
}

export function signoffCategoryUnitLabel(catKey: SignoffCategoryKey, unitMode: TimingUnitMode): string {
  if (catKey === 'max_cap') return unitMode === 'ns' ? 'pF' : 'fF'
  if (catKey === 'gnoise') return unitMode === 'ns' ? 'V' : 'mV'
  return unitMode
}

export function scaleSignoffMetricValue(
  val: number | null | undefined,
  _catKey: SignoffCategoryKey,
  unitMode: TimingUnitMode,
): number | null {
  if (val === null || val === undefined || !Number.isFinite(val)) return null
  if (unitMode === 'ns') {
    // Canonical storage is ps / fF / mV; ns view displays ns / pF / V.
    return val / 1000
  }
  return val
}

export function formatSignoffSlack(
  val: number | null | undefined,
  catKey: SignoffCategoryKey,
  unitMode: TimingUnitMode,
  opts?: { compactTns?: boolean; showUnit?: boolean },
): string {
  const scaled = scaleSignoffMetricValue(val, catKey, unitMode)
  if (scaled === null) return '—'
  let numStr: string
  if (unitMode === 'ns') {
    const abs = Math.abs(scaled)
    if (opts?.compactTns && abs >= 100) numStr = scaled.toFixed(1)
    else if (opts?.compactTns && abs >= 10) numStr = scaled.toFixed(2)
    else numStr = scaled.toFixed(3)
  } else {
    const abs = Math.abs(scaled)
    if (opts?.compactTns) {
      numStr = abs >= 1000 ? scaled.toFixed(0) : (abs >= 100 ? scaled.toFixed(0) : scaled.toFixed(1))
    } else {
      numStr = abs >= 1000 ? scaled.toFixed(0) : scaled.toFixed(1)
    }
  }
  // Avoid displaying "-0.0" / "-0.000"
  if (/^-0(?:\.0+)?$/.test(numStr)) numStr = numStr.slice(1)
  if (opts?.showUnit) {
    return `${numStr} ${signoffCategoryUnitLabel(catKey, unitMode)}`
  }
  return numStr
}

export function isIoEndpoint(pathGroup: string, startpoint?: string, endpoint?: string): boolean {
  const pg = (pathGroup || '').trim()
  if (pg) {
    if (/(?:^|[^a-z0-9])(reg2reg|r2r|reg2mem|mem2reg|mem2mem|reg2macro|macro2reg|core|internal)(?:[^a-z0-9]|$)/i.test(pg)) {
      return false
    }
    if (/(?:^|[^a-z0-9])(io|in2reg|reg2out|in2out|i2r|r2o|i2o|input|inputs|output|outputs|feedthrough|ft|pad|port)(?:[^a-z0-9]|$)/i.test(pg)) {
      return true
    }
  }
  const sp = (startpoint || '').trim()
  const ep = (endpoint || '').trim()
  if (sp && (sp === '(input)' || !sp.includes('/'))) return true
  if (ep && !ep.includes('/')) return true
  return false
}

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
  cpc_count?: number
  gnoise_count?: number
  drv_total_count: number
  histogram_labels: string[]
  setup_histogram: number[]
  hold_histogram: number[]
  signoff_total?: Partial<Record<SignoffCategoryKey, SignoffCellMetric>>
  signoff_total_uniq?: Partial<Record<SignoffCategoryKey, SignoffCellMetric>>
  signoff_uniq_source?: 'explicit' | 'computed_endpoints' | 'unavailable'
  signoff_units?: Partial<Record<SignoffCategoryKey, string>>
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
  signoff_summary?: SignoffSummaryTable | null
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
