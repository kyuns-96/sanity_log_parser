import { useEffect, type Dispatch, type SetStateAction } from 'react'
import { type CtsPanelTab } from '../CtsAnalyzerDock'
import { type DensityMapMode } from '../densityMap'
import { loadCellPackStore, type CellPackStore } from '../cellPack'
import {
  loadCellNamePackStore,
  type CellKindFilter,
  type CellNameKind,
  type CellNamePackStore,
  type CellNameSearchResult,
  type ResolvedCellNameEntry,
  type SearchCellsRemoteFn,
} from '../cellNamePack'
import { loadPinPackStore, type PinPackStore } from '../pinPack'
import { DEFAULT_PMK_VIEW_STATE, loadPmkPackStore, type PmkPackStore, type PmkViewState } from '../pmkPack'
import { loadRoutingPackStore, type RoutingPackStore } from '../routingPack'
import {
  DEFAULT_CTS_VIEW_STATE,
  loadCtsPackStore,
  type CtsPackStore,
  type CtsViewState,
} from '../ctsPack'
import {
  DEFAULT_SCAN_VIEW_STATE,
  loadScanPackStore,
  type ScanPackStore,
  type ScanViewState,
} from '../scanPack'
import { type FloorplanVersionDetail } from '../floorplanApi'
import { createMultiArtifactSliceFetcher } from '../packSliceClient'

import type { FetchPriorityHint } from '@/lib/fetchJson'

export type AuthRequestFn = <T>(
  path: string,
  body?: Record<string, unknown>,
  plain?: boolean | 'blob',
  signal?: AbortSignal,
  priority?: FetchPriorityHint,
) => Promise<T>

