import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ConnectivityPackSummary,
  FlylineDirection,
  FlylineMode,
  FlylineQueryResponse,
} from '../api/types'
import { fetchConnectivityFlylines } from '../flylinePack'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import type { SelectedCellItem } from './cellPaintOverlay'

export interface FlylineStateSnapshot {
  enabled: boolean
  mode: FlylineMode
  direction: FlylineDirection
  maxFanout: number
  maxDepth: number
  bundleByModule: boolean
  minDistanceUm: number
  pinnedTargets: string[] | null
}

export interface UseFloorplanFlylinesParams {
  fpVersionId: string | null | undefined
  authRequest?: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  connectivityPackSummary: ConnectivityPackSummary | null
  selectedInst: string
  selectedSet: Set<string>
  selectedCells: Map<string, SelectedCellItem>
  highlightedCell: ResolvedCellNameEntry | null
}

const FLYLINE_CACHE_MAX = 128

export function useFloorplanFlylines({
  fpVersionId,
  authRequest,
  connectivityPackSummary,
  selectedInst,
  selectedSet,
  selectedCells,
  highlightedCell,
}: UseFloorplanFlylinesParams) {
  const [flylineEnabled, setFlylineEnabled] = useState(false)
  const [flylineMode, setFlylineMode] = useState<FlylineMode>('through_combi')
  const [flylineDirection, setFlylineDirection] = useState<FlylineDirection>('both')
  const [flylineMaxFanout, setFlylineMaxFanout] = useState(512)
  const [flylineMaxDepth, setFlylineMaxDepth] = useState(16)
  const [flylineMaxLines, setFlylineMaxLines] = useState(5000)
  const [flylineBundleByModule, setFlylineBundleByModule] = useState(false)
  const [flylineMinDistanceUm, setFlylineMinDistanceUm] = useState(0)
  const [flylinePinnedTargets, setFlylinePinnedTargets] = useState<string[] | null>(null)
  const [flylineHoverIndex, setFlylineHoverIndex] = useState<number | null>(null)

  const [flylineData, setFlylineData] = useState<FlylineQueryResponse | null>(null)
  const [flylineLoading, setFlylineLoading] = useState(false)
  const [flylineError, setFlylineError] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const reqSeqRef = useRef(0)
  const cacheRef = useRef<Map<string, FlylineQueryResponse>>(new Map())

  // Clear cache & results on version/pack switch
  const packKey = connectivityPackSummary?.pack_id ?? ''
  useEffect(() => {
    reqSeqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    cacheRef.current.clear()
    setFlylineData(null)
    setFlylineError(null)
    setFlylineLoading(false)
    setFlylinePinnedTargets(null)
    setFlylineHoverIndex(null)
  }, [fpVersionId, packKey])

  // Derive active target names from macro selection + std-cell selection
  const selectionTargets = useMemo<string[]>(() => {
    const out: string[] = []
    const seen = new Set<string>()
    const add = (name: string | null | undefined) => {
      const s = (name || '').trim()
      if (s && !seen.has(s)) {
        seen.add(s)
        out.push(s)
      }
    }
    if (selectedSet.size > 0) {
      for (const inst of selectedSet) add(inst)
    }
    if (selectedInst) {
      add(selectedInst)
    }
    if (selectedCells.size > 0) {
      for (const item of selectedCells.values()) {
        if (item.resolvedName?.fullPath) {
          add(item.resolvedName.fullPath)
          if (out.length >= 200) break
        }
      }
    }
    if (highlightedCell?.fullPath) {
      add(highlightedCell.fullPath)
    }
    return out.slice(0, 200)
  }, [selectedSet, selectedInst, selectedCells, highlightedCell])

  const activeTargets = flylinePinnedTargets ?? selectionTargets
  const activeTargetsKey = activeTargets.join('\u0000')
  const effectiveMaxLines = activeTargets.length > 1
    ? Math.min(20000, Math.max(flylineMaxLines, activeTargets.length * 2500))
    : flylineMaxLines

  const clearFlylines = useCallback(() => {
    setFlylinePinnedTargets(null)
    setFlylineData(null)
    setFlylineError(null)
    setFlylineHoverIndex(null)
  }, [])

  const togglePinTargets = useCallback(() => {
    setFlylinePinnedTargets(prev => (prev ? null : (selectionTargets.length > 0 ? [...selectionTargets] : null)))
  }, [selectionTargets])

  // Fetch flylines whenever enabled & targets/options change
  useEffect(() => {
    if (!flylineEnabled || !connectivityPackSummary || !fpVersionId || !authRequest) {
      reqSeqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      setFlylineLoading(false)
      return
    }
    if (activeTargets.length === 0) {
      reqSeqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      setFlylineLoading(false)
      setFlylineData(null)
      setFlylineError(null)
      return
    }

    const reqKey = JSON.stringify([
      fpVersionId,
      packKey,
      activeTargetsKey,
      flylineMode,
      flylineDirection,
      flylineMaxFanout,
      flylineMaxDepth,
      effectiveMaxLines,
      flylineBundleByModule,
      flylineMinDistanceUm,
    ])
    const cached = cacheRef.current.get(reqKey)
    if (cached) {
      reqSeqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      setFlylineData(cached)
      setFlylineError(null)
      setFlylineLoading(false)
      return
    }

    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const reqSeq = ++reqSeqRef.current
    setFlylineLoading(true)
    setFlylineError(null)

    const timer = window.setTimeout(() => {
      fetchConnectivityFlylines(
        authRequest,
        fpVersionId,
        {
          targets: activeTargets,
          mode: flylineMode,
          direction: flylineDirection,
          max_depth: flylineMaxDepth,
          max_fanout: flylineMaxFanout,
          max_lines: effectiveMaxLines,
          include_clock: false,
          include_port: true,
          min_distance_um: flylineMinDistanceUm,
          bundle_by_module: flylineBundleByModule,
        },
        ctrl.signal,
      )
        .then(res => {
          if (ctrl.signal.aborted || reqSeqRef.current !== reqSeq) return
          if (cacheRef.current.size >= FLYLINE_CACHE_MAX) {
            const firstKey = cacheRef.current.keys().next().value
            if (firstKey !== undefined) cacheRef.current.delete(firstKey)
          }
          cacheRef.current.set(reqKey, res)
          setFlylineData(res)
          setFlylineHoverIndex(null)
        })
        .catch(err => {
          if (ctrl.signal.aborted || reqSeqRef.current !== reqSeq) return
          const msg = err instanceof Error ? err.message : String(err)
          setFlylineError(msg)
        })
        .finally(() => {
          if (reqSeqRef.current === reqSeq) {
            setFlylineLoading(false)
            if (abortRef.current === ctrl) abortRef.current = null
          }
        })
    }, 16)

    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
      if (reqSeqRef.current === reqSeq) setFlylineLoading(false)
    }
  }, [
    flylineEnabled,
    connectivityPackSummary,
    fpVersionId,
    packKey,
    activeTargetsKey,
    flylineMode,
    flylineDirection,
    flylineMaxFanout,
    flylineMaxDepth,
    effectiveMaxLines,
    flylineBundleByModule,
    flylineMinDistanceUm,
    authRequest,
  ])

  return {
    flylineEnabled,
    setFlylineEnabled,
    flylineMode,
    setFlylineMode,
    flylineDirection,
    setFlylineDirection,
    flylineMaxFanout,
    setFlylineMaxFanout,
    flylineMaxDepth,
    setFlylineMaxDepth,
    flylineMaxLines,
    setFlylineMaxLines,
    flylineBundleByModule,
    setFlylineBundleByModule,
    flylineMinDistanceUm,
    setFlylineMinDistanceUm,
    flylinePinnedTargets,
    setFlylinePinnedTargets,
    togglePinTargets,
    clearFlylines,
    activeTargets,
    flylineData,
    flylineLoading,
    flylineError,
    flylineHoverIndex,
    setFlylineHoverIndex,
  }
}
