import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react'
import type { CanvasHandle, CanvasTool } from '../FloorplanCanvas'
import type { InspectorTab } from '../FloorplanInspector'
import { MODULE_PALETTE, type ModuleLayer } from '../moduleContours'
import { DEFAULT_FLOW_STEP_MODE, type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from '../mermaidDataPath'
import type { CellPackStore } from '../cellPack'
import type { CellNamePackStore } from '../cellNamePack'
import type {
  ColorBy,
  EditableBlockage,
  EffectiveMacroBox,
  FloorplanVersionDetail,
} from '../floorplanApi'
import { allBoundPolygons, rectToPolygon, type UserFloorplanBound } from '../boundCommands'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'
import {
  DEFAULT_INSTANCE_UTIL_OPTIONS,
  buildStdUtilContext,
  computeInstanceStdUtilization,
  computeRegionStdUtilization,
  pickUtilProbeColor,
  type InstanceUtilCluster,
  type InstanceUtilOptions,
  type RegionStdUtilResult,
  type UtilProbeRegion,
} from '../stdUtilization'

export interface UseUtilAndMermaidControllerParams {
  detail: FloorplanVersionDetail | null
  activeIsTop: boolean
  tool: CanvasTool
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  boundEffectiveMacros: EffectiveMacroBox[]
  boundCovRev: number
  scheduleBoundCovRev: () => void
  userBounds: UserFloorplanBound[]
  userBlockages: EditableBlockage[]
  selectedModule: string
  setSelectedModule: Dispatch<SetStateAction<string>>
  selectedModules: string[]
  setSelectedModules: Dispatch<SetStateAction<string[]>>
  moduleLayers: ModuleLayer[]
  setModuleLayers: Dispatch<SetStateAction<ModuleLayer[]>>
  setSelectedBistGroup: Dispatch<SetStateAction<string>>
  setColorBy: Dispatch<SetStateAction<ColorBy>>
  setInspectorTab: Dispatch<SetStateAction<InspectorTab>>
  canvasHandleRef: RefObject<CanvasHandle | null>
  pendingCellPackDefaultRef: MutableRefObject<{ itemId: string; viewId: string; itemTitle: string } | null>
}

export function useUtilAndMermaidController({
  detail,
  activeIsTop,
  tool,
  cellPackStore,
  cellNamePackStore,
  boundEffectiveMacros,
  boundCovRev,
  scheduleBoundCovRev,
  userBounds,
  userBlockages,
  selectedModule,
  setSelectedModule,
  selectedModules,
  setSelectedModules,
  moduleLayers,
  setModuleLayers,
  setSelectedBistGroup,
  setColorBy,
  setInspectorTab,
  canvasHandleRef,
  pendingCellPackDefaultRef,
}: UseUtilAndMermaidControllerParams) {
  const [mermaidSource, setMermaidSource] = useState('')
  const [flowEdges, setFlowEdges] = useState<DataFlowEdge[]>([])
  const [flowView, setFlowView] = useState<FlowView | null>(null)
  const [flowStepMode, setFlowStepMode] = useState<FlowStepMode>(DEFAULT_FLOW_STEP_MODE)
  const [flowStepUnit, setFlowStepUnit] = useState<FlowStepUnit>('stage')
  const [flowStep, setFlowStep] = useState<number>(1)

  const selectedModulesRef = useRef<string[]>(selectedModules)
  selectedModulesRef.current = selectedModules
  const moduleLayersRef = useRef<ModuleLayer[]>(moduleLayers)
  moduleLayersRef.current = moduleLayers
  const mermaidSourceRef = useRef<string>(mermaidSource)
  mermaidSourceRef.current = mermaidSource
  const flowEdgesRef = useRef<DataFlowEdge[]>(flowEdges)
  flowEdgesRef.current = flowEdges
  const flowViewRef = useRef<FlowView | null>(flowView)
  flowViewRef.current = flowView
  const flowStepModeRef = useRef<FlowStepMode>(flowStepMode)
  flowStepModeRef.current = flowStepMode
  const flowStepUnitRef = useRef<FlowStepUnit>(flowStepUnit)
  flowStepUnitRef.current = flowStepUnit
  const flowStepRef = useRef<number>(flowStep)
  flowStepRef.current = flowStep

  const [utilProbes, setUtilProbes] = useState<UtilProbeRegion[]>([])
  const [selectedUtilProbeId, setSelectedUtilProbeId] = useState<string | null>(null)
  const [instanceUtilPath, setInstanceUtilPath] = useState<string | null>(null)
  const [instanceUtilOptions, setInstanceUtilOptions] = useState<InstanceUtilOptions>(DEFAULT_INSTANCE_UTIL_OPTIONS)
  const [selectedInstanceClusterId, setSelectedInstanceClusterId] = useState<number | null>(null)
  const [showInstanceTerritory, setShowInstanceTerritory] = useState(false)
  const [showInstanceOutliers, setShowInstanceOutliers] = useState(false)

  const resetUtilAndMermaidForVersion = useCallback(() => {
    setMermaidSource('')
    setFlowEdges([])
    setFlowView(null)
    setFlowStepMode(DEFAULT_FLOW_STEP_MODE)
    setFlowStepUnit('stage')
    setFlowStep(1)
    setUtilProbes([])
    setSelectedUtilProbeId(null)
    setInstanceUtilPath(null)
    setSelectedInstanceClusterId(null)
  }, [])

  const effectiveBlockagesForUtil = useMemo(
    () => (detail?.scene ? resolveEffectiveBlockages(detail.scene.regions, userBlockages).active : []),
    [detail?.scene, userBlockages],
  )

  const needStdUtilSat = Boolean(
    tool === 'util'
    || utilProbes.length > 0
    || userBounds.length > 0,
  )

  const needStdUtilContext = Boolean(
    detail?.scene && (
      needStdUtilSat
      || Boolean(instanceUtilPath)
    ),
  )

  const stdUtilContext = useMemo(() => {
    if (!detail?.scene || !needStdUtilContext) return null
    void boundCovRev
    return buildStdUtilContext({
      scene: detail.scene,
      cellPackStore,
      effectiveMacros: boundEffectiveMacros,
      effectiveBlockages: effectiveBlockagesForUtil,
      includeSat: needStdUtilSat,
    })
  }, [detail?.scene, needStdUtilContext, needStdUtilSat, cellPackStore, boundEffectiveMacros, effectiveBlockagesForUtil, boundCovRev])

  useEffect(() => {
    if (!cellPackStore || !stdUtilContext) return
    if (stdUtilContext.missingCoverageNodeIds.length) {
      cellPackStore.ensureCoverage(stdUtilContext.missingCoverageNodeIds, scheduleBoundCovRev)
    }
    if (cellPackStore.hasKindRaster && !cellPackStore.isKindRasterReady) {
      cellPackStore.ensureKindRaster(scheduleBoundCovRev)
    }
  }, [cellPackStore, stdUtilContext, scheduleBoundCovRev])

  const boundStdUtils = useMemo(() => {
    const map = new Map<string, RegionStdUtilResult>()
    if (!stdUtilContext || !userBounds.length) return map
    for (const ub of userBounds) {
      map.set(
        ub.id,
        computeRegionStdUtilization(stdUtilContext, allBoundPolygons(ub), {
          cellPackStore,
          topN: 0,
          computePeak: false,
        }),
      )
    }
    return map
  }, [stdUtilContext, userBounds, cellPackStore])

  const utilProbeResults = useMemo(() => {
    const map = new Map<string, RegionStdUtilResult>()
    if (!stdUtilContext || !utilProbes.length) return map
    for (const p of utilProbes) {
      map.set(
        p.id,
        computeRegionStdUtilization(stdUtilContext, [p.points], {
          cellPackStore,
          topN: 5,
          computePeak: true,
        }),
      )
    }
    return map
  }, [stdUtilContext, utilProbes, cellPackStore])

  const instanceUtilResult = useMemo(() => {
    if (!detail?.scene || !stdUtilContext || !instanceUtilPath) return null
    void boundCovRev
    return computeInstanceStdUtilization({
      ctx: stdUtilContext,
      scene: detail.scene,
      path: instanceUtilPath,
      cellPackStore,
      options: instanceUtilOptions,
    })
  }, [detail?.scene, stdUtilContext, instanceUtilPath, cellPackStore, instanceUtilOptions, boundCovRev])

  useEffect(() => {
    if (!cellPackStore || !instanceUtilResult?.missingCoverageNodeIds.length) return
    cellPackStore.ensureCoverage(instanceUtilResult.missingCoverageNodeIds, scheduleBoundCovRev)
  }, [cellPackStore, instanceUtilResult, scheduleBoundCovRev])

  const instanceUtilColor = useMemo(() => {
    if (!instanceUtilPath) return undefined
    const matchedLayer = moduleLayers.find(l => l.path === instanceUtilPath)
    return matchedLayer?.color || '#0284c7'
  }, [instanceUtilPath, moduleLayers])

  const addModuleLayer = useCallback((path: string) => {
    pendingCellPackDefaultRef.current = null
    setModuleLayers(prev => {
      if (prev.some(l => l.path === path)) return prev
      const used = new Set(prev.map(l => l.color))
      const color = MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[prev.length % MODULE_PALETTE.length]
      return [...prev, { path, color }]
    })
  }, [pendingCellPackDefaultRef, setModuleLayers])

  const toggleModuleLayer = useCallback((path: string) => {
    pendingCellPackDefaultRef.current = null
    if (path.startsWith('grp:')) {
      const gid = path.slice(4)
      setModuleLayers(prev => prev.filter(l => l.groupId !== gid))
      if (selectedModule === path) setSelectedModule('')
      return
    }
    if (moduleLayersRef.current.some(l => l.path === path)) {
      const rest = moduleLayersRef.current.filter(l => l.path !== path)
      moduleLayersRef.current = rest
      setModuleLayers(rest)
      if (selectedModulesRef.current.includes(path)) {
        const nextSel = selectedModulesRef.current.filter(p => p !== path)
        selectedModulesRef.current = nextSel
        setSelectedModules(nextSel)
      }
      if (selectedModule === path) setSelectedModule('')
      if (instanceUtilPath === path) {
        setInstanceUtilPath(null)
        setSelectedInstanceClusterId(null)
      }
    } else {
      addModuleLayer(path)
      setSelectedModule('')
    }
  }, [addModuleLayer, instanceUtilPath, pendingCellPackDefaultRef, selectedModule, setModuleLayers, setSelectedModule, setSelectedModules])

  const handleSelectModule = useCallback((path: string) => {
    setSelectedModule(path)
    if (cellPackStore) {
      const hit = cellPackStore.treeByPath.get(path)
      if (hit) {
        addModuleLayer(hit.node.path)
        return
      }
    }
    const ht = cellNamePackStore?.hierTree
    if (ht) {
      const hid = ht.findIdByPath(path)
      if (hid >= 0) {
        addModuleLayer(ht.getPath(hid))
        return
      }
    }
    const region = detail?.scene?.module_regions.find(mr => mr.hier_path === path || path.startsWith(mr.hier_path + '/'))
    if (region) addModuleLayer(region.hier_path)
  }, [addModuleLayer, cellNamePackStore?.hierTree, cellPackStore, detail?.scene?.module_regions, setSelectedModule])

  const handleToggleAllInstances = useCallback(() => {
    if (!cellPackStore) return
    pendingCellPackDefaultRef.current = null
    const depth1 = cellPackStore.treeRoots.filter(r => r.node.depth === 1)
    const targets = depth1.length ? depth1 : cellPackStore.treeRoots
    if (!targets.length) return
    const activeSet = new Set(moduleLayersRef.current.map(l => l.path))
    const allActive = targets.every(t => activeSet.has(t.node.path))
    if (allActive) {
      setModuleLayers([])
      setSelectedModule('')
    } else {
      setModuleLayers(targets.map((t, idx) => ({ path: t.node.path, color: MODULE_PALETTE[idx % MODULE_PALETTE.length] })))
      setSelectedModule('')
    }
  }, [cellPackStore, pendingCellPackDefaultRef, setModuleLayers, setSelectedModule])

  const handleSelectBistGroup = useCallback((group: string) => {
    setSelectedBistGroup(group)
    if (group) setColorBy('bist')
  }, [setColorBy, setSelectedBistGroup])

  const handleInspectInstanceUtil = useCallback((path: string | null) => {
    setInstanceUtilPath(path)
    setSelectedInstanceClusterId(null)
    if (path) {
      setInspectorTab('layout')
    }
  }, [setInspectorTab])

  const handleSelectedModulesChange = useCallback((action: string[] | ((prev: string[]) => string[])) => {
    const prev = selectedModulesRef.current
    const next = typeof action === 'function' ? action(prev) : action
    selectedModulesRef.current = next
    setSelectedModules(next)
    if (activeIsTop) return
    const prevSet = new Set(prev)
    const added = next.filter(p => !prevSet.has(p))
    if (added.length > 0) {
      setInstanceUtilPath(added[added.length - 1])
      setSelectedInstanceClusterId(null)
    } else if (next.length === 1 && prev.length !== 1) {
      setInstanceUtilPath(next[0])
      setSelectedInstanceClusterId(null)
    } else if (next.length === 0) {
      setInstanceUtilPath(cur => {
        if (!cur) return null
        return moduleLayersRef.current.some(l => l.path === cur) ? cur : null
      })
    } else {
      setInstanceUtilPath(cur => {
        if (!cur) return next[next.length - 1] ?? null
        if (next.includes(cur) || moduleLayersRef.current.some(l => l.path === cur)) return cur
        return next[next.length - 1] ?? null
      })
    }
  }, [activeIsTop, setSelectedModules])

  const handleModuleLayersStateChange = useCallback((action: ModuleLayer[] | ((prev: ModuleLayer[]) => ModuleLayer[])) => {
    const prev = moduleLayersRef.current
    const next = typeof action === 'function' ? action(prev) : action
    moduleLayersRef.current = next
    setModuleLayers(next)
    if (prev.length > 0 && next.length === 0 && selectedModulesRef.current.length === 0) {
      setInstanceUtilPath(null)
      setSelectedInstanceClusterId(null)
    }
  }, [setModuleLayers])

  const handleApplyMermaidDataPath = useCallback((payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowView?: FlowView | null
    flowStepMode?: FlowStepMode
    flowStepUnit?: FlowStepUnit
    flowStep?: number
    enableDatapathsLayer?: boolean
  }) => {
    pendingCellPackDefaultRef.current = null
    mermaidSourceRef.current = payload.mermaidSource
    flowEdgesRef.current = payload.flowEdges
    setMermaidSource(payload.mermaidSource)
    setFlowEdges(payload.flowEdges)
    if (payload.flowView !== undefined) {
      flowViewRef.current = payload.flowView
      setFlowView(payload.flowView)
    }
    if (payload.flowStepMode !== undefined) {
      flowStepModeRef.current = payload.flowStepMode
      setFlowStepMode(payload.flowStepMode)
    }
    if (payload.flowStepUnit !== undefined) {
      flowStepUnitRef.current = payload.flowStepUnit
      setFlowStepUnit(payload.flowStepUnit)
    }
    if (payload.flowStep !== undefined) {
      flowStepRef.current = payload.flowStep
      setFlowStep(payload.flowStep)
    }
    handleModuleLayersStateChange(payload.moduleLayers)
    if (payload.enableDatapathsLayer !== false && canvasHandleRef.current) {
      const cur = canvasHandleRef.current.getViewState()
      if (!cur.layers.datapaths) {
        canvasHandleRef.current.applyViewState({ layers: { ...cur.layers, datapaths: true } })
      }
    }
  }, [canvasHandleRef, handleModuleLayersStateChange, pendingCellPackDefaultRef])

  const handleClearMermaidDataPath = useCallback((opts?: { clearLayers?: boolean }) => {
    mermaidSourceRef.current = ''
    flowEdgesRef.current = []
    flowViewRef.current = null
    flowStepModeRef.current = DEFAULT_FLOW_STEP_MODE
    flowStepUnitRef.current = 'stage'
    flowStepRef.current = 1
    setMermaidSource('')
    setFlowEdges([])
    setFlowView(null)
    setFlowStepMode(DEFAULT_FLOW_STEP_MODE)
    setFlowStepUnit('stage')
    setFlowStep(1)
    if (opts?.clearLayers) {
      handleModuleLayersStateChange([])
    }
  }, [handleModuleLayersStateChange])

  const handleInstanceUtilOptionsChange = useCallback((patch: Partial<InstanceUtilOptions>) => {
    setInstanceUtilOptions(prev => ({ ...prev, ...patch }))
    setSelectedInstanceClusterId(null)
  }, [])

  const handleFocusUtilBbox = useCallback((bbox: [number, number, number, number]) => {
    canvasHandleRef.current?.focusBbox(bbox, 0.16)
  }, [canvasHandleRef])

  const handleFocusUtilPoint = useCallback((x: number, y: number) => {
    canvasHandleRef.current?.focusPoint(x, y, 8)
  }, [canvasHandleRef])

  const handlePinClusterAsUtilProbe = useCallback((cl: InstanceUtilCluster, instName: string) => {
    const poly = cl.outlinePolygons[0]?.length >= 3
      ? cl.outlinePolygons[0]
      : rectToPolygon(cl.bbox[0], cl.bbox[1], cl.bbox[2], cl.bbox[3])
    const isRect = cl.outlinePolygons.length === 1 && poly.length === 4 && instanceUtilOptions.territoryMode === 'bbox'
    const id = `uprobe-cl-${Date.now()}-${cl.clusterId}`
    setUtilProbes(prev => [
      ...prev,
      {
        id,
        label: `${instName} #${cl.rank}`,
        shape: isRect ? 'rect' : 'polygon',
        points: poly,
        color: pickUtilProbeColor(prev),
        visible: true,
        source: 'instance_cluster',
      },
    ])
    setSelectedUtilProbeId(id)
  }, [instanceUtilOptions.territoryMode])

  return {
    mermaidSource,
    setMermaidSource,
    flowEdges,
    setFlowEdges,
    flowView,
    setFlowView,
    flowStepMode,
    setFlowStepMode,
    flowStepUnit,
    setFlowStepUnit,
    flowStep,
    setFlowStep,
    utilProbes,
    setUtilProbes,
    selectedUtilProbeId,
    setSelectedUtilProbeId,
    instanceUtilPath,
    instanceUtilOptions,
    selectedInstanceClusterId,
    setSelectedInstanceClusterId,
    showInstanceTerritory,
    setShowInstanceTerritory,
    showInstanceOutliers,
    setShowInstanceOutliers,
    stdUtilContext,
    boundStdUtils,
    utilProbeResults,
    instanceUtilResult,
    instanceUtilColor,
    toggleModuleLayer,
    handleSelectModule,
    handleToggleAllInstances,
    handleSelectBistGroup,
    handleInspectInstanceUtil,
    handleSelectedModulesChange,
    handleModuleLayersStateChange,
    handleApplyMermaidDataPath,
    handleClearMermaidDataPath,
    handleInstanceUtilOptionsChange,
    handleFocusUtilBbox,
    handleFocusUtilPoint,
    handlePinClusterAsUtilProbe,
    resetUtilAndMermaidForVersion,
  }
}
