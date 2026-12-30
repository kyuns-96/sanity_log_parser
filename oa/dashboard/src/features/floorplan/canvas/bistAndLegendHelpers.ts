import {
  BIST_PALETTE,
  orientedSize,
  type BistGroupSummary,
  type ColorBy,
  type EffectiveMacroBox,
  type MacroBox,
  type ModuleRegionSummary,
  type PinMarker,
} from '../floorplanApi'
import { moduleLayerFocusKey, type ModuleLayer } from '../moduleContours'
import { resolvePinPattern } from '../mermaidDataPath'
import type { CellPackStore } from '../cellPack'
import type { CellNamePackStore } from '../cellNamePack'
import {
  BIST_PILL_PREFIX,
  type BistVisualGroup,
  type CellLegendItem,
} from './types'
import {
  matchControllerPath,
  normalizeHierPath,
  resolveControllerCellNodes,
} from './helpers'
import i18n from '@/lib/i18n'

export function computeBistVisualGroups(params: {
  isCtsEnabled: boolean
  colorBy: ColorBy
  liveBist: BistGroupSummary[]
  effectiveMacros: EffectiveMacroBox[]
  bistColorMap: Map<string, string>
  cellPackStore?: CellPackStore | null
  moduleRegions: ModuleRegionSummary[]
}): {
  bistVisualGroups: BistVisualGroup[]
  bistControllerMacroMap: Map<string, { bistGroup: string; color: string; controller: string }>
} {
  const { isCtsEnabled, colorBy, liveBist, effectiveMacros, bistColorMap, cellPackStore, moduleRegions } = params
  const sandbox = { liveBist, effectiveMacros }
  const scene = { module_regions: moduleRegions }
    const ctrlMacroMap = new Map<string, { bistGroup: string; color: string; controller: string }>()
    if (isCtsEnabled || colorBy !== 'bist' || !sandbox.liveBist.length) {
      return {
        bistVisualGroups: [] as Array<{
          key: string
          bist: (typeof sandbox.liveBist)[number]
          color: string
          ctrlPaths: string[]
          ctrlNodeIds: number[]
          ctrlCellCount: number
          ctrlMacroCount: number
          ctrlRegions: (typeof scene.module_regions)[number][]
          areaUm2: number
          anchor: { x: number; y: number; bbox: [number, number, number, number] } | null
        }>,
        bistControllerMacroMap: ctrlMacroMap,
      }
    }
    const sep = cellPackStore?.index.hier_separator || '/'
    const membersByGroup = new Map<string, MacroBox[]>()
    for (const m of sandbox.effectiveMacros) {
      if (!m.bist_group) continue
      const arr = membersByGroup.get(m.bist_group) || []
      arr.push(m)
      membersByGroup.set(m.bist_group, arr)
    }

    const groups = sandbox.liveBist.map(b => {
      const color = bistColorMap.get(b.bist_group) || BIST_PALETTE[0]
      const memMacros = membersByGroup.get(b.bist_group) || []
      const ctrlSet = new Set<string>()
      const addCtrl = (raw?: string | null) => {
        if (!raw) return
        const norm = normalizeHierPath(raw, sep)
        if (norm) ctrlSet.add(norm)
      }
      addCtrl(b.controller)
      for (const m of memMacros) addCtrl(m.bist_controller)
      const ctrlPaths = Array.from(ctrlSet)

      let sumWX = 0
      let sumWY = 0
      let sumW = 0
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let areaUm2 = 0

      const addMacroExtent = (m: MacroBox) => {
        const [ow, oh] = orientedSize(m.width, m.height, m.orient)
        const mArea = Math.max(1, ow * oh)
        areaUm2 += mArea
        sumWX += (m.llx + ow * 0.5) * mArea
        sumWY += (m.lly + oh * 0.5) * mArea
        sumW += mArea
        if (m.llx < minX) minX = m.llx
        if (m.lly < minY) minY = m.lly
        if (m.llx + ow > maxX) maxX = m.llx + ow
        if (m.lly + oh > maxY) maxY = m.lly + oh
      }

      for (const m of memMacros) addMacroExtent(m)

      let ctrlMacroCount = 0
      if (ctrlPaths.length > 0) {
        for (const m of sandbox.effectiveMacros) {
          if (m.bist_group) continue
          if (ctrlMacroMap.has(m.inst_name)) continue
          if (matchControllerPath(m.inst_name, ctrlPaths, sep)) {
            ctrlMacroMap.set(m.inst_name, {
              bistGroup: b.bist_group,
              color,
              controller: b.controller || ctrlPaths[0],
            })
            ctrlMacroCount += 1
            addMacroExtent(m)
          }
        }
      }

      let ctrlNodeIds: number[] = []
      let ctrlCellCount = 0
      const ctrlRegions: (typeof scene.module_regions)[number][] = []

      if (cellPackStore && ctrlPaths.length > 0) {
        const resolved = resolveControllerCellNodes(cellPackStore, ctrlPaths)
        ctrlNodeIds = resolved.nodeIds
        ctrlCellCount = resolved.cellCount
        areaUm2 += resolved.areaUm2
        for (const mp of resolved.matchedPaths) {
          const anc = cellPackStore.anchorForPath(mp)
          if (!anc) continue
          const entry = cellPackStore.treeByPath.get(mp)
          const w = Math.max(1, entry?.subtreeAreaUm2 || entry?.subtreeCellCount || 1)
          sumWX += anc.x * w
          sumWY += anc.y * w
          sumW += w
          if (anc.bbox[0] < minX) minX = anc.bbox[0]
          if (anc.bbox[1] < minY) minY = anc.bbox[1]
          if (anc.bbox[2] > maxX) maxX = anc.bbox[2]
          if (anc.bbox[3] > maxY) maxY = anc.bbox[3]
        }
      } else if (!cellPackStore && ctrlPaths.length > 0) {
        for (const mr of scene.module_regions) {
          if (!matchControllerPath(mr.hier_path, ctrlPaths, sep)) continue
          ctrlRegions.push(mr)
          ctrlCellCount += mr.cell_count
          areaUm2 += mr.area_um2
          const w = Math.max(1, mr.area_um2 || mr.cell_count || 1)
          sumWX += mr.cx * w
          sumWY += mr.cy * w
          sumW += w
          if (mr.p10_x < minX) minX = mr.p10_x
          if (mr.p10_y < minY) minY = mr.p10_y
          if (mr.p90_x > maxX) maxX = mr.p90_x
          if (mr.p90_y > maxY) maxY = mr.p90_y
        }
      }

      const anchor = sumW > 0 && Number.isFinite(minX)
        ? {
            x: sumWX / sumW,
            y: sumWY / sumW,
            bbox: [minX, minY, maxX, maxY] as [number, number, number, number],
          }
        : null

      return {
        key: `${BIST_PILL_PREFIX}${b.bist_group}`,
        bist: b,
        color,
        ctrlPaths,
        ctrlNodeIds,
        ctrlCellCount,
        ctrlMacroCount,
        ctrlRegions,
        areaUm2,
        anchor,
      }
    })

    return { bistVisualGroups: groups, bistControllerMacroMap: ctrlMacroMap }
}

