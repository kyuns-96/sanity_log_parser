import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type EffectiveMacroBox, type FloorplanScene, type NetRoutePackSummary } from '../floorplanApi'
import type { CellPackStore } from '../cellPack'
import { NetRouteOverlayRenderer } from '../netRouteGl'
import {
  fetchNetRouteBinary,
  fetchNetRouteDiffBinary,
  type NetRouteOverlayMode,
  type NetRouteRenderBuffer,
} from '../netRoutePack'
import { PinOverlayRenderer } from '../pinGl'
import type { MatchedNetPin, MatchedNetPinsSummary, PinPackStore } from '../pinPack'
import { cellKindFilterToScopeMask, type CellKindFilter, type CellNamePackStore } from '../cellNamePack'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export interface NetRouteClientCacheEntry {
  box: [number, number, number, number]
  viewBox: [number, number, number, number]
  includeVias: boolean
  buf: NetRouteRenderBuffer
}

const NET_ROUTE_CLIENT_CACHE_MAX_ENTRIES = 16
const NET_ROUTE_CLIENT_CACHE_MAX_BYTES = 96 * 1024 * 1024

export interface UseFloorplanNetRoutesGlParams {
  glHibernated: boolean
  glCanvasEpoch: number
  dw: number
  netRouteMode: NetRouteOverlayMode
  vbW: number
  netRouteForceViewport: boolean
  fpVersionId: string | null
  compareFpVersionId: string | null
  compareHasNetRoutePack: boolean
  netRouteAbortRef: import("react").RefObject<AbortController | null>
  netRouteRendererRef: import("react").RefObject<NetRouteOverlayRenderer | null>
  pinPackRevRafRef: import("react").RefObject<number | null>
  pinRendererRef: import("react").RefObject<PinOverlayRenderer | null>
  netRouteFetchedBoxRef: import("react").RefObject<[number, number, number, number] | null>
  netRouteFetchedViasRef: import("react").RefObject<boolean>
  netRouteClientCacheRef: import("react").RefObject<NetRouteClientCacheEntry[]>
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
  cameraMovingUntilRef: import("react").RefObject<number>
  isOffscreenCapture: boolean
}

