import { expect, test } from '@playwright/test'
import { flowFromDiagram } from '../src/features/floorplan/command/macroDataflow'
import { confirmGuesses, resolveMermaidToFloorplan } from '../src/features/floorplan/mermaidDataPath'

const DIAGRAM = `flowchart LR
  // ---- ports ----
  IN(["axi_rdata[127:0]"])
  subgraph FE["Frontend"]
    RD["u_npu.u_fe.u_rd<br/>(read engine, 128b x 4)"]   // main; reader
    CT["ctrl<br/>u_npu.u_fe.u_rd_ctrl"]
    IB[("Input buffer<br/>u_npu.u_fe.u_ibuf<br/>256KB")]
    RD ==>|data[127:0]| IB
  end
  subgraph CORE["Compute"]
    PE["u_core.gen_pe[0].u_pe<br/>연산기"]
    M1["Scheduler"]
  end
  WB[("Weight SRAM")]
  IN --> RD
  FE ==>|4x128b| PE
  WB <-->|64B| PE
  // old: PE --> X1
`

test('design-team Mermaid maps to the named blocks and leaves guesses to the user', () => {
  const region = (hier_path: string) => ({ hier_path, cell_count: 1, area_um2: 1, cx: 0, cy: 0 })
  const sram = (inst_name: string) => ({ inst_name, kind: 'sram', master: 'S', width: 1, height: 1, llx: 0, lly: 0, orient: 'N' })
  const macros = ['u_fe/u_ibuf/mem_0', 'u_fe/u_ibuf/mem_1', 'u_core/u_weight_sram_0', 'u_core/u_weight_sram_1', 'u_x/mem1_inst'].map(sram)
  const scene = {
    module_regions: ['u_fe', 'u_fe/u_rd', 'u_fe/u_rd_ctrl', 'u_core', 'u_core/gen_pe_0__u_pe'].map(region),
    pins: [0, 1].map(i => ({ name: `axi_rdata[${i}]`, x: i, y: 1 })),
  }
  const ctx = { scene, macros } as unknown as Parameters<typeof resolveMermaidToFloorplan>[1]
  const res = resolveMermaidToFloorplan(DIAGRAM, ctx)

  expect(res.nodes.map(n => [n.node.id, n.confidence, n.layers.map(l => l.path)])).toEqual([
    ['IN', 'sure', ['pin:axi_rdata[127:0]']],
    ['RD', 'sure', ['u_fe/u_rd']],
    ['CT', 'sure', ['u_fe/u_rd_ctrl']],
    ['IB', 'sure', ['u_fe/u_ibuf/mem_0', 'u_fe/u_ibuf/mem_1']],
    ['PE', 'sure', ['u_core/gen_pe_0__u_pe']],
    ['M1', 'unmapped', []],
    ['WB', 'guess', ['u_core/u_weight_sram_0', 'u_core/u_weight_sram_1']],
  ])
  expect(res.flowEdges.map(e => [e.fromGroupId, e.toGroupId, e.bitWidth])).toEqual([
    ['mmd_RD', 'mmd_IB', 128],
    ['mmd_IN', 'mmd_RD', undefined],
    ['mmd_IB', 'mmd_PE', 512],
    ['mmd_WB', 'mmd_PE', 512],
  ])

  const all = ctx.macros
  const placed = (r: typeof res) => flowFromDiagram(r, ctx.scene!, all, all).links.some(l => l.wire === false && l.a.includes('u_weight_sram') && l.b === 'mod:mmd_PE')
  expect(placed(res)).toBe(false)
  const confirmed = resolveMermaidToFloorplan(confirmGuesses(DIAGRAM, res.guessedNodes), ctx)
  expect(confirmed.guessedNodes).toEqual([])
  expect(confirmed.moduleLayers.map(l => l.path)).toEqual(res.moduleLayers.map(l => l.path))
  expect(placed(confirmed)).toBe(true)
})