function createArtifactBytesFetcher(request: AuthRequestFn, priority?: FetchPriorityHint) {
  return async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
    const blob = await request<Blob>(
      `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
      undefined,
      'blob',
      sig,
      priority,
    )
    return blob.arrayBuffer()
  }
}

interface RemoteCellSearchResponse {
  items: {
    full_path: string
    parent_path: string
    leaf_name: string
    x: number
    y: number
    kind: string
    score?: number
  }[]
  modules?: {
    path: string
    cell_count: number
    bbox: [number, number, number, number]
    score: number
  }[]
  total_matches: number
  scanned_blocks: number
  eligible_blocks: number
  total_blocks: number
  failed_blocks: number
  truncated: boolean
  partial?: boolean
  stripped_pin_suffix?: string | null
  elapsed_ms?: number
}

function createCellNameRemoteSearcher(request: AuthRequestFn, fpVersionId: string): SearchCellsRemoteFn {
  const endpoint = `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/cells/search`
  return async (params, sig): Promise<CellNameSearchResult> => {
    const raw = await request<RemoteCellSearchResponse>(
      endpoint,
      {
        query: params.query,
        kind_filter: params.kindFilter ?? 'all',
        scope_prefix: params.scopePrefix || null,
        bbox_um: params.bboxUm ?? null,
        limit: params.limit ?? 80,
        include_modules: params.includeModules !== false,
      },
      undefined,
      sig,
    )
    const items: ResolvedCellNameEntry[] = (raw.items || []).map(it => ({
      fullPath: String(it.full_path ?? ''),
      parentPath: String(it.parent_path ?? ''),
      leafName: String(it.leaf_name ?? ''),
      x: Number(it.x) || 0,
      y: Number(it.y) || 0,
      kind: (it.kind === 'ff' || it.kind === 'lat' ? it.kind : 'std') as CellNameKind,
    }))
    const modules = (raw.modules || []).map(m => ({
      path: String(m.path ?? ''),
      cellCount: Number(m.cell_count) || 0,
      bbox: [
        Number(m.bbox?.[0]) || 0,
        Number(m.bbox?.[1]) || 0,
        Number(m.bbox?.[2]) || 0,
        Number(m.bbox?.[3]) || 0,
      ] as [number, number, number, number],
      score: Number(m.score) || 0,
    }))
    return {
      items,
      modules,
      totalMatches: Number(raw.total_matches) || items.length,
      scannedBlocks: Number(raw.scanned_blocks) || 0,
      eligibleBlocks: Number(raw.eligible_blocks) || 0,
      totalBlocks: Number(raw.total_blocks) || 0,
      failedBlocks: Number(raw.failed_blocks) || 0,
      truncated: Boolean(raw.truncated),
      partial: Boolean(raw.partial),
      strippedPinSuffix: raw.stripped_pin_suffix ?? null,
      elapsedMs: typeof raw.elapsed_ms === 'number' ? raw.elapsed_ms : undefined,
      engine: 'server',
    }
  }
}

function createArtifactSliceFetcher(request: AuthRequestFn) {
  return async (
    artifactId: string,
    byteOffset: number,
    byteLength: number,
    sig?: AbortSignal,
  ): Promise<ArrayBuffer> => {
    const blob = await request<Blob>(
      `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content?offset=${byteOffset}&length=${byteLength}`,
      undefined,
      'blob',
      sig,
    )
    return blob.arrayBuffer()
  }
}

function replaceDisposable<T extends { dispose: () => void }>(
  setter: Dispatch<SetStateAction<T | null>>,
  next: T | null,
) {
  setter(prev => {
    prev?.dispose()
    return next
  })
}

function loadDisposableAsync<T extends { dispose: () => void }>(
  setter: Dispatch<SetStateAction<T | null>>,
  loader: (signal: AbortSignal) => Promise<T>,
  setLoading?: Dispatch<SetStateAction<boolean>>,
): () => void {
  const ctrl = new AbortController()
  let activeStore: T | null = null
  setLoading?.(true)
  replaceDisposable(setter, null)
  void loader(ctrl.signal)
    .then(store => {
      if (ctrl.signal.aborted) {
        store.dispose()
        return
      }
      activeStore = store
      replaceDisposable(setter, store)
    })
    .catch(() => {
      if (!ctrl.signal.aborted) setter(null)
    })
    .finally(() => {
      if (!ctrl.signal.aborted) setLoading?.(false)
    })
  return () => {
    ctrl.abort()
    activeStore?.dispose()
  }
}

export interface UseCoreFloorplanPackLoadersParams {
  request: AuthRequestFn
  detail: FloorplanVersionDetail | null
  cellPackStore: CellPackStore | null
  setCellPackLoading: Dispatch<SetStateAction<boolean>>
  setCellPackStore: Dispatch<SetStateAction<CellPackStore | null>>
  setCellPackStreaming: Dispatch<SetStateAction<boolean>>
  setHighlightedCell: Dispatch<SetStateAction<ResolvedCellNameEntry | null>>
  setCellKindFilter: Dispatch<SetStateAction<CellKindFilter>>
  setCellNamePackStore: Dispatch<SetStateAction<CellNamePackStore | null>>
  setPinPackStore: Dispatch<SetStateAction<PinPackStore | null>>
  pmkView?: PmkViewState
  setPmkView?: Dispatch<SetStateAction<PmkViewState>>
  pmkPackRequested?: boolean
  setPmkPackRequested?: Dispatch<SetStateAction<boolean>>
  setPmkPackLoading?: Dispatch<SetStateAction<boolean>>
  setPmkPackStore?: Dispatch<SetStateAction<PmkPackStore | null>>
  setCtsView: Dispatch<SetStateAction<CtsViewState>>
  setCtsPackLoading: Dispatch<SetStateAction<boolean>>
  setCtsPackStore: Dispatch<SetStateAction<CtsPackStore | null>>
  onResetCtsUi: () => void
  setScanView?: Dispatch<SetStateAction<ScanViewState>>
  setScanPackLoading?: Dispatch<SetStateAction<boolean>>
  setScanPackStore?: Dispatch<SetStateAction<ScanPackStore | null>>
  setRoutingPackRequested: Dispatch<SetStateAction<boolean>>
  routingPackRequested: boolean
  activeDensityMap: DensityMapMode
  extraRoutingNeed?: boolean
  setRoutingPackStore: Dispatch<SetStateAction<RoutingPackStore | null>>
}

export function useCoreFloorplanPackLoaders({
  request,
  detail,
  cellPackStore,
  setCellPackLoading,
  setCellPackStore,
  setCellPackStreaming,
  setHighlightedCell,
  setCellKindFilter,
  setCellNamePackStore,
  setPinPackStore,
  pmkView,
  setPmkView,
  pmkPackRequested = false,
  setPmkPackRequested,
  setPmkPackLoading,
  setPmkPackStore,
  setCtsView,
  setCtsPackLoading,
  setCtsPackStore,
  onResetCtsUi,
  setScanView,
  setScanPackLoading,
  setScanPackStore,
  setRoutingPackRequested,
  routingPackRequested,
  activeDensityMap,
  extraRoutingNeed = false,
  setRoutingPackStore,
}: UseCoreFloorplanPackLoadersParams) {
  useEffect(() => {
    const cp = detail?.cell_pack
    const sc = detail?.scene
    if (!sc || !cp) {
      setCellPackLoading(false)
      replaceDisposable(setCellPackStore, null)
      return
    }
    const fetchBytes = createArtifactBytesFetcher(request, 'high')
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setCellPackStore,
      sig => loadCellPackStore(cp, fetchBytes, sig, fetchMultiSlices, { prefetchParts: true }),
      setCellPackLoading,
    )
  }, [request, detail?.cell_pack, detail?.scene])

  useEffect(() => {
    if (!cellPackStore) {
      setCellPackStreaming(false)
      return
    }
    let showTimer: number | null = null
    let hideTimer: number | null = null
    let shown = false
    const unsub = cellPackStore.subscribePendingLoads(pending => {
      if (pending) {
        if (hideTimer !== null) {
          window.clearTimeout(hideTimer)
          hideTimer = null
        }
        if (!shown && showTimer === null) {
          showTimer = window.setTimeout(() => {
            showTimer = null
            shown = true
            setCellPackStreaming(true)
          }, 350)
        }
      } else {
        if (showTimer !== null) {
          window.clearTimeout(showTimer)
          showTimer = null
        }
        if (shown && hideTimer === null) {
          hideTimer = window.setTimeout(() => {
            hideTimer = null
            shown = false
            setCellPackStreaming(false)
          }, 260)
        }
      }
    })
    return () => {
      if (showTimer !== null) window.clearTimeout(showTimer)
      if (hideTimer !== null) window.clearTimeout(hideTimer)
      unsub()
    }
  }, [cellPackStore])

  useEffect(() => {
    const cnp = detail?.cell_name_pack
    const sc = detail?.scene
    const fpVerId = detail?.fp_version?.id
    setHighlightedCell(null)
    setCellKindFilter('all')
    if (!sc || !cnp) {
      replaceDisposable(setCellNamePackStore, null)
      return
    }
    const fetchBytes = createArtifactBytesFetcher(request, 'low')
    const fetchSlice = createArtifactSliceFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    const searchRemote = fpVerId ? createCellNameRemoteSearcher(request, fpVerId) : null
    return loadDisposableAsync(
      setCellNamePackStore,
      sig => loadCellNamePackStore(cnp, fetchBytes, fetchSlice, sig, fetchMultiSlices, searchRemote),
    )
  }, [request, detail?.cell_name_pack, detail?.scene, detail?.fp_version?.id])

  useEffect(() => {
    const pp = detail?.pin_pack
    const sc = detail?.scene
    if (!sc || !pp) {
      replaceDisposable(setPinPackStore, null)
      return
    }
    const fetchBytes = createArtifactBytesFetcher(request, 'low')
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setPinPackStore,
      sig => loadPinPackStore(pp, fetchBytes, sig, fetchMultiSlices),
    )
  }, [request, detail?.pin_pack, detail?.scene])

  useEffect(() => {
    const sc = detail?.scene
    const ctsSummary = detail?.cts_pack
    setCtsView({ ...DEFAULT_CTS_VIEW_STATE })
    onResetCtsUi()
    if (!sc || !ctsSummary) {
      setCtsPackLoading(false)
      setCtsPackStore(null)
      return
    }
    const ctrl = new AbortController()
    setCtsPackLoading(true)
    setCtsPackStore(null)
    const fetchBytes = createArtifactBytesFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    void loadCtsPackStore(ctsSummary, fetchBytes, ctrl.signal, fetchMultiSlices)
      .then(store => {
        if (!ctrl.signal.aborted) {
          setCtsPackStore(store)
          const rec = store.getRecommendedColorMode()
          setCtsView(prev => (!prev.enabled && prev.colorBy === 'depth' ? { ...prev, colorBy: rec } : prev))
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCtsPackStore(null)
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setCtsPackLoading(false)
      })
    return () => {
      ctrl.abort()
    }
  }, [request, detail?.cts_pack, detail?.scene])

  useEffect(() => {
    if (!setScanPackStore) return
    const sc = detail?.scene
    const scanSummary = detail?.scan_pack
    setScanView?.({ ...DEFAULT_SCAN_VIEW_STATE })
    if (!sc || !scanSummary) {
      setScanPackLoading?.(false)
      replaceDisposable(setScanPackStore, null)
      return
    }
    const fetchBytes = createArtifactBytesFetcher(request, 'low')
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setScanPackStore,
      sig => loadScanPackStore(scanSummary, fetchBytes, sig, fetchMultiSlices),
      setScanPackLoading,
    )
  }, [request, detail?.scan_pack, detail?.scene, setScanPackStore, setScanPackLoading, setScanView])

  useEffect(() => {
    setRoutingPackRequested(false)
  }, [detail?.routing_pack?.pack_id])

  useEffect(() => {
    setPmkPackRequested?.(false)
    setPmkView?.({ ...DEFAULT_PMK_VIEW_STATE })
  }, [detail?.pmk_pack?.pack_id])

  const pmkPackNeeded = Boolean(detail?.pmk_pack && (pmkPackRequested || pmkView?.enabled))

  useEffect(() => {
    if (!setPmkPackStore) return
    const sc = detail?.scene
    const pmkSummary = detail?.pmk_pack
    if (!sc || !pmkSummary || !pmkPackNeeded) {
      setPmkPackLoading?.(false)
      replaceDisposable(setPmkPackStore, null)
      return
    }
    const fetchBytes = createArtifactBytesFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setPmkPackStore,
      sig => loadPmkPackStore(pmkSummary, fetchBytes, sig, { fetchMultiSlices }),
      setPmkPackLoading,
    )
  }, [request, detail?.pmk_pack, detail?.scene, pmkPackNeeded, setPmkPackStore, setPmkPackLoading])

  const routingPackNeeded = Boolean(
    detail?.routing_pack && (routingPackRequested || activeDensityMap === 'routing_density' || extraRoutingNeed),
  )

  useEffect(() => {
    const sc = detail?.scene
    const rtgSummary = detail?.routing_pack
    if (!sc || !rtgSummary || !routingPackNeeded) {
      replaceDisposable(setRoutingPackStore, null)
      return
    }
    const fetchBytes = createArtifactBytesFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setRoutingPackStore,
      sig => loadRoutingPackStore(rtgSummary, fetchBytes, sig, { fetchMultiSlices }),
    )
  }, [request, detail?.routing_pack, detail?.scene, routingPackNeeded])
}

export interface UseCompareCellPackLoaderParams {
  request: AuthRequestFn
  detail: FloorplanVersionDetail | null
  compareFpId: string
  selectedFpId: string
  densityDeltaOn: boolean
  setDensityDeltaOn: Dispatch<SetStateAction<boolean>>
  setCompareCellPackStore: Dispatch<SetStateAction<CellPackStore | null>>
}

export function useCompareCellPackLoader({
  request,
  detail,
  compareFpId,
  selectedFpId,
  densityDeltaOn,
  setDensityDeltaOn,
  setCompareCellPackStore,
}: UseCompareCellPackLoaderParams) {
  useEffect(() => {
    if (!compareFpId || compareFpId === selectedFpId) {
      setDensityDeltaOn(false)
    }
  }, [compareFpId, selectedFpId])

  useEffect(() => {
    const cmpScene = detail?.compare_scene
    const cmpPack = detail?.compare_fp_version?.cell_pack
    if (!densityDeltaOn || !cmpScene || !cmpPack) {
      replaceDisposable(setCompareCellPackStore, null)
      return
    }
    const fetchBytes = createArtifactBytesFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setCompareCellPackStore,
      sig => loadCellPackStore(cmpPack, fetchBytes, sig, fetchMultiSlices),
    )
  }, [request, densityDeltaOn, detail?.compare_scene, detail?.compare_fp_version?.cell_pack])
}

export interface UseFloorplanPackLoadersParams {
  detail: FloorplanVersionDetail | null
  setCellPackLoading: Dispatch<SetStateAction<boolean>>
  setCellPackStore: Dispatch<SetStateAction<CellPackStore | null>>
  auth: import("@/features/auth/useDashboardAuth").DashboardAuth
  cellPackStore: CellPackStore | null
  setCellPackStreaming: Dispatch<SetStateAction<boolean>>
  setHighlightedCell: Dispatch<SetStateAction<ResolvedCellNameEntry | null>>
  setCellKindFilter: Dispatch<SetStateAction<CellKindFilter>>
  setCellNamePackStore: Dispatch<SetStateAction<CellNamePackStore | null>>
  setPinPackStore: Dispatch<SetStateAction<PinPackStore | null>>
  pmkView?: PmkViewState
  setPmkView?: Dispatch<SetStateAction<PmkViewState>>
  pmkPackRequested?: boolean
  setPmkPackRequested?: Dispatch<SetStateAction<boolean>>
  setPmkPackLoading?: Dispatch<SetStateAction<boolean>>
  setPmkPackStore?: Dispatch<SetStateAction<PmkPackStore | null>>
  compareFpId: string
  selectedFpId: string
  setDensityDeltaOn: Dispatch<SetStateAction<boolean>>
  densityDeltaOn: boolean
  setCompareCellPackStore: Dispatch<SetStateAction<CellPackStore | null>>
  setCtsView: Dispatch<SetStateAction<CtsViewState>>
  setCtsPanelTab: Dispatch<SetStateAction<CtsPanelTab>>
  setInspectorWidthOverride: Dispatch<SetStateAction<"auto" | "narrow" | "wide">>
  setCtsHoveredNodeId: Dispatch<SetStateAction<number | null>>
  setCtsPackLoading: Dispatch<SetStateAction<boolean>>
  setCtsPackStore: Dispatch<SetStateAction<CtsPackStore | null>>
  setScanView?: Dispatch<SetStateAction<ScanViewState>>
  setScanPackLoading?: Dispatch<SetStateAction<boolean>>
  setScanPackStore?: Dispatch<SetStateAction<ScanPackStore | null>>
  setRoutingPackRequested: Dispatch<SetStateAction<boolean>>
  routingPackRequested: boolean
  activeDensityMap: DensityMapMode
  publishOpen: boolean
  setRoutingPackStore: Dispatch<SetStateAction<RoutingPackStore | null>>
}

export function useFloorplanPackLoaders({
  detail,
  setCellPackLoading,
  setCellPackStore,
  auth,
  cellPackStore,
  setCellPackStreaming,
  setHighlightedCell,
  setCellKindFilter,
  setCellNamePackStore,
  setPinPackStore,
  pmkView,
  setPmkView,
  pmkPackRequested,
  setPmkPackRequested,
  setPmkPackLoading,
  setPmkPackStore,
  compareFpId,
  selectedFpId,
  setDensityDeltaOn,
  densityDeltaOn,
  setCompareCellPackStore,
  setCtsView,
  setCtsPanelTab,
  setInspectorWidthOverride,
  setCtsHoveredNodeId,
  setCtsPackLoading,
  setCtsPackStore,
  setScanView,
  setScanPackLoading,
  setScanPackStore,
  setRoutingPackRequested,
  routingPackRequested,
  activeDensityMap,
  publishOpen,
  setRoutingPackStore,
}: UseFloorplanPackLoadersParams) {
  useCoreFloorplanPackLoaders({
    request: auth.request,
    detail,
    cellPackStore,
    setCellPackLoading,
    setCellPackStore,
    setCellPackStreaming,
    setHighlightedCell,
    setCellKindFilter,
    setCellNamePackStore,
    setPinPackStore,
    pmkView,
    setPmkView,
    pmkPackRequested,
    setPmkPackRequested,
    setPmkPackLoading,
    setPmkPackStore,
    setCtsView,
    setCtsPackLoading,
    setCtsPackStore,
    setScanView,
    setScanPackLoading,
    setScanPackStore,
    onResetCtsUi: () => {
      setCtsPanelTab('overview')
      setInspectorWidthOverride('auto')
      setCtsHoveredNodeId(null)
    },
    setRoutingPackRequested,
    routingPackRequested,
    activeDensityMap,
    extraRoutingNeed: publishOpen,
    setRoutingPackStore,
  })

  useCompareCellPackLoader({
    request: auth.request,
    detail,
    compareFpId,
    selectedFpId,
    densityDeltaOn,
    setDensityDeltaOn,
    setCompareCellPackStore,
  })
}