/** Centre of every colored group, for measuring the distances of a Data-path. */
export function groupAnchorsOf(items: readonly CellLegendItem[]): Map<string, { x: number; y: number; name: string }> {
  const out = new Map<string, { x: number; y: number; name: string }>()
  for (const { anchor, layer, groupName } of items) {
    if (anchor && layer.groupId) out.set(layer.groupId, { x: anchor.x, y: anchor.y, name: groupName || layer.groupName || layer.path })
  }
  return out
}

/** The spot with the least total distance to the others; for very many, the one nearest to their centre. */
function centralSpot(spots: readonly { x: number; y: number }[], centre: { x: number; y: number }): { x: number; y: number } {
  const others = spots.length <= 200 ? spots : [centre]
  let best = spots[0]
  let least = Infinity
  for (const s of spots) {
    const sum = others.reduce((acc, o) => acc + Math.hypot(o.x - s.x, o.y - s.y), 0)
    if (sum < least) [best, least] = [s, sum]
  }
  return { x: best.x, y: best.y }
}

export function computeCellLegendItems(params: {
  cellPackStore?: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  moduleLayers: ModuleLayer[]
  selectedModules?: readonly string[]
  selectionColor?: string
  effectiveMacros: EffectiveMacroBox[]
  pins?: readonly PinMarker[]
  regionByPath: Map<string, ModuleRegionSummary>
}): CellLegendItem[] {
  const {
    cellPackStore,
    cellNamePackStore = null,
    moduleLayers,
    selectedModules = [],
    selectionColor = '#2563eb',
    effectiveMacros,
    pins = [],
    regionByPath,
  } = params
  const sandbox = { effectiveMacros }
    if (!moduleLayers.length && !selectedModules.length) return []
    const macroByInst = new Map(sandbox.effectiveMacros.map(m => [m.inst_name, m]))
    type Acc = {
      key: string
      layer: ModuleLayer
      groupName: string | null
      memberPaths: string[]
      cellCount: number
      areaUm2: number
      macroCount: number
      pinCount: number
      sumWX: number
      sumWY: number
      sumW: number
      spots: { x: number; y: number }[]
      minX: number
      minY: number
      maxX: number
      maxY: number
      isSelectionPreview?: boolean
    }
    const order: string[] = []
    const byKey = new Map<string, Acc>()
    const paintedPaths = new Set<string>()

    const addLayerEntry = (layer: ModuleLayer, isSelectionPreview: boolean) => {
      const key = moduleLayerFocusKey(layer)
      let acc = byKey.get(key)
      if (!acc) {
        acc = {
          key,
          layer,
          groupName: layer.groupId ? (layer.groupName || i18n.t('그룹')) : null,
          memberPaths: [],
          cellCount: 0,
          areaUm2: 0,
          macroCount: 0,
          pinCount: 0,
          sumWX: 0,
          sumWY: 0,
          sumW: 0,
          spots: [],
          minX: Infinity,
          minY: Infinity,
          maxX: -Infinity,
          maxY: -Infinity,
          ...(isSelectionPreview ? { isSelectionPreview: true } : {}),
        }
        byKey.set(key, acc)
        order.push(key)
      }
      acc.memberPaths.push(layer.path)
      if (layer.groupId && layer.groupName) acc.groupName = layer.groupName

      if (layer.isPin || layer.path.toLowerCase().startsWith('pin:')) {
        const matchedPins = resolvePinPattern(layer.path, pins)
        if (matchedPins.length > 0) {
          acc.pinCount += matchedPins.length
          for (const p of matchedPins) {
            acc.sumWX += p.x
            acc.sumWY += p.y
            acc.sumW += 1
            acc.spots.push(p)
            if (p.x < acc.minX) acc.minX = p.x
            if (p.y < acc.minY) acc.minY = p.y
            if (p.x > acc.maxX) acc.maxX = p.x
            if (p.y > acc.maxY) acc.maxY = p.y
          }
        }
        return
      }

      const mac = macroByInst.get(layer.path)
      if (mac) {
        const [ow, oh] = orientedSize(mac.width, mac.height, mac.orient)
        const mArea = Math.max(1, ow * oh)
        const cx = mac.llx + ow * 0.5
        const cy = mac.lly + oh * 0.5
        acc.macroCount += 1
        acc.areaUm2 += mArea
        acc.sumWX += cx * mArea
        acc.sumWY += cy * mArea
        acc.sumW += mArea
        // The lower part of a macro, clear of the name written at its top.
        acc.spots.push({ x: cx, y: mac.lly + oh * 0.25 })
        if (mac.llx < acc.minX) acc.minX = mac.llx
        if (mac.lly < acc.minY) acc.minY = mac.lly
        if (mac.llx + ow > acc.maxX) acc.maxX = mac.llx + ow
        if (mac.lly + oh > acc.maxY) acc.maxY = mac.lly + oh
        return
      }

      if (cellPackStore) {
        const entry = cellPackStore.treeByPath.get(layer.path)
        const anc = cellPackStore.anchorForPath(layer.path)
        if (entry) {
          acc.cellCount += entry.subtreeCellCount
          acc.areaUm2 += entry.subtreeAreaUm2
        }
        if (anc) {
          const w = Math.max(1, entry?.subtreeAreaUm2 || entry?.subtreeCellCount || 1)
          acc.sumWX += anc.x * w
          acc.sumWY += anc.y * w
          acc.sumW += w
          if (anc.bbox[0] < acc.minX) acc.minX = anc.bbox[0]
          if (anc.bbox[1] < acc.minY) acc.minY = anc.bbox[1]
          if (anc.bbox[2] > acc.maxX) acc.maxX = anc.bbox[2]
          if (anc.bbox[3] > acc.maxY) acc.maxY = anc.bbox[3]
        } else if (!entry && cellNamePackStore) {
          const ht = cellNamePackStore.hierTree
          const hid = ht ? ht.findIdByPath(layer.path) : -1
          if (ht && hid >= 0) {
            const cnt = ht.cellCounts[hid]
            const hAnc = ht.getAnchor(hid)
            acc.cellCount += cnt
            const w = Math.max(1, cnt)
            acc.sumWX += hAnc.x * w
            acc.sumWY += hAnc.y * w
            acc.sumW += w
            if (hAnc.bbox[0] < acc.minX) acc.minX = hAnc.bbox[0]
            if (hAnc.bbox[1] < acc.minY) acc.minY = hAnc.bbox[1]
            if (hAnc.bbox[2] > acc.maxX) acc.maxX = hAnc.bbox[2]
            if (hAnc.bbox[3] > acc.maxY) acc.maxY = hAnc.bbox[3]
          } else {
            const deep = cellNamePackStore.getDeepModuleCells(layer.path)
            if (deep && deep.count > 0) {
              acc.cellCount += deep.count
              const w = Math.max(1, deep.count)
              acc.sumWX += deep.anchorUm[0] * w
              acc.sumWY += deep.anchorUm[1] * w
              acc.sumW += w
              if (deep.bboxUm[0] < acc.minX) acc.minX = deep.bboxUm[0]
              if (deep.bboxUm[1] < acc.minY) acc.minY = deep.bboxUm[1]
              if (deep.bboxUm[2] > acc.maxX) acc.maxX = deep.bboxUm[2]
              if (deep.bboxUm[3] > acc.maxY) acc.maxY = deep.bboxUm[3]
            }
          }
        }
      } else {
        const mr = regionByPath.get(layer.path)
        if (mr) {
          const w = Math.max(1, mr.area_um2 || mr.cell_count || 1)
          acc.cellCount += mr.cell_count
          acc.areaUm2 += mr.area_um2
          acc.sumWX += mr.cx * w
          acc.sumWY += mr.cy * w
          acc.sumW += w
          if (mr.p10_x < acc.minX) acc.minX = mr.p10_x
          if (mr.p10_y < acc.minY) acc.minY = mr.p10_y
          if (mr.p90_x > acc.maxX) acc.maxX = mr.p90_x
          if (mr.p90_y > acc.maxY) acc.maxY = mr.p90_y
        }
      }
    }

    for (const layer of moduleLayers) {
      paintedPaths.add(layer.path)
      addLayerEntry(layer, false)
    }
    for (const path of selectedModules) {
      if (!path || paintedPaths.has(path) || byKey.has(path)) continue
      addLayerEntry({ path, color: selectionColor }, true)
    }

    return order.flatMap(key => {
      const acc = byKey.get(key)!
      const hasAnchor = acc.sumW > 0 && Number.isFinite(acc.minX)
      const anchor = hasAnchor
        ? {
            x: acc.sumWX / acc.sumW,
            y: acc.sumWY / acc.sumW,
            bbox: [acc.minX, acc.minY, acc.maxX, acc.maxY] as [number, number, number, number],
          }
        : null
      if (!anchor && acc.cellCount === 0 && acc.macroCount === 0 && acc.pinCount === 0) return []
      return [{
        key: acc.key,
        layer: acc.layer,
        groupName: acc.groupName,
        memberPaths: acc.memberPaths,
        cellCount: acc.cellCount,
        macroCount: acc.macroCount,
        ...(acc.pinCount > 0 ? { pinCount: acc.pinCount } : {}),
        areaUm2: acc.areaUm2,
        anchor,
        ...(anchor && acc.cellCount === 0 && acc.spots.length > 0 ? { mark: centralSpot(acc.spots, anchor) } : {}),
        ...(acc.isSelectionPreview ? { isSelectionPreview: true } : {}),
      }]
    })
}
