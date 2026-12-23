export type SdcBadge = {
  kind: 'clock' | 'generated_clock' | 'case_analysis' | 'disable_timing' | 'exception' | 'io_delay'
  label: string
  detail: string
  value?: string
  line_ref?: string
}

export type SchematicPin = {
  name: string
  direction: 'INPUT' | 'OUTPUT' | 'INOUT' | 'UNKNOWN'
  role: string
  net: string
  const_val: number | null
  blocked_reason: string | null
  sdc_badges: SdcBadge[]
  driver_count?: number
  fanout_count?: number
  unloaded_fanin?: number
  unloaded_fanout?: number
}

export type CollapsedBufferMember = {
  id: string
  name: string
  master: string
  logic_kind: string
  x_um?: number | null
  y_um?: number | null
}

export type SchematicNode = {
  id: string
  name: string
  short_name: string
  master: string
  logic_kind: string
  hierarchy: string
  is_focus: boolean
  focus_pin?: string | null
  is_root_cause: boolean
  const_val?: number | null
  clocks: string[]
  sdc_badges: SdcBadge[]
  total_pin_count?: number
  hidden_pin_count?: number
  pins: SchematicPin[]
  can_expand_fanin: boolean
  can_expand_fanout: boolean
  collapsed_count?: number
  inversion_parity?: 'even' | 'odd'
  collapsed_members?: CollapsedBufferMember[]
  x_um?: number | null
  y_um?: number | null
}

export type SchematicEdge = {
  id: string
  source: string
  source_pin: string
  target: string
  target_pin: string
  net: string
  signal_state: 'active' | 'clock' | 'blocked' | 'constant_0' | 'constant_1'
  const_val: number | null
  clocks: string[]
  block_reason: string | null
}

export type SchematicBlockingFinding = {
  node_id: string
  node_name: string
  pin: string
  net: string
  reason: string
  const_source: string
}

export type SchematicCommonRootCause = {
  node_id: string
  name: string
  logic_kind: string
  covered_count: number
  sample_count: number
  coverage_pct: number
  sdc_badges: string[]
}

export type SdcExceptionSummary = {
  kind: 'false_path' | 'multicycle_path' | 'max_delay' | 'min_delay'
  value: number | null
  from_targets: { kind: string; pattern: string }[]
  through_targets: { kind: string; pattern: string }[]
  to_targets: { kind: string; pattern: string }[]
  line_no: number
  source_file: string
}

export type SdcClockGroupSummary = {
  relation: 'asynchronous' | 'logically_exclusive' | 'physically_exclusive'
  groups: string[][]
  name: string
  line_no: number
  source_file: string
}

export type SchematicCone = {
  found: boolean
  query: string
  message?: string
  resolved_target?: { kind: string; name: string; pin: string | null } | null
  gca_rule?: string
  direction?: 'auto' | 'fanin' | 'fanout' | 'both'
  collapse_buffers?: boolean
  collapsed_buffer_count?: number
  truncated?: boolean
  nodes: SchematicNode[]
  edges: SchematicEdge[]
  blocking_findings: SchematicBlockingFinding[]
  exceptions: SdcExceptionSummary[]
  clock_groups: SdcClockGroupSummary[]
  common_root_cause: SchematicCommonRootCause | null
  stats?: {
    node_count: number
    edge_count: number
    clock_names: string[]
    blocked_edge_count: number
  }
  status?: CircuitStatus
}

export type SchematicAiAnalysis = {
  analysis_mode: 'oa_llm' | 'deterministic_rule' | 'demo_synthetic' | 'unavailable'
  model: string | null
  verdict: 'PASS' | 'FAIL' | 'DEFER'
  action_type: 'SDC_FIX' | 'WAIVE' | 'RTL_OR_NETLIST_FIX' | 'NEEDS_MORE_CONE'
  confidence: 'HIGH' | 'MEDIUM' | 'LOW'
  summary: string
  explanation: string
  root_cause_node_id: string | null
  root_cause_pin: string | null
  highlight_nodes: string[]
  highlight_edges: string[]
  sdc_citations: string[]
  suggested_fix_or_waiver: string
  ai_context_bytes?: number
}

export type CircuitStatus = {
  available: boolean
  has_netlist: boolean
  has_sdc: boolean
  available_modes: string[]
  netlist_summary: {
    top_module: string
    instance_count: number
    net_count: number
    port_count: number
    pin_connection_count: number
    logic_kind_counts: Record<string, number>
  } | null
  sdc_summary: {
    mode_name: string
    clock_count: number
    generated_clock_count: number
    case_analysis_count: number
    exception_count: number
    clock_names: string[]
  } | null
}

export type CircuitSearchItem = {
  kind: string
  name: string
  master?: string
  logic_kind?: string
  direction?: string
  fanout?: number
  detail?: string
  line_ref?: string
}
