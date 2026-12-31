import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  CircuitBoard,
  Crosshair,
  EyeOff,
  Layers,
  Link2,
  LoaderCircle,
  Lock,
  MapPin,
  Plus,
  RotateCcw,
  Route,
  Search,
  Unlock,
  X,
} from 'lucide-react'
import { extractErrorMessage } from '@/lib/apiErrors'
import { SchematicCanvas } from '@/features/workspace/schematic/SchematicCanvas'
import { shortLabel } from '@/features/workspace/schematic/schematicLayout'
import type {
  SchematicCone,
  SchematicEdge,
  SchematicNode,
  SchematicPin,
} from '@/features/workspace/schematic/schematicTypes'
import {
  expandExistingConeNodeIds,
  useSchematicConeControls,
} from '@/features/workspace/schematic/useSchematicConeControls'
import '@/features/workspace/schematic/schematic.css'
import {
  fetchFloorplanInstPins,
  fetchFloorplanNetEndpoints,
  fetchFloorplanSchematicCone,
  searchFloorplanConnectivity,
  type FloorplanAuthRequest,
  type InstPinItem,
  type InstPinsResponse,
  type NetEndpointsResponse,
  type PrimarySchematicLink,
  type SchematicTraceCommandPatch,
  type SchematicTraceHandle,
  type SchematicTraceStateSummary,
} from './schematicTraceApi'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

export interface FloorplanSchematicPaneViewProps {
  fpVersionId: string
  authRequest: FloorplanAuthRequest
  hasConnectivityPack: boolean
  hasNetRoutePack: boolean
  initialTarget?: string
  initialDirection?: 'fanin' | 'fanout' | 'both'
  initialDepth?: number
  linkedFloorplan?: PrimarySchematicLink | null
  linkedLayoutLabel?: string
  onSwitchToLayout?: () => void
  onContextMenu?: (pos: { clientX: number; clientY: number }) => void
}

interface TraceHistorySnapshot {
  target: string
  cone: SchematicCone
  selectedNodeId: string | null
  selectedNetName: string | null
}

const EMPTY_STRING_SET = new Set<string>()
const MAX_HISTORY = 24

