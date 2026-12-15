import { useCallback, useEffect, useRef, useState } from 'react'
import {
  fetchNetRouteInfo,
  NET_ROUTE_TAG_ADDED,
  NET_ROUTE_TAG_MODIFIED_NEW,
  NET_ROUTE_TAG_MODIFIED_OLD,
  NET_ROUTE_TAG_NORMAL,
  NET_ROUTE_TAG_REMOVED,
  type NetRouteInfoNet,
  type NetRouteOverlayMode,
  type NetRouteRenderBuffer,
} from '../netRoutePack'
import { pickNetRouteSegment, type NetRouteSegmentHit } from '../netRouteHitTest'

export type NetRouteHoverDiffStatus = 'added' | 'removed' | 'modified_new' | 'modified_old' | 'context'

export interface HoveredNetRouteInfo {
  hit: NetRouteSegmentHit
  /** `loading` while the whole-net summary is resolved via the server info API. */
  status: 'loading' | 'ready' | 'missing' | 'error'
  net: NetRouteInfoNet | null
  diffStatus: NetRouteHoverDiffStatus | null
  /** Diff mode: removed / replaced wires belong to the compare (base) version. */
  fromCompareVersion: boolean
  error?: string
}

export interface UseFloorplanNetRouteHoverParams {
  netRouteBuffer: NetRouteRenderBuffer | null
  netRouteEnabled: boolean
  netRouteMode: NetRouteOverlayMode
  netRouteLayerMask: number
  netRouteShowDiffContext: boolean
  fpVersionId: string | null
  compareFpVersionId: string | null
  authRequest: (<R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>) | undefined
  /** World µm per screen px. */
  k: number
  isOffscreenCapture: boolean
}

/** Screen-space pick tolerance around the wire's physical edge. */
const HOVER_TOL_PX = 4
const INFO_FETCH_DELAY_MS = 120

function diffStatusOf(tag: number): NetRouteHoverDiffStatus | null {
  if (tag === NET_ROUTE_TAG_ADDED) return 'added'
  if (tag === NET_ROUTE_TAG_REMOVED) return 'removed'
  if (tag === NET_ROUTE_TAG_MODIFIED_NEW) return 'modified_new'
  if (tag === NET_ROUTE_TAG_MODIFIED_OLD) return 'modified_old'
  if (tag === NET_ROUTE_TAG_NORMAL) return 'context'
  return null
}

