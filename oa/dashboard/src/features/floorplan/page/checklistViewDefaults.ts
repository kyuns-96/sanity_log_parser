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
import i18n from '@/lib/i18n'

export function buildDefaultChecklistViewForItem(params: {
  itemId: string
  itemTitle: string
  viewId?: string
  cellPackStore: CellPackStore | null
  scene: FloorplanScene | null | undefined
  blockName?: string
  topBusColorByName?: Record<string, string>
}): ChecklistViewConfig {
  const { itemId, itemTitle, viewId = 'v1', cellPackStore, scene, blockName, topBusColorByName } = params
  const detail = { scene }
  const selectedBlock = blockName ? { name: blockName } : undefined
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
        caption: i18n.t('Data chain · Memory & Instance 배치'),
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: true, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === BIST_CHECKLIST_ITEM_ID) {
      return {
        ...base,
        caption: i18n.t('Memory BIST Group 배치'),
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
        caption: i18n.t('CMU · Clock 배치'),
        colorBy: 'kind',
        moduleLayers: cmuLayers,
        selectedInst: '',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === 'chk_async_ahb_sram') {
      // Authoritative corporate VWP BlockBusInstanceResolver results only (no regex guessing)
      const busInstances = (sc?.bus_instances || []).filter(bi => bi.hier_path)
      const busColorByKey = new Map<string, string>()
      let colorIdx = 0
      const busLayers: ModuleLayer[] = busInstances.map(bi => {
        const busName = (bi.bus_name || '').trim()
        const groupKey = busName ? `bus:${busName}` : ''
        const syncedColor = busName ? topBusColorByName?.[busName] : undefined
        let color = syncedColor || (groupKey ? busColorByKey.get(groupKey) : undefined)
        if (!color) {
          color = MODULE_PALETTE[colorIdx % MODULE_PALETTE.length]
          colorIdx += 1
        }
        if (groupKey && !busColorByKey.has(groupKey)) {
          busColorByKey.set(groupKey, color)
        }
        const displayName = (bi.label || '').trim() || busName || undefined
        return {
          path: bi.hier_path,
          color,
          ...(bi.is_macro ? { isMacro: true } : {}),
          ...(groupKey ? { groupId: groupKey } : {}),
          ...(displayName ? { groupName: displayName } : {}),
        }
      })
      return {
        ...base,
        caption: 'Async Bridge · AHB Access Memory',
        colorBy: 'kind',
        moduleLayers: busLayers,
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: false, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: true,
      }
    }
    if (itemId === 'chk_macro_screenshots') {
      return {
        ...base,
        caption: i18n.t('전체 Hard Macro 위치'),
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: true, bounds: false, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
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