export const FloorplanSchematicPaneView = forwardRef<SchematicTraceHandle, FloorplanSchematicPaneViewProps>(
  function FloorplanSchematicPaneView(
    {
      fpVersionId,
      authRequest,
      hasConnectivityPack,
      hasNetRoutePack,
      initialTarget = '',
      initialDirection = 'both',
      initialDepth = 0,
      linkedFloorplan = null,
      linkedLayoutLabel,
      onSwitchToLayout,
      onContextMenu,
    },
    ref,
  ) {
    const { t } = useTranslation()
    const searchConnectivity = useCallback(
      async (q: string, signal: AbortSignal) => {
        const res = await searchFloorplanConnectivity(authRequest, fpVersionId, q, 'all', 14, signal)
        return res.items || []
      },
      [authRequest, fpVersionId],
    )

    const {
      targetInput,
      setTargetInput,
      direction,
      setDirection,
      collapseBuffers,
      setCollapseBuffers,
      foldModules,
      setFoldModules,
      cone,
      setCone,
      loading,
      setLoading,
      error,
      setError,
      selectedNodeId,
      setSelectedNodeId,
      selectedNode,
      focusRequest,
      requestFocusNode,
      searchHits,
      showSearchHits,
      setShowSearchHits,
      openSearchHits,
      closeSearchHitsSoon,
    } = useSchematicConeControls<'fanin' | 'fanout' | 'both'>({
      initialTarget,
      initialDirection,
      searchEnabled: Boolean(fpVersionId && hasConnectivityPack),
      debounceMs: 170,
      searchFn: searchConnectivity,
    })

    const [depth, setDepth] = useState<number>(initialDepth)
    const [stopAtSeq, setStopAtSeq] = useState(true)
    const [pullControlPins, setPullControlPins] = useState(false)
    const [followSelection, setFollowSelection] = useState(true)
    const [autoZoom, setAutoZoom] = useState(true)
    const [autoLoadRoutes, setAutoLoadRoutes] = useState(true)
    const [showPhysicalOverlay, setShowPhysicalOverlay] = useState(true)

    const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
    const [selectedNetName, setSelectedNetName] = useState<string | null>(null)
    const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
    const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null)

    // High-fanout selective load picker state
    const [netPickerNet, setNetPickerNet] = useState<string | null>(null)
    const [netPickerQuery, setNetPickerQuery] = useState('')
    const [netPickerSort, setNetPickerSort] = useState<'distance' | 'name'>('distance')
    const [netPickerData, setNetPickerData] = useState<NetEndpointsResponse | null>(null)
    const [netPickerLoading, setNetPickerLoading] = useState(false)

    // On-demand searchable pin explorer for high-pin Macros / SRAMs
    const [pinExplorerForced, setPinExplorerForced] = useState(false)
    const [pinSearchQuery, setPinSearchQuery] = useState('')
    const [pinSearchDir, setPinSearchDir] = useState<'all' | 'INPUT' | 'OUTPUT' | 'INOUT'>('all')
    const [pinSearchOffset, setPinSearchOffset] = useState(0)
    const [pinSearchData, setPinSearchData] = useState<InstPinsResponse | null>(null)
    const [pinSearchItems, setPinSearchItems] = useState<InstPinItem[]>([])
    const [pinSearchLoading, setPinSearchLoading] = useState(false)
    const [pinSearchError, setPinSearchError] = useState('')

    // Trace history (Back / Forward)
    const [history, setHistory] = useState<TraceHistorySnapshot[]>([])
    const [historyIdx, setHistoryIdx] = useState(-1)

    const coneAbortRef = useRef<AbortController | null>(null)
    const coneReqSeqRef = useRef<number>(0)
    const netPickerReqSeqRef = useRef<number>(0)
    const instPinReqSeqRef = useRef<number>(0)
    const lastExternalNonceRef = useRef<number>(0)
    const lastInitialTargetRef = useRef<string>('')
    const stateRef = useRef({
      targetInput,
      direction,
      depth,
      collapseBuffers,
      foldModules,
      stopAtSeq,
      pullControlPins,
      followSelection,
      autoZoom,
      autoLoadRoutes,
      showPhysicalOverlay,
      cone,
      selectedNodeId,
      selectedNetName,
    })
    stateRef.current = {
      targetInput,
      direction,
      depth,
      collapseBuffers,
      foldModules,
      stopAtSeq,
      pullControlPins,
      followSelection,
      autoZoom,
      autoLoadRoutes,
      showPhysicalOverlay,
      cone,
      selectedNodeId,
      selectedNetName,
    }

    const cancelConeQuery = useCallback(() => {
      coneReqSeqRef.current += 1
      coneAbortRef.current?.abort()
      coneAbortRef.current = null
      setLoading(false)
    }, [setLoading])

    const pushHistory = useCallback((snap: TraceHistorySnapshot) => {
      setHistory(prev => {
        const sliced = historyIdx >= 0 ? prev.slice(0, historyIdx + 1) : []
        const next = [...sliced, snap].slice(-MAX_HISTORY)
        setHistoryIdx(next.length - 1)
        return next
      })
    }, [historyIdx])

    const runConeQuery = useCallback(
      async (opts: {
        target?: string | null
        dir?: 'fanin' | 'fanout' | 'both'
        depth?: number
        collapse?: boolean
        stopSeq?: boolean
        pullCtrl?: boolean
        expandNodeId?: string | null
        expandDirection?: 'fanin' | 'fanout' | 'both'
        expandDepth?: number
        pinFilter?: string | null
        keepExisting?: boolean
        addNodeIds?: string[]
        excludeNodeIds?: string[]
        recordHistory?: boolean
      }): Promise<SchematicCone | null> => {
        if (!fpVersionId || !hasConnectivityPack) {
          cancelConeQuery()
          return null
        }

        const st = stateRef.current
        const effDir = opts.dir ?? st.direction
        const effDepth = opts.depth ?? st.depth
        const effCollapse = opts.collapse ?? st.collapseBuffers
        const effStopSeq = opts.stopSeq ?? st.stopAtSeq
        const effPullCtrl = opts.pullCtrl ?? st.pullControlPins
        const keepExisting = Boolean(opts.keepExisting)
        const existingIds = keepExisting ? expandExistingConeNodeIds(st.cone, true) : []
        const effTarget = opts.target !== undefined ? (opts.target || '').trim() : (keepExisting ? '' : st.targetInput.trim())

        if (!effTarget && !opts.expandNodeId && existingIds.length === 0 && !opts.addNodeIds?.length) {
          cancelConeQuery()
          return null
        }

        coneAbortRef.current?.abort()
        const ctrl = new AbortController()
        coneAbortRef.current = ctrl
        const reqSeq = ++coneReqSeqRef.current

        setLoading(true)
        setError('')
        try {
          const res = await fetchFloorplanSchematicCone(
            authRequest,
            fpVersionId,
            {
              target: effTarget || undefined,
              direction: effDir,
              fanin_depth: effDir === 'fanout' ? 0 : effDepth,
              fanout_depth: effDir === 'fanin' ? 0 : effDepth,
              max_nodes: 140,
              max_pins_per_node: 24,
              collapse_buffers: effCollapse,
              stop_at_seq: effStopSeq,
              pull_control_hops: effPullCtrl ? 2 : 0,
              expand_node_id: opts.expandNodeId || undefined,
              expand_direction: opts.expandDirection || 'fanin',
              expand_depth: opts.expandDepth ?? 1,
              max_branch: 14,
              existing_node_ids: existingIds,
              add_node_ids: opts.addNodeIds,
              exclude_node_ids: opts.excludeNodeIds,
              pin_filter: opts.pinFilter || undefined,
            },
            ctrl.signal,
          )
          if (ctrl.signal.aborted || coneReqSeqRef.current !== reqSeq) return null
          setCone(res)
          const nextSelNode =
            (opts.addNodeIds?.length ? opts.addNodeIds[0] : null) ||
            opts.expandNodeId ||
            res.nodes.find(n => n.is_focus)?.id ||
            (keepExisting && st.selectedNodeId && res.nodes.some(n => n.id === st.selectedNodeId) ? st.selectedNodeId : null) ||
            res.nodes[0]?.id ||
            null
          const nextSelNet =
            res.resolved_target?.kind === 'net'
              ? res.resolved_target.name
              : (keepExisting ? st.selectedNetName : null)
          setSelectedNodeId(nextSelNode)
          setSelectedNetName(nextSelNet)
          setSelectedEdgeId(null)
          if (nextSelNode) requestFocusNode(nextSelNode)
          if (res.found && opts.recordHistory !== false) {
            pushHistory({
              target: effTarget || res.query || st.targetInput,
              cone: res,
              selectedNodeId: nextSelNode,
              selectedNetName: nextSelNet,
            })
          }
          return res
        } catch (err) {
          if (ctrl.signal.aborted || coneReqSeqRef.current !== reqSeq) return null
          setError(extractErrorMessage(err, i18n.t('회로도 트레이스를 불러오지 못했습니다.')))
          return null
        } finally {
          if (coneReqSeqRef.current === reqSeq) {
            setLoading(false)
            if (coneAbortRef.current === ctrl) coneAbortRef.current = null
          }
        }
      },
      [authRequest, cancelConeQuery, fpVersionId, hasConnectivityPack, pushHistory, requestFocusNode],
    )

    // Clear on version switch
    useEffect(() => {
      cancelConeQuery()
      netPickerReqSeqRef.current += 1
      instPinReqSeqRef.current += 1
      setCone(null)
      setError('')
      setSelectedNodeId(null)
      setSelectedEdgeId(null)
      setSelectedNetName(null)
      setHoveredNodeId(null)
      setHoveredEdgeId(null)
      setNetPickerNet(null)
      setNetPickerData(null)
      setNetPickerLoading(false)
      setPinExplorerForced(false)
      setPinSearchQuery('')
      setPinSearchDir('all')
      setPinSearchOffset(0)
      setPinSearchData(null)
      setPinSearchItems([])
      setPinSearchLoading(false)
      setPinSearchError('')
      setHistory([])
      setHistoryIdx(-1)
      lastInitialTargetRef.current = ''
    }, [cancelConeQuery, fpVersionId])

    // Initial target trace on mount or explicit initialTarget change
    useEffect(() => {
      const clean = initialTarget.trim()
      if (!clean || !fpVersionId || !hasConnectivityPack) return
      if (clean === lastInitialTargetRef.current) return
      lastInitialTargetRef.current = clean
      setTargetInput(clean)
      void runConeQuery({ target: clean, keepExisting: false })
    }, [initialTarget, fpVersionId, hasConnectivityPack, runConeQuery])

    // Push live physical overlay state to the linked Floorplan canvas
    useEffect(() => {
      if (!linkedFloorplan) return
      if (!cone?.found || !showPhysicalOverlay) {
        linkedFloorplan.onUpdatePhysicalOverlay(null)
        return
      }
      linkedFloorplan.onUpdatePhysicalOverlay({
        fpId: fpVersionId,
        enabled: true,
        nodes: cone.nodes,
        edges: cone.edges,
        selectedNodeId,
        hoveredNodeId,
        selectedNetName,
        hoveredEdgeId,
      })
    }, [
      linkedFloorplan,
      fpVersionId,
      cone,
      showPhysicalOverlay,
      selectedNodeId,
      hoveredNodeId,
      selectedNetName,
      hoveredEdgeId,
    ])

    // Cleanup physical overlay on unmount
    useEffect(() => {
      return () => {
        coneAbortRef.current?.abort()
        linkedFloorplan?.onUpdatePhysicalOverlay(null)
      }
    }, [linkedFloorplan])

    // Floorplan -> Schematic cross-probing sync
    useEffect(() => {
      const sig = linkedFloorplan?.externalSelection
      if (!sig || !sig.target || sig.nonce === lastExternalNonceRef.current) return
      lastExternalNonceRef.current = sig.nonce
      if (!hasConnectivityPack) return

      const st = stateRef.current
      if (st.cone?.found) {
        if (sig.kind === 'net') {
          const hitEdge = st.cone.edges.find(e => e.net === sig.target)
          if (hitEdge) {
            setSelectedNetName(hitEdge.net)
            setSelectedEdgeId(hitEdge.id)
            requestFocusNode(hitEdge.source)
            return
          }
        } else {
          const hitNode = st.cone.nodes.find(
            n => n.name === sig.target || n.collapsed_members?.some(m => m.name === sig.target),
          )
          if (hitNode) {
            setSelectedNodeId(hitNode.id)
            setSelectedNetName(null)
            setSelectedEdgeId(null)
            requestFocusNode(hitNode.id)
            return
          }
        }
      }

      if (st.followSelection) {
        setTargetInput(sig.target)
        void runConeQuery({ target: sig.target, keepExisting: false })
      }
    }, [linkedFloorplan?.externalSelection, hasConnectivityPack, requestFocusNode, runConeQuery, setSelectedNodeId, setTargetInput])

    // Load High-Fanout net endpoints when net picker is open
    useEffect(() => {
      if (!netPickerNet || !fpVersionId || !hasConnectivityPack) {
        netPickerReqSeqRef.current += 1
        setNetPickerData(null)
        setNetPickerLoading(false)
        return
      }
      const reqSeq = ++netPickerReqSeqRef.current
      const ctrl = new AbortController()
      setNetPickerLoading(true)
      const timer = window.setTimeout(() => {
        fetchFloorplanNetEndpoints(
          authRequest,
          fpVersionId,
          netPickerNet,
          { q: netPickerQuery, sortBy: netPickerSort, limit: 80 },
          ctrl.signal,
        )
          .then(res => {
            if (!ctrl.signal.aborted && netPickerReqSeqRef.current === reqSeq) setNetPickerData(res)
          })
          .catch(() => {
            if (!ctrl.signal.aborted && netPickerReqSeqRef.current === reqSeq) setNetPickerData(null)
          })
          .finally(() => {
            if (netPickerReqSeqRef.current === reqSeq) setNetPickerLoading(false)
          })
      }, 120)
      return () => {
        window.clearTimeout(timer)
        ctrl.abort()
        if (netPickerReqSeqRef.current === reqSeq) setNetPickerLoading(false)
      }
    }, [authRequest, fpVersionId, hasConnectivityPack, netPickerNet, netPickerQuery, netPickerSort])

    const selectedNodeIsHighPin = Boolean(
      selectedNode &&
      !selectedNode.logic_kind.startsWith('PORT_') &&
      selectedNode.logic_kind !== 'BUF_CHAIN' &&
      (selectedNode.hidden_pin_count ?? 0) > 0,
    )
    const showPinExplorer = Boolean(
      selectedNode &&
      !selectedNode.logic_kind.startsWith('PORT_') &&
      selectedNode.logic_kind !== 'BUF_CHAIN' &&
      (selectedNodeIsHighPin || pinExplorerForced),
    )

    // Reset pin search state when switching selected instance
    useEffect(() => {
      instPinReqSeqRef.current += 1
      setPinExplorerForced(false)
      setPinSearchQuery('')
      setPinSearchDir('all')
      setPinSearchOffset(0)
      setPinSearchData(null)
      setPinSearchItems([])
      setPinSearchLoading(false)
      setPinSearchError('')
    }, [selectedNode?.id])

    // On-demand paginated pin explorer loader for high-pin Macros/SRAMs
    useEffect(() => {
      if (!showPinExplorer || !selectedNode || !fpVersionId || !hasConnectivityPack) {
        instPinReqSeqRef.current += 1
        setPinSearchLoading(false)
        return
      }
      const reqSeq = ++instPinReqSeqRef.current
      const ctrl = new AbortController()
      setPinSearchLoading(true)
      setPinSearchError('')
      const timer = window.setTimeout(() => {
        fetchFloorplanInstPins(
          authRequest,
          fpVersionId,
          selectedNode.name,
          {
            q: pinSearchQuery,
            direction: pinSearchDir,
            offset: pinSearchOffset,
            limit: 60,
          },
          ctrl.signal,
        )
          .then(res => {
            if (ctrl.signal.aborted || instPinReqSeqRef.current !== reqSeq) return
            setPinSearchData(res)
            setPinSearchItems(prev => (pinSearchOffset > 0 ? [...prev, ...(res.pins || [])] : (res.pins || [])))
          })
          .catch(err => {
            if (ctrl.signal.aborted || instPinReqSeqRef.current !== reqSeq) return
            setPinSearchError(extractErrorMessage(err, i18n.t('핀 목록을 불러오지 못했습니다.')))
          })
          .finally(() => {
            if (instPinReqSeqRef.current === reqSeq) setPinSearchLoading(false)
          })
      }, pinSearchOffset > 0 ? 0 : 130)
      return () => {
        window.clearTimeout(timer)
        ctrl.abort()
        if (instPinReqSeqRef.current === reqSeq) setPinSearchLoading(false)
      }
    }, [
      authRequest,
      fpVersionId,
      hasConnectivityPack,
      showPinExplorer,
      selectedNode?.id,
      selectedNode?.name,
      pinSearchQuery,
      pinSearchDir,
      pinSearchOffset,
    ])

    const existingNodeIdSet = useMemo(
      () => new Set(expandExistingConeNodeIds(cone, true)),
      [cone],
    )

    // Schematic -> Floorplan click handlers
    const handleSelectNode = useCallback(
      (nodeId: string) => {
        setSelectedNodeId(nodeId)
        setSelectedEdgeId(null)
        setSelectedNetName(null)
        const node = stateRef.current.cone?.nodes.find(n => n.id === nodeId)
        if (node && linkedFloorplan) {
          linkedFloorplan.onSelectNodeInFloorplan(node, { autoZoom: stateRef.current.autoZoom })
        }
      },
      [linkedFloorplan],
    )

    const handleClickEdge = useCallback(
      (edge: SchematicEdge) => {
        setSelectedEdgeId(edge.id)
        setSelectedNetName(edge.net)
        if (linkedFloorplan) {
          linkedFloorplan.onSelectNetInFloorplan(edge.net, edge, stateRef.current.cone, {
            autoZoom: stateRef.current.autoZoom,
            loadRoutes: stateRef.current.autoLoadRoutes,
          })
        }
      },
      [linkedFloorplan],
    )

    const handleClickPin = useCallback(
      (node: SchematicNode, pin: SchematicPin) => {
        setSelectedNodeId(node.id)
        setSelectedNetName(pin.net)
        const matchingEdge =
          stateRef.current.cone?.edges.find(
            e =>
              e.net === pin.net &&
              ((e.source === node.id && e.source_pin === pin.name) ||
                (e.target === node.id && e.target_pin === pin.name)),
          ) ||
          stateRef.current.cone?.edges.find(e => e.net === pin.net) ||
          null
        setSelectedEdgeId(matchingEdge?.id ?? null)
        if (linkedFloorplan && pin.net) {
          linkedFloorplan.onSelectNetInFloorplan(pin.net, matchingEdge, stateRef.current.cone, {
            autoZoom: stateRef.current.autoZoom,
            loadRoutes: stateRef.current.autoLoadRoutes,
          })
        }
      },
      [linkedFloorplan],
    )

    const handleTraceInstPin = useCallback(
      (node: SchematicNode, pin: InstPinItem, dir: 'fanin' | 'fanout') => {
        setSelectedNodeId(node.id)
        if (dir === 'fanout' && pin.fanout_count > 14) {
          setNetPickerNet(pin.net)
          setNetPickerQuery('')
          return
        }
        void runConeQuery({
          expandNodeId: node.id,
          expandDirection: dir,
          expandDepth: 1,
          pinFilter: pin.name,
          keepExisting: true,
        })
      },
      [runConeQuery],
    )

    const handleDoubleClickPin = useCallback(
      (node: SchematicNode, pin: SchematicPin) => {
        setSelectedNodeId(node.id)
        const expDir: 'fanin' | 'fanout' | 'both' =
          pin.direction === 'INPUT' ? 'fanin' : pin.direction === 'OUTPUT' ? 'fanout' : 'both'
        if (expDir !== 'fanin' && (pin.unloaded_fanout ?? 0) > 14) {
          setNetPickerNet(pin.net)
          setNetPickerQuery('')
          return
        }
        void runConeQuery({
          expandNodeId: node.id,
          expandDirection: expDir,
          expandDepth: 1,
          pinFilter: pin.name,
          keepExisting: true,
        })
      },
      [runConeQuery],
    )

    const handleDoubleClickNode = useCallback(
      (node: SchematicNode) => {
        if (node.logic_kind === 'BUF_CHAIN') {
          setCollapseBuffers(false)
          void runConeQuery({ collapse: false, keepExisting: true })
          return
        }
        const expDir: 'fanin' | 'fanout' = node.can_expand_fanin
          ? 'fanin'
          : node.can_expand_fanout
            ? 'fanout'
            : 'fanin'
        void runConeQuery({
          expandNodeId: node.id,
          expandDirection: expDir,
          expandDepth: 1,
          keepExisting: true,
        })
      },
      [runConeQuery],
    )

    const handlePruneNode = useCallback(
      (nodeId: string) => {
        const st = stateRef.current
        if (!st.cone || st.cone.nodes.length <= 1) return
        void runConeQuery({
          keepExisting: true,
          excludeNodeIds: [nodeId],
        })
      },
      [runConeQuery],
    )

    const handleHistoryStep = useCallback(
      (delta: -1 | 1) => {
        const nextIdx = historyIdx + delta
        if (nextIdx < 0 || nextIdx >= history.length) return
        const snap = history[nextIdx]
        setHistoryIdx(nextIdx)
        setTargetInput(snap.target)
        setCone(snap.cone)
        setSelectedNodeId(snap.selectedNodeId)
        setSelectedNetName(snap.selectedNetName)
        setSelectedEdgeId(null)
        if (snap.selectedNodeId) requestFocusNode(snap.selectedNodeId)
      },
      [history, historyIdx, requestFocusNode],
    )

    const buildSummary = useCallback((): SchematicTraceStateSummary => {
      const s = stateRef.current
      const selNode = s.cone?.nodes.find(n => n.id === s.selectedNodeId) ?? null
      return {
        target: s.targetInput,
        direction: s.direction,
        depth: s.depth,
        nodeCount: s.cone?.nodes.length ?? 0,
        edgeCount: s.cone?.edges.length ?? 0,
        selectedNodeName: selNode?.name ?? null,
        selectedNetName: s.selectedNetName,
        collapseBuffers: s.collapseBuffers,
        foldModules: s.foldModules,
        stopAtSeq: s.stopAtSeq,
        followSelection: s.followSelection,
        autoZoom: s.autoZoom,
        autoLoadRoutes: s.autoLoadRoutes,
        showPhysicalOverlay: s.showPhysicalOverlay,
      }
    }, [])

    // Imperative handle for Floorplan AI commands
    useImperativeHandle(
      ref,
      () => ({
        getStateSummary: buildSummary,
        applyCommand: async (patch: SchematicTraceCommandPatch) => {
          if (patch.clear) {
            cancelConeQuery()
            setCone(null)
            setTargetInput('')
            setSelectedNodeId(null)
            setSelectedNetName(null)
            setSelectedEdgeId(null)
            setNetPickerNet(null)
            linkedFloorplan?.onUpdatePhysicalOverlay(null)
            return { ok: true, detail: t('Schematic Trace 초기화'), summary: buildSummary() }
          }
          if (patch.direction !== undefined) setDirection(patch.direction)
          if (patch.depth !== undefined) setDepth(Math.max(0, Math.min(12, Math.round(patch.depth))))
          if (patch.collapseBuffers !== undefined) setCollapseBuffers(patch.collapseBuffers)
          if (patch.foldModules !== undefined) setFoldModules(patch.foldModules)
          if (patch.stopAtSeq !== undefined) setStopAtSeq(patch.stopAtSeq)
          if (patch.followSelection !== undefined) setFollowSelection(patch.followSelection)
          if (patch.autoZoom !== undefined) setAutoZoom(patch.autoZoom)
          if (patch.autoLoadRoutes !== undefined) setAutoLoadRoutes(patch.autoLoadRoutes)
          if (patch.showPhysicalOverlay !== undefined) setShowPhysicalOverlay(patch.showPhysicalOverlay)

          if (patch.selectNode && stateRef.current.cone?.found) {
            const q = patch.selectNode.trim().toLowerCase()
            const hit = stateRef.current.cone.nodes.find(
              n => n.name.toLowerCase() === q || n.short_name.toLowerCase() === q || n.name.toLowerCase().includes(q),
            )
            if (hit) {
              handleSelectNode(hit.id)
              requestFocusNode(hit.id)
              return { ok: true, detail: t('회로도 노드 선택: {{name}}', { name: hit.name }), summary: buildSummary() }
            }
          }

          if (patch.selectNet && stateRef.current.cone?.found) {
            const q = patch.selectNet.trim().toLowerCase()
            const hit = stateRef.current.cone.edges.find(
              e => e.net.toLowerCase() === q || e.net.toLowerCase().includes(q),
            )
            if (hit) {
              handleClickEdge(hit)
              return { ok: true, detail: t('회로도 넷 선택: {{net}}', { net: hit.net }), summary: buildSummary() }
            }
          }

          if (patch.expandNodeId) {
            const res = await runConeQuery({
              expandNodeId: patch.expandNodeId,
              expandDirection: patch.expandDirection || 'fanin',
              expandDepth: patch.depth ?? 1,
              pinFilter: patch.pinFilter,
              collapse: patch.collapseBuffers,
              stopSeq: patch.stopAtSeq,
              keepExisting: true,
            })
            return {
              ok: Boolean(res?.found),
              detail: res?.found ? t('회로도 확장 완료 ({{nodeCount}} nodes)', { nodeCount: res.nodes.length }) : (res?.message || t('확장 실패')),
              summary: buildSummary(),
            }
          }

          if (patch.target) {
            setTargetInput(patch.target)
            const res = await runConeQuery({
              target: patch.target,
              dir: patch.direction,
              depth: patch.depth,
              collapse: patch.collapseBuffers,
              stopSeq: patch.stopAtSeq,
              pinFilter: patch.pinFilter,
              keepExisting: false,
            })
            return {
              ok: Boolean(res?.found),
              detail: res?.found
                ? `Schematic Trace: ${patch.target} (${res.nodes.length} nodes · ${res.edges.length} edges)`
                : (res?.message || t('대상 \'{{target}}\'을(를) 넷리스트에서 찾지 못했습니다.', { target: patch.target })),
              summary: buildSummary(),
            }
          }

          if (
            stateRef.current.cone?.found &&
            (patch.direction !== undefined ||
              patch.depth !== undefined ||
              patch.collapseBuffers !== undefined ||
              patch.stopAtSeq !== undefined)
          ) {
            const res = await runConeQuery({
              target: stateRef.current.targetInput || stateRef.current.cone.query,
              dir: patch.direction,
              depth: patch.depth,
              collapse: patch.collapseBuffers,
              stopSeq: patch.stopAtSeq,
              keepExisting: false,
            })
            return {
              ok: Boolean(res?.found),
              detail: res?.found ? t('회로도 재추적 완료 ({{nodeCount}} nodes)', { nodeCount: res.nodes.length }) : t('재추적 실패'),
              summary: buildSummary(),
            }
          }

          return { ok: true, detail: t('Schematic Trace 설정 변경'), summary: buildSummary() }
        },
      }),
      [buildSummary, cancelConeQuery, handleClickEdge, handleSelectNode, linkedFloorplan, requestFocusNode, runConeQuery],
    )

    if (!hasConnectivityPack) {
      return (
        <div className="fp-pane-empty">
          <CircuitBoard size={22} aria-hidden="true" />
          <strong>{t('선택한 버전에 통합 Netlist (DAFPNETL) 데이터가 없습니다')}</strong>
          <p>{t('VWP에서 `--netlist-pack`(기본 ON)으로 추출·적재된 버전을 선택하면 Verdi 스타일 Schematic Trace와 도면 양방향 연동을 사용할 수 있습니다.')}</p>
          {onSwitchToLayout && (
            <button type="button" className="fp-cts-mini-btn" onClick={onSwitchToLayout}>
              {t('도면으로 전환')}
            </button>
          )}
        </div>
      )
    }

    return (
      <div
        className="fp-sch-pane"
        aria-label="Floorplan Structural Schematic Trace"
        onContextMenu={e => {
          if (!onContextMenu) return
          e.preventDefault()
          e.stopPropagation()
          onContextMenu({ clientX: e.clientX, clientY: e.clientY })
        }}
      >
        {/* Top Verdi Trace Toolbar */}
        <div className="fp-sch-toolbar">
          <div className="fp-sch-search-wrap">
            <Search size={12} className="fp-sch-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="fp-sch-search-input"
              aria-label={t('Schematic Trace 대상 검색 (인스턴스 · 넷 · 포트)')}
              placeholder={t('셀 · 매크로 · 넷 · 포트 검색 또는 도면에서 클릭…')}
              value={targetInput}
              onFocus={openSearchHits}
              onBlur={closeSearchHitsSoon}
              onChange={e => {
                setTargetInput(e.target.value)
                setShowSearchHits(true)
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && targetInput.trim()) {
                  setShowSearchHits(false)
                  void runConeQuery({ target: targetInput.trim(), keepExisting: false })
                }
              }}
            />
            {showSearchHits && searchHits.length > 0 && (
              <div className="fp-sch-search-dd" role="listbox" aria-label={t('넷리스트 자동완성')}>
                {searchHits.map(hit => (
                  <button
                    key={`${hit.kind}-${hit.name}`}
                    type="button"
                    role="option"
                    onMouseDown={ev => {
                      ev.preventDefault()
                      setTargetInput(hit.name)
                      setShowSearchHits(false)
                      void runConeQuery({ target: hit.name, keepExisting: false })
                    }}
                  >
                    <span className={`fp-sch-hit-kind is-${hit.kind}`}>
                      {hit.logic_kind || hit.kind.toUpperCase()}
                    </span>
                    <span className="fp-sch-hit-name" title={hit.name}>{hit.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            className="fp-sch-btn is-primary"
            disabled={loading || !targetInput.trim()}
            onClick={() => void runConeQuery({ target: targetInput.trim(), keepExisting: false })}
            title={t('입력한 대상 기준 Structural Trace 실행')}
          >
            {loading ? <LoaderCircle size={12} className="spin" /> : <CircuitBoard size={12} />}
            <span>Trace</span>
          </button>

          <div className="fp-sch-seg" role="group" aria-label={t('추적 방향')}>
            {([
              ['both', 'Both'],
              ['fanin', 'In'],
              ['fanout', 'Out'],
            ] as const).map(([d, label]) => (
              <button
                key={d}
                type="button"
                aria-pressed={direction === d}
                onClick={() => {
                  setDirection(d)
                  if (cone?.found) void runConeQuery({ target: targetInput || cone.query, dir: d, keepExisting: false })
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="fp-sch-depth" title={t('초기 탐색 단계 수 (0-Hop 기본: 선택한 블록/셀만 즉시 표시 후 원하는 핀만 확장)')}>
            <span>Hop</span>
            <select
              value={depth}
              onChange={e => {
                const nextD = Number(e.target.value)
                setDepth(nextD)
                if (cone?.found) void runConeQuery({ target: targetInput || cone.query, depth: nextD, keepExisting: false })
              }}
            >
              <option value={0}>0-Hop</option>
              <option value={1}>1-Hop</option>
              <option value={2}>2-Hop</option>
              <option value={4}>4-Hop</option>
              <option value={6}>Cone (6)</option>
            </select>
          </label>

          <div className="fp-sch-history" role="group" aria-label={t('트레이스 이력')}>
            <button
              type="button"
              className="fp-sch-icon-btn"
              disabled={historyIdx <= 0}
              onClick={() => handleHistoryStep(-1)}
              title={t('이전 트레이스 (Back)')}
              aria-label={t('이전 트레이스')}
            >
              <ChevronLeft size={13} />
            </button>
            <button
              type="button"
              className="fp-sch-icon-btn"
              disabled={historyIdx < 0 || historyIdx >= history.length - 1}
              onClick={() => handleHistoryStep(1)}
              title={t('다음 트레이스 (Forward)')}
              aria-label={t('다음 트레이스')}
            >
              <ChevronRight size={13} />
            </button>
          </div>
        </div>

        {/* Secondary Options & Link Strip */}
        <div className="fp-sch-subbar">
          <button
            type="button"
            className={`fp-sch-toggle${collapseBuffers ? ' is-on' : ''}`}
            aria-pressed={collapseBuffers}
            onClick={() => {
              const next = !collapseBuffers
              setCollapseBuffers(next)
              if (cone?.found) void runConeQuery({ collapse: next, keepExisting: true })
            }}
            title={t('연속 버퍼/인버터 체인을 1개 블록으로 축약')}
          >
            <Layers size={11} />
            <span>{t('BUF 축약')}</span>
          </button>
          <button
            type="button"
            className={`fp-sch-toggle${foldModules ? ' is-on' : ''}`}
            aria-pressed={foldModules}
            onClick={() => setFoldModules(v => !v)}
            title={t('추적 대상 모듈 밖의 셀을 모듈 블록 하나로 묶어 표시 (블록 더블클릭: 펼치기)')}
          >
            <span>{t('모듈 접기')}</span>
          </button>
          <button
            type="button"
            className={`fp-sch-toggle${stopAtSeq ? ' is-on' : ''}`}
            aria-pressed={stopAtSeq}
            onClick={() => {
              const next = !stopAtSeq
              setStopAtSeq(next)
              if (cone?.found) void runConeQuery({ target: targetInput || cone.query, stopSeq: next, keepExisting: false })
            }}
            title={t('초기 탐색 시 FF/Latch/Macro 경계에서 정지 (핀 더블클릭 시 경계 돌파 가능)')}
          >
            <span>{t('FF 정지')}</span>
          </button>
          <button
            type="button"
            className={`fp-sch-toggle${pullControlPins ? ' is-on' : ''}`}
            aria-pressed={pullControlPins}
            onClick={() => {
              const next = !pullControlPins
              setPullControlPins(next)
              if (cone?.found) void runConeQuery({ target: targetInput || cone.query, pullCtrl: next, keepExisting: false })
            }}
            title={t('MUX Select · ICG Enable · Clock 제어핀까지 함께 역추적')}
          >
            <span>{t('제어핀')}</span>
          </button>

          <span className="fp-sch-sep" aria-hidden="true" />

          {linkedFloorplan && (
            <>
              <button
                type="button"
                className={`fp-sch-toggle${followSelection ? ' is-on' : ''}`}
                aria-pressed={followSelection}
                onClick={() => setFollowSelection(v => !v)}
                title={followSelection ? t('도면에서 매크로/셀 클릭 시 회로도 자동 추적 (ON)') : t('회로도 고정 — 도면 클릭으로 새 추적 안 함 (Lock)')}
              >
                {followSelection ? <Unlock size={11} /> : <Lock size={11} />}
                <span>{followSelection ? 'Follow' : 'Locked'}</span>
              </button>
              <button
                type="button"
                className={`fp-sch-toggle${autoZoom ? ' is-on' : ''}`}
                aria-pressed={autoZoom}
                onClick={() => setAutoZoom(v => !v)}
                title={t('회로도에서 셀/넷 클릭 시 도면 카메라 자동 줌 이동')}
              >
                <Crosshair size={11} />
                <span>{t('자동 줌')}</span>
              </button>
              <button
                type="button"
                className={`fp-sch-toggle${showPhysicalOverlay ? ' is-on' : ''}`}
                aria-pressed={showPhysicalOverlay}
                onClick={() => setShowPhysicalOverlay(v => !v)}
                title={t('추적된 게이트·경로를 도면 위에 오버레이로 표시')}
              >
                <MapPin size={11} />
                <span>{t('도면 경로')}</span>
              </button>
              {hasNetRoutePack && (
                <button
                  type="button"
                  className={`fp-sch-toggle${autoLoadRoutes ? ' is-on' : ''}`}
                  aria-pressed={autoLoadRoutes}
                  onClick={() => setAutoLoadRoutes(v => !v)}
                  title={
                    autoLoadRoutes
                      ? t('와이어/핀 클릭 시 실제 메탈 배선(DAFPNET1) 자동 점등 (ON 기본 — 대형 넷은 느릴 수 있음)')
                      : t('와이어/핀 클릭 시 핀-핀 직선만 표시 (OFF — 하단 배선 점등 버튼으로 수동 로드)')
                  }
                >
                  <Route size={11} />
                  <span>{t('배선 점등')}</span>
                </button>
              )}
            </>
          )}

          <div className="fp-sch-status-right">
            {cone?.found && (
              <span className="fp-sch-counts">
                <b>{cone.nodes.length}</b> nodes · <b>{cone.edges.length}</b> edges
                {cone.truncated ? ` ${t('· 일부 생략')}` : ''}
              </span>
            )}
            {linkedLayoutLabel && (
              <span className="fp-sch-link-badge" title={t('왼쪽 도면과 셀·넷 클릭이 양방향으로 연동됩니다')}>
                <Link2 size={10} />
                {linkedLayoutLabel}
              </span>
            )}
          </div>
        </div>

        {error && (
          <div className="fp-sch-error" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setError('')} aria-label={t('오류 닫기')}>
              <X size={12} />
            </button>
          </div>
        )}

        {/* Main Interactive Schematic Stage */}
        <div className="fp-sch-stage">
          {loading && !cone ? (
            <div className="fp-pane-empty" role="status">
              <LoaderCircle size={22} className="spin" />
              <strong>{t('Structural Schematic Trace 조회 중…')}</strong>
              <button type="button" className="fp-sch-mini-btn" onClick={cancelConeQuery}>
                <X size={11} />{t('취소')}
              </button>
            </div>
          ) : cone?.found ? (
            <>
              <SchematicCanvas
                nodes={cone.nodes}
                edges={cone.edges}
                selectedNodeId={selectedNodeId}
                selectedEdgeId={selectedEdgeId}
                selectedNetName={selectedNetName}
                hoveredNodeId={hoveredNodeId}
                hoveredEdgeId={hoveredEdgeId}
                highlightedNodes={EMPTY_STRING_SET}
                highlightedEdges={EMPTY_STRING_SET}
                aiRootNodeId={null}
                focusRequest={focusRequest}
                foldModules={foldModules}
                focusBadgeLabel={t('추적 기준')}
                showGcaLegend={false}
                onSelectNode={handleSelectNode}
                onDoubleClickNode={handleDoubleClickNode}
                onHoverNode={n => setHoveredNodeId(n?.id ?? null)}
                onClickEdge={handleClickEdge}
                onHoverEdge={e => setHoveredEdgeId(e?.id ?? null)}
                onClickPin={handleClickPin}
                onDoubleClickPin={handleDoubleClickPin}
              />
              {loading && (
                <div className="fp-sch-loading-pill" role="status">
                  <LoaderCircle size={12} className="spin" />
                  <span>{t('조회 중…')}</span>
                  <button
                    type="button"
                    className="fp-sch-cancel-inline"
                    onClick={cancelConeQuery}
                    title={t('진행 중인 트레이스 요청 취소')}
                    aria-label={t('트레이스 취소')}
                  >
                    <X size={11} />
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="fp-pane-empty fp-sch-empty">
              <CircuitBoard size={26} aria-hidden="true" />
              <strong>{dataText(cone?.message) || t('추적할 매크로 · 셀 · 넷을 선택하세요')}</strong>
              <p>
                {t('왼쪽 도면에서 매크로나 표준셀을 클릭하거나, 위 검색창에서 인스턴스·넷 이름을 입력해 Verdi처럼 Driver/Load 연결을 단계적으로 추적할 수 있습니다.')}
              </p>
            </div>
          )}

          {/* High-Fanout Selective Load Picker Popover */}
          {netPickerNet && (
            <div className="fp-sch-net-picker" role="dialog" aria-label={t('High-Fanout 로드 선택')}>
              <div className="fp-sch-np-head">
                <div className="fp-sch-np-title">
                  <Route size={13} />
                  <strong title={netPickerNet}>{netPickerNet}</strong>
                  {netPickerData && (
                    <span className="fp-sch-np-count">
                      Loads {netPickerData.filtered_load_count ?? netPickerData.load_count} / {netPickerData.load_count}
                    </span>
                  )}
                </div>
                <button type="button" className="fp-sch-icon-btn" onClick={() => setNetPickerNet(null)} aria-label={t('닫기')}>
                  <X size={13} />
                </button>
              </div>
              <div className="fp-sch-np-controls">
                <input
                  type="text"
                  value={netPickerQuery}
                  onChange={e => setNetPickerQuery(e.target.value)}
                  placeholder={t('로드 인스턴스·핀 필터…')}
                  aria-label={t('로드 이름 필터')}
                />
                <div className="fp-sch-seg" role="group" aria-label={t('정렬 기준')}>
                  <button
                    type="button"
                    aria-pressed={netPickerSort === 'distance'}
                    onClick={() => setNetPickerSort('distance')}
                  >
                    {t('원거리순')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={netPickerSort === 'name'}
                    onClick={() => setNetPickerSort('name')}
                  >
                    {t('이름순')}
                  </button>
                </div>
              </div>
              <div className="fp-sch-np-list">
                {netPickerLoading ? (
                  <div className="fp-sch-np-empty">
                    <LoaderCircle size={14} className="spin" /> {t('불러오는 중…')}
                  </div>
                ) : !netPickerData?.loads.length ? (
                  <div className="fp-sch-np-empty">{t('조건에 맞는 로드가 없습니다.')}</div>
                ) : (
                  netPickerData.loads.map(ld => {
                    const alreadyIn = existingNodeIdSet.has(ld.node_id)
                    return (
                      <div key={`${ld.node_id}:${ld.pin}`} className={`fp-sch-np-row${alreadyIn ? ' is-in' : ''}`}>
                        <div className="fp-sch-np-row-main">
                          <span className="fp-sch-np-kind">{ld.logic_kind}</span>
                          <span className="fp-sch-np-name" title={`${ld.name}/${ld.pin}`}>
                            {ld.name}<b>/{ld.pin}</b>
                          </span>
                          {ld.dist_um !== null && (
                            <span className="fp-sch-np-dist">{ld.dist_um.toFixed(0)}µm</span>
                          )}
                        </div>
                        <div className="fp-sch-np-row-actions">
                          {linkedFloorplan && ld.x_um !== null && ld.y_um !== null && (
                            <button
                              type="button"
                              className="fp-sch-mini-btn"
                              title={t('도면에서 위치 포커스')}
                              onClick={() => linkedFloorplan.onFocusPointInFloorplan(ld.x_um!, ld.y_um!, 3)}
                            >
                              <Crosshair size={11} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="fp-sch-mini-btn is-add"
                            disabled={alreadyIn || loading}
                            onClick={() => {
                              void runConeQuery({
                                keepExisting: true,
                                addNodeIds: [ld.node_id],
                              })
                            }}
                          >
                            {alreadyIn ? t('표시됨') : <><Plus size={10} />{t('추가')}</>}
                          </button>
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* Bottom Selected Node / Net Inspector & Verdi Step Controls */}
        {(selectedNode || selectedNetName) && (
          <div className={`fp-sch-inspector${showPinExplorer ? ' is-pin-explorer' : ''}`} aria-label={t('선택 회로 요소 상세')}>
            {selectedNetName && (
              <div className="fp-sch-net-bar">
                <span className="fp-sch-net-tag">NET</span>
                <code className="fp-sch-mono" title={selectedNetName}>{selectedNetName}</code>
                <div className="fp-sch-inspector-actions">
                  {linkedFloorplan && (
                    <button
                      type="button"
                      className="fp-sch-mini-btn"
                      onClick={() => {
                        const match = cone?.edges.find(e => e.net === selectedNetName) ?? null
                        linkedFloorplan.onSelectNetInFloorplan(selectedNetName, match, cone, {
                          autoZoom: true,
                          loadRoutes: hasNetRoutePack,
                        })
                      }}
                      title={hasNetRoutePack ? t('도면에서 실제 메탈 배선(DAFPNET1) 점등') : t('도면에서 연결 셀·경로 포커스')}
                    >
                      <Route size={11} />
                      <span>{hasNetRoutePack ? t('도면 배선 점등') : t('도면 경로 포커스')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="fp-sch-mini-btn"
                    onClick={() => {
                      setNetPickerNet(selectedNetName)
                      setNetPickerQuery('')
                    }}
                    title={t('이 넷의 전체 Driver/Load 목록 보기 (원거리순)')}
                  >
                    <span>{t('전체 로드 보기')}</span>
                  </button>
                </div>
              </div>
            )}

            {selectedNode && (
              <>
                <div className="fp-sch-insp-head">
                  <div className="fp-sch-insp-ident">
                    <span className="fp-sch-kind-pill">{selectedNode.logic_kind}</span>
                    <strong className="fp-sch-mono" title={selectedNode.name}>{selectedNode.short_name}</strong>
                    <span className="fp-sch-muted">({selectedNode.master})</span>
                    {selectedNode.hierarchy && !selectedNode.logic_kind.startsWith('PORT_') && (
                      <span className="fp-sch-muted" title={selectedNode.hierarchy}>{shortLabel(selectedNode.hierarchy, 40)}</span>
                    )}
                    {typeof selectedNode.x_um === 'number' && typeof selectedNode.y_um === 'number' && (
                      <span className="fp-sch-coord">
                        ({selectedNode.x_um.toFixed(1)}, {selectedNode.y_um.toFixed(1)}µm)
                      </span>
                    )}
                  </div>
                  <div className="fp-sch-inspector-actions">
                    {selectedNode.logic_kind === 'BUF_CHAIN' ? (
                      <button
                        type="button"
                        className="fp-sch-mini-btn"
                        disabled={loading}
                        onClick={() => {
                          setCollapseBuffers(false)
                          void runConeQuery({ collapse: false, keepExisting: true })
                        }}
                      >
                        <Layers size={11} />{t('버퍼 {{collapsedCount}}단 펼치기', { collapsedCount: selectedNode.collapsed_count })}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="fp-sch-mini-btn"
                          disabled={loading}
                          onClick={() =>
                            void runConeQuery({
                              expandNodeId: selectedNode.id,
                              expandDirection: 'fanin',
                              expandDepth: 1,
                              keepExisting: true,
                            })
                          }
                          title={
                            selectedNodeIsHighPin
                              ? t('고핀 매크로: 상위 최대 14개 입력만 제한 확장 (특정 핀은 아래 핀 검색에서 선택)')
                              : t('이 노드의 입력 드라이버 1단계 확장')
                          }
                        >
                          <ArrowLeft size={11} />Fanin +1
                        </button>
                        <button
                          type="button"
                          className="fp-sch-mini-btn"
                          disabled={loading}
                          onClick={() =>
                            void runConeQuery({
                              expandNodeId: selectedNode.id,
                              expandDirection: 'fanout',
                              expandDepth: 1,
                              keepExisting: true,
                            })
                          }
                          title={
                            selectedNodeIsHighPin
                              ? t('고핀 매크로: 상위 최대 14개 출력만 제한 확장 (특정 핀은 아래 핀 검색에서 선택)')
                              : t('이 노드의 출력 로드 1단계 확장')
                          }
                        >
                          Fanout +1<ArrowRight size={11} />
                        </button>
                        {!selectedNode.logic_kind.startsWith('PORT_') && !selectedNodeIsHighPin && (
                          <button
                            type="button"
                            className={`fp-sch-mini-btn${pinExplorerForced ? ' is-add' : ''}`}
                            onClick={() => setPinExplorerForced(v => !v)}
                            title={t('핀·넷 검색 패널 열기/닫기')}
                          >
                            <Search size={11} />{t('핀 검색 ({{totalPinCount}})', { totalPinCount: (selectedNode.total_pin_count ?? selectedNode.pins.length).toLocaleString() })}
                          </button>
                        )}
                        <button
                          type="button"
                          className="fp-sch-mini-btn"
                          disabled={loading}
                          onClick={() => {
                            setTargetInput(selectedNode.name)
                            void runConeQuery({ target: selectedNode.name, keepExisting: false })
                          }}
                          title={t('이 노드를 새 중심으로 재추적')}
                        >
                          <RotateCcw size={11} />{t('재추적')}
                        </button>
                        {linkedFloorplan && (
                          <button
                            type="button"
                            className="fp-sch-mini-btn"
                            onClick={() => linkedFloorplan.onSelectNodeInFloorplan(selectedNode, { autoZoom: true })}
                            title={t('도면에서 이 셀/매크로 선택 및 줌')}
                          >
                            <Crosshair size={11} />{t('도면')}
                          </button>
                        )}
                        {(cone?.nodes.length ?? 0) > 1 && (
                          <button
                            type="button"
                            className="fp-sch-mini-btn is-danger"
                            disabled={loading}
                            onClick={() => handlePruneNode(selectedNode.id)}
                            title={t('이 노드를 현재 회로도에서 숨기기 (Prune)')}
                          >
                            <EyeOff size={11} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* Pin-level Verdi trace pills (connected/visible pins) */}
                {(selectedNode.collapsed_members?.length || selectedNode.pins.length > 0) && (
                  <div className="fp-sch-pins-row">
                    {selectedNode.collapsed_members?.length ? (
                      <div className="fp-sch-chain-members">
                        <span>{t('체인 ({{inversionParity}}):', { inversionParity: selectedNode.inversion_parity === 'odd' ? t('반전 홀수') : t('동상 짝수') })}</span>
                        {selectedNode.collapsed_members.map(m => (
                          <button
                            key={m.id}
                            type="button"
                            className="fp-sch-chain-chip"
                            title={`${m.name} (${m.master})${typeof m.x_um === 'number' ? ` @ (${m.x_um.toFixed(1)}, ${m.y_um?.toFixed(1)}µm)` : ''}`}
                            onClick={() => {
                              if (linkedFloorplan && typeof m.x_um === 'number' && typeof m.y_um === 'number') {
                                linkedFloorplan.onFocusPointInFloorplan(m.x_um, m.y_um, 6)
                              }
                            }}
                          >
                            {m.name.split('/').slice(-1)[0]}
                          </button>
                        ))}
                      </div>
                    ) : (
                      selectedNode.pins.slice(0, 48).map(pin => {
                        const isSelNet = Boolean(selectedNetName && pin.net === selectedNetName)
                        const unloaded =
                          pin.direction === 'OUTPUT'
                            ? (pin.unloaded_fanout ?? 0)
                            : pin.direction === 'INPUT'
                              ? (pin.unloaded_fanin ?? 0)
                              : ((pin.unloaded_fanin ?? 0) + (pin.unloaded_fanout ?? 0))
                        return (
                          <span
                            key={pin.name}
                            className={`fp-sch-pin-pill${isSelNet ? ' is-selected' : ''}${pin.role === 'CLOCK' ? ' is-clock' : ''}`}
                          >
                            <button
                              type="button"
                              className="fp-sch-pin-main"
                              onClick={() => handleClickPin(selectedNode, pin)}
                              onDoubleClick={() => handleDoubleClickPin(selectedNode, pin)}
                              title={t('{{name}} ({{direction}}) · net: {{net}} · 클릭=도면 선택 / 더블클릭=1-Hop 확장', { name: pin.name, direction: pin.direction, net: pin.net })}
                            >
                              <b>{pin.name}</b>
                              <small>{pin.net.includes('/') ? pin.net.split('/').slice(-1)[0] : pin.net}</small>
                              {(pin.fanout_count ?? 0) > 1 && (
                                <em>FO {pin.fanout_count}</em>
                              )}
                            </button>
                            {unloaded > 0 && (
                              <button
                                type="button"
                                className="fp-sch-pin-exp"
                                disabled={loading}
                                title={
                                  pin.direction !== 'INPUT' && unloaded > 10
                                    ? t('미표시 로드 {{count}}개 선택 확장 (거리순)', { count: unloaded })
                                    : t('이 핀 {{direction}} 1-Hop 확장 (+{{unloaded}})', { direction: pin.direction === 'INPUT' ? 'Driver' : 'Load', unloaded })
                                }
                                onClick={() => handleDoubleClickPin(selectedNode, pin)}
                              >
                                +{unloaded > 99 ? '99' : unloaded}
                              </button>
                            )}
                          </span>
                        )
                      })
                    )}
                  </div>
                )}

                {/* On-demand Paginated Pin Explorer for high-pin Macros / SRAMs */}
                {showPinExplorer && (
                  <div className="fp-sch-pin-explorer" aria-label={t('고핀 인스턴스 핀 검색 및 선택 확장')}>
                    <div className="fp-sch-pe-bar">
                      <span className="fp-sch-pe-summary">
                        {selectedNodeIsHighPin
                          ? t('표시 {{pinCount}} / 총 {{totalPinCount}}핀', { pinCount: selectedNode.pins.length, totalPinCount: (selectedNode.total_pin_count ?? selectedNode.pins.length).toLocaleString() })
                          : t('전체 {{totalPinCount}}핀', { totalPinCount: (selectedNode.total_pin_count ?? selectedNode.pins.length).toLocaleString() })}
                      </span>
                      <div className="fp-sch-pe-search">
                        <Search size={11} aria-hidden="true" />
                        <input
                          type="text"
                          value={pinSearchQuery}
                          onChange={e => {
                            setPinSearchQuery(e.target.value)
                            setPinSearchOffset(0)
                          }}
                          placeholder={t('핀 이름 또는 넷 이름 검색 후 1-Hop 확장…')}
                          aria-label={t('인스턴스 핀 또는 넷 이름 검색')}
                        />
                        {pinSearchQuery && (
                          <button
                            type="button"
                            className="fp-sch-pe-clear"
                            onClick={() => {
                              setPinSearchQuery('')
                              setPinSearchOffset(0)
                            }}
                            aria-label={t('핀 검색어 지우기')}
                          >
                            <X size={10} />
                          </button>
                        )}
                      </div>
                      <div className="fp-sch-seg" role="group" aria-label={t('핀 방향 필터')}>
                        {([
                          ['all', 'All'],
                          ['INPUT', 'IN'],
                          ['OUTPUT', 'OUT'],
                          ['INOUT', 'IO'],
                        ] as const).map(([d, lbl]) => (
                          <button
                            key={d}
                            type="button"
                            aria-pressed={pinSearchDir === d}
                            onClick={() => {
                              setPinSearchDir(d)
                              setPinSearchOffset(0)
                            }}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      {pinSearchData && (
                        <span className="fp-sch-pe-count">
                          {t('{{count}}건', { count: pinSearchData.filtered_count.toLocaleString() })}
                        </span>
                      )}
                    </div>

                    {pinSearchError ? (
                      <div className="fp-sch-pe-empty">{pinSearchError}</div>
                    ) : pinSearchLoading && pinSearchItems.length === 0 ? (
                      <div className="fp-sch-pe-empty">
                        <LoaderCircle size={12} className="spin" /> {t('핀 목록 조회 중…')}
                      </div>
                    ) : pinSearchItems.length === 0 ? (
                      <div className="fp-sch-pe-empty">{t('조건에 맞는 핀이 없습니다.')}</div>
                    ) : (
                      <div className="fp-sch-pe-list">
                        {pinSearchItems.map(pin => {
                          const isSelNet = Boolean(selectedNetName && pin.net === selectedNetName)
                          const dirTag = pin.direction === 'INPUT' ? 'IN' : pin.direction === 'OUTPUT' ? 'OUT' : 'IO'
                          return (
                            <div
                              key={`${pin.name}:${pin.direction}`}
                              className={`fp-sch-pe-row${isSelNet ? ' is-selected' : ''}`}
                            >
                              <span className={`fp-sch-pe-dir is-${dirTag.toLowerCase()}`}>{dirTag}</span>
                              <button
                                type="button"
                                className="fp-sch-pe-pinbtn"
                                title={`${pin.name} (${pin.direction}) · net: ${pin.net}`}
                                onClick={() => {
                                  setSelectedNetName(pin.net)
                                  setSelectedEdgeId(null)
                                  if (linkedFloorplan && pin.net) {
                                    linkedFloorplan.onSelectNetInFloorplan(pin.net, null, stateRef.current.cone, {
                                      autoZoom: stateRef.current.autoZoom,
                                      loadRoutes: stateRef.current.autoLoadRoutes,
                                    })
                                  }
                                }}
                              >
                                <b>{pin.name}</b>
                                <code>{pin.net}</code>
                                {pin.fanout_count > 1 && <em>FO {pin.fanout_count}</em>}
                              </button>
                              <div className="fp-sch-pe-actions">
                                {(pin.direction === 'INPUT' || pin.direction === 'INOUT') && (
                                  <button
                                    type="button"
                                    className="fp-sch-mini-btn is-add"
                                    disabled={loading}
                                    onClick={() => handleTraceInstPin(selectedNode, pin, 'fanin')}
                                    title={t('{{name}} 입력 드라이버 1-Hop 추적', { name: pin.name })}
                                  >
                                    <ArrowLeft size={10} />In
                                  </button>
                                )}
                                {(pin.direction === 'OUTPUT' || pin.direction === 'INOUT') && (
                                  <button
                                    type="button"
                                    className="fp-sch-mini-btn is-add"
                                    disabled={loading}
                                    onClick={() => handleTraceInstPin(selectedNode, pin, 'fanout')}
                                    title={
                                      pin.fanout_count > 14
                                        ? t('{{name}} 출력 로드 {{count}}개 선택 창 열기', { name: pin.name, count: pin.fanout_count })
                                        : t('{{name}} 출력 로드 1-Hop 추적', { name: pin.name })
                                    }
                                  >
                                    Out<ArrowRight size={10} />
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                        {pinSearchData && pinSearchItems.length < pinSearchData.filtered_count && (
                          <button
                            type="button"
                            className="fp-sch-pe-more"
                            disabled={pinSearchLoading}
                            onClick={() => setPinSearchOffset(pinSearchItems.length)}
                          >
                            {pinSearchLoading
                              ? t('불러오는 중…')
                              : t('더 보기 ({{pinSearchItemCount}} / {{filteredCount}})', { pinSearchItemCount: pinSearchItems.length.toLocaleString(), filteredCount: pinSearchData.filtered_count.toLocaleString() })}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    )
  },
)
