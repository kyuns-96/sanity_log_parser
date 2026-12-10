/**
 * Synthetic in-memory GCA circuit cone & AI analysis handler for `?demo=1`.
 * Mirrors `common/circuit/demo_fixture.py` (strictly synthetic `SYN_*` cells, no real company/PDK names).
 */
import type {
  CircuitSearchItem,
  CircuitStatus,
  SchematicAiAnalysis,
  SchematicCone,
  SchematicEdge,
  SchematicNode,
} from '@/features/workspace/schematic/schematicTypes'

const DEMO_STATUS: CircuitStatus = {
  available: true,
  has_netlist: true,
  has_sdc: true,
  available_modes: ['func', 'scan'],
  netlist_summary: {
    top_module: 'syn_soc_top',
    instance_count: 18,
    net_count: 26,
    port_count: 10,
    pin_connection_count: 56,
    logic_kind_counts: { FF: 8, BUF: 3, INV: 3, MUX: 1, ICG: 1, AND: 1, TIE_LO: 1 },
  },
  sdc_summary: {
    mode_name: 'func',
    clock_count: 2,
    generated_clock_count: 1,
    case_analysis_count: 2,
    exception_count: 1,
    clock_names: ['core_clk', 'aux_clk', 'core_div2'],
  },
}

const DEMO_SEARCH_ITEMS: CircuitSearchItem[] = [
  { kind: 'instance', name: 'u_clk_ctrl/u_dft_mux', master: 'SYN_MUX2_X4', logic_kind: 'MUX' },
  { kind: 'instance', name: 'u_clk_ctrl/u_core_icg', master: 'SYN_ICG_X4', logic_kind: 'ICG' },
  { kind: 'instance', name: 'u_clk_ctrl/u_div2_ff', master: 'SYN_DFFR_X2', logic_kind: 'FF' },
  { kind: 'instance', name: 'u_pipe_reg0', master: 'SYN_DFFR_X2', logic_kind: 'FF' },
  { kind: 'instance', name: 'u_pipe_reg1', master: 'SYN_DFFR_X2', logic_kind: 'FF' },
  { kind: 'instance', name: 'u_div_reg0', master: 'SYN_DFFR_X2', logic_kind: 'FF' },
  { kind: 'instance', name: 'u_sync_ff1', master: 'SYN_DFFR_X1', logic_kind: 'FF' },
  { kind: 'port', name: 'clk_func', direction: 'INPUT' },
  { kind: 'port', name: 'clk_scan', direction: 'INPUT' },
  { kind: 'port', name: 'test_mode', direction: 'INPUT' },
  { kind: 'sdc_clock', name: 'core_clk', detail: 'period=1.0ns targets=[clk_func]', line_ref: 'synthetic_demo.sdc:5' },
  { kind: 'sdc_case_analysis', name: 'CASE=1', detail: 'targets=[test_mode]', line_ref: 'synthetic_demo.sdc:15' },
]

