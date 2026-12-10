/**
 * Realistic synthetic MCMM Timing / STA demo dataset (5 stages: place -> cts -> route -> eco01 -> eco02)
 * for instant preview in `?page=timing&demo=1` without requiring a live STA run.
 */
import type {
  DecodedTimingEndpoint,
  DecodedTimingPack,
  DecodedTimingStage,
  DecodedTimingTrace,
  TimingDrvSummary,
  TimingPathGroupQor,
  TimingSdcSnippet,
  TimingSpec,
  TimingVersionDetail,
  TimingWorkspaceResponse,
} from './types'

const DEMO_SCENARIOS = [
  { id: 'func_ssg_0p675v_125c_cworst', mode: 'func', corner: 'ssg_0p675v_125c_cworst', bias: 1.0, check: 'setup' as const },
  { id: 'func_ssg_0p675v_m40c_rcworst', mode: 'func', corner: 'ssg_0p675v_m40c_rcworst', bias: 0.88, check: 'setup' as const },
  { id: 'func_tt_0p75v_85c_typical', mode: 'func', corner: 'tt_0p75v_85c_typical', bias: 0.42, check: 'setup' as const },
  { id: 'func_ffg_0p825v_m40c_cbest', mode: 'func', corner: 'ffg_0p825v_m40c_cbest', bias: 1.0, check: 'hold' as const },
  { id: 'func_ffg_0p825v_125c_rcbest', mode: 'func', corner: 'ffg_0p825v_125c_rcbest', bias: 0.72, check: 'hold' as const },
  { id: 'scan_ssg_0p675v_125c_cworst', mode: 'scan', corner: 'ssg_0p675v_125c_cworst', bias: 0.55, check: 'setup' as const },
]

const PATH_GROUPS = ['reg2reg', 'mem2reg', 'in2reg', 'reg2out', 'clock_gating'] as const
const HIST_LABELS = ['0..-10ps', '-10..-25ps', '-25..-50ps', '-50..-100ps', '-100..-250ps', '<-250ps']
const CELL_REFS = ['DFFQ_X2_LVT', 'NAND2_X4_ULVT', 'AOI22_X2_LVT', 'INV_X8_ULVT', 'BUF_X12_LVT', 'MUX2_X4_ULVT', 'XOR2_X2_LVT', 'NOR3_X2_SVT', 'OAI21_X4_ULVT']

const DEMO_SPEC: TimingSpec = {
  target_freq_mhz: 1250,
  target_period_ps: 800,
  setup_wns_limit_ps: -15,
  setup_tns_limit_ps: -2500,
  setup_nvp_limit: 50,
  hold_wns_limit_ps: 0,
  hold_tns_limit_ps: 0,
  hold_nvp_limit: 0,
  max_tran_limit_count: 5,
  max_cap_limit_count: 0,
  max_fanout_limit_count: 0,
  mpw_limit_count: 0,
  notes: 'Signoff ECO02 목표: Setup WNS >= -15ps, Hold/Cap/Fanout 0건',
}

interface StageBlueprint {
  id: string
  stage: string
  eco: string
  label: string
  wnsScale: number
  holdScale: number
  drvMult: number
  areaUm2: number
  powerMw: number
  leakMw: number
  updatedAt: string
}