export function useFloorplanNetRouteHover({
  netRouteBuffer,
  netRouteEnabled,
  netRouteMode,
  netRouteLayerMask,
  netRouteShowDiffContext,
  fpVersionId,
  compareFpVersionId,
  authRequest,
  k,
  isOffscreenCapture,
}: UseFloorplanNetRouteHoverParams) {
  const [hoveredNetRoute, setHoveredNetRouteState] = useState<HoveredNetRouteInfo | null>(null)
  const hoveredNetRouteRef = useRef<HoveredNetRouteInfo | null>(null)
  const infoCacheRef = useRef(new Map<string, NetRouteInfoNet | null>())
  const fetchTimerRef = useRef<number | null>(null)
  const fetchAbortRef = useRef<AbortController | null>(null)
  const latestRef = useRef({ netRouteBuffer, netRouteEnabled, netRouteMode, netRouteLayerMask, netRouteShowDiffContext, fpVersionId, compareFpVersionId, authRequest, k, isOffscreenCapture })
  latestRef.current = { netRouteBuffer, netRouteEnabled, netRouteMode, netRouteLayerMask, netRouteShowDiffContext, fpVersionId, compareFpVersionId, authRequest, k, isOffscreenCapture }

  const setHovered = useCallback((next: HoveredNetRouteInfo | null) => {
    hoveredNetRouteRef.current = next
    setHoveredNetRouteState(next)
  }, [])

  const cancelFetch = useCallback(() => {
    if (fetchTimerRef.current !== null) {
      window.clearTimeout(fetchTimerRef.current)
      fetchTimerRef.current = null
    }
    fetchAbortRef.current?.abort()
    fetchAbortRef.current = null
  }, [])

  const clearHoveredNetRoute = useCallback(() => {
    cancelFetch()
    if (hoveredNetRouteRef.current) setHovered(null)
  }, [cancelFetch, setHovered])

  const resolveNet = useCallback((hit: NetRouteSegmentHit, fromCompareVersion: boolean) => {
    const st = latestRef.current
    const versionId = fromCompareVersion ? st.compareFpVersionId : st.fpVersionId
    const cacheKey = `${fromCompareVersion ? 'cmp' : 'cur'}|${hit.segIndex}`
    const finish = (net: NetRouteInfoNet | null, error?: string) => {
      const cur = hoveredNetRouteRef.current
      if (!cur || cur.hit.segIndex !== hit.segIndex) return
      setHovered({ ...cur, net, status: error ? 'error' : net ? 'ready' : 'missing', error })
    }
    if (infoCacheRef.current.has(cacheKey)) {
      finish(infoCacheRef.current.get(cacheKey) ?? null)
      return
    }
    if (!st.authRequest || !versionId) {
      finish(null)
      return
    }
    const request = st.authRequest
    fetchTimerRef.current = window.setTimeout(() => {
      fetchTimerRef.current = null
      const ac = new AbortController()
      fetchAbortRef.current = ac
      // Query the exact centerline point on this layer so the server resolves the same wire
      fetchNetRouteInfo(request, versionId, {
        x_um: hit.px,
        y_um: hit.py,
        radius_um: Math.max(0.005, Math.min(1, hit.widthUm * 0.5 + 0.005)),
        layers: [hit.layer],
      }, ac.signal)
        .then(res => {
          if (ac.signal.aborted) return
          infoCacheRef.current.set(cacheKey, res.net)
          finish(res.net)
        })
        .catch(err => {
          if (ac.signal.aborted) return
          finish(null, err instanceof Error ? err.message : String(err))
        })
    }, INFO_FETCH_DELAY_MS)
  }, [setHovered])

  /** Pointer-move probe (inspect tool, no drag): returns true when a visible wire is under the cursor. */
  const probeNetRouteHover = useCallback((ux: number, uy: number): boolean => {
    const st = latestRef.current
    const buf = st.netRouteBuffer
    if (st.isOffscreenCapture || !st.netRouteEnabled || !buf || buf.segCount === 0) {
      clearHoveredNetRoute()
      return false
    }
    const diffMode = st.netRouteMode === 'diff'
    const hit = pickNetRouteSegment(buf, ux, uy, Math.max(1e-4, HOVER_TOL_PX * st.k), {
      layerMask: st.netRouteLayerMask,
      diffMode,
      showDiffContext: st.netRouteShowDiffContext,
    })
    if (!hit) {
      clearHoveredNetRoute()
      return false
    }
    const cur = hoveredNetRouteRef.current
    if (cur && cur.hit.segIndex === hit.segIndex) return true
    cancelFetch()
    const fromCompareVersion = diffMode && (hit.tag === NET_ROUTE_TAG_REMOVED || hit.tag === NET_ROUTE_TAG_MODIFIED_OLD)
    setHovered({
      hit,
      status: 'loading',
      net: null,
      diffStatus: diffMode ? diffStatusOf(hit.tag) : null,
      fromCompareVersion,
    })
    resolveNet(hit, fromCompareVersion)
    return true
  }, [cancelFetch, clearHoveredNetRoute, resolveNet, setHovered])

  // Wire data / visibility changed: stale segment indices must not be reused
  useEffect(() => {
    infoCacheRef.current = new Map()
    clearHoveredNetRoute()
  }, [netRouteBuffer, netRouteEnabled, netRouteMode, netRouteLayerMask, netRouteShowDiffContext, fpVersionId, compareFpVersionId, clearHoveredNetRoute])

  useEffect(() => () => cancelFetch(), [cancelFetch])

  return { hoveredNetRoute, hoveredNetRouteRef, probeNetRouteHover, clearHoveredNetRoute }
}
