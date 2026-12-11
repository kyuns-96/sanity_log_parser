import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import type { AtlasCatalog } from '@/features/atlas/atlasContext'
import { floorplanRequest } from './floorplanApi'
import {
  hydrateAutoBoundSubblockWithBundle,
  layoutInternalMacrosForSubblock,
  resolveAllTopBuses,
  type SubblockMacroLayoutResult,
  type TopFloorplanPlan,
  type TopSubblockBundle,
} from './topFloorplan'

export function useTopSelectionSet() {
  const [selectedInst, setSelectedInstState] = useState('')
  const [selectedSet, setSelectedSetState] = useState<Set<string>>(() => new Set())
  const setSelectedInst = useCallback((inst: string) => {
    setSelectedInstState(inst)
    setSelectedSetState(inst ? new Set([inst]) : new Set())
  }, [])
  const handleSelectedSetChange = useCallback((next: Set<string>, primary?: string) => {
    setSelectedSetState(new Set(next))
    const nextPrimary = primary !== undefined ? primary : (Array.from(next)[0] || '')
    setSelectedInstState(nextPrimary)
  }, [])
  return {
    selectedInst,
    selectedSet,
    setSelectedInst,
    handleSelectedSetChange,
  }
}

export interface UseTopSubblockBundlesOptions {
  plan: TopFloorplanPlan | null
  setPlan: Dispatch<SetStateAction<TopFloorplanPlan | null>>
  planRef?: MutableRefObject<TopFloorplanPlan | null>
  authRequest: Parameters<typeof floorplanRequest>[0]
  demo: boolean
  catalog: AtlasCatalog | null
  processName?: string | null
  onLoadingFpIdChange?: Dispatch<SetStateAction<string>>
}

