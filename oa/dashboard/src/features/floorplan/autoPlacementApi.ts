import { floorplanRequest, type MacroOverride, type Orient } from './floorplanApi'

export type AutoPlacementMode = 'top_partition' | 'macro_place' | 'clean_slate_re_floorplan'

export interface AutoPlacementInputStatus {
  available: boolean
  source: string
  artifact_id: string | null
  byte_length: number
  created_at: string | null
  summary: {
    macro_count?: number
    cluster_count?: number
    hyperedge_count?: number
    virtual_link_count?: number
    unplaced_std_cell_count?: number
    dropped_existing_std_coords?: boolean
    has_pdn?: boolean
    has_sdc?: boolean
    pdn_snap_pitch_x_um?: number | null
    pdn_snap_pitch_y_um?: number | null
  }
}

export interface AutoPlacementMacroOut {
  inst_name: string
  x: number
  y: number
  width_um: number
  height_um: number
  orient: Orient
  openroad_orient: string
  halo_um: [number, number, number, number]
  locked: boolean
  pdn_snapped?: boolean
  cluster_id?: string
}

export interface SubBlockBoundaryPinOut {
  bus_name: string
  peer_block: string
  edge: string
  x_um: number
  y_um: number
  bit_width: number
}

export interface SubBlockPolygonOut {
  block_id: string
  name: string
  polygon: [number, number][]
  bbox: [number, number, number, number]
  area_um2: number
  std_area_um2: number
  macro_area_um2: number
  recycled_area_um2: number
  utilization_pct: number
  is_rectilinear_l: boolean
  member_clusters: string[]
  member_macros: string[]
  boundary_pins: SubBlockBoundaryPinOut[]
}

export interface AutoPlacementDiagnosticItem {
  bank_id: string
  bay_id: string
  severity: string
  reason: string
  detail: string
  suggestion: string
}

export interface AutoPlacementCandidate {
  candidate_id: string
  profile: string
  label: string
  macro_placements: AutoPlacementMacroOut[]
  sub_block_polygons: SubBlockPolygonOut[]
  legality_check: {
    passed: boolean
    containment_ok: boolean
    non_overlap_ok: boolean
    out_of_bounds: string[]
    overlaps: string[]
    blockage_collisions: string[]
    channel_violations: number
    io_keepout_violations: number
    pdn_snap_misaligned: number
  }
  human_likeness_scores: {
    notch_score: number
    whitespace_score: number
    pocket_score: number
    alignment_score: number
    composite_score: number
    notch_count: number
    pocket_area_ratio: number
  }
  proxy_metrics: {
    hpwl_um: number
    weighted_hpwl_um: number
    macro_area_um2: number
    core_area_um2: number
    core_open_pct: number
    density_variance: number
    manhattan_bus_wl_um: number
    recycled_area_pct: number
    pin_facing_pct: number
  }
  rationale_summary: string
  flyline_image_ref?: string | null
  diagnostic_png_data_uri?: string | null
  b2b_regularity_score?: number
  pin_facing_open_pct?: number
  bank_bay_summary?: Array<{
    bank_id: string
    bay_id: string
    wall_edge: string
    stack_tiers: number
    count: number
  }>
  diagnostics?: AutoPlacementDiagnosticItem[]
  llm_review?: {
    mode?: string
    vlm_applied?: boolean
    effective_image_mode?: string
    verdict?: string
    recommended?: boolean
    critique_summary?: string
    reflection?: string
  }
  solver_stats?: Record<string, number>
}

