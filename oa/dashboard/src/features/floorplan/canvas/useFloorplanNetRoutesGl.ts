import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type EffectiveMacroBox, type FloorplanScene, type NetRoutePackSummary } from '../floorplanApi'
import type { CellPackStore } from '../cellPack'
import { NetRouteOverlayRenderer } from '../netRouteGl'
import {
  buildDemoNetRouteRenderBuffer,
  fetchNetRouteBinary,
  fetchNetRouteDiffBinary,
  type NetRouteOverlayMode,
  type NetRouteRenderBuffer,
} from '../netRoutePack'
import { PinOverlayRenderer } from '../pinGl'
import type { MatchedNetPin, MatchedNetPinsSummary, PinPackStore } from '../pinPack'
import type { CellKindFilter, CellNamePackStore } from '../cellNamePack'

export interface UseFloorplanNetRoutesGlParams {
  glHibernated: boolean
  glCanvasEpoch: number
  dw: number
  netRouteMode: NetRouteOverlayMode
  vbW: number
  netRouteForceViewport: boolean
  demoMode: boolean
  fpVersionId: string | null
  compareFpVersionId: string | null
  compareHasNetRoutePack: boolean
  netRouteAbortRef: import("react").RefObject<AbortController | null>
  netRouteRendererRef: import("react").RefObject<NetRouteOverlayRenderer | null>
  pinPackRevRafRef: import("react").RefObject<number | null>
  pinRendererRef: import("react").RefObject<PinOverlayRenderer | null>
  netRouteFetchedBoxRef: import("react").RefObject<[number, number, number, number] | null>
  netRouteFetchedViasRef: import("react").RefObject<boolean>
  netRouteClientCacheRef: import("react").RefObject<{ box: [number, number, number, number]; includeVias: boolean; buf: NetRouteRenderBuffer; }[]>
  setNetRouteBuffer: import("react").Dispatch<import("react").SetStateAction<NetRouteRenderBuffer | null>>
  setNetRouteError: import("react").Dispatch<import("react").SetStateAction<string | null>>
  setNetRouteForceViewport: import("react").Dispatch<import("react").SetStateAction<boolean>>
  netRoutePackSummary: NetRoutePackSummary | null
  setNetRouteEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  effectiveMaxZoom: number
  baseW: number
  baseH: number
  setView: import("react").Dispatch<import("react").SetStateAction<{ zoom: number; panX: number; panY: number; }>>
  centerX: number
  centerY: number
  netRouteSearchQuery: string
  netRouteSearchKind: "prefix" | "exact"
  setNetRouteLoading: import("react").Dispatch<import("react").SetStateAction<boolean>>
  pinPackStore: PinPackStore | null
  scene: FloorplanScene
  cellPackStore: CellPackStore | null
  sandbox: { effectiveMacros: EffectiveMacroBox[]; outOfBounds: Set<string>; overlapping: Set<string>; liveBist: import("../floorplanApi").BistGroupSummary[]; changedCount: number; lockedCount: number; }
  authRequest: (<R>(path: string, body?: Record<string, unknown>, plain?: boolean | "blob", signal?: AbortSignal) => Promise<R>) | undefined
  stageSize: { w: number; h: number; }
  netRouteShowVias: boolean
  netRouteEnabled: boolean
  vbX: number
  vbY: number
  vbH: number
  netRouteBuffer: NetRouteRenderBuffer | null
  x0: number
  y0: number
  x1: number
  y1: number
  netRouteDiffTick: number
  netRouteGlCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  netRouteLayerMask: number
  netRouteOpacity: number
  netRouteShowDiffContext: boolean
  isDarkTheme: boolean
  netRouteTelemetryTsRef: import("react").RefObject<number>
  setNetRouteGpuDrawMs: import("react").Dispatch<import("react").SetStateAction<number>>
  cellNamePackStore: CellNamePackStore | null
  cellPackRev: number
  pinPackRev: number
  setFocusedMatchedPinId: import("react").Dispatch<import("react").SetStateAction<string | null>>
  cellKindFilter: CellKindFilter
}

