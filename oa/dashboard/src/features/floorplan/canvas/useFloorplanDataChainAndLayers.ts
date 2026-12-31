import { buildFlowOverview, flowAround } from '../flowOverview'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import { round2 } from '@/lib/math'
import type { CellHighlightLayer } from '../cellGl'
import type { CellNamePackStore } from '../cellNamePack'
import type { CellPackStore } from '../cellPack'
import type { CtsPackStore, CtsViewState } from '../ctsPack'
import { BIST_PALETTE, type BistGroupSummary, type ColorBy, type EffectiveMacroBox, type FloorplanScene } from '../floorplanApi'
import {
  analyzeDataFlowPlacement,
  buildDataFlowStepPlan,
  clampFlowStep,
  currentFlowView,
  parseMermaidDataPath,
  resolvePinPattern,
  worstDetourEdgeIds,
  type DataFlowEdge,
  type FlowStepMode,
  type FlowStepUnit,
  type FlowView,
} from '../mermaidDataPath'
import { moduleLayerFocusKey, prepareModuleRegion, type ModuleLayer, type ModuleLodTier, type PreparedModuleRegion } from '../moduleContours'
import { computeBistVisualGroups, computeCellLegendItems, groupAnchorsOf } from './bistAndLegendHelpers'
import { layoutFlowchart } from '../flowchartLayout'
import { computeCellLabelLayout, computeGroupFlowOverlay, linkedGroupKeys } from './flowLabelLayout'
import { BIST_PILL_PREFIX, type CanvasTool, type CanvasViewState, type CellLabelMode, type LayerKey } from './types'
import { useTranslation } from 'react-i18next'

export interface UseFloorplanDataChainAndLayersParams {
  scene: FloorplanScene
  liveBist: BistGroupSummary[]
  effectiveMacros: EffectiveMacroBox[]
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  cellPackRev: number
  ctsPackStore: CtsPackStore | null
  ctsView?: CtsViewState
  colorBy: ColorBy
  isDarkTheme: boolean
  lod: ModuleLodTier
  moduleLayers: ModuleLayer[]
  selectedModule: string
  selectedModules: string[]
  selectedBistGroup: string
  hoveredModule: string
  setHoveredModule: Dispatch<SetStateAction<string>>
  hoveredBistGroup: string
  setHoveredBistGroup: Dispatch<SetStateAction<string>>
  hoveredName: string
  setHoveredName: Dispatch<SetStateAction<string>>
  layers: Record<LayerKey, boolean>
  mermaidSource?: string
  flowEdges?: DataFlowEdge[]
  flowView: FlowView | null
  flowStepMode?: FlowStepMode
  flowStepUnit?: FlowStepUnit
  flowStep?: number
  cellLabelMode: CellLabelMode
  groupPillOffsets: Record<string, [number, number]>
  setGroupPillOffsets: Dispatch<SetStateAction<Record<string, [number, number]>>>
  groupFlowArcOffsets: Record<string, [number, number]>
  setGroupFlowArcOffsets: Dispatch<SetStateAction<Record<string, [number, number]>>>
  k: number
  vbX: number
  vbY: number
  stageSize: { w: number; h: number }
  tool: CanvasTool
  stageRef: RefObject<HTMLDivElement | null>
  currentViewStateRef: MutableRefObject<CanvasViewState>
  emitViewStateFnRef: MutableRefObject<(state: CanvasViewState) => void>
  clearHoveredCellFnRef: MutableRefObject<() => void>
}

