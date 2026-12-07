import { useEffect } from 'react'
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

export interface UseFloorplanPackLoadersParams {
  detail: FloorplanVersionDetail | null
  setCellPackLoading: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setCellPackStore: import("react").Dispatch<import("react").SetStateAction<CellPackStore | null>>
  atlas: import("@/features/atlas/atlasContext").AtlasContextValue
  auth: import("@/features/auth/useDashboardAuth").DashboardAuth
  cellPackStore: CellPackStore | null
  setCellPackStreaming: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setHighlightedCell: import("react").Dispatch<import("react").SetStateAction<ResolvedCellNameEntry | null>>
  setCellKindFilter: import("react").Dispatch<import("react").SetStateAction<CellKindFilter>>
  setCellNamePackStore: import("react").Dispatch<import("react").SetStateAction<CellNamePackStore | null>>
  setPinPackStore: import("react").Dispatch<import("react").SetStateAction<PinPackStore | null>>
  compareFpId: string
  selectedFpId: string
  setDensityDeltaOn: import("react").Dispatch<import("react").SetStateAction<boolean>>
  densityDeltaOn: boolean
  setCompareCellPackStore: import("react").Dispatch<import("react").SetStateAction<CellPackStore | null>>
  setCtsView: import("react").Dispatch<import("react").SetStateAction<CtsViewState>>
  setCtsPanelTab: import("react").Dispatch<import("react").SetStateAction<CtsPanelTab>>
  setInspectorWidthOverride: import("react").Dispatch<import("react").SetStateAction<"auto" | "narrow" | "wide">>
  setCtsHoveredNodeId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  setCtsPackLoading: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setCtsPackStore: import("react").Dispatch<import("react").SetStateAction<CtsPackStore | null>>
  setRoutingPackRequested: import("react").Dispatch<import("react").SetStateAction<boolean>>
  routingPackRequested: boolean
  activeDensityMap: DensityMapMode
  publishOpen: boolean
  setRoutingPackStore: import("react").Dispatch<import("react").SetStateAction<RoutingPackStore | null>>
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
  useEffect(() => {
    const cp = detail?.cell_pack
    const sc = detail?.scene
    if (!cp || !sc) {
      setCellPackLoading(false)
      setCellPackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    if (atlas.demo) {
      setCellPackLoading(false)
      const demoStore = buildDemoCellPackStore(sc)
      setCellPackStore(prev => {
        prev?.dispose()
        return demoStore
      })
      return () => {
        demoStore.dispose()
      }
    }
    const ctrl = new AbortController()
    let activeStore: CellPackStore | null = null
    setCellPackLoading(true)
    setCellPackStore(prev => {
      prev?.dispose()
      return null
    })
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadCellPackStore(cp, fetchArtifactBytes, ctrl.signal)
      .then(store => {
        if (ctrl.signal.aborted) {
          store.dispose()
          return
        }
        activeStore = store
        setCellPackStore(prev => {
          prev?.dispose()
          return store
        })
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCellPackStore(null)
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setCellPackLoading(false)
      })
    return () => {
      ctrl.abort()
      activeStore?.dispose()
    }
  }, [atlas.demo, auth.request, detail?.cell_pack, detail?.scene])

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
    setHighlightedCell(null)
    setCellKindFilter('all')
    if (!sc || (!atlas.demo && !cnp)) {
      setCellNamePackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    if (atlas.demo) {
      const demoNames = buildDemoCellNamePackStore(sc, cellPackStore)
      setCellNamePackStore(prev => {
        prev?.dispose()
        return demoNames
      })
      return () => demoNames.dispose()
    }
    if (!cnp) return
    const ctrl = new AbortController()
    let activeStore: CellNamePackStore | null = null
    setCellNamePackStore(prev => {
      prev?.dispose()
      return null
    })
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    const fetchArtifactSlice = async (
      artifactId: string,
      byteOffset: number,
      byteLength: number,
      sig?: AbortSignal,
    ): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content?offset=${byteOffset}&length=${byteLength}`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadCellNamePackStore(cnp, fetchArtifactBytes, fetchArtifactSlice, ctrl.signal)
      .then(store => {
        if (ctrl.signal.aborted) {
          store.dispose()
          return
        }
        activeStore = store
        setCellNamePackStore(prev => {
          prev?.dispose()
          return store
        })
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCellNamePackStore(null)
      })
    return () => {
      ctrl.abort()
      activeStore?.dispose()
    }
  }, [atlas.demo, auth.request, detail?.cell_name_pack, detail?.scene, cellPackStore])

  useEffect(() => {
    const pp = detail?.pin_pack
    const sc = detail?.scene
    if (!sc || (!atlas.demo && !pp)) {
      setPinPackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    if (atlas.demo) {
      if (!pp) {
        setPinPackStore(prev => {
          prev?.dispose()
          return null
        })
        return
      }
      const demoPins = buildDemoPinPackStore(sc, cellPackStore)
      setPinPackStore(prev => {
        prev?.dispose()
        return demoPins
      })
      return () => demoPins.dispose()
    }
    if (!pp) return
    const ctrl = new AbortController()
    let activeStore: PinPackStore | null = null
    setPinPackStore(prev => {
      prev?.dispose()
      return null
    })
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadPinPackStore(pp, fetchArtifactBytes, ctrl.signal)
      .then(store => {
        if (ctrl.signal.aborted) {
          store.dispose()
          return
        }
        activeStore = store
        setPinPackStore(prev => {
          prev?.dispose()
          return store
        })
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setPinPackStore(null)
      })
    return () => {
      ctrl.abort()
      activeStore?.dispose()
    }
  }, [atlas.demo, auth.request, detail?.pin_pack, detail?.scene, cellPackStore])

  useEffect(() => {
    if (!compareFpId || compareFpId === selectedFpId) {
      setDensityDeltaOn(false)
    }
  }, [compareFpId, selectedFpId])

  useEffect(() => {
    const cmpScene = detail?.compare_scene
    const cmpPack = detail?.compare_fp_version?.cell_pack
    if (!densityDeltaOn || !cmpScene) {
      setCompareCellPackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    if (atlas.demo) {
      const demoStore = buildDemoCellPackStore(cmpScene)
      setCompareCellPackStore(prev => {
        prev?.dispose()
        return demoStore
      })
      return () => {
        demoStore.dispose()
      }
    }
    if (!cmpPack) {
      setCompareCellPackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    const ctrl = new AbortController()
    let activeStore: CellPackStore | null = null
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadCellPackStore(cmpPack, fetchArtifactBytes, ctrl.signal)
      .then(store => {
        if (ctrl.signal.aborted) {
          store.dispose()
          return
        }
        activeStore = store
        setCompareCellPackStore(prev => {
          prev?.dispose()
          return store
        })
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCompareCellPackStore(null)
      })
    return () => {
      ctrl.abort()
      activeStore?.dispose()
    }
  }, [atlas.demo, auth.request, densityDeltaOn, detail?.compare_scene, detail?.compare_fp_version?.cell_pack])

  useEffect(() => {
    const sc = detail?.scene
    const ctsSummary = detail?.cts_pack
    setCtsView({ ...DEFAULT_CTS_VIEW_STATE })
    setCtsPanelTab('overview')
    setInspectorWidthOverride('auto')
    setCtsHoveredNodeId(null)
    if (!sc) {
      setCtsPackLoading(false)
      setCtsPackStore(null)
      return
    }
    if (atlas.demo) {
      setCtsPackLoading(false)
      const demoStore = ctsSummary ? buildDemoCtsPackStore(sc) : null
      setCtsPackStore(demoStore)
      if (demoStore) {
        const rec = demoStore.getRecommendedColorMode()
        setCtsView(prev => (!prev.enabled && prev.colorBy === 'depth' ? { ...prev, colorBy: rec } : prev))
      }
      return
    }
    if (!ctsSummary) {
      setCtsPackLoading(false)
      setCtsPackStore(null)
      return
    }
    const ctrl = new AbortController()
    setCtsPackLoading(true)
    setCtsPackStore(null)
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadCtsPackStore(ctsSummary, fetchArtifactBytes, ctrl.signal)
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
  }, [atlas.demo, auth.request, detail?.cts_pack, detail?.scene])

  useEffect(() => {
    setRoutingPackRequested(false)
  }, [detail?.routing_pack?.pack_id])

  const routingPackNeeded = Boolean(
    detail?.routing_pack && (atlas.demo || routingPackRequested || activeDensityMap === 'routing_density' || publishOpen),
  )

  useEffect(() => {
    const sc = detail?.scene
    const rtgSummary = detail?.routing_pack
    if (!sc || !rtgSummary || !routingPackNeeded) {
      setRoutingPackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    if (atlas.demo) {
      setRoutingPackStore(prev => {
        prev?.dispose()
        return buildDemoRoutingPackStore(sc, rtgSummary.grid_cols || 512)
      })
      return
    }
    const ctrl = new AbortController()
    let createdStore: RoutingPackStore | null = null
    setRoutingPackStore(prev => {
      prev?.dispose()
      return null
    })
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadRoutingPackStore(rtgSummary, fetchArtifactBytes, ctrl.signal)
      .then(store => {
        if (ctrl.signal.aborted) {
          store.dispose()
          return
        }
        createdStore = store
        setRoutingPackStore(store)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setRoutingPackStore(null)
      })
    return () => {
      ctrl.abort()
      createdStore?.dispose()
    }
  }, [atlas.demo, auth.request, detail?.routing_pack, detail?.scene, routingPackNeeded])

}