const STAGE_BLUEPRINTS: StageBlueprint[] = [
  { id: 'demo-tm-place', stage: 'place', eco: 'place', label: 'N03_R1 · POST · place', wnsScale: 1.0, holdScale: 0.15, drvMult: 4.5, areaUm2: 1421800, powerMw: 412.4, leakMw: 54.1, updatedAt: '2026-12-01T09:10:00Z' },
  { id: 'demo-tm-cts', stage: 'cts', eco: 'cts', label: 'N03_R1 · POST · cts', wnsScale: 0.72, holdScale: 1.0, drvMult: 2.8, areaUm2: 1448200, powerMw: 428.9, leakMw: 56.8, updatedAt: '2026-12-03T11:30:00Z' },
  { id: 'demo-tm-route', stage: 'route', eco: 'route', label: 'N03_R1 · POST · route', wnsScale: 0.56, holdScale: 0.58, drvMult: 1.9, areaUm2: 1456900, powerMw: 435.1, leakMw: 58.2, updatedAt: '2026-12-06T15:40:00Z' },
  { id: 'demo-tm-eco01', stage: 'eco01', eco: 'eco01', label: 'N03_R1 · POST · eco01', wnsScale: 0.24, holdScale: 0.18, drvMult: 0.6, areaUm2: 1463400, powerMw: 439.6, leakMw: 60.4, updatedAt: '2026-12-08T18:20:00Z' },
  { id: 'demo-tm-eco02', stage: 'eco02', eco: 'eco02', label: 'N03_R1 · POST · eco02', wnsScale: 0.07, holdScale: 0.0, drvMult: 0.1, areaUm2: 1466100, powerMw: 441.2, leakMw: 61.1, updatedAt: '2026-12-10T10:15:00Z' },
]

