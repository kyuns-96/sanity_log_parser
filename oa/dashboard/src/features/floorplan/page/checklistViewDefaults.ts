import { MODULE_PALETTE, type ModuleLayer } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import { DEFAULT_CTS_VIEW_STATE } from '../ctsPack'
import {
  BIST_CHECKLIST_ITEM_ID,
  CMU_CHECKLIST_ITEM_ID,
  detectTopCmuTargets,
  type ChecklistViewConfig,
  type FloorplanScene,
} from '../floorplanApi'

export function findMatchingInstancePathsInDesign(
  pattern: RegExp,
  cellPackStore: CellPackStore | null,
  scene: FloorplanScene | null | undefined,
): string[] {
  const detail = { scene }
    const out: string[] = []
    if (cellPackStore) {
      const visit = (nodes: typeof cellPackStore.treeRoots) => {
        for (const n of nodes) {
          if (pattern.test(n.node.path) || pattern.test(n.node.name)) {
            out.push(n.node.path)
            if (out.length >= 4) return
          } else if (n.children.length) {
            visit(n.children)
          }
        }
      }
      visit(cellPackStore.treeRoots)
    }
    if (!out.length && detail?.scene?.module_regions?.length) {
      for (const mr of detail.scene.module_regions) {
        if (pattern.test(mr.hier_path)) {
          out.push(mr.hier_path)
          if (out.length >= 4) break
        }
      }
    }
    return out
}

export function buildDefaultChecklistViewForItem(params: {
  itemId: string
  itemTitle: string
  viewId?: string
  cellPackStore: CellPackStore | null
  scene: FloorplanScene | null | undefined
  blockName?: string
}): ChecklistViewConfig {
  const { itemId, itemTitle, viewId = 'v1', cellPackStore, scene, blockName } = params
  const detail = { scene }
  const selectedBlock = blockName ? { name: blockName } : undefined
  const findMatchingInstancePaths = (pattern: RegExp) =>
    findMatchingInstancePathsInDesign(pattern, cellPackStore, scene)
    const sc = detail?.scene
    const base: Omit<ChecklistViewConfig, 'caption' | 'colorBy' | 'layers' | 'highlightAhb'> = {
      id: viewId,
      densityMap: 'off',
      moduleLayers: [],
      selectedModule: '',
      selectedInst: '',
      selectedBistGroup: '',
      zoom: 1,
      panX: 0,
      panY: 0,
      cellOpacity: 1.0,
      cellBlurStrength: 1.0,
      cellLabelMode: 'auto',
      cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
    }
    if (itemId === 'chk_data_chain_mem') {
      return {
        ...base,
        caption: 'Data chain · Memory & Instance 배치',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: true, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === BIST_CHECKLIST_ITEM_ID) {
      return {
        ...base,
        caption: 'Memory BIST Group 배치',
        colorBy: sc?.bist_summary?.length ? 'bist' : 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: true, labels: true, pins: false, pinLabels: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === CMU_CHECKLIST_ITEM_ID) {
      const cmuTargets = detectTopCmuTargets({
        treeRoots: cellPackStore?.treeRoots,
        hierSeparator: cellPackStore?.index.hier_separator,
        scene: sc,
        blockName: selectedBlock?.name,
        designName: cellPackStore?.index.design_name,
      })
      const groupColorMap = new Map<string, string>()
      let colorIdx = 0
      const cmuLayers: ModuleLayer[] = cmuTargets.map(t => {
        const key = t.groupId || t.path
        let color = groupColorMap.get(key)
        if (!color) {
          color = MODULE_PALETTE[colorIdx % MODULE_PALETTE.length]
          groupColorMap.set(key, color)
          colorIdx += 1
        }
        return {
          path: t.path,
          color,
          ...(t.isMacro ? { isMacro: true } : {}),
          ...(t.groupId ? { groupId: t.groupId } : {}),
          ...(t.groupName ? { groupName: t.groupName } : {}),
        }
      })
      return {
        ...base,
        caption: 'CMU · Clock 배치',
        colorBy: 'kind',
        moduleLayers: cmuLayers,
        selectedInst: '',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === 'chk_async_ahb_sram') {
      const bridgePaths = findMatchingInstancePaths(/(?:^|\/|_)(?:async|bridge|ahb|apb|bus|csr|xbar)(?:$|\/|_|\d)/i)
      return {
        ...base,
        caption: 'Async Bridge · AHB Access Memory',
        colorBy: 'kind',
        moduleLayers: bridgePaths.map((p, idx) => ({ path: p, color: MODULE_PALETTE[idx % MODULE_PALETTE.length] })),
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: false, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: true,
      }
    }
    if (itemId === 'chk_macro_screenshots') {
      return {
        ...base,
        caption: '전체 Hard Macro 위치',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: true, bounds: false, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
      }
    }
    if (itemId === 'cts_bound_compliance') {
      return {
        ...base,
        caption: 'CTS Floorplan Bound · Sink 이탈 확인',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: false, labels: true, pins: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: true,
          colorBy: 'bound',
          routeColorBy: 'depth',
          showBounds: true,
          showClockCells: false,
          showSinks: true,
          showTrunkRoutes: false,
          showLeafRoutes: false,
        },
      }
    }
    if (itemId === 'cts_depth_balance') {
      return {
        ...base,
        caption: 'CTS Sink Cell Depth(Level) 분포',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: false, labels: true, pins: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: true,
          colorBy: 'depth',
          routeColorBy: 'depth',
          showBounds: true,
          showClockCells: false,
          showSinks: true,
          showTrunkRoutes: false,
          showLeafRoutes: false,
        },
      }
    }
    if (itemId === 'cts_routing_layout') {
      return {
        ...base,
        caption: 'CTS Clock Routing (Metal Layer · NDR/Shield)',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: false, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: true,
          colorBy: 'depth',
          routeColorBy: 'metal',
          showBounds: true,
          showClockCells: false,
          showSinks: false,
          showTrunkRoutes: true,
          showLeafRoutes: false,
          highlightNdrShield: true,
        },
      }
    }
    if (itemId === 'cts_skew_latency') {
      return {
        ...base,
        caption: 'CTS Sink Latency · Skew · Macro CLK 분포',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: false, labels: true, pins: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: true,
          colorBy: 'skew',
          routeColorBy: 'trunk_leaf',
          showBounds: false,
          showClockCells: false,
          showSinks: true,
          showTrunkRoutes: false,
          showLeafRoutes: false,
          showMacroSinks: true,
        },
      }
    }
    if (itemId === 'cts_longest_path') {
      return {
        ...base,
        caption: 'CTS Target Clock Longest Path · Generated Point',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: false, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: false,
          longestPathClockIds: [],
          showLongestPathGenPoints: true,
          showLongestPathSinks: true,
        },
      }
    }
    return {
      ...base,
      caption: itemTitle,
      colorBy: 'kind',
      layers: { cellOutline: true, density: false, halo: true, bounds: true, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
      highlightAhb: false,
      cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
    }
}

export function buildDefaultHardMacroView(): ChecklistViewConfig {
    return {
      id: '__hard_macro__',
      caption: 'Hard Macro',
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
      cellOpacity: 1.0,
      cellBlurStrength: 1.0,
      cellLabelMode: 'auto',
      groupPillOffsets: {},
      groupFlowArcOffsets: {},
      cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
    }
  }