function buildDemoCone(body: Record<string, unknown>): SchematicCone {
  const collapse = body.collapse_buffers !== false
  const target = String(body.target || 'u_pipe_reg0/CK')
  const gcaRule = String(body.gca_rule || 'CLK_0003')
  const expandId = typeof body.expand_node_id === 'string' ? body.expand_node_id : ''
  const expandDir = String(body.expand_direction || 'fanin')
  const existing = new Set(Array.isArray(body.existing_node_ids) ? (body.existing_node_ids as string[]) : [])
  const includeDivBranch =
    target.toLowerCase().includes('div') ||
    target.toLowerCase().includes('icg') ||
    expandId === 'I:6' && expandDir === 'fanout' ||
    existing.has('I:8') ||
    gcaRule.toUpperCase().includes('CLK_0026')

  const nodes: SchematicNode[] = [
    {
      id: 'P:0',
      name: 'clk_func',
      short_name: 'clk_func',
      master: 'PORT_IN',
      logic_kind: 'PORT_IN',
      hierarchy: '<port>',
      is_focus: false,
      is_root_cause: false,
      const_val: null,
      clocks: ['core_clk'],
      sdc_badges: [
        {
          kind: 'clock',
          label: 'CLK core_clk (1ns)',
          detail: 'create_clock -name core_clk -period 1.0 [get_ports clk_func]',
          value: 'core_clk',
          line_ref: 'synthetic_demo.sdc:5',
        },
      ],
      pins: [{ name: 'clk_func', direction: 'OUTPUT', role: 'DATA_OUT', net: 'clk_func', const_val: null, blocked_reason: null, sdc_badges: [] }],
      can_expand_fanin: false,
      can_expand_fanout: true,
    },
    {
      id: 'P:1',
      name: 'clk_scan',
      short_name: 'clk_scan',
      master: 'PORT_IN',
      logic_kind: 'PORT_IN',
      hierarchy: '<port>',
      is_focus: false,
      is_root_cause: false,
      const_val: null,
      clocks: [],
      sdc_badges: [],
      pins: [{ name: 'clk_scan', direction: 'OUTPUT', role: 'DATA_OUT', net: 'clk_scan', const_val: null, blocked_reason: null, sdc_badges: [] }],
      can_expand_fanin: false,
      can_expand_fanout: true,
    },
    {
      id: 'P:2',
      name: 'test_mode',
      short_name: 'test_mode',
      master: 'PORT_IN',
      logic_kind: 'PORT_IN',
      hierarchy: '<port>',
      is_focus: false,
      is_root_cause: false,
      const_val: 1,
      clocks: [],
      sdc_badges: [
        {
          kind: 'case_analysis',
          label: 'CASE=1',
          detail: 'set_case_analysis 1 [get_ports test_mode]',
          value: '1',
          line_ref: 'synthetic_demo.sdc:17',
        },
      ],
      pins: [{ name: 'test_mode', direction: 'OUTPUT', role: 'DATA_OUT', net: 'test_mode', const_val: 1, blocked_reason: null, sdc_badges: [] }],
      can_expand_fanin: false,
      can_expand_fanout: true,
    },
    {
      id: 'I:6',
      name: 'u_clk_ctrl/u_dft_mux',
      short_name: 'u_dft_mux',
      master: 'SYN_MUX2_X4',
      logic_kind: 'MUX',
      hierarchy: 'u_clk_ctrl',
      is_focus: target.includes('u_dft_mux'),
      is_root_cause: true,
      clocks: ['core_clk'],
      sdc_badges: [],
      pins: [
        { name: 'I0', direction: 'INPUT', role: 'DATA_IN', net: 'clk_func', const_val: null, blocked_reason: 'MUX 선택 핀 S=1 (선택: I1)에 의해 차단', sdc_badges: [] },
        { name: 'I1', direction: 'INPUT', role: 'DATA_IN', net: 'clk_scan', const_val: null, blocked_reason: null, sdc_badges: [] },
        { name: 'S', direction: 'INPUT', role: 'SELECT', net: 'test_mode', const_val: 1, blocked_reason: null, sdc_badges: [] },
        { name: 'Z', direction: 'OUTPUT', role: 'DATA_OUT', net: 'u_clk_ctrl/n_mux_z', const_val: null, blocked_reason: null, sdc_badges: [] },
      ],
      can_expand_fanin: false,
      can_expand_fanout: true,
    },
  ]

  const edges: SchematicEdge[] = [
    {
      id: 'E:P:0:clk_func->I:6:I0',
      source: 'P:0',
      source_pin: 'clk_func',
      target: 'I:6',
      target_pin: 'I0',
      net: 'clk_func',
      signal_state: 'blocked',
      const_val: null,
      clocks: ['core_clk'],
      block_reason: 'MUX 선택 핀 S=1 (선택: I1)에 의해 차단',
    },
    {
      id: 'E:P:1:clk_scan->I:6:I1',
      source: 'P:1',
      source_pin: 'clk_scan',
      target: 'I:6',
      target_pin: 'I1',
      net: 'clk_scan',
      signal_state: 'active',
      const_val: null,
      clocks: [],
      block_reason: null,
    },
    {
      id: 'E:P:2:test_mode->I:6:S',
      source: 'P:2',
      source_pin: 'test_mode',
      target: 'I:6',
      target_pin: 'S',
      net: 'test_mode',
      signal_state: 'constant_1',
      const_val: 1,
      clocks: [],
      block_reason: null,
    },
  ]

  let chainOutNode = 'C:I:1..I:5'
  let chainOutPin = 'Z'
  if (collapse) {
    nodes.push({
      id: 'C:I:1..I:5',
      name: 'u_cts_buf1 … u_cts_buf3',
      short_name: 'BUF/INV ×5 (INV 2)',
      master: 'COLLAPSED_CHAIN(5)',
      logic_kind: 'BUF_CHAIN',
      hierarchy: 'u_clk_ctrl',
      is_focus: false,
      is_root_cause: false,
      clocks: [],
      sdc_badges: [],
      collapsed_count: 5,
      inversion_parity: 'even',
      collapsed_members: [
        { id: 'I:1', name: 'u_clk_ctrl/u_cts_buf1', master: 'SYN_CKBUF_X4', logic_kind: 'BUF' },
        { id: 'I:2', name: 'u_clk_ctrl/u_cts_buf2', master: 'SYN_CKBUF_X4', logic_kind: 'BUF' },
        { id: 'I:3', name: 'u_clk_ctrl/u_cts_inv1', master: 'SYN_CKINV_X4', logic_kind: 'INV' },
        { id: 'I:4', name: 'u_clk_ctrl/u_cts_inv2', master: 'SYN_CKINV_X4', logic_kind: 'INV' },
        { id: 'I:5', name: 'u_clk_ctrl/u_cts_buf3', master: 'SYN_CKBUF_X8', logic_kind: 'BUF' },
      ],
      pins: [
        { name: 'I', direction: 'INPUT', role: 'DATA_IN', net: 'u_clk_ctrl/n_mux_z', const_val: null, blocked_reason: null, sdc_badges: [] },
        { name: 'Z', direction: 'OUTPUT', role: 'DATA_OUT', net: 'w_core_clk', const_val: null, blocked_reason: null, sdc_badges: [] },
      ],
      can_expand_fanin: false,
      can_expand_fanout: false,
    })
    edges.push({
      id: 'E:I:6:Z->C:I:1..I:5:I',
      source: 'I:6',
      source_pin: 'Z',
      target: 'C:I:1..I:5',
      target_pin: 'I',
      net: 'u_clk_ctrl/n_mux_z',
      signal_state: 'active',
      const_val: null,
      clocks: [],
      block_reason: null,
    })
  } else {
    const bufs: [string, string, string, string, string, string][] = [
      ['I:1', 'u_cts_buf1', 'SYN_CKBUF_X4', 'BUF', 'u_clk_ctrl/n_mux_z', 'u_clk_ctrl/n_b1'],
      ['I:2', 'u_cts_buf2', 'SYN_CKBUF_X4', 'BUF', 'u_clk_ctrl/n_b1', 'u_clk_ctrl/n_b2'],
      ['I:3', 'u_cts_inv1', 'SYN_CKINV_X4', 'INV', 'u_clk_ctrl/n_b2', 'u_clk_ctrl/n_inv1'],
      ['I:4', 'u_cts_inv2', 'SYN_CKINV_X4', 'INV', 'u_clk_ctrl/n_inv1', 'u_clk_ctrl/n_b3'],
      ['I:5', 'u_cts_buf3', 'SYN_CKBUF_X8', 'BUF', 'u_clk_ctrl/n_b3', 'w_core_clk'],
    ]
    let prevId = 'I:6'
    let prevPin = 'Z'
    for (const [bid, sname, master, kind, inNet, outNet] of bufs) {
      const outPin = kind === 'INV' ? 'ZN' : 'Z'
      nodes.push({
        id: bid,
        name: `u_clk_ctrl/${sname}`,
        short_name: sname,
        master,
        logic_kind: kind,
        hierarchy: 'u_clk_ctrl',
        is_focus: false,
        is_root_cause: false,
        clocks: [],
        sdc_badges: [],
        pins: [
          { name: 'A', direction: 'INPUT', role: 'DATA_IN', net: inNet, const_val: null, blocked_reason: null, sdc_badges: [] },
          { name: outPin, direction: 'OUTPUT', role: 'DATA_OUT', net: outNet, const_val: null, blocked_reason: null, sdc_badges: [] },
        ],
        can_expand_fanin: false,
        can_expand_fanout: false,
      })
      edges.push({
        id: `E:${prevId}:${prevPin}->${bid}:A`,
        source: prevId,
        source_pin: prevPin,
        target: bid,
        target_pin: 'A',
        net: inNet,
        signal_state: 'active',
        const_val: null,
        clocks: [],
        block_reason: null,
      })
      prevId = bid
      prevPin = outPin
    }
    chainOutNode = prevId
    chainOutPin = prevPin
  }

  nodes.push({
    id: 'I:10',
    name: 'u_pipe_reg0',
    short_name: 'u_pipe_reg0',
    master: 'SYN_DFFR_X2',
    logic_kind: 'FF',
    hierarchy: '<top>',
    is_focus: !includeDivBranch,
    focus_pin: 'CK',
    is_root_cause: false,
    clocks: [],
    sdc_badges: [],
    pins: [
      { name: 'D', direction: 'INPUT', role: 'DATA_IN', net: 'd_in', const_val: null, blocked_reason: null, sdc_badges: [] },
      { name: 'CK', direction: 'INPUT', role: 'CLOCK', net: 'w_core_clk', const_val: null, blocked_reason: null, sdc_badges: [] },
      { name: 'RN', direction: 'INPUT', role: 'RESET', net: 'rst_n', const_val: null, blocked_reason: null, sdc_badges: [] },
      { name: 'Q', direction: 'OUTPUT', role: 'DATA_OUT', net: 'w_q0', const_val: null, blocked_reason: null, sdc_badges: [] },
    ],
    can_expand_fanin: true,
    can_expand_fanout: true,
  })
  edges.push({
    id: `E:${chainOutNode}:${chainOutPin}->I:10:CK`,
    source: chainOutNode,
    source_pin: chainOutPin,
    target: 'I:10',
    target_pin: 'CK',
    net: 'w_core_clk',
    signal_state: 'active',
    const_val: null,
    clocks: [],
    block_reason: null,
  })

  if (includeDivBranch) {
    nodes.push(
      {
        id: 'I:8',
        name: 'u_clk_ctrl/u_core_icg',
        short_name: 'u_core_icg',
        master: 'SYN_ICG_X4',
        logic_kind: 'ICG',
        hierarchy: 'u_clk_ctrl',
        is_focus: false,
        is_root_cause: false,
        clocks: [],
        sdc_badges: [{ kind: 'case_analysis', label: 'CASE=0 (TE)', detail: 'set_case_analysis 0 [get_ports scan_en]', line_ref: 'synthetic_demo.sdc:16' }],
        pins: [
          { name: 'CK', direction: 'INPUT', role: 'CLOCK', net: 'w_core_clk', const_val: null, blocked_reason: null, sdc_badges: [] },
          { name: 'E', direction: 'INPUT', role: 'ENABLE', net: 'cg_en', const_val: null, blocked_reason: null, sdc_badges: [] },
          { name: 'TE', direction: 'INPUT', role: 'ENABLE', net: 'scan_en', const_val: 0, blocked_reason: null, sdc_badges: [] },
          { name: 'Q', direction: 'OUTPUT', role: 'DATA_OUT', net: 'u_clk_ctrl/n_icg_z', const_val: null, blocked_reason: null, sdc_badges: [] },
        ],
        can_expand_fanin: true,
        can_expand_fanout: true,
      },
      {
        id: 'I:9',
        name: 'u_clk_ctrl/u_div2_ff',
        short_name: 'u_div2_ff',
        master: 'SYN_DFFR_X2',
        logic_kind: 'FF',
        hierarchy: 'u_clk_ctrl',
        is_focus: true,
        focus_pin: 'Q',
        is_root_cause: false,
        clocks: ['core_div2'],
        sdc_badges: [
          { kind: 'generated_clock', label: 'GEN core_div2/2', detail: 'create_generated_clock -name core_div2 -divide_by 2', line_ref: 'synthetic_demo.sdc:8' },
        ],
        pins: [
          { name: 'CK', direction: 'INPUT', role: 'CLOCK', net: 'u_clk_ctrl/n_icg_z', const_val: null, blocked_reason: null, sdc_badges: [] },
          { name: 'D', direction: 'INPUT', role: 'DATA_IN', net: 'u_clk_ctrl/n_div_d', const_val: null, blocked_reason: null, sdc_badges: [] },
          { name: 'Q', direction: 'OUTPUT', role: 'DATA_OUT', net: 'w_div2_clk', const_val: null, blocked_reason: null, sdc_badges: [] },
        ],
        can_expand_fanin: true,
        can_expand_fanout: true,
      },
    )
    edges.push(
      {
        id: `E:${chainOutNode}:${chainOutPin}->I:8:CK`,
        source: chainOutNode,
        source_pin: chainOutPin,
        target: 'I:8',
        target_pin: 'CK',
        net: 'w_core_clk',
        signal_state: 'active',
        const_val: null,
        clocks: [],
        block_reason: null,
      },
      {
        id: 'E:I:8:Q->I:9:CK',
        source: 'I:8',
        source_pin: 'Q',
        target: 'I:9',
        target_pin: 'CK',
        net: 'u_clk_ctrl/n_icg_z',
        signal_state: 'active',
        const_val: null,
        clocks: [],
        block_reason: null,
      },
    )
  }

  return {
    found: true,
    query: target,
    resolved_target: { kind: 'pin', name: includeDivBranch ? 'u_clk_ctrl/u_div2_ff/Q' : 'u_pipe_reg0/CK', pin: includeDivBranch ? 'Q' : 'CK' },
    gca_rule: gcaRule,
    direction: 'fanin',
    collapse_buffers: collapse,
    collapsed_buffer_count: collapse ? 5 : 0,
    truncated: false,
    nodes,
    edges,
    blocking_findings: [
      {
        node_id: 'I:6',
        node_name: 'u_clk_ctrl/u_dft_mux',
        pin: 'I0',
        net: 'clk_func',
        reason: 'MUX 선택 핀 S=1 (선택: I1)에 의해 차단',
        const_source: 'SDC set_case_analysis 1 (synthetic_demo.sdc:17)',
      },
    ],
    exceptions: [
      {
        kind: 'false_path',
        value: null,
        from_targets: [{ kind: 'pin', pattern: 'u_pipe_reg3/Q' }],
        through_targets: [],
        to_targets: [{ kind: 'pin', pattern: 'u_sync_ff1/D' }],
        line_no: 18,
        source_file: 'synthetic_demo.sdc',
      },
    ],
    clock_groups: [
      {
        relation: 'asynchronous',
        groups: [['core_clk', 'core_div2'], ['aux_clk']],
        name: '',
        line_no: 13,
        source_file: 'synthetic_demo.sdc',
      },
    ],
    common_root_cause: {
      node_id: 'I:6',
      name: 'u_clk_ctrl/u_dft_mux',
      logic_kind: 'MUX',
      covered_count: 4,
      sample_count: 4,
      coverage_pct: 100.0,
      sdc_badges: [],
    },
    stats: {
      node_count: nodes.length,
      edge_count: edges.length,
      clock_names: ['core_clk'],
      blocked_edge_count: 1,
    },
  }
}