function makeEndpointsAndTraces(bp: StageBlueprint): DecodedTimingPack {
  const endpoints: DecodedTimingEndpoint[] = []
  const traces: DecodedTimingTrace[] = []
  const subblocks = ['u_core/u_alu', 'u_core/u_lsu', 'u_core/u_fpu', 'u_cache/u_tag', 'u_cache/u_data', 'u_noc/u_arb', 'u_dma/u_ch0', 'u_axi/u_slv']
  const clocks = ['clk_core_1p25g', 'clk_mem_1p25g', 'clk_noc_625m', 'clk_scan_200m']

  // Generate 160 realistic endpoints across scenarios (deterministic so ECO diff works cleanly!)
  for (let i = 0; i < 160; i++) {
    const isHold = i % 5 === 4
    const scObj = isHold
      ? DEMO_SCENARIOS[i % 2 === 0 ? 3 : 4]
      : DEMO_SCENARIOS[i % 4 === 3 ? 5 : i % 3]
    const pg = PATH_GROUPS[i % PATH_GROUPS.length]
    const sb = subblocks[i % subblocks.length]
    const sb2 = subblocks[(i * 3 + 1) % subblocks.length]
    const lclk = clocks[i % clocks.length]
    const cclk = clocks[(i + (i % 7 === 0 ? 1 : 0)) % clocks.length]

    const baseViol = isHold
      ? -(4 + ((i * 19) % 48)) * bp.holdScale * scObj.bias
      : -(8 + ((i * 37) % 195)) * bp.wnsScale * scObj.bias

    // Simulate a few regressions on eco01/eco02 so ECO Diff clearly demonstrates NEW/WORSENED/IMPROVED/FIXED
    let slack = Math.round(baseViol * 10) / 10
    if (!isHold && bp.stage === 'eco02' && i >= 12 && i <= 15) {
      slack = -19.5 - (i - 12) * 3.2
    }
    if (bp.stage === 'eco02' && slack > -1.5 && i % 2 === 0) {
      slack = Math.round((2.5 + (i % 14)) * 10) / 10 // Fixed!
    }

    const req = isHold ? 48.0 : 800.0
    const arr = Math.round((isHold ? req + slack : req - slack) * 10) / 10
    const depth = isHold ? 2 + (i % 4) : 7 + (i % 15)
    const netRatio = 0.28 + ((i % 7) * 0.06)
    const totalPath = Math.max(120, arr - 65)
    const netDelay = Math.round(totalPath * netRatio * 10) / 10
    const cellDelay = Math.round((totalPath - netDelay) * 10) / 10
    const skew = Math.round((((i % 17) - 8) * 3.1) * 10) / 10

    endpoints.push({
      index: i,
      scenario: scObj.id,
      check_type: scObj.check,
      path_group: pg,
      startpoint: `${sb}/u_pipe_${(i % 24).toString().padStart(2, '0')}/u_src_ff_${i}/CK`,
      endpoint: `${sb2}/u_stage_${((i * 5) % 16).toString().padStart(2, '0')}/u_dst_ff_${i}/D`,
      launch_clock: lclk,
      capture_clock: cclk,
      slack_ps: slack,
      arrival_ps: arr,
      required_ps: req,
      cell_delay_ps: cellDelay,
      net_delay_ps: netDelay,
      skew_ps: skew,
      uncertainty_ps: isHold ? 15.0 : 35.0,
      crpr_ps: Math.round((4.0 + (i % 11) * 0.8) * 10) / 10,
      logic_depth: depth,
      trace_index: null,
    })
  }

  endpoints.sort((a, b) => a.slack_ps - b.slack_ps)
  endpoints.forEach((ep, idx) => { ep.index = idx })

  // Attach detailed pin-by-pin stage traces with X/Y die coordinates for Worst 24 paths
  for (let ti = 0; ti < Math.min(24, endpoints.length); ti++) {
    const ep = endpoints[ti]
    ep.trace_index = ti
    const nStages = Math.max(5, Math.min(16, ep.logic_depth))
    const stages: DecodedTimingStage[] = []
    let curArr = 62.0
    const startX = 120 + ((ti * 83) % 680)
    const startY = 90 + ((ti * 137) % 520)
    const endX = 880 - ((ti * 71) % 620)
    const endY = 640 - ((ti * 97) % 480)
    const basePrefix = ep.startpoint.split('/').slice(0, 2).join('/')

    for (let s = 0; s < nStages; s++) {
      const frac = nStages > 1 ? s / (nStages - 1) : 1
      const isSpike = s === Math.floor(nStages * 0.55)
      const cDly = Math.round((ep.cell_delay_ps / nStages) * (isSpike ? 1.55 : 0.92) * 10) / 10
      const nDly = Math.round((ep.net_delay_ps / nStages) * (isSpike ? 2.15 : 0.84) * 10) / 10
      curArr = Math.round((curArr + cDly + nDly) * 10) / 10
      const x = Math.round((startX + (endX - startX) * frac + (isSpike ? 95 : ((s % 3) - 1) * 28)) * 10) / 10
      const y = Math.round((startY + (endY - startY) * frac + (isSpike ? -72 : ((s % 2) ? 24 : -18))) * 10) / 10
      stages.push({
        pin: s === 0 ? ep.startpoint : s === nStages - 1 ? ep.endpoint : `${basePrefix}/u_comb_${s}/u_g${ti}_${s}/${s % 2 ? 'Z' : 'ZN'}`,
        cell_ref: s === 0 || s === nStages - 1 ? 'DFFQ_X2_LVT' : CELL_REFS[(ti + s) % CELL_REFS.length],
        cell_delay_ps: cDly,
        net_delay_ps: nDly,
        arrival_ps: curArr,
        tran_ps: Math.round((14 + (isSpike ? 38 : (s * 4) % 22)) * 10) / 10,
        cap_ff: Math.round((6.2 + (isSpike ? 44.5 : (s * 3.1) % 18)) * 10) / 10,
        fanout: isSpike ? 14 : 1 + ((ti + s) % 5),
        is_clock_path: false,
        is_rising: (s % 2) === 0,
        x_um: x,
        y_um: y,
      })
    }
    traces.push({ endpoint_index: ti, stages })
  }

  return {
    compressedBytes: 14820 + Math.round(bp.wnsScale * 2400),
    uncompressedBytes: 112400,
    decodeMs: 2.4,
    scenarios: DEMO_SCENARIOS.map(s => s.id),
    checkTypes: ['setup', 'hold'],
    pathGroups: [...PATH_GROUPS],
    endpoints,
    traces,
  }
}

