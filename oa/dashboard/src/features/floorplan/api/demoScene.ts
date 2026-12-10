import type {
  BlockFloorplanSettings,
  ChecklistTemplateItem,
  ChecklistVerdict,
  ChecklistViewConfig,
  ConfluenceTargetConfig,
  DatapathFlow,
  FloorplanScene,
  FloorplanVersionDetail,
  FloorplanWorkspaceData,
  MacroBox,
  ModuleRegionSummary,
  PlacementProposal,
  ReviewPin,
} from './types'
import {
  BIST_CHECKLIST_ITEM_ID,
  BIST_PALETTE,
  CMU_CHECKLIST_ITEM_ID,
  DEFAULT_SUBBLOCK_CHECKLIST_ITEMS,
  DEFAULT_TOP_CHECKLIST_ITEMS,
} from './types'
import { orientedSize } from './geometry'
import type { DesignStep } from '../designSteps'
import type { UserFloorplanBound } from '../boundCommands'
import type { TopFloorplanPlan } from '../topFloorplan'
import {
  summarizeChecklistViewsClient,
  type ChecklistCopiedFrom,
  type ChecklistPreset,
  type DataChainGroupRule,
} from '../checklistReuse'
import {
  summarizeViewerPresetViews,
  type ViewerPreset,
  type ViewerPresetViewEntry,
} from '../viewerPresets'