export function useFloorplanDataChainAndLayers({
  scene,
  liveBist,
  effectiveMacros,
  cellPackStore,
  cellNamePackStore,
  cellPackRev,
  ctsPackStore,
  ctsView,
  colorBy,
  isDarkTheme,
  lod,
  moduleLayers,
  selectedModule,
  selectedModules,
  selectedBistGroup,
  hoveredModule,
  setHoveredModule,
  hoveredBistGroup,
  setHoveredBistGroup,
  hoveredName,
  setHoveredName,
  layers,
  mermaidSource = '',
  flowEdges,
  flowView,
  flowStepMode = 'step',
  flowStepUnit = 'stage',
  flowStep = 1,
  cellLabelMode,
  groupPillOffsets,
  setGroupPillOffsets,
  groupFlowArcOffsets,
  setGroupFlowArcOffsets,
  k,
  vbX,
  vbY,
  stageSize,
  tool,
  stageRef,
  currentViewStateRef,
  emitViewStateFnRef,
  clearHoveredCellFnRef,
}: UseFloorplanDataChainAndLayersParams) {
  const { t } = useTranslation()
  const [hoveredFlowSegId, setHoveredFlowSegId] = useState('')
  const [draggingFlowId, setDraggingFlowId] = useState('')
  const flowDragRef = useRef<{ kind: 'pill' | 'arc'; id: string } | null>(null)
  const flowDragCleanupRef = useRef<(() => void) | null>(null)
  const pendingFlowHoverSyncRef = useRef<{ x: number; y: number } | null>(null)
  const flowDragMovedRef = useRef(false)

  const isCtsEnabled = Boolean(ctsPackStore && ctsView?.enabled)
  const activeFocusBist = !isCtsEnabled && colorBy === 'bist' ? (hoveredBistGroup || selectedBistGroup) : ''

  useEffect(() => {
    if (colorBy !== 'bist' || isCtsEnabled) setHoveredBistGroup('')
  }, [colorBy, isCtsEnabled, setHoveredBistGroup])

  const bistColorMap = useMemo(() => {
    const m = new Map<string, string>()
    liveBist.forEach((b, idx) => m.set(b.bist_group, BIST_PALETTE[idx % BIST_PALETTE.length]))
    return m
  }, [liveBist])

  const regionByPath = useMemo(() => new Map(scene.module_regions.map(mr => [mr.hier_path, mr])), [scene.module_regions])
  const preparedCache = useMemo(() => new Map<string, PreparedModuleRegion>(), [scene.module_regions, scene.die_bbox])

  const { bistVisualGroups, bistControllerMacroMap } = useMemo(
    () => computeBistVisualGroups({
      isCtsEnabled,
      colorBy,
      liveBist,
      effectiveMacros,
      bistColorMap,
      cellPackStore,
      moduleRegions: scene.module_regions,
    }),
    [isCtsEnabled, colorBy, liveBist, effectiveMacros, bistColorMap, cellPackStore, scene.module_regions],
  )

  const selectedModuleSet = useMemo(() => new Set(selectedModules), [selectedModules])

  const activeFocusModule = hoveredModule || selectedModule

  const cellLegendItems = useMemo(
    () => computeCellLegendItems({
      cellPackStore,
      cellNamePackStore,
      moduleLayers,
      selectedModules,
      selectionColor: isDarkTheme ? '#38bdf8' : '#2563eb',
      effectiveMacros,
      pins: scene.pins,
      regionByPath,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cellPackRev triggers anchor re-evaluation as chunks decode
    [cellPackStore, cellNamePackStore, cellPackRev, moduleLayers, selectedModules, isDarkTheme, effectiveMacros, scene.pins, regionByPath, t],
  )

  const hasMermaidFlow = Boolean(layers.datapaths && !isCtsEnabled && flowEdges && flowEdges.length > 0)

  const dataFlowDetourEdgeIds = useMemo(() => {
    if (!flowEdges || flowEdges.length < 2) return undefined
    return worstDetourEdgeIds(analyzeDataFlowPlacement(flowEdges, groupAnchorsOf(cellLegendItems)).detours)
  }, [flowEdges, cellLegendItems])

  const dataFlowStepPlan = useMemo(() => {
    if (!flowEdges || flowEdges.length === 0) return null
    const viewEdges = currentFlowView(flowEdges, flowView)?.edges || []
    const allGroupIds: string[] = []
    const nameByGroupId = new Map<string, string>()
    for (const it of cellLegendItems) {
      const gid = it.layer.groupId
      if (!gid) continue
      if (!nameByGroupId.has(gid)) {
        allGroupIds.push(gid)
        nameByGroupId.set(gid, it.groupName || it.layer.groupName || it.layer.path)
      }
    }
    return buildDataFlowStepPlan(viewEdges, {
      unit: flowStepUnit,
      allEdges: flowEdges,
      allGroupIds,
      nameByGroupId,
      anchorByGroupId: groupAnchorsOf(cellLegendItems),
      detourEdgeIds: dataFlowDetourEdgeIds,
    })
  }, [flowEdges, flowView, flowStepUnit, cellLegendItems, dataFlowDetourEdgeIds, t])

  const diagram = useMemo(() => parseMermaidDataPath(mermaidSource), [mermaidSource, t])
  // Views saved without their diagram text still know which groups are joined.
  const joinedGroups = useMemo(() => {
    const names = new Map(moduleLayers.map(l => [l.groupId, l.groupName]))
    const ids = [...new Set((flowEdges || []).flatMap(e => [e.fromGroupId, e.toGroupId]))]
    return {
      nodes: ids.map(id => ({ id, groupId: id, label: names.get(id) || id.replace(/^mmd_/, ''), kind: 'module' as const, patterns: [], subgraph: null })),
      subgraphs: [],
    }
  }, [flowEdges, moduleLayers])
  const chartSource = diagram.nodes.length ? diagram : joinedGroups
  const flowLooks = useMemo(() => new Map(chartSource.nodes.map(n => [`grp:${n.groupId}`, n])), [chartSource])
  const flowchartLayout = useMemo(
    () => (hasMermaidFlow && flowEdges ? layoutFlowchart(chartSource, flowEdges) : null),
    [hasMermaidFlow, chartSource, flowEdges],
  )

  const activeFlowStepIndex = useMemo(
    () => (dataFlowStepPlan ? clampFlowStep(flowStep, dataFlowStepPlan.steps.length) : 0),
    [dataFlowStepPlan, flowStep],
  )

  const currentFlowStep = useMemo(
    () => (dataFlowStepPlan && activeFlowStepIndex > 0 ? dataFlowStepPlan.steps[activeFlowStepIndex - 1] : null),
    [dataFlowStepPlan, activeFlowStepIndex],
  )

  const isStepIsolated = Boolean(hasMermaidFlow && flowStepMode !== 'all' && currentFlowStep)

  const { stepActiveKeys, stepTrailKeys, stepFromKeys, stepToKeys } = useMemo(() => {
    const activeSet = new Set<string>()
    const trailSet = new Set<string>()
    const fromSet = new Set<string>()
    const toSet = new Set<string>()
    if (isStepIsolated && currentFlowStep && dataFlowStepPlan) {
      for (const gid of currentFlowStep.nodeGroupIds) activeSet.add(`grp:${gid}`)
      for (const gid of currentFlowStep.fromGroupIds) fromSet.add(`grp:${gid}`)
      for (const gid of currentFlowStep.toGroupIds) toSet.add(`grp:${gid}`)
      if (flowStepMode === 'trail') {
        for (let si = 0; si < activeFlowStepIndex - 1; si++) {
          for (const gid of dataFlowStepPlan.steps[si].nodeGroupIds) {
            const kKey = `grp:${gid}`
            if (!activeSet.has(kKey)) trailSet.add(kKey)
          }
        }
      }
    }
    return {
      stepActiveKeys: activeSet,
      stepTrailKeys: trailSet,
      stepFromKeys: fromSet,
      stepToKeys: toSet,
    }
  }, [isStepIsolated, currentFlowStep, dataFlowStepPlan, flowStepMode, activeFlowStepIndex])

  const flowOverview = useMemo(
    () => (hasMermaidFlow && flowEdges && !flowView && flowStepMode === 'all' ? buildFlowOverview(chartSource, flowEdges, cellLegendItems) : null),
    [hasMermaidFlow, chartSource, flowEdges, flowView, flowStepMode, cellLegendItems],
  )
  // The first click on a subgraph keeps it open; the next one, on a block inside it, narrows to that block.
  const [openUnitKey, setOpenUnitKey] = useState('')
  const flowAlone = activeFocusModule === selectedModule && openUnitKey !== selectedModule
  function openFlowUnit(key: string): boolean {
    const unit = flowOverview?.unitByKey.get(key)
    if (!unit || unit.keys.length === 1) return false
    if (key === openUnitKey && key === selectedModule) {
      setOpenUnitKey('')
      return true
    }
    if (unit.keys.includes(selectedModule)) {
      setOpenUnitKey('')
      return false
    }
    setOpenUnitKey(key)
    return false
  }
  const flowScope = useMemo(() => {
    if (!flowOverview || !flowEdges || !flowOverview.unitByKey.has(activeFocusModule)) return null
    return flowAround(flowOverview, flowEdges, activeFocusModule, flowAlone)
  }, [flowOverview, flowEdges, activeFocusModule, flowAlone])
  const linkedKeys = useMemo(() => {
    if (flowScope) {
      return new Set([
        ...(flowAlone ? [] : flowOverview?.unitByKey.get(activeFocusModule)?.keys || []),
        ...flowScope.flatMap(e => [`grp:${e.fromGroupId}`, `grp:${e.toGroupId}`]),
      ])
    }
    return linkedGroupKeys(hasMermaidFlow && flowEdges || [], activeFocusModule)
  }, [flowScope, flowOverview, hasMermaidFlow, flowEdges, activeFocusModule, flowAlone])

  const moduleShapes = useMemo(() => {
    if (cellPackStore) return []
    const painted = moduleLayers.flatMap(layer => {
      const fKey = moduleLayerFocusKey(layer)
      if (
        isStepIsolated &&
        layer.groupId &&
        !stepActiveKeys.has(fKey) &&
        !(flowStepMode === 'trail' && stepTrailKeys.has(fKey)) &&
        fKey !== activeFocusModule &&
        !linkedKeys.has(fKey)
      ) {
        return []
      }
      const mr = regionByPath.get(layer.path)
      if (!mr) return []
      let prepared = preparedCache.get(layer.path)
      if (!prepared) {
        prepared = prepareModuleRegion(mr, scene.die_bbox)
        preparedCache.set(layer.path, prepared)
      }
      const contour = lod === 'coarse' ? prepared.coarse : prepared.fine
      return [{ layer, mr, prepared, contour }]
    })
    if (!selectedModules.length) return painted
    const paintedPaths = new Set(moduleLayers.map(l => l.path))
    const selColor = isDarkTheme ? '#38bdf8' : '#2563eb'
    const extras = selectedModules.flatMap(path => {
      if (paintedPaths.has(path)) return []
      const mr = regionByPath.get(path)
      if (!mr) return []
      let prepared = preparedCache.get(path)
      if (!prepared) {
        prepared = prepareModuleRegion(mr, scene.die_bbox)
        preparedCache.set(path, prepared)
      }
      const contour = lod === 'coarse' ? prepared.coarse : prepared.fine
      return [{ layer: { path, color: selColor }, mr, prepared, contour }]
    })
    return extras.length ? [...painted, ...extras] : painted
  }, [cellPackStore, moduleLayers, selectedModules, isDarkTheme, regionByPath, preparedCache, scene.die_bbox, lod, isStepIsolated, stepActiveKeys, flowStepMode, stepTrailKeys, activeFocusModule, linkedKeys])

  const bistModuleShapes = useMemo(() => {
    if (cellPackStore || !bistVisualGroups.length) return []
    const usedPaths = new Set(moduleLayers.map(l => l.path))
    const out: Array<{ layer: ModuleLayer; mr: (typeof scene.module_regions)[number]; prepared: PreparedModuleRegion; contour: PreparedModuleRegion['coarse'] }> = []
    for (const bg of bistVisualGroups) {
      if (activeFocusBist && activeFocusBist !== bg.bist.bist_group) continue
      for (const mr of bg.ctrlRegions) {
        if (usedPaths.has(mr.hier_path)) continue
        usedPaths.add(mr.hier_path)
        let prepared = preparedCache.get(mr.hier_path)
        if (!prepared) {
          prepared = prepareModuleRegion(mr, scene.die_bbox)
          preparedCache.set(mr.hier_path, prepared)
        }
        const contour = lod === 'coarse' ? prepared.coarse : prepared.fine
        out.push({
          layer: { path: mr.hier_path, color: bg.color, groupId: bg.key, groupName: bg.bist.bist_group },
          mr,
          prepared,
          contour,
        })
      }
    }
    return out
  }, [cellPackStore, bistVisualGroups, moduleLayers, activeFocusBist, preparedCache, scene.die_bbox, lod])

  const allLegacyShapes = useMemo(
    () => (bistModuleShapes.length > 0 ? [...moduleShapes, ...bistModuleShapes] : moduleShapes),
    [moduleShapes, bistModuleShapes],
  )

  // Map each Hard Macro to its active highlight layer (exact Macro/Memory match beats parent hierarchy prefix)
  const macroModuleMap = useMemo(() => {
    const out = new Map<string, ModuleLayer>()
    if (!moduleLayers.length || !effectiveMacros.length) return out
    const sep = cellPackStore?.index.hier_separator || '/'
    const exactByInst = new Map<string, ModuleLayer>()
    const prefixLayers: ModuleLayer[] = []
    for (const painted of moduleLayers) {
      // Behind a data flow, tinted macros read as areas; heavy outlines would compete with the arrows.
      const layer = hasMermaidFlow && painted.groupId ? { ...painted, fillStyle: 'fill' as const } : painted
      if (layer.isPin || layer.path.toLowerCase().startsWith('pin:')) continue
      const fKey = moduleLayerFocusKey(layer)
      if (
        isStepIsolated &&
        layer.groupId &&
        !stepActiveKeys.has(fKey) &&
        !(flowStepMode === 'trail' && stepTrailKeys.has(fKey)) &&
        fKey !== activeFocusModule &&
        !linkedKeys.has(fKey)
      ) {
        continue
      }
      exactByInst.set(layer.path, layer)
      if (!layer.isMacro) prefixLayers.push(layer)
    }
    prefixLayers.sort((a, b) => b.path.length - a.path.length)
    for (const m of effectiveMacros) {
      const exact = exactByInst.get(m.inst_name)
      if (exact) {
        out.set(m.inst_name, exact)
        continue
      }
      for (const layer of prefixLayers) {
        if (m.inst_name.startsWith(layer.path + sep)) {
          out.set(m.inst_name, layer)
          break
        }
      }
    }
    return out
  }, [moduleLayers, hasMermaidFlow, effectiveMacros, cellPackStore, isStepIsolated, stepActiveKeys, flowStepMode, stepTrailKeys, activeFocusModule, linkedKeys])

  // Merge all grouped std-cell layers + active selected-module previews + BIST controller std-cells into ONE WebGL2 draw per group
  const cellHighlightLayers: CellHighlightLayer[] = useMemo(() => {
    if (!cellPackStore) return []
    const order: string[] = []
    const grouped = new Map<string, { path: string; color: string; focused: boolean; dimmed?: boolean; selected?: boolean; selectionPreview?: boolean; outlineOnly: boolean; nodeSet: Set<number>; deepPaths: Set<string> }>()
    const paintedModulePaths = new Set<string>()
    for (const layer of moduleLayers) {
      if (layer.isMacro || layer.isPin || layer.path.toLowerCase().startsWith('pin:')) continue
      paintedModulePaths.add(layer.path)
      const fKey = moduleLayerFocusKey(layer)
      const focused = fKey === activeFocusModule || layer.path === activeFocusModule
      const isSelectedMod = selectedModuleSet.has(layer.path)
      const isStepTrailLayer = Boolean(
        isStepIsolated &&
        layer.groupId &&
        !stepActiveKeys.has(fKey) &&
        flowStepMode === 'trail' &&
        stepTrailKeys.has(fKey) &&
        !focused &&
        !linkedKeys.has(fKey),
      )
      if (
        isStepIsolated &&
        layer.groupId &&
        !stepActiveKeys.has(fKey) &&
        !isStepTrailLayer &&
        !focused &&
        !isSelectedMod &&
        !linkedKeys.has(fKey)
      ) {
        continue
      }
      const nodeIds = cellPackStore.descendantIdsForPath(layer.path)
      const isDeep = !nodeIds.length && Boolean(cellNamePackStore)
      if (!nodeIds.length && !isDeep) continue
      const outlineOnly = layer.fillStyle === 'outline'
      let entry = grouped.get(fKey)
      if (!entry) {
        entry = {
          path: fKey,
          color: layer.color,
          focused,
          dimmed: Boolean(activeFocusBist) || isStepTrailLayer,
          selected: isSelectedMod,
          outlineOnly,
          nodeSet: new Set<number>(),
          deepPaths: new Set<string>(),
        }
        grouped.set(fKey, entry)
        order.push(fKey)
      } else {
        if (focused) entry.focused = true
        if (isSelectedMod) entry.selected = true
        if (!isStepTrailLayer && !activeFocusBist) entry.dimmed = false
        if (!outlineOnly) entry.outlineOnly = false
      }
      if (isDeep) {
        entry.deepPaths.add(layer.path)
      } else {
        for (let i = 0; i < nodeIds.length; i++) {
          entry.nodeSet.add(nodeIds[i])
        }
      }
    }
    if (selectedModules.length > 0) {
      const unpaintedSelected = selectedModules.filter(path => !paintedModulePaths.has(path))
      const selColor = isDarkTheme ? '#38bdf8' : '#2563eb'
      if (unpaintedSelected.length > 0 && unpaintedSelected.length <= 16) {
        const multiVisible = order.length + unpaintedSelected.length > 1
        for (const path of unpaintedSelected) {
          const nodeIds = cellPackStore.descendantIdsForPath(path)
          const isDeep = !nodeIds.length && Boolean(cellNamePackStore)
          if (!nodeIds.length && !isDeep) continue
          const focused = path === activeFocusModule
          const dimmed = Boolean(activeFocusBist) || Boolean(multiVisible && activeFocusModule && !focused)
          grouped.set(path, {
            path,
            color: selColor,
            focused,
            dimmed,
            selected: true,
            selectionPreview: true,
            outlineOnly: false,
            nodeSet: new Set<number>(nodeIds),
            deepPaths: new Set<string>(isDeep ? [path] : []),
          })
          order.push(path)
        }
      } else if (unpaintedSelected.length > 16) {
        const selNodeSet = new Set<number>()
        const selDeepSet = new Set<string>()
        for (const path of unpaintedSelected) {
          const nodeIds = cellPackStore.descendantIdsForPath(path)
          if (nodeIds.length > 0) {
            for (let i = 0; i < nodeIds.length; i++) selNodeSet.add(nodeIds[i])
          } else if (cellNamePackStore) {
            selDeepSet.add(path)
          }
        }
        if (selNodeSet.size > 0 || selDeepSet.size > 0) {
          const previewKey = `__sel_preview__:${unpaintedSelected.join('|')}`
          grouped.set(previewKey, {
            path: previewKey,
            color: selColor,
            focused: false,
            dimmed: Boolean(activeFocusBist),
            selected: true,
            selectionPreview: true,
            outlineOnly: false,
            nodeSet: selNodeSet,
            deepPaths: selDeepSet,
          })
          order.push(previewKey)
        }
      }
    }
    if (order.length > 1 && activeFocusModule && !activeFocusBist) {
      for (const key of order) {
        const entry = grouped.get(key)
        if (entry && !entry.focused && !linkedKeys.has(key)) entry.dimmed = true
      }
    }
    if (!isCtsEnabled && colorBy === 'bist' && bistVisualGroups.length > 0) {
      for (const bg of bistVisualGroups) {
        if (!bg.ctrlNodeIds.length) continue
        const focused = activeFocusBist === bg.bist.bist_group
        const dimmed = Boolean(activeFocusBist && !focused) || Boolean(activeFocusModule && moduleLayers.length > 0 && !activeFocusBist)
        grouped.set(bg.key, {
          path: bg.key,
          color: bg.color,
          focused,
          dimmed,
          outlineOnly: false,
          nodeSet: new Set(bg.ctrlNodeIds),
          deepPaths: new Set<string>(),
        })
        order.push(bg.key)
      }
    }
    return order.map(key => {
      const e = grouped.get(key)!
      const dp = e.deepPaths.size > 0 ? Array.from(e.deepPaths) : undefined
      return {
        path: e.path,
        color: e.color,
        focused: e.focused,
        dimmed: e.dimmed,
        ...(e.selected ? { selected: true } : {}),
        ...(e.selectionPreview ? { selectionPreview: true } : {}),
        ...(e.outlineOnly ? { outlineOnly: true } : {}),
        nodeIds: Array.from(e.nodeSet),
        ...(dp ? { deepPaths: dp } : {}),
      }
    })
  }, [cellPackStore, cellNamePackStore, moduleLayers, selectedModules, selectedModuleSet, isDarkTheme, activeFocusModule, isCtsEnabled, colorBy, bistVisualGroups, activeFocusBist, isStepIsolated, stepActiveKeys, flowStepMode, stepTrailKeys, linkedKeys])

  const pinHighlightMarkers = useMemo(() => {
    const pinLayers = moduleLayers.filter(l => l.isPin || l.path.toLowerCase().startsWith('pin:'))
    if (!pinLayers.length || !scene.pins.length) return [] as { x: number; y: number; color: string; dimmed: boolean }[]
    const out: { x: number; y: number; color: string; dimmed: boolean }[] = []
    const hasFocus = Boolean(activeFocusModule && cellLegendItems.some(it => it.key === activeFocusModule))
    for (const layer of pinLayers) {
      const fKey = moduleLayerFocusKey(layer)
      const isTrailPin = Boolean(
        isStepIsolated &&
        layer.groupId &&
        !stepActiveKeys.has(fKey) &&
        flowStepMode === 'trail' &&
        stepTrailKeys.has(fKey),
      )
      if (
        isStepIsolated &&
        layer.groupId &&
        !stepActiveKeys.has(fKey) &&
        !isTrailPin &&
        fKey !== activeFocusModule &&
        !linkedKeys.has(fKey)
      ) {
        continue
      }
      const dimmed = isTrailPin || (hasFocus && fKey !== activeFocusModule && !linkedKeys.has(fKey))
      const matched = resolvePinPattern(layer.path, scene.pins)
      const stride = matched.length > 64 ? Math.ceil(matched.length / 64) : 1
      for (let i = 0; i < matched.length; i += stride) {
        const p = matched[i]
        out.push({ x: p.x, y: p.y, color: layer.color, dimmed })
      }
    }
    return out
  }, [moduleLayers, scene.pins, activeFocusModule, cellLegendItems, isStepIsolated, stepActiveKeys, flowStepMode, stepTrailKeys, linkedKeys])

  const groupOrderByKey = useMemo(() => {
    const map = new Map<string, number>()
    if (dataFlowStepPlan && dataFlowStepPlan.nodeOrderByGroupId.size > 0) {
      for (const [gid, ord] of dataFlowStepPlan.nodeOrderByGroupId.entries()) {
        map.set(`grp:${gid}`, ord)
      }
      return map
    }
    let idx = 0
    for (const it of cellLegendItems) {
      if ((it.layer.groupId || it.groupName) && it.anchor) {
        idx += 1
        map.set(it.key, idx)
      }
    }
    return map
  }, [cellLegendItems, dataFlowStepPlan])

  const cellLabelLayout = useMemo(
    () => computeCellLabelLayout({
      cellLegendItems,
      bistVisualGroups,
      isCtsEnabled,
      colorBy,
      cellLabelMode,
      k,
      vbX,
      vbY,
      stageSize,
      cellPackStore,
      groupOrderByKey,
      groupPillOffsets,
      activeFocusModule,
      linkedKeys,
      hoveredModule,
      selectedModule,
      activeFocusBist,
      hoveredBistGroup,
      selectedBistGroup,
      hasMermaidFlow,
      flowOverview,
      flowLooks,
      flowStepMode,
      stepActiveKeys,
      stepTrailKeys,
      stepFromKeys,
      stepToKeys,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stageSize w/h tracked directly
    [
      cellLegendItems,
      bistVisualGroups,
      isCtsEnabled,
      colorBy,
      cellLabelMode,
      k,
      vbX,
      vbY,
      stageSize.w,
      stageSize.h,
      cellPackStore,
      groupOrderByKey,
      groupPillOffsets,
      activeFocusModule,
      linkedKeys,
      hoveredModule,
      selectedModule,
      activeFocusBist,
      hoveredBistGroup,
      selectedBistGroup,
      hasMermaidFlow,
      flowOverview,
      flowLooks,
      flowStepMode,
      stepActiveKeys,
      stepTrailKeys,
      stepFromKeys,
      stepToKeys,
    ],
  )

  const groupFlowOverlay = useMemo(
    () => computeGroupFlowOverlay({
      cellLegendItems,
      groupOrderByKey,
      ctsPackStore,
      ctsView,
      layersDatapaths: layers.datapaths,
      flowEdges,
      flowView,
      flowOverview,
      flowScope,
      flowStepMode,
      stepPlan: dataFlowStepPlan,
      activeStepIndex: activeFlowStepIndex,
      detourEdgeIds: dataFlowDetourEdgeIds,
      cellLabelLayout,
      groupPillOffsets,
      groupFlowArcOffsets,
      k,
      vbX,
      vbY,
      stageSize,
      activeFocusModule,
      linkedKeys,
      hoveredModule,
      hoveredFlowSegId,
      draggingFlowId,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ctsView.enabled & stageSize w/h tracked directly
    [
      cellLegendItems,
      groupOrderByKey,
      ctsPackStore,
      ctsView?.enabled,
      layers.datapaths,
      flowEdges,
      flowView,
      flowOverview,
      flowScope,
      flowStepMode,
      dataFlowStepPlan,
      activeFlowStepIndex,
      dataFlowDetourEdgeIds,
      cellLabelLayout,
      groupPillOffsets,
      groupFlowArcOffsets,
      k,
      vbX,
      vbY,
      stageSize.w,
      stageSize.h,
      activeFocusModule,
      linkedKeys,
      hoveredModule,
      hoveredFlowSegId,
      draggingFlowId,
    ],
  )

  const hasCustomFlowOffsets = useMemo(() => {
    const activePillKeys = new Set([
      ...cellLegendItems.map(it => it.key),
      ...bistVisualGroups.map(bg => bg.key),
    ])
    if (Object.keys(groupPillOffsets).some(key => activePillKeys.has(key))) return true
    const activeSegIds = new Set(groupFlowOverlay.segments.map(seg => seg.id))
    return Object.keys(groupFlowArcOffsets).some(id => activeSegIds.has(id))
  }, [cellLegendItems, bistVisualGroups, groupFlowOverlay.segments, groupPillOffsets, groupFlowArcOffsets])

  function resetAllFlowOffsets() {
    setGroupPillOffsets({})
    setGroupFlowArcOffsets({})
    const nextState: CanvasViewState = {
      ...currentViewStateRef.current,
      groupPillOffsets: {},
      groupFlowArcOffsets: {},
    }
    currentViewStateRef.current = nextState
    emitViewStateFnRef.current(nextState)
  }

  function syncFlowHoverAt(clientX: number, clientY: number) {
    if (flowDragRef.current) return
    const el = document.elementFromPoint(clientX, clientY)
    const pillKey = el?.closest<HTMLElement>('[data-pill-key]')?.dataset.pillKey || ''
    const segId = el?.closest<Element>('[data-flow-seg-id]')?.getAttribute('data-flow-seg-id') || ''
    if (pillKey.startsWith(BIST_PILL_PREFIX)) {
      setHoveredBistGroup(pillKey.slice(BIST_PILL_PREFIX.length))
      setHoveredModule('')
    } else {
      setHoveredBistGroup('')
      setHoveredModule(pillKey)
    }
    setHoveredFlowSegId(segId)
  }

  useLayoutEffect(() => {
    if (draggingFlowId) return
    const pending = pendingFlowHoverSyncRef.current
    if (!pending) return
    pendingFlowHoverSyncRef.current = null
    syncFlowHoverAt(pending.x, pending.y)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs right after draggingFlowId clears
  }, [draggingFlowId])

  useEffect(() => () => {
    flowDragCleanupRef.current?.()
  }, [])

  function startFlowOffsetDrag(
    e: ReactMouseEvent,
    opts: {
      kind: 'pill' | 'arc'
      id: string
      origDxUm: number
      origDyUm: number
      thresholdPx: number
      offsetKey: 'groupPillOffsets' | 'groupFlowArcOffsets'
      setOffsets: Dispatch<SetStateAction<Record<string, [number, number]>>>
      trackDragMoved: boolean
      prepareHover: () => void
    },
  ) {
    if (e.button !== 0 || tool !== 'inspect') return
    e.stopPropagation()
    e.preventDefault()
    flowDragCleanupRef.current?.()
    pendingFlowHoverSyncRef.current = null
    flowDragRef.current = { kind: opts.kind, id: opts.id }
    if (hoveredName) setHoveredName('')
    clearHoveredCellFnRef.current()
    opts.prepareHover()

    const startX = e.clientX
    const startY = e.clientY
    const kSnap = k
    let moved = false
    let finalOffset: [number, number] | null = null

    const onMove = (ev: globalThis.MouseEvent) => {
      const dxPx = ev.clientX - startX
      const dyPx = ev.clientY - startY
      if (!moved && Math.hypot(dxPx, dyPx) < opts.thresholdPx) return
      if (!moved) {
        moved = true
        if (opts.trackDragMoved) flowDragMovedRef.current = true
        setDraggingFlowId(opts.id)
      }
      const nextDx = round2(opts.origDxUm + dxPx * kSnap)
      const nextDy = round2(opts.origDyUm - dyPx * kSnap)
      if (!Number.isFinite(nextDx) || !Number.isFinite(nextDy)) return
      finalOffset = [nextDx, nextDy]
      const nextOffsets = { ...(currentViewStateRef.current[opts.offsetKey] || {}), [opts.id]: finalOffset }
      currentViewStateRef.current = { ...currentViewStateRef.current, [opts.offsetKey]: nextOffsets }
      opts.setOffsets(prev => ({
        ...prev,
        [opts.id]: finalOffset!,
      }))
    }
    const detach = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onBlur)
      if (flowDragCleanupRef.current === cleanup) flowDragCleanupRef.current = null
      flowDragRef.current = null
    }
    const cleanup = () => {
      detach()
      pendingFlowHoverSyncRef.current = null
      if (opts.trackDragMoved) flowDragMovedRef.current = false
    }
    const commitIfMoved = () => {
      if (moved && finalOffset) {
        const nextOffsets = { ...(currentViewStateRef.current[opts.offsetKey] || {}), [opts.id]: finalOffset }
        const nextState: CanvasViewState = { ...currentViewStateRef.current, [opts.offsetKey]: nextOffsets }
        currentViewStateRef.current = nextState
        emitViewStateFnRef.current(nextState)
        if (opts.trackDragMoved) {
          window.setTimeout(() => { flowDragMovedRef.current = false }, 0)
        }
      }
    }
    const onUp = (ev: globalThis.MouseEvent) => {
      detach()
      commitIfMoved()
      if (stageRef.current?.classList.contains('is-flow-dragging')) {
        pendingFlowHoverSyncRef.current = { x: ev.clientX, y: ev.clientY }
        setDraggingFlowId('')
      } else {
        setDraggingFlowId('')
        syncFlowHoverAt(ev.clientX, ev.clientY)
      }
    }
    const onBlur = () => {
      detach()
      pendingFlowHoverSyncRef.current = null
      commitIfMoved()
      if (opts.trackDragMoved) flowDragMovedRef.current = false
      setDraggingFlowId('')
      setHoveredModule('')
      setHoveredBistGroup('')
      setHoveredFlowSegId('')
      setHoveredName('')
    }
    flowDragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onBlur)
  }

  function startPillDrag(
    e: ReactMouseEvent,
    item: { key: string; rawAx: number; rawAy: number; px: number; py: number; pillW: number; pillH: number },
  ) {
    const placedCx = item.px + item.pillW * 0.5
    const placedCy = item.py + item.pillH * 0.5
    startFlowOffsetDrag(e, {
      kind: 'pill',
      id: item.key,
      origDxUm: (placedCx - item.rawAx) * k,
      origDyUm: -(placedCy - item.rawAy) * k,
      thresholdPx: 4,
      offsetKey: 'groupPillOffsets',
      setOffsets: setGroupPillOffsets,
      trackDragMoved: true,
      prepareHover: () => {
        if (hoveredFlowSegId) setHoveredFlowSegId('')
        if (item.key.startsWith(BIST_PILL_PREFIX)) {
          const bName = item.key.slice(BIST_PILL_PREFIX.length)
          if (hoveredModule) setHoveredModule('')
          if (hoveredBistGroup !== bName) setHoveredBistGroup(bName)
        } else {
          if (hoveredBistGroup) setHoveredBistGroup('')
          if (hoveredModule !== item.key) setHoveredModule(item.key)
        }
      },
    })
  }

  function startArcDrag(
    e: ReactMouseEvent,
    seg: { id: string; baseMx: number; baseMy: number; mx: number; my: number },
  ) {
    startFlowOffsetDrag(e, {
      kind: 'arc',
      id: seg.id,
      origDxUm: (seg.mx - seg.baseMx) * k,
      origDyUm: -(seg.my - seg.baseMy) * k,
      thresholdPx: 3,
      offsetKey: 'groupFlowArcOffsets',
      setOffsets: setGroupFlowArcOffsets,
      trackDragMoved: false,
      prepareHover: () => {
        if (hoveredModule) setHoveredModule('')
        if (hoveredFlowSegId !== seg.id) setHoveredFlowSegId(seg.id)
      },
    })
  }

  function resetFlowInteractionState() {
    flowDragCleanupRef.current?.()
    setHoveredFlowSegId('')
    setDraggingFlowId('')
  }

  return {
    isCtsEnabled,
    activeFocusBist,
    bistColorMap,
    regionByPath,
    bistVisualGroups,
    bistControllerMacroMap,
    moduleShapes,
    allLegacyShapes,
    activeFocusModule,
    linkedKeys,
    flowOverview,
    flowScope,
    openFlowUnit,
    macroModuleMap,
    cellHighlightLayers,
    cellLegendItems,
    pinHighlightMarkers,
    groupOrderByKey,
    dataFlowStepPlan,
    activeFlowStepIndex,
    flowchartLayout,
    currentFlowStep,
    cellLabelLayout,
    groupFlowOverlay,
    hasCustomFlowOffsets,
    draggingFlowId,
    hoveredFlowSegId,
    setHoveredFlowSegId,
    flowDragRef,
    flowDragMovedRef,
    resetAllFlowOffsets,
    resetFlowInteractionState,
    startPillDrag,
    startArcDrag,
  }
}