function buildVersionFromBlueprint(bp: StageBlueprint): {
  summary: TimingWorkspaceResponse['versions'][number]
  detail: TimingVersionDetail
  pack: DecodedTimingPack
} {
  const pack = makeEndpointsAndTraces(bp)
  const qorMap = new Map<string, TimingPathGroupQor>()
  for (const ep of pack.endpoints) {
    const key = `${ep.scenario}|${ep.check_type}|${ep.path_group}`
    let row = qorMap.get(key)
    if (!row) {
      const scMeta = DEMO_SCENARIOS.find(s => s.id === ep.scenario)
      row = {
        scenario: ep.scenario,
        mode: scMeta?.mode || 'func',
        corner: scMeta?.corner || ep.scenario,
        check_type: ep.check_type,
        path_group: ep.path_group,
        clock_name: ep.capture_clock,
        target_period_ps: ep.check_type === 'setup' ? 800 : null,
        wns_ps: ep.slack_ps,
        tns_ps: 0,
        nvp: 0,
        total_endpoints: 0,
        histogram: [0, 0, 0, 0, 0, 0],
      }
      qorMap.set(key, row)
    }
    if (ep.slack_ps < row.wns_ps) row.wns_ps = ep.slack_ps
    if (ep.slack_ps < 0) {
      row.tns_ps = Math.round((row.tns_ps + ep.slack_ps) * 10) / 10
      row.nvp += 1
      const h = row.histogram!
      if (ep.slack_ps >= -10) h[0]++
      else if (ep.slack_ps >= -25) h[1]++
      else if (ep.slack_ps >= -50) h[2]++
      else if (ep.slack_ps >= -100) h[3]++
      else if (ep.slack_ps >= -250) h[4]++
      else h[5]++
    }
    row.total_endpoints = (row.total_endpoints || 0) + 1
  }
  const qorRows = Array.from(qorMap.values()).sort((a, b) => a.wns_ps - b.wns_ps)
  const drvRows: TimingDrvSummary[] = DEMO_SCENARIOS.slice(0, 4).map((sc, idx) => ({
    scenario: sc.id,
    max_tran_worst_ps: bp.drvMult > 0.2 ? -Math.round((12 + idx * 5) * bp.drvMult) : 0,
    max_tran_count: Math.round((8 + idx * 3) * bp.drvMult),
    max_cap_worst_ff: bp.drvMult > 0.5 ? -Math.round((4 + idx * 2) * bp.drvMult) : 0,
    max_cap_count: Math.round((3 + idx) * bp.drvMult),
    max_fanout_worst: bp.drvMult > 1 ? 20 : 16,
    max_fanout_count: bp.drvMult > 1 ? Math.round(2 * bp.drvMult) : 0,
    mpw_worst_ps: 0,
    mpw_count: bp.stage === 'cts' ? 2 : 0,
  }))

  const setupRows = qorRows.filter(r => r.check_type === 'setup')
  const holdRows = qorRows.filter(r => r.check_type === 'hold')
  const setupWns = setupRows.length ? Math.min(...setupRows.map(r => r.wns_ps)) : null
  const setupTns = setupRows.length ? Math.round(setupRows.reduce((s, r) => s + r.tns_ps, 0) * 10) / 10 : null
  const setupNvp = setupRows.reduce((s, r) => s + r.nvp, 0)
  const holdWns = holdRows.length ? Math.min(...holdRows.map(r => r.wns_ps)) : null
  const holdTns = holdRows.length ? Math.round(holdRows.reduce((s, r) => s + r.tns_ps, 0) * 10) / 10 : null
  const holdNvp = holdRows.reduce((s, r) => s + r.nvp, 0)
  const worstSetup = setupRows[0]
  const worstHold = holdRows[0]
  const setupHist = [0, 0, 0, 0, 0, 0]
  const holdHist = [0, 0, 0, 0, 0, 0]
  setupRows.forEach(r => r.histogram?.forEach((c, i) => { setupHist[i] += c }))
  holdRows.forEach(r => r.histogram?.forEach((c, i) => { holdHist[i] += c }))
  const drvTran = drvRows.reduce((s, r) => s + r.max_tran_count, 0)
  const drvCap = drvRows.reduce((s, r) => s + r.max_cap_count, 0)
  const drvFan = drvRows.reduce((s, r) => s + r.max_fanout_count, 0)
  const mpw = drvRows.reduce((s, r) => s + r.mpw_count, 0)
  const effFreq = setupWns !== null ? Math.round((1_000_000 / (800 - Math.min(0, setupWns))) * 10) / 10 : 1250

  const kpi = {
    scenario_count: DEMO_SCENARIOS.length,
    scenarios: DEMO_SCENARIOS.map(s => s.id),
    path_group_count: PATH_GROUPS.length,
    path_groups: [...PATH_GROUPS],
    setup_wns_ps: setupWns,
    setup_tns_ps: setupTns,
    setup_nvp: setupNvp,
    worst_setup_scenario: worstSetup?.scenario || null,
    worst_setup_group: worstSetup?.path_group || null,
    hold_wns_ps: holdWns,
    hold_tns_ps: holdTns,
    hold_nvp: holdNvp,
    worst_hold_scenario: worstHold?.scenario || null,
    worst_hold_group: worstHold?.path_group || null,
    target_freq_mhz: 1250,
    effective_freq_mhz: effFreq,
    drv_tran_count: drvTran,
    drv_cap_count: drvCap,
    drv_fanout_count: drvFan,
    mpw_count: mpw,
    drv_total_count: drvTran + drvCap + drvFan + mpw,
    histogram_labels: HIST_LABELS,
    setup_histogram: setupHist,
    hold_histogram: holdHist,
  }

  const violations = []
  if (setupWns !== null && setupWns < DEMO_SPEC.setup_wns_limit_ps) violations.push({ metric: 'setup_wns_ps', actual: setupWns, limit: DEMO_SPEC.setup_wns_limit_ps, unit: 'ps' })
  if (holdWns !== null && holdWns < DEMO_SPEC.hold_wns_limit_ps) violations.push({ metric: 'hold_wns_ps', actual: holdWns, limit: DEMO_SPEC.hold_wns_limit_ps, unit: 'ps' })
  if (drvTran > DEMO_SPEC.max_tran_limit_count) violations.push({ metric: 'drv_tran_count', actual: drvTran, limit: DEMO_SPEC.max_tran_limit_count, unit: 'nets' })
  if (drvCap > DEMO_SPEC.max_cap_limit_count) violations.push({ metric: 'drv_cap_count', actual: drvCap, limit: DEMO_SPEC.max_cap_limit_count, unit: 'nets' })
  const specEval = { status: violations.length ? ('FAIL' as const) : ('PASS' as const), violations, has_spec: true }

  const packRef = {
    artifact_id: `demo-pack-${bp.stage}`,
    sha256: 'a'.repeat(64),
    compressed_bytes: pack.compressedBytes,
    uncompressed_bytes: pack.uncompressedBytes,
    endpoint_count: pack.endpoints.length,
    trace_count: pack.traces.length,
    scenarios: pack.scenarios,
    check_types: pack.checkTypes,
    path_groups: pack.pathGroups,
  }

  const summary = {
    id: bp.id,
    project_id: 'demo-proj-1',
    block_id: 'demo-blk-gpu',
    block_name: 'gpu_core_top',
    version_id: `demo-ver-${bp.stage}`,
    native_version_id: `demo-ver-${bp.stage}`,
    net_ver: 'N03',
    revision: 'R1',
    layout: 'POST',
    eco_num: bp.eco,
    design_stage: bp.stage,
    version_label: bp.label,
    tool_name: 'primetime',
    tool_version: '2025.06-SP2',
    record_revision: 1,
    kpi,
    spec_eval: specEval,
    timing_pack: packRef,
    ppa: {
      total_area: bp.areaUm2,
      logic_area: Math.round(bp.areaUm2 * 0.78),
      total_cells: Math.round(bp.areaUm2 / 1.45),
      pwr_all_total_mw: bp.powerMw,
      pwr_all_leakage_mw: bp.leakMw,
    },
    created_at: bp.updatedAt,
    updated_at: bp.updatedAt,
  }

  const detail: TimingVersionDetail = {
    id: bp.id,
    project_id: 'demo-proj-1',
    block_id: 'demo-blk-gpu',
    version_id: `demo-ver-${bp.stage}`,
    net_ver: 'N03',
    revision: 'R1',
    layout: 'POST',
    eco_num: bp.eco,
    design_stage: bp.stage,
    version_label: bp.label,
    tool_name: 'primetime',
    tool_version: '2025.06-SP2',
    kpi,
    spec: DEMO_SPEC,
    spec_eval: specEval,
    qor_rows: qorRows,
    drv_rows: drvRows,
    timing_pack: packRef,
    updated_at: bp.updatedAt,
  }
  return { summary, detail, pack }
}