// Synthetic in-memory demo store for /?demo=1
export const demoState: {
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

export function ensureDemoPresets() {
  if (demoState.presetsInitialized) return
  demoState.presetsInitialized = true
  const now = new Date().toISOString()
  const stdItems: ChecklistTemplateItem[] = [
    ...DEFAULT_SUBBLOCK_CHECKLIST_ITEMS.map(x => ({ ...x })),
    {
      id: 'std_power_grid_halo',
      title: 'Hard Macro 주변 Power Mesh · Halo 간격 적절성 확인',
      description: '고전류 SRAM 및 Macro 주변 Keepout Halo와 IR-drop 취약 채널 간격이 확보되어 있는지 확인합니다.',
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
      name: 'SoC Sub-block 표준 + DataChain 패턴',
      description: '사내 기본 5항목 + Power Mesh 확인 및 Data Chain 와일드카드 패턴이 포함된 팀 표준 프리셋입니다.',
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

export function ensureDemoViewerPresets() {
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

export const DEMO_STEP_PROFILE: Record<string, {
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

export function getDemoStageProfile(stage: string) {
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
): Record<'sub1x' | 'd1_d3' | 'd4_plus' | 'd8_plus' | 'mean_x10' | 'logic_d4_plus' | 'logic_d8_plus', number[]> {
  const n = gridSize * gridSize
  const sub1x = new Array<number>(n)
  const d1_d3 = new Array<number>(n)
  const d4_plus = new Array<number>(n)
  const d8_plus = new Array<number>(n)
  const mean_x10 = new Array<number>(n)
  const logic_d4_plus = new Array<number>(n)
  const logic_d8_plus = new Array<number>(n)
  const stageShift = Math.max(-4, Math.min(8, Math.round(densityBoost * 0.35)))
  for (let i = 0; i < n; i++) {
    const gx = i % gridSize
    const gy = Math.floor(i / gridSize)
    const nx = (gx + 0.5) / gridSize
    const ny = (gy + 0.5) / gridSize
    // Realistic std-cell-only Drive Strength distribution (Sub-1x <D1 / D1~D3 / D4+ >=D4 / D8+ >=D8):
    // - High-drive (D4+/D8+) hotspot around ALU critical datapath (also high LVT -> timing bottleneck)
    // - Clock-spine corridor along x≈0.48 (high D4+/D8+ from clock buffers -> fades when Clock excluded)
    // - Secondary warm D4+ pocket along L1/interface bus drivers (low LVT + high Drive -> long-route buffering)
    // - Sub-1x (<D1) low-power pocket in non-critical control & lower/outer regions (16..38% Sub-1x)
    const aluDist = Math.hypot((nx - 0.56) / 0.19, (ny - 0.55) / 0.18)
    const aluHot = Math.exp(-aluDist * aluDist)
    const clkDist = Math.hypot((nx - 0.48) / 0.08, (ny - 0.46) / 0.36)
    const clkSpine = Math.exp(-clkDist * clkDist)
    const busDist = Math.hypot((nx - 0.28) / 0.17, (ny - 0.64) / 0.20)
    const busWarm = Math.exp(-busDist * busDist)
    const sub1xDist = Math.hypot((nx - 0.80) / 0.30, (ny - 0.22) / 0.28)
    const sub1xPocket = Math.exp(-sub1xDist * sub1xDist)
    const warpDist = Math.hypot((nx - 0.25) / 0.24, (ny - 0.25) / 0.22)
    const warpLow = Math.exp(-warpDist * warpDist)
    const clkD4 = (isTop ? 12 : 16) * clkSpine + Math.max(0, stageShift * 0.4 * clkSpine)
    const logicD4Raw = isTop
      ? 5 + 30 * aluHot + 14 * busWarm + stageShift
      : 4 + 38 * aluHot + 16 * busWarm + stageShift
    const logicD4 = Math.max(2, Math.min(54, Math.round(logicD4Raw)))
    const d4Val = Math.max(2, Math.min(64, Math.round(logicD4Raw + clkD4)))
    const logicD8 = Math.max(0, Math.min(logicD4, Math.round(0.6 + 18 * aluHot * aluHot + 4.5 * busWarm + Math.max(0, stageShift * 0.5))))
    const clkD8 = Math.round(11 * clkSpine)
    const d8Val = Math.max(0, Math.min(d4Val, logicD8 + clkD8))
    const rem = 100 - d4Val
    const rawSub1x = 6 + 26 * sub1xPocket + 14 * warpLow - 8 * aluHot
    const sub1xVal = Math.max(2, Math.min(rem - 12, Math.round(rawSub1x)))
    const d1d3Val = Math.max(0, rem - sub1xVal)
    const d4Only = Math.max(0, d4Val - d8Val)
    // Weighted area-average Drive X * 10 (Sub-1x ~0.65x, D1~D3 ~1.7x, D4~D7 ~4.8x, D8+ ~10.8x)
    const meanX = (sub1xVal * 0.65 + d1d3Val * 1.7 + d4Only * 4.8 + d8Val * 10.8) / 100
    sub1x[i] = sub1xVal
    d1_d3[i] = d1d3Val
    d4_plus[i] = d4Val
    d8_plus[i] = d8Val
    mean_x10[i] = Math.max(5, Math.min(480, Math.round(meanX * 10)))
    logic_d4_plus[i] = logicD4
    logic_d8_plus[i] = logicD8
  }
  return { sub1x, d1_d3, d4_plus, d8_plus, mean_x10, logic_d4_plus, logic_d8_plus }
}

export function buildDemoScene(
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
        { inst_name: 'u_ddr_phy_0', master: 'DDR5_PHY', kind: 'macro', llx: 1140, lly: 90, width: 520, height: 220, orient: 'N', status: 'FIXED', halo_um: [20, 20, 20, 20] },
        { inst_name: 'u_ddr_phy_1', master: 'DDR5_PHY', kind: 'macro', llx: 1720, lly: 90, width: 520, height: 220, orient: 'FN', status: 'FIXED', halo_um: [20, 20, 20, 20] },
        { inst_name: 'u_sys_pll', master: 'PLL_CORE', kind: 'macro', llx: 1140, lly: 380, width: 260, height: 240, orient: 'N', status: 'FIXED', halo_um: [30, 30, 30, 30] },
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
          source: 'corporate',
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
          source: 'corporate',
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
          source: 'corporate',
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
          source: 'corporate',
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
          source: 'corporate',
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
          source: 'corporate',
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
          source: 'corporate',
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
      { inst_name: 'u_clk/pll_core', master: 'PLL_FRAC_N', kind: 'macro', llx: 60, lly: 90, width: 160, height: 150, orient: 'N', status: 'FIXED', halo_um: [20, 20, 20, 20], hier_prefix: 'u_clk' },
      {
        inst_name: 'u_phy/serdes_lane0', master: 'SERDES_RXTX', kind: 'macro', llx: 460, lly: 710, width: 210, height: 120, orient: 'FN', status: 'FIXED', halo_um: [15, 15, 15, 15], hier_prefix: 'u_phy',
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
    bus_instances: [
      {
        id: 'corp_bi_1_u_csr_if',
        hier_path: 'u_csr_if',
        is_macro: false,
        label: 'AHB_CPU_GPU · Async Bridge',
        bus_name: 'AHB_CPU_GPU',
        protocol: 'AHB',
        role: 'async_bridge',
        pins: ['ahb_cpu_gpu_haddr[31:0]', 'ahb_cpu_gpu_hwdata[31:0]'],
        related_srams: ['u_l1/sram_tag_0', 'u_warp/rf_bank_0'],
        source: 'corporate',
        note: 'VWP BlockBusInstanceResolver 확정 Bus Instance',
      },
    ],
    stats: { die_width_um: 1200, die_height_um: 900, macro_count: 10, sram_count: 7, custom_macro_count: 3, bist_group_count: 3, pin_count: 3, std_cell_count: Math.round(263700 * scale), block_bus_instance_count: 1 },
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

export function withDemoModuleBins(scene: FloorplanScene): ModuleRegionSummary[] {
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