export function useFloorplanNetRoutesGl({
  glHibernated,
  glCanvasEpoch,
  dw,
  netRouteMode,
  vbW,
  netRouteForceViewport,
  demoMode,
  fpVersionId,
  compareFpVersionId,
  compareHasNetRoutePack,
  netRouteAbortRef,
  netRouteRendererRef,
  pinPackRevRafRef,
  pinRendererRef,
  netRouteFetchedBoxRef,
  netRouteFetchedViasRef,
  netRouteClientCacheRef,
  setNetRouteBuffer,
  setNetRouteError,
  setNetRouteForceViewport,
  netRoutePackSummary,
  setNetRouteEnabled,
  effectiveMaxZoom,
  baseW,
  baseH,
  setView,
  centerX,
  centerY,
  netRouteSearchQuery,
  netRouteSearchKind,
  setNetRouteLoading,
  pinPackStore,
  scene,
  cellPackStore,
  sandbox,
  authRequest,
  stageSize,
  netRouteShowVias,
  netRouteEnabled,
  vbX,
  vbY,
  vbH,
  netRouteBuffer,
  x0,
  y0,
  x1,
  y1,
  netRouteDiffTick,
  netRouteGlCanvasRef,
  netRouteLayerMask,
  netRouteOpacity,
  netRouteShowDiffContext,
  isDarkTheme,
  netRouteTelemetryTsRef,
  setNetRouteGpuDrawMs,
  cellNamePackStore,
  cellPackRev,
  pinPackRev,
  setFocusedMatchedPinId,
  cellKindFilter,
}: UseFloorplanNetRoutesGlParams) {
  const netRouteLodMaxWidthUm = Math.min(360, Math.max(120, dw * 0.35))
  const netRouteZoomedOutForAutoLod = netRouteMode === 'viewport' && vbW > netRouteLodMaxWidthUm && !netRouteForceViewport
  const netRouteCanRunDiff = Boolean(demoMode || (fpVersionId && compareFpVersionId && compareHasNetRoutePack))

  const netRouteTelemetryTimerRef = useRef<number | null>(null)
  const pinMatchTimerRef = useRef<number | null>(null)
  const prevPinMatchBufRef = useRef<NetRouteRenderBuffer | null>(null)
  const [settledPinMatchBox, setSettledPinMatchBox] = useState<[number, number, number, number] | null>(null)

  useEffect(() => {
    return () => {
      if (netRouteTelemetryTimerRef.current !== null) {
        window.clearTimeout(netRouteTelemetryTimerRef.current)
        netRouteTelemetryTimerRef.current = null
      }
      if (pinMatchTimerRef.current !== null) {
        window.clearTimeout(pinMatchTimerRef.current)
        pinMatchTimerRef.current = null
      }
      netRouteAbortRef.current?.abort()
      netRouteRendererRef.current?.dispose()
      netRouteRendererRef.current = null
      if (pinPackRevRafRef.current !== null) {
        window.cancelAnimationFrame(pinPackRevRafRef.current)
        pinPackRevRafRef.current = null
      }
      pinRendererRef.current?.dispose()
      pinRendererRef.current = null
    }
  }, [])

  useEffect(() => {
    netRouteAbortRef.current?.abort()
    netRouteFetchedBoxRef.current = null
    netRouteFetchedViasRef.current = false
    netRouteClientCacheRef.current = []
    setNetRouteBuffer(null)
    setNetRouteError(null)
    setNetRouteForceViewport(false)
    if (!netRoutePackSummary) setNetRouteEnabled(false)
  }, [fpVersionId, netRoutePackSummary?.pack_id])

  const focusNetRouteBbox = useCallback((bbox: [number, number, number, number]) => {
    const [bMinX, bMinY, bMaxX, bMaxY] = bbox
    const spanX = Math.max(bMaxX - bMinX, 10)
    const spanY = Math.max(bMaxY - bMinY, 10)
    const targetW = spanX * 1.4
    const targetH = spanY * 1.4
    const nextZoom = Math.min(effectiveMaxZoom, Math.max(1, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (bMinX + bMaxX) * 0.5
    const midY = (bMinY + bMaxY) * 0.5
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }, [effectiveMaxZoom, baseW, baseH, centerX, centerY, setView])

  const runNetRouteSearchImplRef = useRef<(overrideQuery?: string, overrideKind?: 'prefix' | 'exact') => void>(() => {})
  runNetRouteSearchImplRef.current = (overrideQuery?: string, overrideKind?: 'prefix' | 'exact') => {
    const q = (overrideQuery ?? netRouteSearchQuery).trim()
    const kind = overrideKind ?? netRouteSearchKind
    if (!q || !netRoutePackSummary) return
    netRouteAbortRef.current?.abort()
    const ac = new AbortController()
    netRouteAbortRef.current = ac
    setNetRouteLoading(true)
    setNetRouteError(null)

    if (demoMode) {
      const anchorPins = pinPackStore?.sampleAnchorPinsInBbox(scene.die_bbox, cellPackStore, sandbox.effectiveMacros, 48)
      const demoBuf = buildDemoNetRouteRenderBuffer(scene.die_bbox, 'routes', { prefix: q, anchorPins })
      setNetRouteBuffer(demoBuf)
      setNetRouteLoading(false)
      return
    }
    if (!fpVersionId || !authRequest) {
      setNetRouteLoading(false)
      setNetRouteError('인증 클라이언트를 사용할 수 없습니다.')
      return
    }
    const params = kind === 'exact'
      ? { net_names: q.split(/[\s,]+/).filter(Boolean), include_vias: true, max_nets: 2000, max_segments: 200_000 }
      : { net_prefix: q, include_vias: true, max_nets: 5000, max_segments: 200_000 }
    fetchNetRouteBinary(authRequest, fpVersionId, params, ac.signal)
      .then(buf => {
        if (!ac.signal.aborted) {
          setNetRouteBuffer(buf)
          setNetRouteLoading(false)
        }
      })
      .catch(err => {
        if (ac.signal.aborted) return
        setNetRouteError(err instanceof Error ? err.message : '배선 조회 실패')
        setNetRouteLoading(false)
      })
  }
  const runNetRouteSearch = useCallback((overrideQuery?: string, overrideKind?: 'prefix' | 'exact') => {
    runNetRouteSearchImplRef.current(overrideQuery, overrideKind)
  }, [])

  // Request vias from OA server when vias are enabled AND zoomed in enough for WebGL2 to draw them cleanly
  const netRouteViewportPxPerUm = stageSize.w / Math.max(1e-4, vbW)
  const wantViewportVias = netRouteShowVias && (netRouteViewportPxPerUm >= 1.5 || vbW <= netRouteLodMaxWidthUm * 1.1)

  // Viewport auto-LOD debounced loader + client LRU viewport cache
  useEffect(() => {
    if (!netRouteEnabled || !netRoutePackSummary || netRouteMode !== 'viewport') return
    if (netRouteZoomedOutForAutoLod) {
      netRouteAbortRef.current?.abort()
      netRouteFetchedBoxRef.current = null
      netRouteFetchedViasRef.current = false
      setNetRouteBuffer(null)
      setNetRouteLoading(false)
      return
    }
    const cadX0 = vbX
    const cadX1 = vbX + vbW
    const cadY0 = -(vbY + vbH)
    const cadY1 = -vbY

    // Skip server refetch if camera stayed inside the 15% overscanned bbox already in GPU VBO
    // (when the loaded buffer was not truncated, zooming in deeper already has 100% of routes in GPU).
    const prev = netRouteFetchedBoxRef.current
    if (
      prev
      && netRouteBuffer
      && netRouteBuffer.meta.mode === 'routes'
      && (!wantViewportVias || netRouteFetchedViasRef.current)
      && cadX0 >= prev[0] && cadX1 <= prev[2] && cadY0 >= prev[1] && cadY1 <= prev[3]
      && (!netRouteBuffer.truncated || (prev[2] - prev[0]) <= vbW * 2.1)
    ) {
      return
    }

    // Client-side LRU cache hit for instant 0ms pan-back / zoom-in
    const cache = netRouteClientCacheRef.current
    for (let i = 0; i < cache.length; i++) {
      const entry = cache[i]
      const eb = entry.box
      if (
        (!wantViewportVias || entry.includeVias)
        && cadX0 >= eb[0] && cadX1 <= eb[2] && cadY0 >= eb[1] && cadY1 <= eb[3]
        && (!entry.buf.truncated || (eb[2] - eb[0]) <= vbW * 2.1)
      ) {
        netRouteAbortRef.current?.abort()
        if (i > 0) {
          cache.splice(i, 1)
          cache.unshift(entry)
        }
        netRouteFetchedBoxRef.current = entry.box
        netRouteFetchedViasRef.current = entry.includeVias
        setNetRouteBuffer(entry.buf)
        setNetRouteLoading(false)
        setNetRouteError(null)
        return
      }
    }

    const timer = window.setTimeout(() => {
      netRouteAbortRef.current?.abort()
      const ac = new AbortController()
      netRouteAbortRef.current = ac
      const padX = vbW * 0.25
      const padY = vbH * 0.25
      const reqBox: [number, number, number, number] = [
        Math.max(x0, cadX0 - padX),
        Math.max(y0, cadY0 - padY),
        Math.min(x1, cadX1 + padX),
        Math.min(y1, cadY1 + padY),
      ]
      setNetRouteLoading(true)
      setNetRouteError(null)
      if (demoMode) {
        const anchorPins = pinPackStore?.sampleAnchorPinsInBbox(reqBox, cellPackStore, sandbox.effectiveMacros, 48)
        const demoBuf = buildDemoNetRouteRenderBuffer(scene.die_bbox, 'routes', { bboxUm: reqBox, anchorPins })
        netRouteFetchedBoxRef.current = reqBox
        netRouteFetchedViasRef.current = true
        setNetRouteBuffer(demoBuf)
        setNetRouteLoading(false)
        return
      }
      if (!fpVersionId || !authRequest) {
        setNetRouteLoading(false)
        return
      }
      fetchNetRouteBinary(
        authRequest,
        fpVersionId,
        {
          bbox_um: reqBox,
          include_vias: wantViewportVias,
          include_net_names: false,
          max_nets: 15_000,
          max_segments: 200_000,
        },
        ac.signal,
      )
        .then(buf => {
          if (!ac.signal.aborted) {
            netRouteFetchedBoxRef.current = reqBox
            netRouteFetchedViasRef.current = wantViewportVias
            const lru = netRouteClientCacheRef.current
            lru.unshift({ box: reqBox, includeVias: wantViewportVias, buf })
            if (lru.length > 12) lru.length = 12
            setNetRouteBuffer(buf)
            setNetRouteLoading(false)
          }
        })
        .catch(err => {
          if (ac.signal.aborted) return
          setNetRouteError(err instanceof Error ? err.message : '배선 로드 실패')
          setNetRouteLoading(false)
        })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [
    netRouteEnabled,
    netRoutePackSummary,
    netRouteMode,
    netRouteZoomedOutForAutoLod,
    wantViewportVias,
    vbX,
    vbY,
    vbW,
    vbH,
    x0,
    y0,
    x1,
    y1,
    demoMode,
    fpVersionId,
    authRequest,
    scene.die_bbox,
  ])

  // ECO Diff auto loader
  useEffect(() => {
    if (!netRouteEnabled || !netRoutePackSummary || netRouteMode !== 'diff') return
    if (!netRouteCanRunDiff) {
      setNetRouteBuffer(null)
      return
    }
    netRouteAbortRef.current?.abort()
    const ac = new AbortController()
    netRouteAbortRef.current = ac
    setNetRouteLoading(true)
    setNetRouteError(null)

    if (demoMode) {
      const anchorPins = pinPackStore?.sampleAnchorPinsInBbox(scene.die_bbox, cellPackStore, sandbox.effectiveMacros, 32)
      const demoBuf = buildDemoNetRouteRenderBuffer(scene.die_bbox, 'diff', { anchorPins })
      setNetRouteBuffer(demoBuf)
      setNetRouteLoading(false)
      return
    }
    if (!fpVersionId || !compareFpVersionId || !authRequest) {
      setNetRouteLoading(false)
      return
    }
    fetchNetRouteDiffBinary(authRequest, fpVersionId, compareFpVersionId, { maxChangedNets: 2000, maxSegments: 250_000, includeVias: true }, ac.signal)
      .then(buf => {
        if (!ac.signal.aborted) {
          setNetRouteBuffer(buf)
          setNetRouteLoading(false)
        }
      })
      .catch(err => {
        if (ac.signal.aborted) return
        setNetRouteError(err instanceof Error ? err.message : 'ECO Diff 로드 실패')
        setNetRouteLoading(false)
      })
    return () => ac.abort()
  }, [netRouteEnabled, netRoutePackSummary, netRouteMode, netRouteCanRunDiff, demoMode, fpVersionId, compareFpVersionId, authRequest, scene.die_bbox, netRouteDiffTick])

  // Pure GPU draw on every camera/uniform change (zero VBO rebuild during pan/zoom)
  useLayoutEffect(() => {
    if (glHibernated) return
    const canvas = netRouteGlCanvasRef.current
    if (!canvas) return
    if (!netRouteEnabled || !netRoutePackSummary) {
      netRouteRendererRef.current?.clear()
      return
    }
    if (!netRouteRendererRef.current) {
      netRouteRendererRef.current = new NetRouteOverlayRenderer(canvas)
    }
    netRouteRendererRef.current.render(netRouteBuffer, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      layerMask: netRouteLayerMask,
      opacity: netRouteOpacity,
      showVias: netRouteShowVias,
      showDiffContext: netRouteShowDiffContext,
      colorMode: netRouteMode === 'diff' ? 'diff' : 'metal',
      darkMode: isDarkTheme,
    })
    const now = performance.now()
    if (now - netRouteTelemetryTsRef.current >= 400 && netRouteTelemetryTimerRef.current === null) {
      netRouteTelemetryTsRef.current = now
      const ms = Number(netRouteRendererRef.current.lastDrawMs.toFixed(2))
      // Defer state update out of useLayoutEffect to avoid triggering synchronous double React commits during pan/zoom
      netRouteTelemetryTimerRef.current = window.setTimeout(() => {
        netRouteTelemetryTimerRef.current = null
        setNetRouteGpuDrawMs(prev => (prev === ms ? prev : ms))
      }, 0)
    }
  }, [
    netRouteEnabled,
    netRoutePackSummary,
    netRouteBuffer,
    netRouteLayerMask,
    netRouteOpacity,
    netRouteShowVias,
    netRouteShowDiffContext,
    netRouteMode,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    isDarkTheme,
    glHibernated,
    glCanvasEpoch,
  ])

  // Settle viewport bbox before running CPU Net↔Pin spatial matching so 60-120fps pan/zoom never starves the GPU
  useEffect(() => {
    if (pinMatchTimerRef.current !== null) {
      window.clearTimeout(pinMatchTimerRef.current)
      pinMatchTimerRef.current = null
    }
    if (!netRouteEnabled || !netRouteBuffer || !pinPackStore) {
      prevPinMatchBufRef.current = null
      setSettledPinMatchBox(prev => (prev === null ? prev : null))
      return
    }
    const nextBox: [number, number, number, number] = [vbX, -(vbY + vbH), vbX + vbW, -vbY]
    const bufferChanged = prevPinMatchBufRef.current !== netRouteBuffer
    prevPinMatchBufRef.current = netRouteBuffer
    if (bufferChanged) {
      // Fresh route payload already arrived after user settle or explicit Search/Diff action
      setSettledPinMatchBox(nextBox)
      return
    }
    pinMatchTimerRef.current = window.setTimeout(() => {
      pinMatchTimerRef.current = null
      setSettledPinMatchBox(nextBox)
    }, 180)
    return () => {
      if (pinMatchTimerRef.current !== null) {
        window.clearTimeout(pinMatchTimerRef.current)
        pinMatchTimerRef.current = null
      }
    }
  }, [netRouteEnabled, netRouteBuffer, pinPackStore, vbX, vbY, vbW, vbH])

  // ── DAFPPIN1 Net↔Pin spatial matching (runs once camera settles, zero main-thread cost while panning/zooming) ──
  const matchedNetPinsSummary = useMemo<MatchedNetPinsSummary | null>(() => {
    if (!netRouteEnabled || !netRouteBuffer || !pinPackStore || !settledPinMatchBox) return null
    const raw = pinPackStore.matchNetRoutesToPins(
      netRouteBuffer,
      cellPackStore,
      sandbox.effectiveMacros,
      settledPinMatchBox,
      { layerMask: netRouteLayerMask },
    )
    if (!cellNamePackStore || raw.items.length === 0) return raw
    const [ndx0, ndy0, ndx1, ndy1] = cellNamePackStore.index.die_bbox_um
    const matchTol = Math.max(0.35, (Math.hypot(ndx1 - ndx0, ndy1 - ndy0) / 65535) * 4)
    const enrichedItems = raw.items.map(item => {
      if (item.kind !== 'cell' || !item.cellHit) return item
      const cached = cellNamePackStore.findNearestCachedCellAt(item.cellHit.llx, item.cellHit.lly, matchTol, {
        preferredPrefixes: [item.cellHit.nodePath],
      })
      return cached.entry ? { ...item, instLabel: cached.entry.fullPath } : item
    })
    return { ...raw, items: enrichedItems }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cellPackRev/pinPackRev refresh matching as chunks decode
  }, [
    netRouteEnabled,
    netRouteBuffer,
    pinPackStore,
    cellPackStore,
    cellNamePackStore,
    sandbox.effectiveMacros,
    settledPinMatchBox,
    netRouteLayerMask,
    cellPackRev,
    pinPackRev,
  ])

  const focusMatchedPin = useCallback((mp: MatchedNetPin) => {
    setFocusedMatchedPinId(mp.id)
    const span = Math.max(6, Math.max(mp.bbox[2] - mp.bbox[0], mp.bbox[3] - mp.bbox[1]) * 10)
    focusNetRouteBbox([mp.cx - span * 0.5, mp.cy - span * 0.5, mp.cx + span * 0.5, mp.cy + span * 0.5])
  }, [focusNetRouteBbox])

  // Reset focused matched pin when routes close or pack changes
  useEffect(() => {
    if (!netRouteEnabled) setFocusedMatchedPinId(null)
  }, [netRouteEnabled, pinPackStore?.index.pack_id])

  const cellKindMask =
    cellKindFilter === 'ff' ? 2
    : cellKindFilter === 'lat' ? 4
    : cellKindFilter === 'seq' ? 6
    : cellKindFilter === 'std' ? 1
    : 7
  return {
    cellKindMask,
    matchedNetPinsSummary,
    netRouteCanRunDiff,
    runNetRouteSearch,
    focusMatchedPin,
    netRouteZoomedOutForAutoLod,
    netRouteLodMaxWidthUm,
    focusNetRouteBbox,
  }
}