const BUILT = STAGE_BLUEPRINTS.map(buildVersionFromBlueprint)

export function buildDemoTimingWorkspace(): {
  workspace: TimingWorkspaceResponse
  detailsById: Record<string, TimingVersionDetail>
  packsByArtifactId: Record<string, DecodedTimingPack>
} {
  const detailsById: Record<string, TimingVersionDetail> = {}
  const packsByArtifactId: Record<string, DecodedTimingPack> = {}
  for (const item of BUILT) {
    detailsById[item.summary.id] = item.detail
    if (item.summary.timing_pack) {
      packsByArtifactId[item.summary.timing_pack.artifact_id] = item.pack
    }
  }
  return {
    workspace: {
      project_id: 'demo-proj-1',
      project_name: 'SoC Demo · N3P',
      can_write: true,
      blocks: [{ id: 'demo-blk-gpu', name: 'gpu_core_top' }],
      specs: {
        'demo-blk-gpu': {
          id: 'demo-spec-1',
          block_id: 'demo-blk-gpu',
          revision: 1,
          spec: DEMO_SPEC,
          updated_at: '2026-12-09T09:00:00Z',
        },
      },
      versions: BUILT.map(b => b.summary),
    },
    detailsById,
    packsByArtifactId,
  }
}

export function buildDemoSdcSnippets(ep: DecodedTimingEndpoint): TimingSdcSnippet[] {
  const clk = ep.capture_clock || ep.launch_clock || 'clk_core_1p25g'
  const mod = ep.endpoint.split('/').slice(0, 2).join('/')
  return [
    {
      segment_id: 'pe-demo-sdc-001',
      source_id: 'pf-demo-sdc-top',
      source_label: 'constraints/top_func_ssg.sdc (120 MB)',
      line_start: 1420,
      line_end: 1425,
      score: 3,
      text: [
        `create_clock -name ${clk} -period 0.800 -waveform {0 0.400} [get_ports ${clk}]`,
        `set_clock_uncertainty -setup 0.035 [get_clocks ${clk}]`,
        `set_clock_uncertainty -hold  0.015 [get_clocks ${clk}]`,
      ].join('\n'),
    },
    {
      segment_id: 'pe-demo-sdc-002',
      source_id: 'pf-demo-sdc-top',
      source_label: 'constraints/top_func_ssg.sdc (120 MB)',
      line_start: 418912,
      line_end: 418917,
      score: 2,
      text: [
        `# Cross-check: verify whether ${mod} requires multicycle exception`,
        `set_max_delay 0.800 -from [get_pins ${ep.startpoint}] -to [get_pins ${ep.endpoint}]`,
      ].join('\n'),
    },
  ]
}