export interface AutoPlacementJobResult {
  job_id?: string
  engine?: string
  mode: AutoPlacementMode
  ignore_existing_cells: boolean
  elapsed_sec: number
  candidates: AutoPlacementCandidate[]
  analysis_summary?: {
    anchored_ip_count?: number
    bay_count?: number
    bank_count?: number
    has_netlist_links?: boolean
    has_pin_templates?: boolean
  }
  golden_references_used?: Array<{
    golden_id: string
    design_name?: string
    project_id?: string
    similarity_score: number
    matched_tokens?: string[]
  }>
  llm_review_summary?: {
    enabled?: boolean
    vlm_applied?: boolean
    effective_image_mode?: string
    mode?: string
    gwtw_enabled?: boolean
    rounds_completed?: number
    llm_calls_completed?: number
    corpus_examples_used?: number
    playbook_used?: boolean
    recommended_candidate_id?: string | null
    critique_summary?: string
    illegal_filtered_count?: number
    round_logs?: Array<{
      round: number
      mode: string
      plans_proposed?: number
      repaired_plans?: number
      critique_preview?: string
    }>
  }
  completed_at?: string
}

export interface GoldenFpPoolItem {
  golden_id: string
  fp_version_id: string
  project_id: string
  block_id: string
  design_name: string
  note?: string
  registered_by?: string
  registered_at?: string | null
  analog_ip_count: number
  sram_count: number
  bank_count: number
  quality_score: number
  congestion_peak_pct: number
  median_abut_gap_um?: number
  median_pin_channel_um?: number
  diagnostic_png_data_uri?: string | null
}

export interface GoldenTeamPlaybook {
  schema_version?: number
  generated_at?: string
  golden_count: number
  golden_ids?: string[]
  vlm_induced: boolean
  effective_image_mode?: string
  median_abut_gap_um?: number
  median_pin_channel_um?: number
  forbid_sram_rot90_observed?: boolean
  summary_ko: string
  rules: string[]
  analog_pocket_rule?: string
  b2b_convention?: string
}

export interface GoldenLooCaseResult {
  golden_id: string
  design_name: string
  legality_passed: boolean
  b2b_regularity_score: number
  pin_facing_open_pct: number
  zone_match_pct: number
  composite_score: number
  core_open_pct: number
  vlm_applied: boolean
  original_png_data_uri?: string | null
  reproduced_png_data_uri?: string | null
}

export interface GoldenLooReport {
  run_id?: string
  generated_at?: string
  elapsed_sec: number
  total_cases: number
  legal_pass_count: number
  legal_pass_rate_pct: number
  avg_b2b_regularity: number
  avg_pin_open_pct: number
  avg_zone_match_pct: number
  avg_composite_score: number
  cases: GoldenLooCaseResult[]
}

export interface GoldenPoolSummaryResponse {
  golden_fps: GoldenFpPoolItem[]
  playbook: GoldenTeamPlaybook | null
  loo_report: GoldenLooReport | null
}

export interface AutoPlacementJobRecord {
  job_id: string
  artifact_id?: string
  mode: AutoPlacementMode
  ignore_existing_cells: boolean
  status: 'queued' | 'running' | 'reviewing' | 'completed' | 'failed' | 'cancelled'
  progress_stage?: string
  progress_pct?: number
  eta_seconds?: number | null
  completed_calls?: number
  candidate_count?: number
  recommended_candidate_id?: string | null
  error_code?: string | null
  error_message?: string | null
  created_at?: string | null
  completed_at?: string | null
  result?: AutoPlacementJobResult | null
}

export interface PnrFeedbackRecord {
  routed_wl_um?: number | null
  wns_ns?: number | null
  tns_ns?: number | null
  post_route_drc?: number | null
  eda_tool?: string
  stage?: string
  recorded_at?: string | null
  notes?: string
}

export interface AutoPlacementDecisionRecord {
  artifact_id: string
  decision_id: string
  job_id?: string | null
  selected_candidate_id?: string
  proposal_id?: string | null
  top_plan_id?: string | null
  title?: string
  is_corpus_enabled: boolean
  approval_reason: string
  applicability_conditions: string
  human_edit_count?: number
  pnr_status?: string
  pnr_feedback?: PnrFeedbackRecord | null
  created_by?: string
  created_at?: string | null
}

type AuthReq = <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>

export function fetchAutoPlacementInputStatus(authRequest: AuthReq, fpVersionId: string) {
  return floorplanRequest<AutoPlacementInputStatus>(authRequest, `/versions/${fpVersionId}/auto-placement/input-status`)
}

