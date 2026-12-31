import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import { clamp } from '@/lib/math'
import { DrawingShapes } from './canvas/DrawingShapes'
import { RulerOverlay } from './canvas/RulerOverlay'
import { underlayOf } from './topDrawing'
import {
  clipSegmentToRect,
  TopSvgHatchDefs,
  type SvgClipRect,
} from './canvas/svgViewportPrimitives'
import {
  useComputedRulers,
  useRulerToolState,
} from './canvas/useRulerToolState'
import { pointInPolygon } from './floorplanApi'
import type { RulerItem } from './rulerGeometry'
import {
  TopFloorplanCanvasFooter,
  TopFloorplanCanvasHeader,
  TopFloorplanPlacementSubbar,
} from './TopFloorplanCanvasBars'
import {
  TopFloorplanHoverPopover,
  type TopHoverBusStats,
  type TopHoverPopoverData,
} from './TopFloorplanHoverPopover'
import {
  alignTopSubblocks,
  buildTopRulerObstacles,
  downloadTopPlanExport,
  selectTopSubblocksByFilter,
  stackTopSubblocks,
  type TopCanvasLayers,
  type TopCanvasTool,
  type TopQuickSelectFilter,
} from './topCanvasHelpers'
import type { TopAlignEdge } from './topCommandSchema'
import {
  computeSubblockUtil,
  computeTopPlanSummary,
  evaluateTopPlanCollisions,
  subblockWorldBbox,
  TOP_IO_INST,
  utilSeverityColor,
  type ResolvedTopBusGeometry,
  type SubblockMacroLayoutResult,
  type TopBusProtocol,
  type TopFloorplanPlan,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from './topFloorplan'
import {
  TopBusesSvg,
  TopBusLabelsSvg,
  useTopBusOverlayLayout,
} from './top/TopBusesSvg'
import { TopCanvasContextMenu } from './top/TopCanvasContextMenu'
import {
  TopPolygonHandlesSvg,
  worldPointsToSvgPointsAttr,
} from './top/TopPolygonHandlesSvg'
import {
  TopSubblockLabelsSvg,
  TopSubblocksSvg,
  useTopSubblockGeometries,
} from './top/TopSubblocksSvg'
import { useTopCanvasInteractions } from './top/useTopCanvasInteractions'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export type { TopCanvasLayers, TopCanvasTool }

interface TopFloorplanCanvasProps {
  plan: TopFloorplanPlan
  bundlesByFpId: Record<string, TopSubblockBundle>
  macroLayoutsByInst: Record<string, SubblockMacroLayoutResult>
  resolvedBuses: ResolvedTopBusGeometry[]
  selectedInst: string
  onSelectInst: (inst: string) => void
  selectedSet: Set<string>
  onSelectedSetChange: (next: Set<string>, primary?: string) => void
  selectedBusId: string
  onSelectBusId: (busId: string) => void
  hoveredBusId: string
  onHoverBusId: (busId: string) => void
  focusConnectedOnly: boolean
  onToggleFocusConnectedOnly: () => void
  protocolFilter: TopBusProtocol | 'ALL'
  tool: TopCanvasTool
  onToolChange: (next: TopCanvasTool) => void
  layers: TopCanvasLayers
  onLayersChange: Dispatch<SetStateAction<TopCanvasLayers>>
  snapEnabled: boolean
  onSnapEnabledChange: Dispatch<SetStateAction<boolean>>
  snapGrid: number
  onSnapGridChange: (next: number) => void
  rulers: RulerItem[]
  onRulersChange: Dispatch<SetStateAction<RulerItem[]>>
  isFullscreen: boolean
  onToggleFullscreen: () => void
  canWrite: boolean
  isDirty: boolean
  savingPlan: boolean
  onSavePlan: () => Promise<boolean>
  onPreviewPlanChange: (next: TopFloorplanPlan) => void
  onCommitPlanChange: (next: TopFloorplanPlan) => void
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  focusTarget?: { x: number; y: number; seq: number } | null
  fitSeq?: number
  onOpenVisioExport?: () => void
  onNotify?: (msg: string) => void
  embeddedReadOnly?: boolean
  autoZoomSelectedBuses?: boolean
}

export function TopFloorplanCanvas({
  plan,
  bundlesByFpId,
  macroLayoutsByInst,
  resolvedBuses,
  selectedInst,
  onSelectInst,
  selectedSet,
  onSelectedSetChange,
  selectedBusId,
  onSelectBusId,
  hoveredBusId,
  onHoverBusId,
  focusConnectedOnly,
  onToggleFocusConnectedOnly,
  protocolFilter,
  tool,
  onToolChange,
  layers,
  onLayersChange,
  snapEnabled,
  onSnapEnabledChange,
  snapGrid,
  onSnapGridChange,
  rulers,
  onRulersChange,
  isFullscreen,
  onToggleFullscreen,
  canWrite,
  isDirty,
  savingPlan,
  onSavePlan,
  onPreviewPlanChange,
  onCommitPlanChange,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  focusTarget,
  fitSeq = 0,
  onOpenVisioExport,
  onNotify,
  embeddedReadOnly = false,
  autoZoomSelectedBuses = false,
}: TopFloorplanCanvasProps) {
  const { t } = useTranslation()
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDark = colorTheme === 'dark'

  const stageRef = useRef<HTMLDivElement | null>(null)
  const marqueeRef = useRef<HTMLDivElement | null>(null)
  const readoutRef = useRef<HTMLSpanElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const pointerRef = useRef({ x: 0, y: 0 })
  const [stageSize, setStageSize] = useState({ w: 960, h: 680 })
  const [stageMeasured, setStageMeasured] = useState(false)
  const stageSizeRef = useRef(stageSize)
  stageSizeRef.current = stageSize
  const [view, setView] = useState({ zoom: 1, panX: 0, panY: 0 })
  const { zoom, panX, panY } = view
  const [autoCarveL, setAutoCarveL] = useState(true)
  const [channelGapUm, setChannelGapUm] = useState('20')
  const [hoveredTarget, setHoveredTarget] = useState<
    | { kind: 'block'; instName: string }
    | { kind: 'internal_macro'; parentInst: string; macroKey: string }
    | null
  >(null)

  const planRef = useRef(plan)
  planRef.current = plan
  const lastAppliedFitSeqRef = useRef(0)

  const dieW = Math.max(100, plan.die_width_um)
  const dieH = Math.max(100, plan.die_height_um)

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const w = Math.max(320, Math.round(entry.contentRect.width))
        const h = Math.max(360, Math.round(entry.contentRect.height))
        setStageSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }))
        setStageMeasured(true)
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const baseScale = useMemo(() => {
    const pad = 54
    return Math.min(
      Math.max(0.05, (stageSize.w - pad * 2) / dieW),
      Math.max(0.05, (stageSize.h - pad * 2) / dieH),
    )
  }, [stageSize.w, stageSize.h, dieW, dieH])

  const fitView = useCallback(() => {
    setView({ zoom: 1, panX: 0, panY: 0 })
  }, [])

  useEffect(() => {
    if (fitSeq > 0 && fitSeq !== lastAppliedFitSeqRef.current) {
      lastAppliedFitSeqRef.current = fitSeq
      fitView()
    }
  }, [fitSeq, fitView])

  const {
    rulerAutoChop,
    setRulerAutoChop,
    rulerChannelsOnly,
    setRulerChannelsOnly,
    rulerDraft,
    setRulerDraft,
    rulerSnapPreview,
    setRulerSnapPreview,
    rulerGuideRef,
    makeRulerId,
    resetRulerDraft,
  } = useRulerToolState({
    active: tool === 'ruler',
    idPrefix: 'top_r_',
    useTimestampId: true,
  })

  const baseScaleRef = useRef(baseScale)
  baseScaleRef.current = baseScale
  const dieSizeRef = useRef({ dieW, dieH })
  dieSizeRef.current = { dieW, dieH }
  const lastAppliedFocusSeqRef = useRef<number | null>(null)

  useEffect(() => {
    if (!focusTarget) {
      lastAppliedFocusSeqRef.current = null
      return
    }
    if (lastAppliedFocusSeqRef.current === focusTarget.seq) return
    lastAppliedFocusSeqRef.current = focusTarget.seq
    const { dieW: curDieW, dieH: curDieH } = dieSizeRef.current
    const svgX = focusTarget.x
    const svgY = curDieH - focusTarget.y
    const dieCenterX = curDieW * 0.5
    const dieCenterY = curDieH * 0.5
    const curBaseScale = baseScaleRef.current
    setView(prev => {
      const targetZoom = Math.max(prev.zoom, 1.35)
      const nextEffScale = curBaseScale * targetZoom
      return {
        zoom: targetZoom,
        panX: (dieCenterX - svgX) * nextEffScale,
        panY: (dieCenterY - svgY) * nextEffScale,
      }
    })
  }, [focusTarget])

  const effScale = baseScale * zoom
  const originScreenX = stageSize.w * 0.5 - (dieW * 0.5) * effScale + panX
  const originScreenY = stageSize.h * 0.5 - (dieH * 0.5) * effScale + panY

  const collisions = useMemo(() => evaluateTopPlanCollisions(plan), [plan])
  const summary = useMemo(() => computeTopPlanSummary(plan, resolvedBuses), [plan, resolvedBuses, t])

  const utilByInst = useMemo(() => {
    const map = new Map<string, ReturnType<typeof computeSubblockUtil>>()
    for (const sb of plan.subblocks) {
      map.set(sb.inst_name, computeSubblockUtil(sb, plan.target_util_pct))
    }
    return map
  }, [plan.subblocks, plan.target_util_pct, t])

  const busStatsByInst = useMemo(() => {
    const map = new Map<string, TopHoverBusStats>()
    const add = (inst: string, bits: number, isDetour: boolean) => {
      if (!inst || inst === TOP_IO_INST) return
      const cur = map.get(inst)
      if (cur) {
        cur.count += 1
        cur.totalBits += bits
        if (isDetour) cur.detourCount += 1
      } else {
        map.set(inst, { count: 1, totalBits: bits, detourCount: isDetour ? 1 : 0 })
      }
    }
    for (const b of resolvedBuses) {
      const bits = b.link.bit_width || 0
      const isDetour = b.facing === 'detour'
      add(b.link.src_inst, bits, isDetour)
      if (b.link.dst_inst !== b.link.src_inst) {
        add(b.link.dst_inst, bits, isDetour)
      }
    }
    return map
  }, [resolvedBuses])

  const {
    visibleBuses,
    busPeerInsts,
    busSvgPoints,
    busTrackPitchUm,
    labelScale,
    busLabelLayout,
    busGeomById,
  } = useTopBusOverlayLayout({
    plan,
    resolvedBuses,
    protocolFilter,
    layers,
    selectedInst,
    selectedBusId,
    dieW,
    dieH,
    effScale,
  })

  // Auto-zoom tightly to the selected block's connected bus bounding box when enabled
  const lastAutoZoomBusKeyRef = useRef('')
  useEffect(() => {
    if (!autoZoomSelectedBuses || !stageMeasured) return
    if (!selectedInst) {
      lastAutoZoomBusKeyRef.current = ''
      return
    }
    const connected = visibleBuses.filter(
      b => b.link.src_inst === selectedInst || b.link.dst_inst === selectedInst,
    )
    const busKey = `${plan.id || plan.title}::${selectedInst}::${connected.map(b => b.link.id).join(',')}`
    if (lastAutoZoomBusKeyRef.current === busKey) return

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const pushSvgPt = (sx: number, sy: number) => {
      if (sx < minX) minX = sx
      if (sx > maxX) maxX = sx
      if (sy < minY) minY = sy
      if (sy > maxY) maxY = sy
    }
    const pushWorldPt = ([wx, wy]: [number, number]) => pushSvgPt(wx, dieH - wy)

    for (const b of connected) {
      const poly = busSvgPoints.get(b.link.id)
      if (poly && poly.length > 0) {
        for (const [sx, sy] of poly) pushSvgPt(sx, sy)
      } else {
        pushWorldPt(b.srcWorld)
        pushWorldPt(b.dstWorld)
      }
      if (b.srcPortWorld) pushWorldPt(b.srcPortWorld)
      if (b.dstPortWorld) pushWorldPt(b.dstPortWorld)
      if (b.srcSpanWorld) {
        pushWorldPt(b.srcSpanWorld[0])
        pushWorldPt(b.srcSpanWorld[1])
      }
      if (b.dstSpanWorld) {
        pushWorldPt(b.dstSpanWorld[0])
        pushWorldPt(b.dstSpanWorld[1])
      }
    }

    if (!Number.isFinite(minX)) {
      const sb = plan.subblocks.find(s => s.inst_name === selectedInst)
      if (!sb) return
      const [bx0, by0, bx1, by1] = subblockWorldBbox(sb)
      pushWorldPt([bx0, by0])
      pushWorldPt([bx1, by1])
    }

    lastAutoZoomBusKeyRef.current = busKey
    const bw = Math.max(80, maxX - minX)
    const bh = Math.max(80, maxY - minY)
    const padX = clamp(stageSize.w * 0.16, 92, 136)
    const padY = clamp(stageSize.h * 0.11, 56, 88)
    const targetEffScale = Math.min(
      Math.max(0.05, (stageSize.w - padX * 2) / bw),
      Math.max(0.05, (stageSize.h - padY * 2) / bh),
    )
    const targetZoom = clamp(targetEffScale / Math.max(1e-6, baseScale), 1, 20)
    const eff = baseScale * targetZoom
    const cx = (minX + maxX) * 0.5
    const cy = (minY + maxY) * 0.5
    setView({
      zoom: targetZoom,
      panX: (dieW * 0.5 - cx) * eff,
      panY: (dieH * 0.5 - cy) * eff,
    })
  }, [
    autoZoomSelectedBuses,
    stageMeasured,
    selectedInst,
    visibleBuses,
    busSvgPoints,
    plan.id,
    plan.title,
    plan.subblocks,
    dieW,
    dieH,
    stageSize.w,
    stageSize.h,
    baseScale,
  ])

  const selectedSb = useMemo(
    () => plan.subblocks.find(s => s.inst_name === selectedInst) || null,
    [plan.subblocks, selectedInst],
  )

  const activeSelectionSet = useMemo(() => {
    const valid = new Set<string>()
    for (const sb of plan.subblocks) {
      if (selectedSet.has(sb.inst_name)) valid.add(sb.inst_name)
    }
    if (valid.size === 0 && selectedSb) valid.add(selectedSb.inst_name)
    return valid
  }, [plan.subblocks, selectedSet, selectedSb])

  const selectedBlocks = useMemo(
    () => plan.subblocks.filter(s => activeSelectionSet.has(s.inst_name)),
    [plan.subblocks, activeSelectionSet],
  )
  const anySelectedUnlocked = useMemo(() => selectedBlocks.some(s => !s.locked), [selectedBlocks])
  const allSelectedLocked = useMemo(
    () => selectedBlocks.length > 0 && selectedBlocks.every(s => s.locked),
    [selectedBlocks],
  )
  const lockedCount = useMemo(() => plan.subblocks.filter(s => s.locked).length, [plan.subblocks])
  const hasSubblockKind = useMemo(() => plan.subblocks.some(s => s.kind === 'subblock'), [plan.subblocks])
  const hasMacroKind = useMemo(() => plan.subblocks.some(s => s.kind === 'macro'), [plan.subblocks])
  const hasRealDb = useMemo(() => plan.subblocks.some(s => s.mode === 'real_db'), [plan.subblocks])
  const hasBlackbox = useMemo(() => plan.subblocks.some(s => s.mode === 'blackbox'), [plan.subblocks])

  const rulerObstacles = useMemo(
    () => (tool === 'ruler' || rulers.length > 0 ? buildTopRulerObstacles(plan, layers.halo) : []),
    [tool, rulers.length, plan, layers.halo],
  )
  const { computedRulers, draftComputed } = useComputedRulers({
    rulers,
    rulerDraft,
    rulerAutoChop,
    rulerChannelsOnly,
    rulerObstacles,
    fallbackAllWhenEmpty: true,
  })

  const clearHover = useCallback(() => setHoveredTarget(null), [])

  const {
    dragRef,
    contextMenu,
    setContextMenu,
    liveHud,
    alignGuides,
    clientToWorld,
    startMoveSubblock,
    startResizeSubblock,
    startDragPolyEdge,
    startDragPolyVertex,
    openEdgeContextMenu,
    openVertexContextMenu,
    handleInsertVertexAction,
    handleRemoveVertexAction,
    handleCarveCornerAction,
    handleResetRectAction,
    handlePointerMove,
    handlePointerUp,
    handleStageBackgroundPointerDown,
    handleStageDoubleClick,
    handleFlipX,
    handleFlipY,
    handleRotateCcw,
    handleRotateCw,
    orientTargetBlocks,
    toggleLockTargetBlocks,
    toggleSelectedLock,
  } = useTopCanvasInteractions({
    planRef,
    bundlesByFpId,
    stageRef,
    stageSizeRef,
    marqueeRef,
    readoutRef,
    dieW,
    dieH,
    effScale,
    originScreenX,
    originScreenY,
    panX,
    panY,
    setView,
    fitView,
    tool,
    onToolChange,
    snapEnabled,
    snapGrid,
    autoCarveL,
    selectedInst,
    onSelectInst,
    activeSelectionSet,
    anySelectedUnlocked,
    onSelectedSetChange,
    selectedBusId,
    onSelectBusId,
    rulers,
    onRulersChange,
    rulerObstacles,
    rulerAutoChop,
    rulerChannelsOnly,
    rulerDraft,
    setRulerDraft,
    setRulerSnapPreview,
    rulerGuideRef,
    makeRulerId,
    resetRulerDraft,
    isFullscreen,
    onToggleFullscreen,
    onPreviewPlanChange,
    onCommitPlanChange,
    onUndo,
    onRedo,
    onNotify,
    embeddedReadOnly,
    onClearHover: clearHover,
  })

  const handleQuickSelect = useCallback(
    (filter: TopQuickSelectFilter) => {
      const names = selectTopSubblocksByFilter(planRef.current.subblocks, filter)
      onSelectedSetChange(new Set(names), names[0] || '')
    },
    [onSelectedSetChange],
  )

  const handleAlignSelected = useCallback(
    (edge: TopAlignEdge) => {
      const res = alignTopSubblocks(planRef.current, activeSelectionSet, edge)
      if (res.movedCount > 0) {
        onCommitPlanChange(res.plan)
        onNotify?.(i18n.t('{{count}}개 블록 정렬 완료', { count: res.movedCount }))
      }
    },
    [activeSelectionSet, onCommitPlanChange, onNotify],
  )

  const handleStackSelected = useCallback(
    (axis: 'x' | 'y') => {
      const gap = Math.max(0, Number(channelGapUm) || 0)
      const res = stackTopSubblocks(planRef.current, activeSelectionSet, axis, gap)
      if (res.movedCount > 0) {
        onCommitPlanChange(res.plan)
        onNotify?.(i18n.t('{{count}}개 블록 {{axis}} 배열 완료 (채널 {{gap}}µm)', { count: res.movedCount, axis: axis === 'x' ? i18n.t('가로') : i18n.t('세로'), gap }))
      }
    },
    [activeSelectionSet, channelGapUm, onCommitPlanChange, onNotify],
  )

  const handleHeaderToolChange = useCallback(
    (next: TopCanvasTool) => {
      setContextMenu(null)
      onToolChange(next)
      if (next === 'bus') {
        onLayersChange(prev => ({ ...prev, buses: true, ports: true }))
      }
    },
    [onToolChange, onLayersChange, setContextMenu],
  )

  const handleToggleLayer = useCallback(
    (key: keyof TopCanvasLayers) => {
      onLayersChange(prev => ({ ...prev, [key]: !prev[key] }))
    },
    [onLayersChange],
  )

  const handleToggleAutoCarveL = useCallback(() => setAutoCarveL(v => !v), [])
  const handleClearSelection = useCallback(() => {
    onSelectedSetChange(new Set(), '')
    onSelectBusId('')
  }, [onSelectedSetChange, onSelectBusId])
  const handleToggleSnapEnabled = useCallback(() => onSnapEnabledChange(v => !v), [onSnapEnabledChange])
  const handleExportPlan = useCallback(
    (fmt: 'innovus' | 'icc2' | 'csv' | 'visio') => {
      if (fmt === 'visio') {
        onOpenVisioExport?.()
        return
      }
      downloadTopPlanExport(planRef.current, fmt)
      onNotify?.(i18n.t('TOP 계획 {{fmt}} 내보내기 완료', { fmt: fmt.toUpperCase() }))
    },
    [onNotify, onOpenVisioExport],
  )
  const handleToggleRulerAutoChop = useCallback(() => setRulerAutoChop(v => !v), [setRulerAutoChop])
  const handleToggleRulerChannelsOnly = useCallback(() => setRulerChannelsOnly(v => !v), [setRulerChannelsOnly])
  const handleRemoveLastRuler = useCallback(() => onRulersChange(prev => prev.slice(0, -1)), [onRulersChange])
  const handleClearRulers = useCallback(() => {
    onRulersChange([])
    resetRulerDraft()
  }, [onRulersChange, resetRulerDraft])

  const gridStepUm = useMemo(() => {
    const maxDim = Math.max(dieW, dieH)
    if (maxDim <= 1000) return 100
    if (maxDim <= 4000) return 200
    if (maxDim <= 10000) return 500
    return 1000
  }, [dieW, dieH])

  const diePoly = useMemo(
    () =>
      plan.die_polygon && plan.die_polygon.length >= 3
        ? plan.die_polygon
        : ([[0, 0], [dieW, 0], [dieW, dieH], [0, dieH]] as [number, number][]),
    [plan.die_polygon, dieW, dieH],
  )
  const dieSvgPoints = useMemo(() => worldPointsToSvgPointsAttr(diePoly, dieH), [diePoly, dieH])

  const subblockGeomById = useTopSubblockGeometries({
    subblocks: plan.subblocks,
    bundlesByFpId,
    macroLayoutsByInst,
    dieH,
  })

  const liveHudSb = liveHud ? plan.subblocks.find(s => s.inst_name === liveHud.inst) : null
  const liveHudUtil = liveHudSb ? utilByInst.get(liveHudSb.inst_name) : null
  const liveHudMacroLayout = liveHudSb ? macroLayoutsByInst[liveHudSb.inst_name] : undefined
  const totalMacroOverflow = useMemo(
    () => Object.values(macroLayoutsByInst).reduce((s, r) => s + r.overflowCount, 0),
    [macroLayoutsByInst],
  )

  const placePopover = useCallback(() => {
    const stage = stageRef.current
    const pop = popoverRef.current
    if (!stage || !pop) return
    const r = stage.getBoundingClientRect()
    const x = pointerRef.current.x - r.left
    const y = pointerRef.current.y - r.top
    let left = x + 16
    let top = y + 18
    if (left + pop.offsetWidth > r.width - 8) left = x - 16 - pop.offsetWidth
    if (top + pop.offsetHeight > r.height - 8) top = y - 14 - pop.offsetHeight
    pop.style.transform = `translate(${Math.round(Math.max(8, left))}px, ${Math.round(Math.max(8, top))}px)`
  }, [])

  const handleBlockPointerHover = (e: ReactPointerEvent<SVGGElement>, sb: TopSubblockEntry) => {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    if (dragRef.current || contextMenu || liveHud || tool === 'ruler') {
      if (hoveredTarget) setHoveredTarget(null)
      return
    }
    let next:
      | { kind: 'block'; instName: string }
      | { kind: 'internal_macro'; parentInst: string; macroKey: string } = {
      kind: 'block',
      instName: sb.inst_name,
    }
    if (layers.internalMacros && sb.mode === 'real_db') {
      const geom = subblockGeomById.get(sb.id)
      if (geom && geom.macros.length > 0) {
        const [wx, wy] = clientToWorld(e.clientX, e.clientY)
        const svgY = dieH - wy
        for (let i = geom.macros.length - 1; i >= 0; i--) {
          const mg = geom.macros[i]
          if (
            wx >= mg.svgBbox.x0 &&
            wx <= mg.svgBbox.x1 &&
            svgY >= mg.svgBbox.y0 &&
            svgY <= mg.svgBbox.y1 &&
            pointInPolygon(wx, svgY, mg.svgPoly)
          ) {
            next = { kind: 'internal_macro', parentInst: sb.inst_name, macroKey: mg.key }
            break
          }
        }
      }
    }
    const unchanged =
      hoveredTarget !== null &&
      hoveredTarget.kind === next.kind &&
      (next.kind === 'block'
        ? hoveredTarget.kind === 'block' && hoveredTarget.instName === next.instName
        : hoveredTarget.kind === 'internal_macro' &&
          hoveredTarget.parentInst === next.parentInst &&
          hoveredTarget.macroKey === next.macroKey)
    if (unchanged) {
      placePopover()
    } else {
      setHoveredTarget(next)
    }
  }

  const clearBlockHover = (instName: string) => {
    setHoveredTarget(prev => {
      if (!prev) return null
      if (prev.kind === 'block' && prev.instName === instName) return null
      if (prev.kind === 'internal_macro' && prev.parentInst === instName) return null
      return prev
    })
  }

  const hoverPopoverData = useMemo<TopHoverPopoverData | null>(() => {
    if (!hoveredTarget || contextMenu || liveHud || tool === 'ruler') return null
    if (hoveredTarget.kind === 'internal_macro') {
      if (!layers.internalMacros) return null
      const parentSb = plan.subblocks.find(s => s.inst_name === hoveredTarget.parentInst)
      if (!parentSb) return null
      const geom = subblockGeomById.get(parentSb.id)
      const mg = geom?.macros.find(m => m.key === hoveredTarget.macroKey)
      if (!mg) return null
      return { kind: 'internal_macro', parentSb, pm: mg.pm }
    }
    const sb = plan.subblocks.find(s => s.inst_name === hoveredTarget.instName)
    if (!sb) return null
    return {
      kind: 'block',
      sb,
      util: utilByInst.get(sb.inst_name),
      macroLayout: macroLayoutsByInst[sb.inst_name],
      busStats: busStatsByInst.get(sb.inst_name),
      isOverlap: collisions.overlapSet.has(sb.inst_name),
      isOob: collisions.oobSet.has(sb.inst_name),
    }
  }, [
    hoveredTarget,
    contextMenu,
    liveHud,
    tool,
    layers.internalMacros,
    plan.subblocks,
    subblockGeomById,
    utilByInst,
    macroLayoutsByInst,
    busStatsByInst,
    collisions,
  ])

  useLayoutEffect(() => {
    if (hoverPopoverData) placePopover()
  }, [hoverPopoverData, placePopover])

  useEffect(() => {
    if (tool === 'ruler') setHoveredTarget(null)
  }, [tool])

  const invS = 1 / Math.max(effScale, 0.01)
  const viewRect: SvgClipRect = {
    x0: (0 - originScreenX) / effScale,
    y0: (0 - originScreenY) / effScale,
    x1: (stageSize.w - originScreenX) / effScale,
    y1: (stageSize.h - originScreenY) / effScale,
  }
  const clipPadUm = 64 * invS
  const clipRect: SvgClipRect = {
    x0: viewRect.x0 - clipPadUm,
    y0: viewRect.y0 - clipPadUm,
    x1: viewRect.x1 + clipPadUm,
    y1: viewRect.y1 + clipPadUm,
  }
  const rulerClipRect: SvgClipRect = {
    x0: clipRect.x0,
    y0: clipRect.y0 - dieH,
    x1: clipRect.x1,
    y1: clipRect.y1 - dieH,
  }

  const bgCanvas = isDark ? '#0f172a' : '#f1f5f9'
  const underlay = useMemo(() => (plan.drawing ? underlayOf(plan.drawing) : null), [plan.drawing])
  const dieFill = isDark ? '#1e293b' : '#ffffff'
  const dieStroke = isDark ? '#94a3b8' : '#334155'
  const gridColor = isDark ? 'rgba(148,163,184,0.12)' : 'rgba(100,116,139,0.14)'

  return (
    <div className="fp-top-canvas-shell">
      <TopFloorplanCanvasHeader
        dieW={dieW}
        dieH={dieH}
        summary={summary}
        overlapCount={collisions.overlaps.length}
        oobCount={collisions.outOfBounds.length}
        totalMacroOverflow={totalMacroOverflow}
        tool={tool}
        onToolChange={handleHeaderToolChange}
        rulerCount={rulers.length}
        layers={layers}
        onToggleLayer={handleToggleLayer}
        autoCarveL={autoCarveL}
        onToggleAutoCarveL={handleToggleAutoCarveL}
        focusConnectedOnly={focusConnectedOnly}
        onToggleFocusConnectedOnly={onToggleFocusConnectedOnly}
        onFitView={fitView}
        isFullscreen={isFullscreen}
        onToggleFullscreen={onToggleFullscreen}
        embeddedReadOnly={embeddedReadOnly}
      />

      {(!embeddedReadOnly || tool === 'ruler') && (
        <TopFloorplanPlacementSubbar
          plan={plan}
          tool={tool}
          selectedCount={activeSelectionSet.size}
          anySelectedUnlocked={anySelectedUnlocked}
          allSelectedLocked={allSelectedLocked}
          hasSubblockKind={hasSubblockKind}
          hasMacroKind={hasMacroKind}
          hasRealDb={hasRealDb}
          hasBlackbox={hasBlackbox}
          lockedCount={lockedCount}
          overlapCount={collisions.overlaps.length}
          oobCount={collisions.outOfBounds.length}
          totalMacroOverflow={totalMacroOverflow}
          channelGapUm={channelGapUm}
          onChannelGapUmChange={setChannelGapUm}
          onQuickSelect={handleQuickSelect}
          onClearSelection={handleClearSelection}
          onFlipX={handleFlipX}
          onFlipY={handleFlipY}
          onRotateCcw={handleRotateCcw}
          onRotateCw={handleRotateCw}
          onToggleLock={toggleSelectedLock}
          onAlign={handleAlignSelected}
          onStack={handleStackSelected}
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={onUndo}
          onRedo={onRedo}
          snapEnabled={snapEnabled}
          onToggleSnapEnabled={handleToggleSnapEnabled}
          snapGrid={snapGrid}
          onSnapGridChange={onSnapGridChange}
          canWrite={canWrite}
          isDirty={isDirty}
          savingPlan={savingPlan}
          onSavePlan={onSavePlan}
          onExport={handleExportPlan}
          rulerAutoChop={rulerAutoChop}
          onToggleRulerAutoChop={handleToggleRulerAutoChop}
          rulerChannelsOnly={rulerChannelsOnly}
          onToggleRulerChannelsOnly={handleToggleRulerChannelsOnly}
          rulerCount={rulers.length}
          onRemoveLastRuler={handleRemoveLastRuler}
          onClearRulers={handleClearRulers}
        />
      )}

      {/* Main SVG Interactive Stage */}
      <div
        ref={stageRef}
        className={`fp-top-stage${tool === 'ruler' ? ' is-ruler' : ''}`}
        style={{ background: bgCanvas }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={clearHover}
        onDoubleClick={handleStageDoubleClick}
        onClick={() => {
          if (contextMenu) setContextMenu(null)
        }}
      >
        <div ref={marqueeRef} className="fp-marquee" style={{ display: 'none' }} aria-hidden="true" />
        <svg
          width={stageSize.w}
          height={stageSize.h}
          className="fp-top-svg"
          onPointerDown={e => {
            if (e.target === e.currentTarget || tool === 'ruler') {
              handleStageBackgroundPointerDown(e)
            }
          }}
          onContextMenu={e => e.preventDefault()}
        >
          <TopSvgHatchDefs invScale={invS} isDark={isDark} />

          <g transform={`translate(${originScreenX}, ${originScreenY}) scale(${effScale})`}>
            {/* Die background & outline */}
            <polygon
              points={dieSvgPoints}
              fill={dieFill}
              stroke={dieStroke}
              strokeWidth={2 * invS}
              onPointerDown={handleStageBackgroundPointerDown}
            />

            {underlay && layers.drawing && plan.drawing && (
              <g
                transform={`matrix(${underlay.scale[0]} 0 0 ${underlay.scale[1]} ${-underlay.box[0] * underlay.scale[0]} ${dieH + (underlay.box[1] - plan.drawing.height) * underlay.scale[1]})`}
                data-layer="top-source-drawing"
              >
                <DrawingShapes shapes={underlay.shapes} pageHeight={plan.drawing.height} outline />
              </g>
            )}
            {layers.pads && plan.pads?.map(pad => (
              <rect
                key={pad.id}
                x={pad.llx}
                y={dieH - pad.lly - pad.height}
                width={pad.width}
                height={pad.height}
                className="fp-top-pad"
                vectorEffect="non-scaling-stroke"
                onPointerDown={handleStageBackgroundPointerDown}
              >
                <title>{pad.name}</title>
              </rect>
            ))}

            {/* Coordinate grid & axis ruler ticks (viewport-culled & clamped) */}
            {(() => {
              const gridLineY0 = Math.max(0, clipRect.y0)
              const gridLineY1 = Math.min(dieH, clipRect.y1)
              const drawVertLines = gridLineY0 < gridLineY1
              const showXAxisTicks = dieH + 14 * invS >= clipRect.y0 && dieH + 14 * invS <= clipRect.y1
              const gxStart = Math.max(0, Math.floor(clipRect.x0 / gridStepUm))
              const gxEnd = Math.min(Math.floor(dieW / gridStepUm), Math.ceil(clipRect.x1 / gridStepUm))
              const xNodes = []
              if (drawVertLines || showXAxisTicks) {
                for (let i = gxStart; i <= gxEnd; i++) {
                  const gx = i * gridStepUm
                  xNodes.push(
                    <g key={`gx-${gx}`} pointerEvents="none">
                      {drawVertLines && (
                        <line x1={gx} y1={gridLineY0} x2={gx} y2={gridLineY1} stroke={gridColor} strokeWidth={1 * invS} />
                      )}
                      {showXAxisTicks && (
                        <text
                          transform={`translate(${gx} ${dieH + 14 * invS}) scale(${invS})`}
                          textAnchor="middle"
                          fontSize={9.5}
                          fill={isDark ? '#94a3b8' : '#64748b'}
                        >
                          {gx}
                        </text>
                      )}
                    </g>,
                  )
                }
              }

              const gridLineX0 = Math.max(0, clipRect.x0)
              const gridLineX1 = Math.min(dieW, clipRect.x1)
              const drawHorizLines = gridLineX0 < gridLineX1
              const showYAxisTicks = -8 * invS >= clipRect.x0 && -8 * invS <= clipRect.x1
              const gyStart = Math.max(0, Math.floor((dieH - clipRect.y1) / gridStepUm))
              const gyEnd = Math.min(Math.floor(dieH / gridStepUm), Math.ceil((dieH - clipRect.y0) / gridStepUm))
              const yNodes = []
              if (drawHorizLines || showYAxisTicks) {
                for (let i = gyStart; i <= gyEnd; i++) {
                  const gy = i * gridStepUm
                  const ySvg = dieH - gy
                  yNodes.push(
                    <g key={`gy-${gy}`} pointerEvents="none">
                      {drawHorizLines && (
                        <line x1={gridLineX0} y1={ySvg} x2={gridLineX1} y2={ySvg} stroke={gridColor} strokeWidth={1 * invS} />
                      )}
                      {showYAxisTicks && (
                        <text
                          transform={`translate(${-8 * invS} ${ySvg + 3 * invS}) scale(${invS})`}
                          textAnchor="end"
                          fontSize={9.5}
                          fill={isDark ? '#94a3b8' : '#64748b'}
                        >
                          {gy}
                        </text>
                      )}
                    </g>,
                  )
                }
              }
              return (
                <>
                  {xNodes}
                  {yNodes}
                </>
              )
            })()}

            {/* Alignment snap guides during move */}
            {alignGuides.xs.map(gx => {
              const clipped = clipSegmentToRect(gx, -30 * invS, gx, dieH + 30 * invS, clipRect)
              if (!clipped) return null
              const dashPeriod = 8 * invS
              return (
                <line
                  key={`agx-${gx}`}
                  x1={clipped.x1}
                  y1={clipped.y1}
                  x2={clipped.x2}
                  y2={clipped.y2}
                  stroke="#0ea5e9"
                  strokeWidth={1.3 * invS}
                  strokeDasharray={`${5 * invS} ${3 * invS}`}
                  strokeDashoffset={clipped.startDist > 0 ? -(clipped.startDist % dashPeriod) : undefined}
                  pointerEvents="none"
                />
              )
            })}
            {alignGuides.ys.map(gy => {
              const ySvg = dieH - gy
              const clipped = clipSegmentToRect(-30 * invS, ySvg, dieW + 30 * invS, ySvg, clipRect)
              if (!clipped) return null
              const dashPeriod = 8 * invS
              return (
                <line
                  key={`agy-${gy}`}
                  x1={clipped.x1}
                  y1={clipped.y1}
                  x2={clipped.x2}
                  y2={clipped.y2}
                  stroke="#0ea5e9"
                  strokeWidth={1.3 * invS}
                  strokeDasharray={`${5 * invS} ${3 * invS}`}
                  strokeDashoffset={clipped.startDist > 0 ? -(clipped.startDist % dashPeriod) : undefined}
                  pointerEvents="none"
                />
              )
            })}

            <TopSubblocksSvg
              subblocks={plan.subblocks}
              topPins={plan.top_pins}
              subblockGeomById={subblockGeomById}
              activeSelectionSet={activeSelectionSet}
              busPeerInsts={busPeerInsts}
              collisions={collisions}
              utilByInst={utilByInst}
              macroLayoutsByInst={macroLayoutsByInst}
              layers={layers}
              tool={tool}
              dieH={dieH}
              zoom={zoom}
              effScale={effScale}
              invS={invS}
              stageW={stageSize.w}
              stageH={stageSize.h}
              clipRect={clipRect}
              isDark={isDark}
              onBlockPointerHover={handleBlockPointerHover}
              onClearBlockHover={clearBlockHover}
              onStartMoveSubblock={startMoveSubblock}
            />

            <TopBusesSvg
              visibleBuses={visibleBuses}
              busGeomById={busGeomById}
              busTrackPitchUm={busTrackPitchUm}
              layers={layers}
              tool={tool}
              focusConnectedOnly={focusConnectedOnly}
              selectedInst={selectedInst}
              selectedBusId={selectedBusId}
              hoveredBusId={hoveredBusId}
              onSelectBusId={onSelectBusId}
              onHoverBusId={onHoverBusId}
              dieH={dieH}
              dieFill={dieFill}
              effScale={effScale}
              invS={invS}
              clipRect={clipRect}
              isDark={isDark}
            />

            <TopSubblockLabelsSvg
              subblocks={plan.subblocks}
              subblockGeomById={subblockGeomById}
              utilByInst={utilByInst}
              macroLayoutsByInst={macroLayoutsByInst}
              layers={layers}
              dieH={dieH}
              dieFill={dieFill}
              effScale={effScale}
              invS={invS}
              viewRect={viewRect}
              isDark={isDark}
            />

            <TopBusLabelsSvg
              visibleBuses={visibleBuses}
              busLabelLayout={busLabelLayout}
              busTrackPitchUm={busTrackPitchUm}
              layers={layers}
              tool={tool}
              focusConnectedOnly={focusConnectedOnly}
              selectedInst={selectedInst}
              selectedBusId={selectedBusId}
              hoveredBusId={hoveredBusId}
              labelScale={labelScale}
              effScale={effScale}
              clipRect={clipRect}
              isDark={isDark}
            />

            <TopPolygonHandlesSvg
              tool={tool}
              activeSelectionCount={activeSelectionSet.size}
              selectedSb={selectedSb}
              dieH={dieH}
              effScale={effScale}
              invS={invS}
              clipRect={clipRect}
              clientToWorld={clientToWorld}
              onStartResizeSubblock={startResizeSubblock}
              onStartDragPolyEdge={startDragPolyEdge}
              onStartDragPolyVertex={startDragPolyVertex}
              onInsertVertex={handleInsertVertexAction}
              onOpenEdgeContextMenu={openEdgeContextMenu}
              onOpenVertexContextMenu={openVertexContextMenu}
            />

            {/* Live Drag / Resize Utilization HUD */}
            {liveHud && liveHudSb && liveHudUtil && (() => {
              const hasOverflow = Boolean(liveHudMacroLayout && liveHudMacroLayout.overflowCount > 0)
              const uStr =
                hasOverflow && liveHudMacroLayout
                  ? t('매크로 {{overflowCount}}/{{count}}개 배치 불가!', { overflowCount: liveHudMacroLayout.overflowCount, count: liveHudMacroLayout.totalCount })
                  : liveHudUtil.stdUtilPct !== null && liveHudUtil.stdUtilPct < 999
                    ? `Std ${liveHudUtil.stdUtilPct.toFixed(1)}% · Tot ${liveHudUtil.totalUtilPct?.toFixed(1) ?? '—'}%`
                    : t('Macro 면적 초과!')
              const statusNote = liveHud.note
                ? ` · ${liveHud.note}`
                : !hasOverflow && liveHudMacroLayout && !liveHudMacroLayout.isExactDb && liveHudMacroLayout.relocatedCount > 0
                  ? ` ${t('· 매크로 {{count}}개 자동배치', { count: liveHudMacroLayout.totalCount })}`
                  : ''
              const txt = `${liveHudSb.width.toFixed(0)} × ${liveHudSb.height.toFixed(0)} µm | ${uStr}${statusNote}`
              const wPx = Math.max(175, txt.length * 6.4 + 22)
              const hPx = 24
              const cx = liveHud.x
              const topY = dieH - liveHud.y - (hPx + 10) * invS
              const hudFill = hasOverflow
                ? '#dc2626'
                : liveHud.isAutoL
                  ? '#0284c7'
                  : liveHud.isClamped
                    ? '#d97706'
                    : utilSeverityColor(liveHudUtil.severity)
              return (
                <g pointerEvents="none" data-testid="top-live-hud" transform={`translate(${cx} ${topY}) scale(${invS})`}>
                  <rect
                    x={-wPx * 0.5}
                    y={0}
                    width={wPx}
                    height={hPx}
                    rx={5}
                    fill={hudFill}
                    stroke="#ffffff"
                    strokeWidth={1.4}
                  />
                  <text
                    x={0}
                    y={15.5}
                    textAnchor="middle"
                    fontSize={10}
                    fontWeight={700}
                    fill="#ffffff"
                  >
                    {txt}
                  </text>
                </g>
              )
            })()}

            {/* Shared EDA Measurement Rulers */}
            {(computedRulers.length > 0 || draftComputed || rulerSnapPreview) && (
              <g transform={`translate(0, ${dieH})`}>
                <RulerOverlay
                  computedRulers={computedRulers}
                  draftComputed={draftComputed}
                  rulerSnapPreview={rulerSnapPreview}
                  chopHover={null}
                  chopBox={null}
                  tool={tool === 'ruler' ? 'ruler' : tool === 'place' || tool === 'polygon' ? 'sandbox' : 'inspect'}
                  rulerSubMode="measure"
                  k={invS}
                  px={n => n * invS}
                  screen={(x, y) => `translate(${x} ${y}) scale(${invS})`}
                  commitRulers={onRulersChange}
                  clipRect={rulerClipRect}
                />
              </g>
            )}
          </g>
        </svg>

        <TopFloorplanHoverPopover popoverRef={popoverRef} data={hoverPopoverData} />

        <TopCanvasContextMenu
          contextMenu={contextMenu}
          subblocks={plan.subblocks}
          activeSelectionSet={activeSelectionSet}
          onClose={() => setContextMenu(null)}
          onOrientTargetBlocks={orientTargetBlocks}
          onToggleLockTargetBlocks={toggleLockTargetBlocks}
          onInsertVertex={handleInsertVertexAction}
          onCarveCorner={handleCarveCornerAction}
          onRemoveVertex={handleRemoveVertexAction}
          onResetRect={handleResetRectAction}
        />
      </div>
      <TopFloorplanCanvasFooter
        tool={tool}
        readoutRef={readoutRef}
        dieW={dieW}
        dieH={dieH}
        zoom={zoom}
      />
    </div>
  )
}
