import { useEffect, type Dispatch, type SetStateAction } from 'react'
import { type CtsPanelTab } from '../CtsAnalyzerDock'
import { type DensityMapMode } from '../densityMap'
import { buildDemoCellPackStore, loadCellPackStore, type CellPackStore } from '../cellPack'
import {
  buildDemoCellNamePackStore,
  loadCellNamePackStore,
  type CellKindFilter,
  type CellNamePackStore,
  type ResolvedCellNameEntry,
} from '../cellNamePack'
import { buildDemoPinPackStore, loadPinPackStore, type PinPackStore } from '../pinPack'
import { buildDemoRoutingPackStore, loadRoutingPackStore, type RoutingPackStore } from '../routingPack'
import {
  DEFAULT_CTS_VIEW_STATE,
  buildDemoCtsPackStore,
  loadCtsPackStore,
  type CtsPackStore,
  type CtsViewState,
} from '../ctsPack'
import { type FloorplanVersionDetail } from '../floorplanApi'
import { createMultiArtifactSliceFetcher } from '../packSliceClient'

type AuthRequestFn = <T>(
  path: string,
  body?: Record<string, unknown>,
  plain?: 'blob',
  signal?: AbortSignal,
) => Promise<T>

function createArtifactBytesFetcher(request: AuthRequestFn) {
  return async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
    const blob = await request<Blob>(
      `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
      undefined,
      'blob',
      sig,
    )
    return blob.arrayBuffer()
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
  demo: boolean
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
  setCtsView: Dispatch<SetStateAction<CtsViewState>>
  setCtsPackLoading: Dispatch<SetStateAction<boolean>>
  setCtsPackStore: Dispatch<SetStateAction<CtsPackStore | null>>
  onResetCtsUi: () => void
  setRoutingPackRequested: Dispatch<SetStateAction<boolean>>
  routingPackRequested: boolean
  activeDensityMap: DensityMapMode
  extraRoutingNeed?: boolean
  setRoutingPackStore: Dispatch<SetStateAction<RoutingPackStore | null>>
  requireCellPackSummaryInDemo?: boolean
}

export function useCoreFloorplanPackLoaders({
  demo,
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
  setCtsView,
  setCtsPackLoading,
  setCtsPackStore,
  onResetCtsUi,
  setRoutingPackRequested,
  routingPackRequested,
  activeDensityMap,
  extraRoutingNeed = false,
  setRoutingPackStore,
  requireCellPackSummaryInDemo = true,
}: UseCoreFloorplanPackLoadersParams) {
  useEffect(() => {
    const cp = detail?.cell_pack
    const sc = detail?.scene
    if (!sc || (requireCellPackSummaryInDemo ? !cp : (!demo && !cp))) {
      setCellPackLoading(false)
      replaceDisposable(setCellPackStore, null)
      return
    }
    if (demo) {
      setCellPackLoading(false)
      const demoStore = buildDemoCellPackStore(sc)
      replaceDisposable(setCellPackStore, demoStore)
      return () => {
        demoStore.dispose()
      }
    }
    if (!cp) return
    const fetchBytes = createArtifactBytesFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setCellPackStore,
      sig => loadCellPackStore(cp, fetchBytes, sig, fetchMultiSlices),
      setCellPackLoading,
    )
  }, [demo, request, detail?.cell_pack, detail?.scene, requireCellPackSummaryInDemo])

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

  const demoCellPackStore = demo ? cellPackStore : null

  useEffect(() => {
    const cnp = detail?.cell_name_pack
    const sc = detail?.scene
    setHighlightedCell(null)
    setCellKindFilter('all')
    if (!sc || (!demo && !cnp)) {
      replaceDisposable(setCellNamePackStore, null)
      return
    }
    if (demo) {
      const demoNames = buildDemoCellNamePackStore(sc, demoCellPackStore)
      replaceDisposable(setCellNamePackStore, demoNames)
      return () => demoNames.dispose()
    }
    if (!cnp) return
    const fetchBytes = createArtifactBytesFetcher(request)
    const fetchSlice = createArtifactSliceFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setCellNamePackStore,
      sig => loadCellNamePackStore(cnp, fetchBytes, fetchSlice, sig, fetchMultiSlices),
    )
  }, [demo, request, detail?.cell_name_pack, detail?.scene, demoCellPackStore])

  useEffect(() => {
    const pp = detail?.pin_pack
    const sc = detail?.scene
    if (!sc || (!demo && !pp)) {
      replaceDisposable(setPinPackStore, null)
      return
    }
    if (demo) {
      if (!pp) {
        replaceDisposable(setPinPackStore, null)
        return
      }
      const demoPins = buildDemoPinPackStore(sc, demoCellPackStore)
      replaceDisposable(setPinPackStore, demoPins)
      return () => demoPins.dispose()
    }
    if (!pp) return
    const fetchBytes = createArtifactBytesFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setPinPackStore,
      sig => loadPinPackStore(pp, fetchBytes, sig, fetchMultiSlices),
    )
  }, [demo, request, detail?.pin_pack, detail?.scene, demoCellPackStore])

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
    if (demo) {
      setCtsPackLoading(false)
      const demoStore = buildDemoCtsPackStore(sc)
      setCtsPackStore(demoStore)
      const rec = demoStore.getRecommendedColorMode()
      setCtsView(prev => (!prev.enabled && prev.colorBy === 'depth' ? { ...prev, colorBy: rec } : prev))
      return
    }
    const ctrl = new AbortController()
    setCtsPackLoading(true)
    setCtsPackStore(null)
    const fetchBytes = createArtifactBytesFetcher(request)
    void loadCtsPackStore(ctsSummary, fetchBytes, ctrl.signal)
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
  }, [demo, request, detail?.cts_pack, detail?.scene])

  useEffect(() => {
    setRoutingPackRequested(false)
  }, [detail?.routing_pack?.pack_id])

  const routingPackNeeded = Boolean(
    detail?.routing_pack && (demo || routingPackRequested || activeDensityMap === 'routing_density' || extraRoutingNeed),
  )

  useEffect(() => {
    const sc = detail?.scene
    const rtgSummary = detail?.routing_pack
    if (!sc || !rtgSummary || !routingPackNeeded) {
      replaceDisposable(setRoutingPackStore, null)
      return
    }
    if (demo) {
      replaceDisposable(setRoutingPackStore, buildDemoRoutingPackStore(sc, rtgSummary.grid_cols || 512))
      return
    }
    const fetchBytes = createArtifactBytesFetcher(request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(request)
    return loadDisposableAsync(
      setRoutingPackStore,
      sig => loadRoutingPackStore(rtgSummary, fetchBytes, sig, { fetchMultiSlices }),
    )
  }, [demo, request, detail?.routing_pack, detail?.scene, routingPackNeeded])
}

export interface UseFloorplanPackLoadersParams {
  detail: FloorplanVersionDetail | null
  setCellPackLoading: Dispatch<SetStateAction<boolean>>
  setCellPackStore: Dispatch<SetStateAction<CellPackStore | null>>
  atlas: import("@/features/atlas/atlasContext").AtlasContextValue
  auth: import("@/features/auth/useDashboardAuth").DashboardAuth
  cellPackStore: CellPackStore | null
  setCellPackStreaming: Dispatch<SetStateAction<boolean>>
  setHighlightedCell: Dispatch<SetStateAction<ResolvedCellNameEntry | null>>
  setCellKindFilter: Dispatch<SetStateAction<CellKindFilter>>
  setCellNamePackStore: Dispatch<SetStateAction<CellNamePackStore | null>>
  setPinPackStore: Dispatch<SetStateAction<PinPackStore | null>>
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
  atlas,
  auth,
  cellPackStore,
  setCellPackStreaming,
  setHighlightedCell,
  setCellKindFilter,
  setCellNamePackStore,
  setPinPackStore,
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
  setRoutingPackRequested,
  routingPackRequested,
  activeDensityMap,
  publishOpen,
  setRoutingPackStore,
}: UseFloorplanPackLoadersParams) {
  useCoreFloorplanPackLoaders({
    demo: atlas.demo,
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
    setCtsView,
    setCtsPackLoading,
    setCtsPackStore,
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
    requireCellPackSummaryInDemo: true,
  })

  useEffect(() => {
    if (!compareFpId || compareFpId === selectedFpId) {
      setDensityDeltaOn(false)
    }
  }, [compareFpId, selectedFpId])

  useEffect(() => {
    const cmpScene = detail?.compare_scene
    const cmpPack = detail?.compare_fp_version?.cell_pack
    if (!densityDeltaOn || !cmpScene) {
      replaceDisposable(setCompareCellPackStore, null)
      return
    }
    if (atlas.demo) {
      const demoStore = buildDemoCellPackStore(cmpScene)
      replaceDisposable(setCompareCellPackStore, demoStore)
      return () => {
        demoStore.dispose()
      }
    }
    if (!cmpPack) {
      replaceDisposable(setCompareCellPackStore, null)
      return
    }
    const fetchBytes = createArtifactBytesFetcher(auth.request)
    const fetchMultiSlices = createMultiArtifactSliceFetcher(auth.request)
    return loadDisposableAsync(
      setCompareCellPackStore,
      sig => loadCellPackStore(cmpPack, fetchBytes, sig, fetchMultiSlices),
    )
  }, [atlas.demo, auth.request, densityDeltaOn, detail?.compare_scene, detail?.compare_fp_version?.cell_pack])
}