export function useTopSubblockBundles({
  plan,
  setPlan,
  planRef,
  authRequest,
  demo,
  catalog,
  processName,
  onLoadingFpIdChange,
}: UseTopSubblockBundlesOptions) {
  const [bundlesByFpId, setBundlesByFpId] = useState<Record<string, TopSubblockBundle>>({})
  const bundlesRef = useRef(bundlesByFpId)
  bundlesRef.current = bundlesByFpId
  const inflightBundlesRef = useRef<Record<string, Promise<TopSubblockBundle>>>({})
  const pendingAutoHydrateRef = useRef<Map<string, { fpVersionId: string; source: 'scene' | 'blank' }>>(new Map())

  const fetchSubblockBundle = useCallback(
    async (fpVersionId: string): Promise<TopSubblockBundle> => {
      const cached = bundlesRef.current[fpVersionId]
      if (cached) return cached
      const existingInflight = inflightBundlesRef.current[fpVersionId]
      if (existingInflight) return existingInflight
      onLoadingFpIdChange?.(fpVersionId)
      const qs = processName ? `?process=${encodeURIComponent(processName)}` : ''
      const req = floorplanRequest<TopSubblockBundle>(
        authRequest,
        demo,
        catalog,
        `/versions/${encodeURIComponent(fpVersionId)}/top-subblock-bundle${qs}`,
      )
        .then(data => {
          bundlesRef.current = { ...bundlesRef.current, [fpVersionId]: data }
          setBundlesByFpId(prev => ({ ...prev, [fpVersionId]: data }))
          return data
        })
        .finally(() => {
          delete inflightBundlesRef.current[fpVersionId]
          onLoadingFpIdChange?.(prev => (prev === fpVersionId ? '' : prev))
        })
      inflightBundlesRef.current[fpVersionId] = req
      return req
    },
    [authRequest, demo, catalog, processName, onLoadingFpIdChange],
  )

  const prepareAutoBoundPlan = useCallback(
    (rawPlan: TopFloorplanPlan, source: 'scene' | 'blank'): TopFloorplanPlan => {
      pendingAutoHydrateRef.current.clear()
      let changed = false
      const nextSubblocks = rawPlan.subblocks.map(sb => {
        if (sb.kind !== 'subblock' || sb.mode !== 'real_db' || !sb.bound_fp_version_id) return sb
        const cachedBundle = bundlesRef.current[sb.bound_fp_version_id]
        if (cachedBundle) {
          const hydrated = hydrateAutoBoundSubblockWithBundle(
            sb,
            cachedBundle,
            source,
            rawPlan.die_width_um,
            rawPlan.die_height_um,
          )
          if (hydrated !== sb) changed = true
          return hydrated
        }
        pendingAutoHydrateRef.current.set(sb.inst_name, {
          fpVersionId: sb.bound_fp_version_id,
          source,
        })
        return sb
      })
      return changed ? { ...rawPlan, subblocks: nextSubblocks } : rawPlan
    },
    [],
  )

  useEffect(() => {
    if (!plan) return
    for (const sb of plan.subblocks) {
      if (sb.mode === 'real_db' && sb.bound_fp_version_id && !bundlesRef.current[sb.bound_fp_version_id]) {
        void fetchSubblockBundle(sb.bound_fp_version_id).catch(() => undefined)
      }
    }
  }, [plan, fetchSubblockBundle])

  useEffect(() => {
    if (pendingAutoHydrateRef.current.size === 0) return
    const hydratePlan = (cur: TopFloorplanPlan | null): TopFloorplanPlan | null => {
      if (!cur) return cur
      let changed = false
      const nextSubblocks = cur.subblocks.map(sb => {
        const pending = pendingAutoHydrateRef.current.get(sb.inst_name)
        if (!pending) return sb
        if (sb.mode !== 'real_db' || sb.bound_fp_version_id !== pending.fpVersionId) {
          pendingAutoHydrateRef.current.delete(sb.inst_name)
          return sb
        }
        const bundle = bundlesByFpId[pending.fpVersionId]
        if (!bundle) return sb
        pendingAutoHydrateRef.current.delete(sb.inst_name)
        const hydrated = hydrateAutoBoundSubblockWithBundle(
          sb,
          bundle,
          pending.source,
          cur.die_width_um,
          cur.die_height_um,
        )
        if (hydrated !== sb) changed = true
        return hydrated
      })
      return changed ? { ...cur, subblocks: nextSubblocks } : cur
    }
    if (planRef) {
      const cur = planRef.current
      const next = hydratePlan(cur)
      if (next !== cur) {
        planRef.current = next
        setPlan(next)
      }
    } else {
      setPlan(hydratePlan)
    }
  }, [bundlesByFpId, planRef, setPlan])

  const resolvedBuses = useMemo(
    () => (plan ? resolveAllTopBuses(plan, bundlesByFpId) : []),
    [plan, bundlesByFpId],
  )

  const macroLayoutCacheRef = useRef<Map<string, { key: string; bundle: TopSubblockBundle; result: SubblockMacroLayoutResult }>>(new Map())
  const macroLayoutsByInst = useMemo(() => {
    const out: Record<string, SubblockMacroLayoutResult> = {}
    if (!plan) return out
    const cache = macroLayoutCacheRef.current
    const activeIds = new Set<string>()
    for (const sb of plan.subblocks) {
      activeIds.add(sb.inst_name)
      const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
      if (!bundle || bundle.macros.length === 0) continue
      const polyKey = sb.polygon ? sb.polygon.map(p => `${p[0]},${p[1]}`).join(';') : ''
      const key = `${sb.mode}|${sb.bound_fp_version_id || ''}|${sb.width}|${sb.height}|${sb.core_margin_um || 0}|${polyKey}`
      const hit = cache.get(sb.inst_name)
      if (hit && hit.key === key && hit.bundle === bundle) {
        out[sb.inst_name] = hit.result
      } else {
        const result = layoutInternalMacrosForSubblock(sb, bundle)
        cache.set(sb.inst_name, { key, bundle, result })
        out[sb.inst_name] = result
      }
    }
    for (const k of cache.keys()) {
      if (!activeIds.has(k)) cache.delete(k)
    }
    return out
  }, [plan, bundlesByFpId])

  return {
    bundlesByFpId,
    pendingAutoHydrateRef,
    fetchSubblockBundle,
    prepareAutoBoundPlan,
    resolvedBuses,
    macroLayoutsByInst,
  }
}
