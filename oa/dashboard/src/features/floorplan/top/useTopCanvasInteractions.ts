import { shortcutKey } from '@/lib/shortcuts'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react'
import { clamp, round1 } from '@/lib/math'
import type { RulerDraftState } from '../canvas/useRulerToolState'
import {
  applyMacroOrientOp,
  flipOrientX,
  flipOrientY,
  orientedSize,
  rotateOrient90,
  rotateOrientCw90,
  type MacroOrientOp,
  type Orient,
} from '../floorplanApi'
import {
  expandChannelRuler,
  resolveRulerEnd,
  snapRulerPoint,
  type RulerDragGuide,
  type RulerItem,
  type RulerObstacle,
  type RulerSnapResult,
} from '../rulerGeometry'
import {
  nudgeTopSubblocks,
  orientTopSubblocks,
  toggleLockTopSubblocks,
  type TopCanvasTool,
} from '../topCanvasHelpers'
import {
  resizeBusLinksForSubblock,
  subblockWorldBbox,
  transformWorldToLocal,
  type TopFloorplanPlan,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from '../topFloorplan'
import {
  carveCornerNotchWithMacroClamp,
  countCornerVertices,
  getSubblockLocalPolygon,
  insertPolygonEdgeVertex,
  isCollinearVertex,
  movePolygonEdgeWithMacroClamp,
  movePolygonVertexWithMacroClamp,
  removePolygonVertex,
  resetSubblockToRectangle,
  resizeSubblockWithMacroGuard,
  type CornerKey,
  type ResizeHandleKey,
} from '../topFloorplanPolygon'
import type { PolygonContextMenuState } from './TopCanvasContextMenu'
import { useTranslation } from 'react-i18next'

export interface TopDragState {
  kind: 'pan' | 'move' | 'resize' | 'poly-edge' | 'poly-vertex' | 'marquee' | 'ruler'
  pointerId: number
  startClientX: number
  startClientY: number
  startPanX: number
  startPanY: number
  instName?: string
  handle?: ResizeHandleKey
  edgeIndex?: number
  vertexIndex?: number
  origSb?: TopSubblockEntry
  origWorldBbox?: [number, number, number, number]
  multiOrigins?: Map<string, { llx: number; lly: number }>
  additive?: boolean
  clearOnClick?: boolean
  contextBlockInst?: string
  rulerX1?: number
  rulerY1?: number
  moved: boolean
}

export interface TopLiveHudState {
  inst: string
  x: number
  y: number
  note?: string
  isClamped?: boolean
  isAutoL?: boolean
}

function snapValue(v: number, grid: number): number {
  if (grid <= 0) return round1(v)
  return Math.round(v / grid) * grid
}

export function useTopCanvasInteractions(params: {
  planRef: MutableRefObject<TopFloorplanPlan>
  bundlesByFpId: Record<string, TopSubblockBundle>
  stageRef: MutableRefObject<HTMLDivElement | null>
  stageSizeRef: MutableRefObject<{ w: number; h: number }>
  marqueeRef: MutableRefObject<HTMLDivElement | null>
  readoutRef: MutableRefObject<HTMLSpanElement | null>
  dieW: number
  dieH: number
  effScale: number
  originScreenX: number
  originScreenY: number
  panX: number
  panY: number
  setView: Dispatch<SetStateAction<{ zoom: number; panX: number; panY: number }>>
  fitView: () => void
  tool: TopCanvasTool
  onToolChange: (next: TopCanvasTool) => void
  snapEnabled: boolean
  snapGrid: number
  autoCarveL: boolean
  selectedInst: string
  onSelectInst: (inst: string) => void
  activeSelectionSet: ReadonlySet<string>
  anySelectedUnlocked: boolean
  onSelectedSetChange: (next: Set<string>, primary?: string) => void
  selectedBusId: string
  onSelectBusId: (busId: string) => void
  rulers: RulerItem[]
  onRulersChange: Dispatch<SetStateAction<RulerItem[]>>
  rulerObstacles: RulerObstacle[]
  rulerAutoChop: boolean
  rulerChannelsOnly: boolean
  rulerDraft: RulerDraftState | null
  setRulerDraft: Dispatch<SetStateAction<RulerDraftState | null>>
  setRulerSnapPreview: Dispatch<SetStateAction<RulerSnapResult | null>>
  rulerGuideRef: MutableRefObject<RulerDragGuide>
  makeRulerId: () => string
  resetRulerDraft: () => void
  isFullscreen: boolean
  onToggleFullscreen: () => void
  onPreviewPlanChange: (next: TopFloorplanPlan) => void
  onCommitPlanChange: (next: TopFloorplanPlan) => void
  onUndo: () => void
  onRedo: () => void
  onNotify?: (msg: string) => void
  embeddedReadOnly: boolean
  onClearHover: () => void
}) {
  const { t } = useTranslation()
  const {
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
    onClearHover,
  } = params

  const spaceRef = useRef(false)
  const dragRef = useRef<TopDragState | null>(null)
  const basePlanBeforeDragRef = useRef<TopFloorplanPlan | null>(null)

  const [contextMenu, setContextMenu] = useState<PolygonContextMenuState | null>(null)
  const [liveHud, setLiveHud] = useState<TopLiveHudState | null>(null)
  const [alignGuides, setAlignGuides] = useState<{ xs: number[]; ys: number[] }>({ xs: [], ys: [] })

  const hideMarquee = useCallback(() => {
    if (marqueeRef.current) marqueeRef.current.style.display = 'none'
  }, [marqueeRef])

  // Native non-passive wheel listener: prevents outer page scroll and coalesces high-frequency wheel events per animation frame.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    let rafId: number | null = null
    let pendingFactor = 1
    let pendingMx = 0
    let pendingMy = 0
    const flushWheel = () => {
      rafId = null
      const factor = pendingFactor
      const mx = pendingMx
      const my = pendingMy
      pendingFactor = 1
      if (factor === 1) return
      const cx = stageSizeRef.current.w * 0.5
      const cy = stageSizeRef.current.h * 0.5
      setView(prev => {
        const nextZoom = clamp(prev.zoom * factor, 0.25, 2000)
        if (nextZoom === prev.zoom) return prev
        const ratio = nextZoom / prev.zoom
        return {
          zoom: nextZoom,
          panX: mx - cx - (mx - cx - prev.panX) * ratio,
          panY: my - cy - (my - cy - prev.panY) * ratio,
        }
      })
    }
    const onWheel = (e: WheelEvent) => {
      if ((e.target as Element | null)?.closest('.fp-top-context-menu')) return
      e.preventDefault()
      if (e.deltaY === 0) return
      const rect = stage.getBoundingClientRect()
      pendingMx = e.clientX - rect.left
      pendingMy = e.clientY - rect.top
      const deltaPx = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY
      const sensitivity = e.shiftKey ? 0.0028 : 0.0015
      const stepFactor = clamp(Math.exp(-deltaPx * sensitivity), 0.65, 1.54)
      pendingFactor *= stepFactor
      if (rafId === null) {
        rafId = requestAnimationFrame(flushWheel)
      }
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      stage.removeEventListener('wheel', onWheel)
      if (rafId !== null) cancelAnimationFrame(rafId)
    }
  }, [stageRef, stageSizeRef, setView])

  const clientToWorld = useCallback(
    (clientX: number, clientY: number): [number, number] => {
      const rect = stageRef.current?.getBoundingClientRect()
      if (!rect) return [0, 0]
      const mx = clientX - rect.left
      const my = clientY - rect.top
      const wx = (mx - originScreenX) / effScale
      const wy = dieH - (my - originScreenY) / effScale
      return [wx, wy]
    },
    [stageRef, originScreenX, originScreenY, effScale, dieH],
  )

  const startPan = (e: ReactPointerEvent, clearOnClick = false) => {
    onClearHover()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    dragRef.current = {
      kind: 'pan',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      clearOnClick,
      moved: false,
    }
  }

  const startMoveSubblock = (e: ReactPointerEvent, sb: TopSubblockEntry) => {
    onClearHover()
    if (tool === 'ruler') return
    if (e.button === 2) {
      e.stopPropagation()
      ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
      dragRef.current = {
        kind: 'pan',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: panX,
        startPanY: panY,
        clearOnClick: false,
        contextBlockInst: sb.inst_name,
        moved: false,
      }
      return
    }
    if (e.button === 1 || spaceRef.current) {
      e.stopPropagation()
      startPan(e)
      return
    }
    e.stopPropagation()
    setContextMenu(null)
    const additive = e.shiftKey || e.ctrlKey || e.metaKey
    let nextSel = new Set(activeSelectionSet)
    if (additive) {
      if (nextSel.has(sb.inst_name)) {
        nextSel.delete(sb.inst_name)
      } else {
        nextSel.add(sb.inst_name)
      }
      const nextPrimary = nextSel.has(sb.inst_name)
        ? sb.inst_name
        : Array.from(nextSel)[0] || ''
      onSelectedSetChange(nextSel, nextPrimary)
      return
    }
    if (!nextSel.has(sb.inst_name)) {
      nextSel = new Set([sb.inst_name])
      onSelectedSetChange(nextSel, sb.inst_name)
    } else if (selectedInst !== sb.inst_name) {
      onSelectInst(sb.inst_name)
    }
    if (tool === 'inspect' || tool === 'bus' || sb.locked) return
    const movableOrigins = new Map<string, { llx: number; lly: number }>()
    for (const s of planRef.current.subblocks) {
      if (nextSel.has(s.inst_name) && !s.locked) {
        movableOrigins.set(s.inst_name, { llx: s.llx, lly: s.lly })
      }
    }
    if (movableOrigins.size === 0) return
    ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
    basePlanBeforeDragRef.current = planRef.current
    dragRef.current = {
      kind: 'move',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      instName: sb.inst_name,
      origSb: sb,
      origWorldBbox: subblockWorldBbox(sb),
      multiOrigins: movableOrigins,
      moved: false,
    }
  }

  const beginSubblockPointerDrag = (
    e: ReactPointerEvent,
    sb: TopSubblockEntry,
    extra: Pick<TopDragState, 'kind' | 'handle' | 'edgeIndex' | 'vertexIndex'>,
  ) => {
    onClearHover()
    if (tool !== 'place' && tool !== 'polygon') return
    if (e.button !== 0) return
    e.stopPropagation()
    setContextMenu(null)
    if (sb.locked || sb.kind !== 'subblock') return
    ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
    basePlanBeforeDragRef.current = planRef.current
    dragRef.current = {
      ...extra,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      instName: sb.inst_name,
      origSb: sb,
      origWorldBbox: subblockWorldBbox(sb),
      moved: false,
    }
  }

  const startResizeSubblock = (e: ReactPointerEvent, sb: TopSubblockEntry, handle: ResizeHandleKey) =>
    beginSubblockPointerDrag(e, sb, { kind: 'resize', handle })

  const startDragPolyEdge = (e: ReactPointerEvent, sb: TopSubblockEntry, edgeIndex: number) =>
    beginSubblockPointerDrag(e, sb, { kind: 'poly-edge', edgeIndex })

  const startDragPolyVertex = (e: ReactPointerEvent, sb: TopSubblockEntry, vertexIndex: number) =>
    beginSubblockPointerDrag(e, sb, { kind: 'poly-vertex', vertexIndex })

  const openEdgeContextMenu = (e: ReactMouseEvent, sb: TopSubblockEntry, edgeIndex: number) => {
    e.preventDefault()
    e.stopPropagation()
    if ((tool !== 'place' && tool !== 'polygon') || sb.locked || sb.kind !== 'subblock') return
    onSelectInst(sb.inst_name)
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return
    const [wx, wy] = clientToWorld(e.clientX, e.clientY)
    const [lu, lv] = transformWorldToLocal(wx, wy, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
    const localPoly = getSubblockLocalPolygon(sb)
    const corners: { key: CornerKey; pt: [number, number] }[] = [
      { key: 'sw', pt: [0, 0] },
      { key: 'se', pt: [sb.width, 0] },
      { key: 'ne', pt: [sb.width, sb.height] },
      { key: 'nw', pt: [0, sb.height] },
    ]
    let suggestedCorner: CornerKey | null = null
    let bestD = Infinity
    for (const c of corners) {
      const intact = localPoly.some(([px, py]) => Math.hypot(px - c.pt[0], py - c.pt[1]) <= 0.5)
      if (!intact) continue
      const d = Math.hypot(lu - c.pt[0], lv - c.pt[1])
      if (d < bestD) {
        bestD = d
        suggestedCorner = c.key
      }
    }
    const menuW = 228
    const menuH = 148
    const x = Math.max(8, Math.min(rect.width - menuW - 8, e.clientX - rect.left))
    const y = Math.max(8, Math.min(rect.height - menuH - 8, e.clientY - rect.top))
    setContextMenu({
      x,
      y,
      instName: sb.inst_name,
      kind: 'edge',
      edgeIndex,
      clickLocalU: lu,
      clickLocalV: lv,
      suggestedCorner,
      isPolygon: localPoly.length > 4 || Boolean(sb.polygon && sb.polygon.length > 4),
    })
  }

  const openVertexContextMenu = (e: ReactMouseEvent, sb: TopSubblockEntry, vertexIndex: number) => {
    e.preventDefault()
    e.stopPropagation()
    if ((tool !== 'place' && tool !== 'polygon') || sb.locked || sb.kind !== 'subblock') return
    onSelectInst(sb.inst_name)
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return
    const localPoly = getSubblockLocalPolygon(sb)
    const collinear = isCollinearVertex(localPoly, vertexIndex)
    const canRemove = collinear || countCornerVertices(localPoly) > 4
    const menuW = 216
    const menuH = 112
    const x = Math.max(8, Math.min(rect.width - menuW - 8, e.clientX - rect.left))
    const y = Math.max(8, Math.min(rect.height - menuH - 8, e.clientY - rect.top))
    setContextMenu({
      x,
      y,
      instName: sb.inst_name,
      kind: 'vertex',
      vertexIndex,
      isCollinear: collinear,
      canRemoveVertex: canRemove,
      isPolygon: localPoly.length > 4 || Boolean(sb.polygon && sb.polygon.length > 4),
    })
  }

  const openBlockContextMenu = (clientX: number, clientY: number, sb: TopSubblockEntry) => {
    onClearHover()
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return
    const localPoly = getSubblockLocalPolygon(sb)
    const menuW = 248
    const menuH = 330
    const x = Math.max(8, Math.min(rect.width - menuW - 8, clientX - rect.left))
    const y = Math.max(8, Math.min(rect.height - menuH - 8, clientY - rect.top))
    setContextMenu({
      x,
      y,
      instName: sb.inst_name,
      kind: 'block',
      isPolygon: sb.kind === 'subblock' && (localPoly.length > 4 || Boolean(sb.polygon && sb.polygon.length > 4)),
    })
  }

  const commitSubblockGeometry = (prevSb: TopSubblockEntry, nextSb: TopSubblockEntry) => {
    let nextLinks = planRef.current.bus_links
    if (Math.abs(nextSb.width - prevSb.width) > 1e-4 || Math.abs(nextSb.height - prevSb.height) > 1e-4) {
      nextLinks = resizeBusLinksForSubblock(nextLinks, nextSb.inst_name, prevSb.width, prevSb.height, nextSb.width, nextSb.height)
    }
    const nextSubblocks = planRef.current.subblocks.map(s => (s.inst_name === prevSb.inst_name ? nextSb : s))
    onCommitPlanChange({ ...planRef.current, subblocks: nextSubblocks, bus_links: nextLinks })
  }

  const handleInsertVertexAction = (sb: TopSubblockEntry, edgeIndex: number, clickU: number, clickV: number) => {
    const res = insertPolygonEdgeVertex(sb, edgeIndex, clickU, clickV, snapGrid)
    if (!res) {
      onNotify?.(t('변이 너무 짧아 꼭짓점을 추가할 수 없습니다.'))
      return
    }
    commitSubblockGeometry(sb, res.subblock)
    onToolChange('polygon')
    onNotify?.(t('{{instName}} 변에 꼭짓점을 추가했습니다. 분할된 변을 안팎으로 드래그해 L자/계단형으로 조정하세요.', { instName: sb.inst_name }))
  }

  const handleRemoveVertexAction = (sb: TopSubblockEntry, vertexIndex: number) => {
    const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
    const res = removePolygonVertex(sb, vertexIndex, bundle)
    if (!res.subblock) {
      onNotify?.(res.reason || t('이 꼭짓점을 제거할 수 없습니다.'))
      return
    }
    commitSubblockGeometry(sb, res.subblock)
    onNotify?.(t('{{instName}} 꼭짓점을 제거했습니다.', { instName: sb.inst_name }))
  }

  const handleCarveCornerAction = (sb: TopSubblockEntry, corner: CornerKey) => {
    const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
    const res = carveCornerNotchWithMacroClamp(sb, corner, bundle, snapGrid)
    if (!res.subblock) {
      onNotify?.(res.reason || t('이 코너를 L자로 깎을 수 없습니다.'))
      return
    }
    commitSubblockGeometry(sb, res.subblock)
    onToolChange('polygon')
    onNotify?.(t('{{instName}} 코너를 L자로 깎았습니다. 변·코너 핸들을 드래그해 세밀하게 조정하세요.', { instName: sb.inst_name }))
  }

  const handleResetRectAction = (sb: TopSubblockEntry) => {
    const nextSb = resetSubblockToRectangle(sb)
    commitSubblockGeometry(sb, nextSb)
    onNotify?.(t('{{instName}} 외곽을 직사각형으로 복원했습니다.', { instName: sb.inst_name }))
  }

  const handlePointerMove = (e: ReactPointerEvent) => {
    if (readoutRef.current) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      readoutRef.current.textContent = `${wx.toFixed(1)}, ${wy.toFixed(1)}`
    }

    const drag = dragRef.current
    const umPerPx = 1 / Math.max(effScale, 1e-4)

    if (tool === 'ruler' && !drag) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const thresholdUm = Math.max(8, 12 * umPerPx)
      if (rulerDraft && rulerDraft.clickMode) {
        const res = resolveRulerEnd(
          rulerDraft.x1,
          rulerDraft.y1,
          wx,
          wy,
          umPerPx,
          !e.shiftKey,
          snapEnabled && !e.altKey,
          rulerObstacles,
          rulers,
          thresholdUm,
          rulerGuideRef.current,
        )
        rulerGuideRef.current = res.nextGuide
        setRulerDraft(prev => (prev ? { ...prev, x2: res.x, y2: res.y, manhattan: res.manhattan } : null))
        setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      } else {
        const snap = snapRulerPoint(wx, wy, rulerObstacles, rulers, thresholdUm, snapEnabled && !e.altKey)
        setRulerSnapPreview(snap.snapped ? snap : null)
      }
      return
    }

    if (!drag || drag.pointerId !== e.pointerId) return
    const dxPx = e.clientX - drag.startClientX
    const dyPx = e.clientY - drag.startClientY
    if (!drag.moved && Math.hypot(dxPx, dyPx) < 3) return
    drag.moved = true

    if (drag.kind === 'pan') {
      setView(prev => ({ ...prev, panX: drag.startPanX + dxPx, panY: drag.startPanY + dyPx }))
      return
    }

    if (drag.kind === 'marquee') {
      const rect = stageRef.current?.getBoundingClientRect()
      const box = marqueeRef.current
      if (rect && box) {
        const x1 = drag.startClientX - rect.left
        const y1 = drag.startClientY - rect.top
        const x2 = e.clientX - rect.left
        const y2 = e.clientY - rect.top
        box.style.display = 'block'
        box.style.left = `${Math.min(x1, x2)}px`
        box.style.top = `${Math.min(y1, y2)}px`
        box.style.width = `${Math.abs(x2 - x1)}px`
        box.style.height = `${Math.abs(y2 - y1)}px`
      }
      return
    }

    if (drag.kind === 'ruler' && drag.rulerX1 !== undefined && drag.rulerY1 !== undefined) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const thresholdUm = Math.max(8, 12 * umPerPx)
      const res = resolveRulerEnd(
        drag.rulerX1,
        drag.rulerY1,
        wx,
        wy,
        umPerPx,
        !e.shiftKey,
        snapEnabled && !e.altKey,
        rulerObstacles,
        rulers,
        thresholdUm,
        rulerGuideRef.current,
      )
      rulerGuideRef.current = res.nextGuide
      setRulerDraft({
        x1: drag.rulerX1,
        y1: drag.rulerY1,
        x2: res.x,
        y2: res.y,
        manhattan: res.manhattan,
        clickMode: false,
      })
      setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      return
    }

    const dxUm = dxPx / effScale
    const dyUm = -dyPx / effScale
    const curPlan = planRef.current
    const orig = drag.origSb
    const origBox = drag.origWorldBbox
    if (!orig || !origBox) return

    if (drag.kind === 'move') {
      const movingSet = drag.multiOrigins
      const useMagnetSnap = snapEnabled && !e.altKey
      const useGrid = e.altKey ? 0 : snapGrid
      let nextLlx = snapValue(orig.llx + dxUm, useGrid)
      let nextLly = snapValue(orig.lly + dyUm, useGrid)
      const [ow, oh] = orientedSize(orig.width, orig.height, orig.orient)

      const guideXs: number[] = []
      const guideYs: number[] = []
      if (useMagnetSnap) {
        const snapTol = Math.max(8, 12 / effScale)
        const targetXs = [0, dieW]
        const targetYs = [0, dieH]
        for (const other of curPlan.subblocks) {
          if (other.inst_name === orig.inst_name || movingSet?.has(other.inst_name)) continue
          const [ox0, oy0, ox1, oy1] = subblockWorldBbox(other)
          targetXs.push(ox0, ox1)
          targetYs.push(oy0, oy1)
        }
        for (const tx of targetXs) {
          if (Math.abs(nextLlx - tx) <= snapTol) {
            nextLlx = tx
            guideXs.push(tx)
            break
          }
          if (Math.abs(nextLlx + ow - tx) <= snapTol) {
            nextLlx = tx - ow
            guideXs.push(tx)
            break
          }
        }
        for (const ty of targetYs) {
          if (Math.abs(nextLly - ty) <= snapTol) {
            nextLly = ty
            guideYs.push(ty)
            break
          }
          if (Math.abs(nextLly + oh - ty) <= snapTol) {
            nextLly = ty - oh
            guideYs.push(ty)
            break
          }
        }
      }
      setAlignGuides({ xs: guideXs, ys: guideYs })
      const deltaX = round1(nextLlx - orig.llx)
      const deltaY = round1(nextLly - orig.lly)
      const nextSubblocks = curPlan.subblocks.map(s => {
        const basePos = movingSet?.get(s.inst_name)
        if (!basePos) return s
        return {
          ...s,
          llx: round1(basePos.llx + deltaX),
          lly: round1(basePos.lly + deltaY),
        }
      })
      onPreviewPlanChange({ ...curPlan, subblocks: nextSubblocks })
      setLiveHud({ inst: orig.inst_name, x: nextLlx + ow * 0.5, y: nextLly + oh })
      return
    }

    if (drag.kind === 'resize' && drag.handle) {
      let [x0, y0, x1, y1] = origBox
      const minSpan = 40
      const h = drag.handle
      if (h.includes('w')) x0 = Math.min(x1 - minSpan, snapValue(x0 + dxUm, snapGrid))
      if (h.includes('e')) x1 = Math.max(x0 + minSpan, snapValue(x1 + dxUm, snapGrid))
      if (h.includes('s')) y0 = Math.min(y1 - minSpan, snapValue(y0 + dyUm, snapGrid))
      if (h.includes('n')) y1 = Math.max(y0 + minSpan, snapValue(y1 + dyUm, snapGrid))

      const bundle = orig.mode === 'real_db' && orig.bound_fp_version_id ? bundlesByFpId[orig.bound_fp_version_id] : undefined
      const guarded = resizeSubblockWithMacroGuard(orig, h, x0, y0, x1, y1, bundle, { autoCarveL, snapGrid })
      const resized = guarded.subblock
      const baseLinks = basePlanBeforeDragRef.current?.bus_links ?? curPlan.bus_links
      const nextLinks = resizeBusLinksForSubblock(baseLinks, orig.inst_name, orig.width, orig.height, resized.width, resized.height)
      const nextSubblocks = curPlan.subblocks.map(s => (s.inst_name === orig.inst_name ? resized : s))
      onPreviewPlanChange({ ...curPlan, subblocks: nextSubblocks, bus_links: nextLinks })
      const [rx0, , rx1, ry1] = subblockWorldBbox(resized)
      setLiveHud({
        inst: orig.inst_name,
        x: (rx0 + rx1) * 0.5,
        y: ry1,
        note: guarded.clampReason,
        isClamped: guarded.clamped,
        isAutoL: guarded.autoCarvedL,
      })
      return
    }

    if (drag.kind === 'poly-edge' && drag.edgeIndex !== undefined) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const [lu, lv] = transformWorldToLocal(wx, wy, orig.width, orig.height, orig.orient, orig.llx, orig.lly)
      const localPoly = getSubblockLocalPolygon(orig)
      const a = localPoly[drag.edgeIndex]
      const b = localPoly[(drag.edgeIndex + 1) % localPoly.length]
      const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
      const targetCoord = snapValue(isVert ? lu : lv, snapGrid)
      const bundle = orig.mode === 'real_db' && orig.bound_fp_version_id ? bundlesByFpId[orig.bound_fp_version_id] : undefined
      const moved = movePolygonEdgeWithMacroClamp(orig, drag.edgeIndex, targetCoord, bundle, snapGrid)
      const nextSb = moved.subblock
      const baseLinks = basePlanBeforeDragRef.current?.bus_links ?? curPlan.bus_links
      const nextLinks = resizeBusLinksForSubblock(baseLinks, orig.inst_name, orig.width, orig.height, nextSb.width, nextSb.height)
      const nextSubblocks = curPlan.subblocks.map(s => (s.inst_name === orig.inst_name ? nextSb : s))
      onPreviewPlanChange({ ...curPlan, subblocks: nextSubblocks, bus_links: nextLinks })
      const [rx0, , rx1, ry1] = subblockWorldBbox(nextSb)
      setLiveHud({
        inst: orig.inst_name,
        x: (rx0 + rx1) * 0.5,
        y: ry1,
        note: moved.clampReason,
        isClamped: moved.clamped,
      })
      return
    }

    if (drag.kind === 'poly-vertex' && drag.vertexIndex !== undefined) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const [lu, lv] = transformWorldToLocal(wx, wy, orig.width, orig.height, orig.orient, orig.llx, orig.lly)
      const bundle = orig.mode === 'real_db' && orig.bound_fp_version_id ? bundlesByFpId[orig.bound_fp_version_id] : undefined
      const moved = movePolygonVertexWithMacroClamp(orig, drag.vertexIndex, snapValue(lu, snapGrid), snapValue(lv, snapGrid), bundle)
      const nextSb = moved.subblock
      const baseLinks = basePlanBeforeDragRef.current?.bus_links ?? curPlan.bus_links
      const nextLinks = resizeBusLinksForSubblock(baseLinks, orig.inst_name, orig.width, orig.height, nextSb.width, nextSb.height)
      const nextSubblocks = curPlan.subblocks.map(s => (s.inst_name === orig.inst_name ? nextSb : s))
      onPreviewPlanChange({ ...curPlan, subblocks: nextSubblocks, bus_links: nextLinks })
      const [rx0, , rx1, ry1] = subblockWorldBbox(nextSb)
      setLiveHud({
        inst: orig.inst_name,
        x: (rx0 + rx1) * 0.5,
        y: ry1,
        note: moved.clampReason,
        isClamped: moved.clamped,
      })
    }
  }

  const handlePointerUp = (e: ReactPointerEvent) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    setAlignGuides({ xs: [], ys: [] })
    setLiveHud(null)
    if (drag.kind === 'pan') {
      if (!drag.moved && drag.contextBlockInst) {
        const sb = planRef.current.subblocks.find(s => s.inst_name === drag.contextBlockInst)
        if (sb) {
          if (!activeSelectionSet.has(sb.inst_name)) {
            onSelectedSetChange(new Set([sb.inst_name]), sb.inst_name)
          } else if (selectedInst !== sb.inst_name) {
            onSelectInst(sb.inst_name)
          }
          if (!embeddedReadOnly) openBlockContextMenu(e.clientX, e.clientY, sb)
        }
      } else if (!drag.moved && drag.clearOnClick) {
        onSelectedSetChange(new Set(), '')
        onSelectBusId('')
      }
      basePlanBeforeDragRef.current = null
      return
    }
    if (drag.kind === 'marquee') {
      hideMarquee()
      if (!drag.moved) {
        if (!drag.additive) {
          onSelectedSetChange(new Set(), '')
          onSelectBusId('')
        }
      } else {
        const [wx1, wy1] = clientToWorld(drag.startClientX, drag.startClientY)
        const [wx2, wy2] = clientToWorld(e.clientX, e.clientY)
        const rx0 = Math.min(wx1, wx2)
        const rx1 = Math.max(wx1, wx2)
        const ry0 = Math.min(wy1, wy2)
        const ry1 = Math.max(wy1, wy2)
        const hits = planRef.current.subblocks.filter(sb => {
          const [bx0, by0, bx1, by1] = subblockWorldBbox(sb)
          return bx1 >= rx0 && bx0 <= rx1 && by1 >= ry0 && by0 <= ry1
        })
        const nextSel = drag.additive ? new Set(activeSelectionSet) : new Set<string>()
        for (const h of hits) nextSel.add(h.inst_name)
        const primary = hits[0]?.inst_name || Array.from(nextSel)[0] || ''
        onSelectedSetChange(nextSel, primary)
      }
      basePlanBeforeDragRef.current = null
      return
    }
    if (drag.kind === 'ruler' && drag.rulerX1 !== undefined && drag.rulerY1 !== undefined) {
      if (drag.moved && rulerDraft) {
        if (Math.hypot(rulerDraft.x2 - rulerDraft.x1, rulerDraft.y2 - rulerDraft.y1) >= 0.5) {
          onRulersChange(prev => [
            ...prev,
            {
              id: makeRulerId(),
              x1: rulerDraft.x1,
              y1: rulerDraft.y1,
              x2: rulerDraft.x2,
              y2: rulerDraft.y2,
              autoChop: rulerAutoChop,
              channelsOnly: rulerChannelsOnly,
              manhattan: rulerDraft.manhattan,
            },
          ])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      } else {
        setRulerDraft({
          x1: drag.rulerX1,
          y1: drag.rulerY1,
          x2: drag.rulerX1,
          y2: drag.rulerY1,
          clickMode: true,
        })
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      }
      basePlanBeforeDragRef.current = null
      return
    }
    if (
      (drag.kind === 'move' || drag.kind === 'resize' || drag.kind === 'poly-edge' || drag.kind === 'poly-vertex') &&
      drag.moved
    ) {
      onCommitPlanChange(planRef.current)
    }
    basePlanBeforeDragRef.current = null
  }

  const updateSelectedOrient = useCallback(
    (fn: (o: Orient) => Orient) => {
      if (activeSelectionSet.size === 0) return
      const res = orientTopSubblocks(planRef.current, activeSelectionSet, fn)
      if (res.changedCount > 0) onCommitPlanChange(res.plan)
    },
    [activeSelectionSet, onCommitPlanChange, planRef],
  )

  const handleFlipX = useCallback(() => updateSelectedOrient(flipOrientX), [updateSelectedOrient])
  const handleFlipY = useCallback(() => updateSelectedOrient(flipOrientY), [updateSelectedOrient])
  const handleRotateCcw = useCallback(() => updateSelectedOrient(o => rotateOrient90(o)), [updateSelectedOrient])
  const handleRotateCw = useCallback(() => updateSelectedOrient(rotateOrientCw90), [updateSelectedOrient])

  const orientTargetBlocks = useCallback(
    (targets: string[], op: MacroOrientOp, explicitOrient?: Orient) => {
      if (!targets.length) return
      const res = orientTopSubblocks(planRef.current, new Set(targets), o =>
        applyMacroOrientOp(o, op, explicitOrient),
      )
      if (res.changedCount > 0) onCommitPlanChange(res.plan)
    },
    [onCommitPlanChange, planRef],
  )

  const toggleLockTargetBlocks = useCallback(
    (targets: string[]) => {
      if (!targets.length) return
      const res = toggleLockTopSubblocks(planRef.current, new Set(targets))
      if (res.changedCount > 0) onCommitPlanChange(res.plan)
    },
    [onCommitPlanChange, planRef],
  )

  const toggleSelectedLock = useCallback(() => {
    if (activeSelectionSet.size === 0) return
    const res = toggleLockTopSubblocks(planRef.current, activeSelectionSet)
    if (res.changedCount > 0) onCommitPlanChange(res.plan)
  }, [activeSelectionSet, onCommitPlanChange, planRef])

  const handleStageBackgroundPointerDown = (e: ReactPointerEvent) => {
    setContextMenu(null)
    if (tool === 'ruler' && e.button === 0 && !spaceRef.current) {
      e.stopPropagation()
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const umPerPx = 1 / Math.max(effScale, 1e-4)
      const thresholdUm = Math.max(8, 12 * umPerPx)
      if (rulerDraft && rulerDraft.clickMode) {
        const res = resolveRulerEnd(
          rulerDraft.x1,
          rulerDraft.y1,
          wx,
          wy,
          umPerPx,
          !e.shiftKey,
          snapEnabled && !e.altKey,
          rulerObstacles,
          rulers,
          thresholdUm,
          rulerGuideRef.current,
        )
        if (Math.hypot(res.x - rulerDraft.x1, res.y - rulerDraft.y1) >= 0.5) {
          onRulersChange(prev => [
            ...prev,
            {
              id: makeRulerId(),
              x1: rulerDraft.x1,
              y1: rulerDraft.y1,
              x2: res.x,
              y2: res.y,
              autoChop: rulerAutoChop,
              channelsOnly: rulerChannelsOnly,
              manhattan: res.manhattan,
            },
          ])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        return
      }
      const snap = snapRulerPoint(wx, wy, rulerObstacles, rulers, thresholdUm, snapEnabled && !e.altKey)
      const sx = snap.snapped ? snap.x : wx
      const sy = snap.snapped ? snap.y : wy
      ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
      rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      dragRef.current = {
        kind: 'ruler',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: panX,
        startPanY: panY,
        rulerX1: sx,
        rulerY1: sy,
        moved: false,
      }
      return
    }

    if (e.button === 1 || e.button === 2 || e.altKey || spaceRef.current) {
      startPan(e)
      return
    }

    if (tool === 'inspect' || tool === 'bus') {
      if (e.button === 0 && e.shiftKey) {
        ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
        dragRef.current = {
          kind: 'marquee',
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startPanX: panX,
          startPanY: panY,
          additive: true,
          moved: false,
        }
        return
      }
      if (e.button === 0) {
        startPan(e, true)
      }
      return
    }

    if (e.button === 0) {
      ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
      dragRef.current = {
        kind: 'marquee',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: panX,
        startPanY: panY,
        additive: e.shiftKey || e.ctrlKey || e.metaKey,
        moved: false,
      }
    }
  }

  const handleStageDoubleClick = (e: ReactMouseEvent) => {
    if (tool !== 'ruler') return
    const [wx, wy] = clientToWorld(e.clientX, e.clientY)
    const axis: 'x' | 'y' = e.shiftKey ? 'y' : 'x'
    const expanded = expandChannelRuler(wx, wy, axis, [0, 0, dieW, dieH], rulerObstacles, makeRulerId)
    if (expanded) {
      setRulerDraft(null)
      onRulersChange(prev => [...prev, expanded])
    }
  }

  // Space-to-pan + unified Macro Place keyboard shortcuts
  useEffect(() => {
    if (embeddedReadOnly) return
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (
        target?.closest(
          'input:not([type="range"]), textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]',
        )
      ) {
        return
      }
      if (e.code === 'Space' && !e.repeat) {
        spaceRef.current = true
        e.preventDefault()
        return
      }
      if ((e.metaKey || e.ctrlKey) && shortcutKey(e) === 'z') {
        e.preventDefault()
        if (e.shiftKey) onRedo()
        else onUndo()
        return
      }
      if ((e.metaKey || e.ctrlKey) && shortcutKey(e) === 'a') {
        e.preventDefault()
        const allNames = planRef.current.subblocks.map(s => s.inst_name)
        onSelectedSetChange(new Set(allNames), allNames[0] || '')
        return
      }
      if (e.key === 'Escape') {
        if (
          e.defaultPrevented ||
          target?.closest('[role="menu"], [role="menubar"], [role="listbox"], [data-radix-popper-content-wrapper]')
        ) {
          return
        }
        if (contextMenu) {
          setContextMenu(null)
          return
        }
        if (rulerDraft || dragRef.current?.kind === 'ruler') {
          resetRulerDraft()
          if (dragRef.current?.kind === 'ruler') dragRef.current = null
          return
        }
        if (tool !== 'inspect') {
          onToolChange('inspect')
          return
        }
        if (activeSelectionSet.size > 0 || selectedBusId) {
          onSelectedSetChange(new Set(), '')
          onSelectBusId('')
          return
        }
        if (
          isFullscreen &&
          !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]')
        ) {
          onToggleFullscreen()
          return
        }
        return
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (shortcutKey(e) === 'f') {
          fitView()
        } else if (shortcutKey(e) === 'k') {
          if (e.shiftKey) {
            onRulersChange([])
            resetRulerDraft()
          } else {
            onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')
          }
        } else if (shortcutKey(e) === 'r' && (tool === 'place' || tool === 'polygon') && anySelectedUnlocked) {
          updateSelectedOrient(o => (e.shiftKey ? rotateOrient90(o) : rotateOrientCw90(o)))
        } else if (
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'ArrowUp' ||
          e.key === 'ArrowDown'
        ) {
          if ((tool === 'place' || tool === 'polygon') && anySelectedUnlocked && !spaceRef.current) {
            e.preventDefault()
            const step = (snapGrid > 0 ? snapGrid : 5) * (e.shiftKey ? 10 : 1)
            const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
            const dy = e.key === 'ArrowDown' ? -step : e.key === 'ArrowUp' ? step : 0
            const res = nudgeTopSubblocks(planRef.current, activeSelectionSet, dx, dy)
            if (res.movedCount > 0) onCommitPlanChange(res.plan)
          } else {
            e.preventDefault()
            const panStep = e.shiftKey ? 180 : 60
            const dpx = e.key === 'ArrowLeft' ? panStep : e.key === 'ArrowRight' ? -panStep : 0
            const dpy = e.key === 'ArrowUp' ? panStep : e.key === 'ArrowDown' ? -panStep : 0
            setView(prev => ({ ...prev, panX: prev.panX + dpx, panY: prev.panY + dpy }))
          }
        }
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') spaceRef.current = false
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  })

  return {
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
  }
}