export function useFloorplanNetRoutesGl({
  glHibernated,
  glCanvasEpoch,
  dw,
  netRouteMode,
  vbW,
  netRouteForceViewport,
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
  cameraMovingUntilRef,
  isOffscreenCapture,
}: UseFloorplanNetRoutesGlParams) {
  const { t } = useTranslation()
  const netRouteLodMaxWidthUm = Math.min(360, Math.max(120, dw * 0.35))
  const netRouteLodExitWidthUm = netRouteLodMaxWidthUm * 1.15
  const wasInAutoLodRangeRef = useRef(false)
  const forcedAtVbWRef = useRef<number | null>(null)
  const netRouteFetchedViewRef = useRef<[number, number, number, number] | null>(null)
  const netRouteFetchedTruncatedRef = useRef(false)

  // Hysteresis around Auto-LOD boundary avoids flicker/reload chatter when wheel-zooming near threshold
  const withinAutoLodRange =
    vbW <= netRouteLodMaxWidthUm
      ? true
      : vbW > netRouteLodExitWidthUm
        ? false
        : wasInAutoLodRangeRef.current
  const netRouteZoomedOutForAutoLod = netRouteMode === 'viewport' && !withinAutoLodRange && !netRouteForceViewport
  const netRouteCanRunDiff = Boolean(fpVersionId && compareFpVersionId && compareHasNetRoutePack)

  useEffect(() => {
    wasInAutoLodRangeRef.current = netRouteEnabled && netRouteMode === 'viewport' && withinAutoLodRange
  }, [netRouteEnabled, netRouteMode, withinAutoLodRange])

  // Auto-release one-shot forceViewport once user zooms into normal Auto-LOD range,
  // zooms significantly further out than where force load was triggered, or closes/leaves viewport mode.
  useEffect(() => {
    if (!netRouteEnabled || netRouteMode !== 'viewport') {
      forcedAtVbWRef.current = null
      if (netRouteForceViewport) setNetRouteForceViewport(false)
      return
    }
    if (!netRouteForceViewport) {
      forcedAtVbWRef.current = null
      return
    }
    if (vbW <= netRouteLodMaxWidthUm) {
      forcedAtVbWRef.current = null
      setNetRouteForceViewport(false)
      return
    }
    if (forcedAtVbWRef.current === null) {
      forcedAtVbWRef.current = vbW
    } else if (vbW > forcedAtVbWRef.current * 1.35) {
      forcedAtVbWRef.current = null
      setNetRouteForceViewport(false)
    }
  }, [netRouteEnabled, netRouteMode, netRouteForceViewport, vbW, netRouteLodMaxWidthUm, setNetRouteForceViewport])

  const netRouteTelemetryTimerRef = useRef<number | null>(null)
  const netRouteSettleTimerRef = useRef<number | null>(null)
  const netRouteReqSeqRef = useRef(0)
  const pinMatchTimerRef = useRef<number | null>(null)
  const pinMatchIdleIdRef = useRef<number | null>(null)
  const pinMatchRevSeqRef = useRef(0)
  const [settledPinMatch, setSettledPinMatch] = useState<{
    box: [number, number, number, number]
    rev: number
  } | null>(null)

  const cancelNetRouteRequest = useCallback(() => {
    netRouteReqSeqRef.current += 1
    netRouteAbortRef.current?.abort()
    netRouteAbortRef.current = null
    setNetRouteLoading(false)
  }, [netRouteAbortRef, setNetRouteLoading])

  const cancelPendingPinMatch = useCallback(() => {
    if (pinMatchTimerRef.current !== null) {
      window.clearTimeout(pinMatchTimerRef.current)
      pinMatchTimerRef.current = null
    }
    if (pinMatchIdleIdRef.current !== null) {
      const cancelIdle = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback
      if (typeof cancelIdle === 'function') cancelIdle(pinMatchIdleIdRef.current)
      pinMatchIdleIdRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      if (netRouteTelemetryTimerRef.current !== null) {
        window.clearTimeout(netRouteTelemetryTimerRef.current)
        netRouteTelemetryTimerRef.current = null
      }
      if (netRouteSettleTimerRef.current !== null) {
        window.clearTimeout(netRouteSettleTimerRef.current)
        netRouteSettleTimerRef.current = null
      }
      cancelPendingPinMatch()
      cancelNetRouteRequest()
      netRouteRendererRef.current?.dispose()
      netRouteRendererRef.current = null
      if (pinPackRevRafRef.current !== null) {
        window.cancelAnimationFrame(pinPackRevRafRef.current)
        pinPackRevRafRef.current = null
      }
      pinRendererRef.current?.dispose()
      pinRendererRef.current = null
    }
  }, [cancelNetRouteRequest, cancelPendingPinMatch])

  useEffect(() => {
    cancelNetRouteRequest()
    netRouteFetchedBoxRef.current = null
    netRouteFetchedViewRef.current = null
    netRouteFetchedTruncatedRef.current = false
    netRouteFetchedViasRef.current = false
    wasInAutoLodRangeRef.current = false
    forcedAtVbWRef.current = null
    netRouteClientCacheRef.current = []
    setNetRouteBuffer(null)
    setNetRouteError(null)
    setNetRouteForceViewport(false)
    if (!netRoutePackSummary) setNetRouteEnabled(false)
  }, [cancelNetRouteRequest, fpVersionId, netRoutePackSummary?.pack_id])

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

  const runNetRouteSearchImplRef = useRef<(overrideQuery?: string, overrideKind?: 'prefix' | 'exact', fit?: { fallbackBbox: [number, number, number, number] | null }) => void>(() => {})
  runNetRouteSearchImplRef.current = (overrideQuery?: string, overrideKind?: 'prefix' | 'exact', fit?: { fallbackBbox: [number, number, number, number] | null }) => {
    const q = (overrideQuery ?? netRouteSearchQuery).trim()
    const kind = overrideKind ?? netRouteSearchKind
    if (!q || !netRoutePackSummary) {
      cancelNetRouteRequest()
      return
    }
    netRouteAbortRef.current?.abort()
    const ac = new AbortController()
    netRouteAbortRef.current = ac
    const reqSeq = ++netRouteReqSeqRef.current
    setNetRouteLoading(true)
    setNetRouteError(null)

    if (!fpVersionId || !authRequest) {
      if (netRouteReqSeqRef.current === reqSeq) setNetRouteLoading(false)
      setNetRouteError(t('인증 클라이언트를 사용할 수 없습니다.'))
      return
    }
    const params = kind === 'exact'
      ? { net_names: q.split(/[\s,]+/).filter(Boolean), include_vias: true, max_nets: 256, max_segments: 60_000 }
      : { net_prefix: q, include_vias: true, max_nets: 5000, max_segments: 120_000 }
    fetchNetRouteBinary(authRequest, fpVersionId, params, ac.signal)
      .then(buf => {
        if (!ac.signal.aborted && netRouteReqSeqRef.current === reqSeq) {
          setNetRouteBuffer(buf)
          const target = (buf.segCount > 0 && buf.meta.data_bbox_um) || fit?.fallbackBbox
          if (fit && target) focusNetRouteBbox(target)
        }
      })
      .catch(err => {
        if (ac.signal.aborted || netRouteReqSeqRef.current !== reqSeq) return
        setNetRouteError(err instanceof Error ? err.message : t('배선 조회 실패'))
        if (fit?.fallbackBbox) focusNetRouteBbox(fit.fallbackBbox)
      })
      .finally(() => {
        if (netRouteReqSeqRef.current === reqSeq) {
          setNetRouteLoading(false)
          if (netRouteAbortRef.current === ac) netRouteAbortRef.current = null
        }
      })
  }
  const runNetRouteSearch = useCallback((overrideQuery?: string, overrideKind?: 'prefix' | 'exact', fit?: { fallbackBbox: [number, number, number, number] | null }) => {
    runNetRouteSearchImplRef.current(overrideQuery, overrideKind, fit)
  }, [])

  // Request vias from OA server when vias are enabled AND zoomed in enough for WebGL2 to draw them cleanly
  const netRouteViewportPxPerUm = stageSize.w / Math.max(1e-4, vbW)
  const wantViewportVias = netRouteShowVias && (netRouteViewportPxPerUm >= 1.5 || vbW <= netRouteLodMaxWidthUm * 1.1)

  // Viewport auto-LOD debounced loader + client LRU viewport cache
  useEffect(() => {
    if (!netRouteEnabled) {
      cancelNetRouteRequest()
      netRouteFetchedBoxRef.current = null
      netRouteFetchedViewRef.current = null
      netRouteFetchedTruncatedRef.current = false
      netRouteFetchedViasRef.current = false
      return
    }
    if (!netRoutePackSummary) {
      cancelNetRouteRequest()
      return
    }
    if (netRouteMode !== 'viewport') {
      netRouteFetchedBoxRef.current = null
      netRouteFetchedViewRef.current = null
      netRouteFetchedTruncatedRef.current = false
      netRouteFetchedViasRef.current = false
      return
    }
    if (netRouteZoomedOutForAutoLod) {
      cancelNetRouteRequest()
      netRouteFetchedBoxRef.current = null
      netRouteFetchedViewRef.current = null
      netRouteFetchedTruncatedRef.current = false
      netRouteFetchedViasRef.current = false
      setNetRouteBuffer(null)
      return
    }
    const cadX0 = vbX
    const cadX1 = vbX + vbW
    const cadY0 = -(vbY + vbH)
    const cadY1 = -vbY

    // Skip server refetch when complete (non-truncated) GPU data already covers the viewport.
    // For truncated (cap-hit) buffers, only suppress micro pan/zoom chatter so panning to another
    // area or zooming in meaningfully always triggers a fresh fetch for the new viewport.
    const prev = netRouteFetchedBoxRef.current
    const prevView = netRouteFetchedViewRef.current
    const prevTruncated = Boolean(prev && (netRouteFetchedTruncatedRef.current || netRouteBuffer?.truncated))
    if (
      prev
      && netRouteBuffer
      && netRouteBuffer.meta.mode === 'routes'
      && (!wantViewportVias || netRouteFetchedViasRef.current)
    ) {
      if (!prevTruncated) {
        if (cadX0 >= prev[0] && cadX1 <= prev[2] && cadY0 >= prev[1] && cadY1 <= prev[3]) {
          return
        }
      } else if (prevView) {
        const prevW = Math.max(1e-4, prevView[2] - prevView[0])
        const prevH = Math.max(1e-4, prevView[3] - prevView[1])
        const prevCx = (prevView[0] + prevView[2]) * 0.5
        const prevCy = (prevView[1] + prevView[3]) * 0.5
        const curCx = (cadX0 + cadX1) * 0.5
        const curCy = (cadY0 + cadY1) * 0.5
        const smallPan = Math.abs(curCx - prevCx) <= prevW * 0.18 && Math.abs(curCy - prevCy) <= prevH * 0.18
        const smallZoom = vbW >= prevW * 0.65 && vbW <= prevW * 1.45
        if (smallPan && smallZoom) {
          return
        }
      }
    }

    // Client-side LRU cache hit for instant 0ms pan-back / zoom-in-out:
    // 1) Prefer complete (non-truncated) entries whose fetched box fully contains the viewport.
    // 2) Fall back to truncated (cap-hit) entries whose viewBox matches closely (prevents thrashing on 2.5M-cell dies).
    const cache = netRouteClientCacheRef.current
    const curCx = (cadX0 + cadX1) * 0.5
    const curCy = (cadY0 + cadY1) * 0.5
    let hitIdx = -1
    for (let i = 0; i < cache.length; i++) {
      const entry = cache[i]
      if (entry.buf.truncated) continue
      const eb = entry.box
      if (
        (!wantViewportVias || entry.includeVias)
        && cadX0 >= eb[0] && cadX1 <= eb[2] && cadY0 >= eb[1] && cadY1 <= eb[3]
      ) {
        hitIdx = i
        break
      }
    }
    if (hitIdx < 0) {
      for (let i = 0; i < cache.length; i++) {
        const entry = cache[i]
        if (!entry.buf.truncated) continue
        if (wantViewportVias && !entry.includeVias) continue
        const ev = entry.viewBox
        const evW = Math.max(1e-4, ev[2] - ev[0])
        const evH = Math.max(1e-4, ev[3] - ev[1])
        const evCx = (ev[0] + ev[2]) * 0.5
        const evCy = (ev[1] + ev[3]) * 0.5
        if (
          Math.abs(curCx - evCx) <= evW * 0.18
          && Math.abs(curCy - evCy) <= evH * 0.18
          && vbW >= evW * 0.65
          && vbW <= evW * 1.45
        ) {
          hitIdx = i
          break
        }
      }
    }
    if (hitIdx >= 0) {
      const entry = cache[hitIdx]
      cancelNetRouteRequest()
      if (hitIdx > 0) {
        cache.splice(hitIdx, 1)
        cache.unshift(entry)
      }
      netRouteFetchedBoxRef.current = entry.box
      netRouteFetchedViewRef.current = entry.buf.truncated ? entry.viewBox : [cadX0, cadY0, cadX1, cadY1]
      netRouteFetchedTruncatedRef.current = entry.buf.truncated
      netRouteFetchedViasRef.current = entry.includeVias
      setNetRouteBuffer(entry.buf)
      setNetRouteError(null)
      return
    }

    const remainMotionMs = isOffscreenCapture ? 0 : Math.max(0, cameraMovingUntilRef.current - performance.now())
    const fetchDelayMs = isOffscreenCapture ? 0 : Math.max(260, Math.ceil(remainMotionMs) + 60)

    let activeSeq: number | null = null
    let activeAc: AbortController | null = null
    const timer = window.setTimeout(() => {
      netRouteAbortRef.current?.abort()
      const ac = new AbortController()
      netRouteAbortRef.current = ac
      activeAc = ac
      const reqSeq = ++netRouteReqSeqRef.current
      activeSeq = reqSeq
      const viewBox: [number, number, number, number] = [cadX0, cadY0, cadX1, cadY1]
      // Avoid spending the 200K segment cap on off-screen overscan when already hitting cap or force-loading
      const padRatio = (prevTruncated || netRouteForceViewport) ? 0.05 : 0.25
      const padX = vbW * padRatio
      const padY = vbH * padRatio
      const reqBox: [number, number, number, number] = [
        Math.max(x0, cadX0 - padX),
        Math.max(y0, cadY0 - padY),
        Math.min(x1, cadX1 + padX),
        Math.min(y1, cadY1 + padY),
      ]
      setNetRouteLoading(true)
      setNetRouteError(null)
      if (!fpVersionId || !authRequest) {
        if (netRouteReqSeqRef.current === reqSeq) setNetRouteLoading(false)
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
          if (!ac.signal.aborted && netRouteReqSeqRef.current === reqSeq) {
            netRouteFetchedBoxRef.current = reqBox
            netRouteFetchedViewRef.current = viewBox
            netRouteFetchedTruncatedRef.current = buf.truncated
            netRouteFetchedViasRef.current = wantViewportVias
            const lru = netRouteClientCacheRef.current
            lru.unshift({ box: reqBox, viewBox, includeVias: wantViewportVias, buf })
            let totalBytes = 0
            let keep = 0
            for (let i = 0; i < lru.length && i < NET_ROUTE_CLIENT_CACHE_MAX_ENTRIES; i++) {
              const sz = lru[i].buf.byteLength
              if (keep > 0 && totalBytes + sz > NET_ROUTE_CLIENT_CACHE_MAX_BYTES) break
              totalBytes += sz
              keep++
            }
            if (lru.length > keep) lru.length = keep
            setNetRouteBuffer(buf)
          }
        })
        .catch(err => {
          if (ac.signal.aborted || netRouteReqSeqRef.current !== reqSeq) return
          setNetRouteError(err instanceof Error ? err.message : i18n.t('배선 로드 실패'))
        })
        .finally(() => {
          if (netRouteReqSeqRef.current === reqSeq) {
            setNetRouteLoading(false)
            if (netRouteAbortRef.current === ac) netRouteAbortRef.current = null
          }
        })
    }, fetchDelayMs)
    return () => {
      window.clearTimeout(timer)
      activeAc?.abort()
      if (activeSeq !== null && netRouteReqSeqRef.current === activeSeq) {
        setNetRouteLoading(false)
      }
    }
  }, [
    cancelNetRouteRequest,
    netRouteEnabled,
    netRoutePackSummary,
    netRouteMode,
    netRouteZoomedOutForAutoLod,
    netRouteForceViewport,
    wantViewportVias,
    vbX,
    vbY,
    vbW,
    vbH,
    x0,
    y0,
    x1,
    y1,
    fpVersionId,
    authRequest,
    scene.die_bbox,
    cameraMovingUntilRef,
    isOffscreenCapture,
  ])

  // ECO Diff auto loader
  useEffect(() => {
    if (!netRouteEnabled || !netRoutePackSummary || netRouteMode !== 'diff') return
    if (!netRouteCanRunDiff) {
      cancelNetRouteRequest()
      setNetRouteBuffer(null)
      return
    }
    netRouteAbortRef.current?.abort()
    const ac = new AbortController()
    netRouteAbortRef.current = ac
    const reqSeq = ++netRouteReqSeqRef.current
    setNetRouteLoading(true)
    setNetRouteError(null)

    if (!fpVersionId || !compareFpVersionId || !authRequest) {
      if (netRouteReqSeqRef.current === reqSeq) setNetRouteLoading(false)
      return
    }
    fetchNetRouteDiffBinary(authRequest, fpVersionId, compareFpVersionId, { maxChangedNets: 2000, maxSegments: 250_000, includeVias: true }, ac.signal)
      .then(buf => {
        if (!ac.signal.aborted && netRouteReqSeqRef.current === reqSeq) {
          setNetRouteBuffer(buf)
        }
      })
      .catch(err => {
        if (ac.signal.aborted || netRouteReqSeqRef.current !== reqSeq) return
        setNetRouteError(err instanceof Error ? err.message : i18n.t('ECO Diff 로드 실패'))
      })
      .finally(() => {
        if (netRouteReqSeqRef.current === reqSeq) {
          setNetRouteLoading(false)
          if (netRouteAbortRef.current === ac) netRouteAbortRef.current = null
        }
      })
    return () => {
      ac.abort()
      if (netRouteReqSeqRef.current === reqSeq) setNetRouteLoading(false)
    }
  }, [cancelNetRouteRequest, netRouteEnabled, netRoutePackSummary, netRouteMode, netRouteCanRunDiff, fpVersionId, compareFpVersionId, authRequest, scene.die_bbox, netRouteDiffTick])

  // Pure GPU draw on every camera/uniform change (zero VBO rebuild during pan/zoom)
  useLayoutEffect(() => {
    if (netRouteSettleTimerRef.current !== null) {
      window.clearTimeout(netRouteSettleTimerRef.current)
      netRouteSettleTimerRef.current = null
    }
    if (glHibernated) return
    if (!netRouteEnabled || !netRoutePackSummary) {
      netRouteRendererRef.current?.dispose()
      netRouteRendererRef.current = null
      return
    }
    const canvas = netRouteGlCanvasRef.current
    if (!canvas) {
      netRouteRendererRef.current?.dispose()
      netRouteRendererRef.current = null
      return
    }
    if (!netRouteRendererRef.current) {
      netRouteRendererRef.current = new NetRouteOverlayRenderer(canvas)
    }
    const now = performance.now()
    const motionRemainingMs = isOffscreenCapture ? 0 : (cameraMovingUntilRef.current - now)
    const interactive = motionRemainingMs > 0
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
      interactive,
    })
    if (interactive) {
      const settleDelayMs = Math.max(36, Math.min(320, Math.ceil(motionRemainingMs) + 20))
      netRouteSettleTimerRef.current = window.setTimeout(() => {
        netRouteSettleTimerRef.current = null
        netRouteRendererRef.current?.redrawSettled()
      }, settleDelayMs)
    } else if (now - netRouteTelemetryTsRef.current >= 400 && netRouteTelemetryTimerRef.current === null) {
      netRouteTelemetryTsRef.current = now
      const ms = Number(netRouteRendererRef.current.lastDrawMs.toFixed(2))
      // Defer state update out of useLayoutEffect and avoid React commits during active pan/zoom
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
    cameraMovingUntilRef,
    isOffscreenCapture,
  ])

  // Settle viewport bbox & pack revisions before running CPU Net↔Pin spatial matching so active zoom/pan
  // and background chunk decodes never stall the main thread or starve WebGL frames.
  useEffect(() => {
    cancelPendingPinMatch()
    if (!netRouteEnabled || !netRouteBuffer || !pinPackStore) {
      setSettledPinMatch(prev => (prev === null ? prev : null))
      return
    }
    const nextBox: [number, number, number, number] = [vbX, -(vbY + vbH), vbX + vbW, -vbY]
    const commitMatch = () => {
      pinMatchRevSeqRef.current += 1
      const rev = pinMatchRevSeqRef.current
      setSettledPinMatch({ box: nextBox, rev })
    }
    if (isOffscreenCapture) {
      commitMatch()
      return
    }
    const scheduleAfterMotion = () => {
      const remainMs = Math.max(0, cameraMovingUntilRef.current - performance.now())
      const delayMs = Math.max(260, Math.ceil(remainMs) + 80)
      pinMatchTimerRef.current = window.setTimeout(() => {
        pinMatchTimerRef.current = null
        if (performance.now() < cameraMovingUntilRef.current) {
          scheduleAfterMotion()
          return
        }
        const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback
        if (typeof ric === 'function') {
          pinMatchIdleIdRef.current = ric(() => {
            pinMatchIdleIdRef.current = null
            commitMatch()
          }, { timeout: 140 })
        } else {
          commitMatch()
        }
      }, delayMs)
    }
    scheduleAfterMotion()
    return cancelPendingPinMatch
  }, [
    netRouteEnabled,
    netRouteBuffer,
    pinPackStore,
    vbX,
    vbY,
    vbW,
    vbH,
    cellPackRev,
    pinPackRev,
    cameraMovingUntilRef,
    isOffscreenCapture,
    cancelPendingPinMatch,
  ])

  // ── DAFPPIN1 Net↔Pin spatial matching (runs once camera settles & idle, zero cost during zoom/pan) ──
  const matchedNetPinsSummary = useMemo<MatchedNetPinsSummary | null>(() => {
    if (!netRouteEnabled || !netRouteBuffer || !pinPackStore || !settledPinMatch) return null
    const raw = pinPackStore.matchNetRoutesToPins(
      netRouteBuffer,
      cellPackStore,
      sandbox.effectiveMacros,
      settledPinMatch.box,
      { layerMask: netRouteLayerMask },
    )
    if (!cellNamePackStore || cellNamePackStore.cachedBlockCount === 0 || raw.items.length === 0) return raw
    const [ndx0, ndy0, ndx1, ndy1] = cellNamePackStore.index.die_bbox_um
    const matchTol = Math.max(0.35, (Math.hypot(ndx1 - ndx0, ndy1 - ndy0) / 65535) * 4)
    // Overlay panel renders at most 48 items; enrich only the visible top slice to avoid O(240*blocks) stalls
    const enrichLim = Math.min(raw.items.length, 48)
    let anyEnriched = false
    const enrichedItems = raw.items.slice()
    for (let i = 0; i < enrichLim; i++) {
      const item = raw.items[i]
      if (item.kind !== 'cell' || !item.cellHit) continue
      const cached = cellNamePackStore.findNearestCachedCellAt(item.cellHit.llx, item.cellHit.lly, matchTol, {
        preferredPrefixes: [item.cellHit.nodePath],
      })
      if (cached.entry) {
        enrichedItems[i] = { ...item, instLabel: cached.entry.fullPath }
        anyEnriched = true
      }
    }
    return anyEnriched ? { ...raw, items: enrichedItems } : raw
  }, [
    netRouteEnabled,
    netRouteBuffer,
    pinPackStore,
    cellPackStore,
    cellNamePackStore,
    sandbox.effectiveMacros,
    settledPinMatch,
    netRouteLayerMask,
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

  const cellKindMask = cellKindFilterToScopeMask(cellKindFilter)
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