export function submitAutoPlacementJob(
  authRequest: AuthReq,
  fpVersionId: string,
  payload: Record<string, unknown>,
) {
  return floorplanRequest<AutoPlacementJobRecord>(authRequest, `/versions/${fpVersionId}/auto-placement/jobs`, payload)
}

export function fetchAutoPlacementJobs(authRequest: AuthReq, fpVersionId: string) {
  return floorplanRequest<{ jobs: AutoPlacementJobRecord[] }>(authRequest, `/versions/${fpVersionId}/auto-placement/jobs`)
}

export function fetchAutoPlacementJob(authRequest: AuthReq, jobId: string) {
  return floorplanRequest<AutoPlacementJobRecord>(authRequest, `/auto-placement/jobs/${jobId}`)
}

export function saveAutoPlacementDecision(
  authRequest: AuthReq,
  fpVersionId: string,
  payload: {
    job_id?: string | null
    selected_candidate_id?: string
    title: string
    overrides: MacroOverride[]
    human_edits?: Record<string, unknown>[]
    approval_reason: string
    applicability_conditions: string
    is_corpus_enabled: boolean
    create_proposal?: boolean
    pnr_feedback?: PnrFeedbackRecord | null
  },
) {
  return floorplanRequest<AutoPlacementDecisionRecord>(
    authRequest,
    `/versions/${fpVersionId}/auto-placement/decisions`,
    payload as unknown as Record<string, unknown>,
  )
}

export function fetchAutoPlacementDecisions(authRequest: AuthReq, fpVersionId: string) {
  return floorplanRequest<{ decisions: AutoPlacementDecisionRecord[] }>(
    authRequest,
    `/versions/${fpVersionId}/auto-placement/decisions`,
  )
}

export function recordAutoPlacementPnrFeedback(
  authRequest: AuthReq,
  decisionId: string,
  payload: PnrFeedbackRecord,
) {
  return floorplanRequest<AutoPlacementDecisionRecord>(
    authRequest,
    `/auto-placement/decisions/${decisionId}/pnr-feedback`,
    payload as unknown as Record<string, unknown>,
  )
}

export function runTopAutoPartition(
  authRequest: AuthReq,
  projectId: string,
  payload: Record<string, unknown>,
) {
  return floorplanRequest<AutoPlacementJobResult>(
    authRequest,
    `/projects/${projectId}/top-auto-partition`,
    payload,
  )
}

export function fetchGoldenPoolSummary(
  authRequest: AuthReq,
  opts?: { projectFilter?: string | null; preferProjectId?: string | null },
) {
  const qs = new URLSearchParams()
  if (opts?.projectFilter) qs.set('project_filter', opts.projectFilter)
  if (opts?.preferProjectId) qs.set('prefer_project_id', opts.preferProjectId)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return floorplanRequest<GoldenPoolSummaryResponse>(authRequest, `/auto-placement/golden-pool${suffix}`)
}

export function registerGoldenFpVersion(
  authRequest: AuthReq,
  fpVersionId: string,
  payload: { enabled: boolean; note?: string },
) {
  return floorplanRequest<Record<string, unknown>>(
    authRequest,
    `/versions/${fpVersionId}/auto-placement/golden`,
    payload as unknown as Record<string, unknown>,
  )
}

export function buildGoldenPlaybookAndLoo(
  authRequest: AuthReq,
  payload: {
    project_filter?: string | null
    vlm_connection_id?: string | null
    vlm_model_id?: string | null
    image_packing_mode?: 'auto' | 'multi' | 'composite'
    enable_vlm?: boolean
  },
) {
  return floorplanRequest<{
    playbook: GoldenTeamPlaybook
    playbook_artifact_id: string
    loo_report: GoldenLooReport
    loo_artifact_id: string
  }>(
    authRequest,
    `/auto-placement/golden/playbook-loo`,
    payload as unknown as Record<string, unknown>,
  )
}