export function handleDemoCircuitRequest(
  action: string,
  params: URLSearchParams,
  body?: unknown,
): unknown {
  if (action === 'status') return DEMO_STATUS
  if (action === 'search') {
    const q = (params.get('q') || '').trim().toLowerCase()
    const items = DEMO_SEARCH_ITEMS.filter(
      item => item.name.toLowerCase().includes(q) || (item.master || '').toLowerCase().includes(q) || (item.detail || '').toLowerCase().includes(q),
    )
    return { query: q, items, total: items.length }
  }
  if (action === 'cone') {
    return buildDemoCone((body || {}) as Record<string, unknown>)
  }
  if (action === 'ai-analyze') {
    const b = (body || {}) as Record<string, unknown>
    const cone = buildDemoCone(b)
    const analysis: SchematicAiAnalysis = {
      analysis_mode: 'demo_synthetic',
      model: 'synthetic-demo-analyzer',
      verdict: 'FAIL',
      action_type: 'SDC_FIX',
      confidence: 'HIGH',
      summary: '`u_clk_ctrl/u_dft_mux`의 `S=1` (`set_case_analysis 1 test_mode`) 설정으로 `core_clk`가 차단되어 하류 FF 4개가 무클럭 상태입니다.',
      explanation:
        '회로도 역추적 결과 위반 대상 `u_pipe_reg0/CK`를 포함한 그룹 내 하류 FF 4건(100%)이 모두 5단 버퍼/인버터 체인을 거쳐 공통 상류 노드 `u_clk_ctrl/u_dft_mux`로 수렴합니다. ' +
        '`synthetic_demo.sdc:17`의 `set_case_analysis 1 [get_ports test_mode]`가 MUX 선택 핀 `S`를 `1`로 고정하면서 `core_clk`(1.0ns, `I0`) 경로가 차단되고 클럭이 정의되지 않은 `clk_scan`(`I1`)이 선택되었습니다.',
      root_cause_node_id: 'I:6',
      root_cause_pin: 'u_clk_ctrl/u_dft_mux/S',
      highlight_nodes: ['I:6', 'P:2', 'P:0'],
      highlight_edges: ['E:P:0:clk_func->I:6:I0', 'E:P:2:test_mode->I:6:S'],
      sdc_citations: ['synthetic_demo.sdc:17', 'synthetic_demo.sdc:5'],
      suggested_fix_or_waiver:
        'Functional 모드 검증이라면 `synthetic_demo.sdc:17`을 `set_case_analysis 0 [get_ports test_mode]`로 수정해 `core_clk`(I0) 경로를 여세요. Scan/DFT 모드라면 `clk_scan`에 `create_clock` 정의를 추가하세요.',
      ai_context_bytes: 2480,
    }
    return { cone, analysis }
  }
  return null
}
