import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Cable, LoaderCircle } from 'lucide-react'
import type { AtlasCatalog } from '@/features/atlas/atlasContext'
import {
  floorplanRequest,
  type FloorplanVersionDetail,
} from './floorplanApi'
import { TopFloorplanCanvas } from './TopFloorplanCanvas'
import type { RulerItem } from './rulerGeometry'
import {
  DEFAULT_TOP_CANVAS_LAYERS,
  leafInstName,
  type TopCanvasLayers,
  type TopCanvasTool,
} from './topCanvasHelpers'
import {
  buildTopPlanFromScene,
  hydrateAutoBoundSubblockWithBundle,
  layoutInternalMacrosForSubblock,
  resolveAllTopBuses,
  type SubblockMacroLayoutResult,
  type TopCatalogData,
  type TopFloorplanPlan,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from './topFloorplan'

export interface TopBusPaneViewProps {
  areaProjectId: string
  projectName: string
  processName?: string | null
  targetBlockId?: string
  targetBlockName?: string
  targetDesignName?: string
  demo: boolean
  catalog: AtlasCatalog | null
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  onSwitchToLayout?: () => void
  onResolvedBusColors?: (colorByBusName: Record<string, string>) => void
}

const NOOP = () => {}
const NOOP_ASYNC = async () => {}

function normIdent(s: string | null | undefined): string {
  return (s || '').trim().toLowerCase()
}

function stripInstPrefix(s: string): string {
  return s.replace(/^(?:u_|i_|inst_|blk_|sub_|top_)+/i, '')
}

function normAlnum(s: string | null | undefined): string {
  return normIdent(s).replace(/[^a-z0-9]/g, '')
}

/**
 * Match the currently reviewed sub-block to its corresponding instance in the TOP Floorplan plan.
 */
export function findMatchingTopSubblockInst(
  plan: TopFloorplanPlan | null,
  target: { blockId?: string; blockName?: string; designName?: string },
): string {
  if (!plan || plan.subblocks.length === 0) return ''
  const ordered: TopSubblockEntry[] = [
    ...plan.subblocks.filter(sb => sb.kind === 'subblock'),
    ...plan.subblocks.filter(sb => sb.kind !== 'subblock'),
  ]
  const targetId = (target.blockId || '').trim()
  if (targetId) {
    const byId = ordered.find(sb => sb.bound_block_id && sb.bound_block_id === targetId)
    if (byId) return byId.inst_name
  }

  const rawNames = [target.blockName, target.designName]
    .map(normIdent)
    .filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i)
  if (rawNames.length === 0) return ''

  // 1. Exact case-insensitive match on bound_block_name, master, inst_name, or leaf inst name
  for (const cand of rawNames) {
    const hit = ordered.find(sb => {
      const leaf = normIdent(leafInstName(sb.inst_name))
      return (
        normIdent(sb.bound_block_name) === cand ||
        normIdent(sb.master) === cand ||
        normIdent(sb.inst_name) === cand ||
        leaf === cand
      )
    })
    if (hit) return hit.inst_name
  }

  // 2. Stripped prefix match (e.g. u_cpu_core -> cpu_core vs CPU_CORE)
  const strippedTargets = rawNames.map(stripInstPrefix).filter(Boolean)
  for (const cand of strippedTargets) {
    const hit = ordered.find(sb => {
      const leafStripped = stripInstPrefix(normIdent(leafInstName(sb.inst_name)))
      const masterStripped = stripInstPrefix(normIdent(sb.master))
      const boundStripped = stripInstPrefix(normIdent(sb.bound_block_name))
      return leafStripped === cand || masterStripped === cand || boundStripped === cand
    })
    if (hit) return hit.inst_name
  }

  // 3. Normalized alphanumeric exact match
  const alnumTargets = strippedTargets.map(normAlnum).filter(Boolean)
  for (const cand of alnumTargets) {
    const hit = ordered.find(sb => {
      const leafA = normAlnum(stripInstPrefix(normIdent(leafInstName(sb.inst_name))))
      const masterA = normAlnum(sb.master)
      const boundA = normAlnum(sb.bound_block_name)
      return leafA === cand || masterA === cand || boundA === cand
    })
    if (hit) return hit.inst_name
  }

  // 4. Token / prefix containment match (e.g. "CPU" -> "CPU_CORE" / "u_cpu_core", "GPU" -> "GPU_SHADER")
  for (const cand of strippedTargets) {
    if (cand.length < 2) continue
    const hit = ordered.find(sb => {
      const fields = [
        normIdent(sb.bound_block_name),
        normIdent(sb.master),
        stripInstPrefix(normIdent(leafInstName(sb.inst_name))),
      ].filter(Boolean)
      return fields.some(f => {
        const tokens = f.split(/[^a-z0-9]+/).filter(Boolean)
        return tokens.includes(cand) || f.startsWith(`${cand}_`) || cand.startsWith(`${f}_`)
      })
    })
    if (hit) return hit.inst_name
  }

  // 5. Fallback: unique substring containment
  for (const cand of alnumTargets) {
    if (cand.length < 3) continue
    const hits = ordered.filter(sb => {
      const leafA = normAlnum(leafInstName(sb.inst_name))
      const masterA = normAlnum(sb.master)
      const boundA = normAlnum(sb.bound_block_name)
      return leafA.includes(cand) || masterA.includes(cand) || boundA.includes(cand)
    })
    if (hits.length === 1) return hits[0].inst_name
  }

  return ''
}

export function TopBusPaneView({
  areaProjectId,
  projectName,
  processName,
  targetBlockId,
  targetBlockName,
  targetDesignName,
  demo,
  catalog,
  authRequest,
  onSwitchToLayout,
  onResolvedBusColors,
}: TopBusPaneViewProps) {
  const [plan, setPlan] = useState<TopFloorplanPlan | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [bundlesByFpId, setBundlesByFpId] = useState<Record<string, TopSubblockBundle>>({})
  const bundlesRef = useRef(bundlesByFpId)
  bundlesRef.current = bundlesByFpId
  const inflightBundlesRef = useRef<Record<string, Promise<TopSubblockBundle>>>({})
  const pendingAutoHydrateRef = useRef<Map<string, { fpVersionId: string; source: 'scene' | 'blank' }>>(new Map())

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

  const [tool, setTool] = useState<TopCanvasTool>('bus')
  const [layers, setLayers] = useState<TopCanvasLayers>(() => ({
    ...DEFAULT_TOP_CANVAS_LAYERS,
    buses: true,
    ports: true,
    labels: true,
  }))
  const [rulers, setRulers] = useState<RulerItem[]>([])
  const [selectedBusId, setSelectedBusId] = useState('')
  const [hoveredBusId, setHoveredBusId] = useState('')
  const [focusConnectedOnly, setFocusConnectedOnly] = useState(true)
  const [fitSeq, setFitSeq] = useState(0)

  const fetchSubblockBundle = useCallback(
    async (fpVersionId: string): Promise<TopSubblockBundle> => {
      const cached = bundlesRef.current[fpVersionId]
      if (cached) return cached
      const existing = inflightBundlesRef.current[fpVersionId]
      if (existing) return existing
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
        })
      inflightBundlesRef.current[fpVersionId] = req
      return req
    },
    [authRequest, demo, catalog, processName],
  )

  // Load TOP catalog -> resolve saved TOP plan or TOP DEF scene
  useEffect(() => {
    if (!areaProjectId && !demo) {
      setPlan(null)
      setLoading(false)
      setError('')
      return
    }
    const ctrl = new AbortController()
    let alive = true
    setLoading(true)
    setError('')
    pendingAutoHydrateRef.current.clear()

    const pid = areaProjectId || 'demo-proj'
    const qs = processName ? `?process=${encodeURIComponent(processName)}` : ''

    ;(async () => {
      try {
        const topCat = await floorplanRequest<TopCatalogData>(
          authRequest,
          demo,
          catalog,
          `/projects/${encodeURIComponent(pid)}/top-catalog${qs}`,
          undefined,
          ctrl.signal,
        )
        if (!alive || ctrl.signal.aborted) return

        const topBlock =
          topCat.blocks.find(b => b.is_top) ||
          topCat.blocks.find(b => b.fp_versions.some(v => v.scope_kind === 'top'))
        const latestTopFp = topBlock?.fp_versions?.[0] || null

        let resolved: TopFloorplanPlan | null = null
        let fromScene = false
        if (latestTopFp && topCat.top_plans.length > 0) {
          const savedForBase = topCat.top_plans.find(tp => tp.base_fp_version_id === latestTopFp.id)
          if (savedForBase) resolved = { ...savedForBase }
        }
        if (!resolved && latestTopFp) {
          const detail = await floorplanRequest<FloorplanVersionDetail>(
            authRequest,
            demo,
            catalog,
            `/versions/${encodeURIComponent(latestTopFp.id)}`,
            undefined,
            ctrl.signal,
          )
          if (!alive || ctrl.signal.aborted) return
          if (detail?.scene) {
            resolved = buildTopPlanFromScene(detail.scene, latestTopFp.id, topCat)
            fromScene = true
          }
        }
        if (!resolved && topCat.top_plans.length > 0) {
          resolved = { ...topCat.top_plans[0] }
        }

        if (resolved && fromScene) {
          const nextSubblocks = resolved.subblocks.map(sb => {
            if (sb.kind !== 'subblock' || sb.mode !== 'real_db' || !sb.bound_fp_version_id) return sb
            const cachedBundle = bundlesRef.current[sb.bound_fp_version_id]
            if (cachedBundle) {
              return hydrateAutoBoundSubblockWithBundle(
                sb,
                cachedBundle,
                'scene',
                resolved!.die_width_um,
                resolved!.die_height_um,
              )
            }
            pendingAutoHydrateRef.current.set(sb.inst_name, {
              fpVersionId: sb.bound_fp_version_id,
              source: 'scene',
            })
            return sb
          })
          resolved = { ...resolved, subblocks: nextSubblocks }
        }

        setPlan(resolved)
      } catch (err) {
        if (!alive || ctrl.signal.aborted) return
        setPlan(null)
        setError(err instanceof Error ? err.message : 'TOP Bus 데이터를 불러오지 못했습니다.')
      } finally {
        if (alive && !ctrl.signal.aborted) setLoading(false)
      }
    })()

    return () => {
      alive = false
      ctrl.abort()
    }
  }, [areaProjectId, processName, demo, catalog, authRequest])

  // Auto-select the current sub-block whenever plan or target block changes
  useEffect(() => {
    if (!plan) {
      setSelectedInst('')
      setSelectedBusId('')
      return
    }
    const matched = findMatchingTopSubblockInst(plan, {
      blockId: targetBlockId,
      blockName: targetBlockName,
      designName: targetDesignName,
    })
    setSelectedInst(matched)
    setSelectedBusId('')
    if (!matched) setFitSeq(s => s + 1)
  }, [plan, targetBlockId, targetBlockName, targetDesignName, setSelectedInst])

  // Preload real_db sub-block bundles
  useEffect(() => {
    if (!plan) return
    for (const sb of plan.subblocks) {
      if (sb.mode === 'real_db' && sb.bound_fp_version_id && !bundlesRef.current[sb.bound_fp_version_id]) {
        void fetchSubblockBundle(sb.bound_fp_version_id).catch(() => undefined)
      }
    }
  }, [plan, fetchSubblockBundle])

  // Hydrate freshly auto-bound sub-blocks once bundles arrive
  useEffect(() => {
    if (pendingAutoHydrateRef.current.size === 0) return
    setPlan(cur => {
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
    })
  }, [bundlesByFpId])

  const resolvedBuses = useMemo(
    () => (plan ? resolveAllTopBuses(plan, bundlesByFpId) : []),
    [plan, bundlesByFpId],
  )

  // Notify parent of resolved TOP bus colors so block-level bus instances can share the same color palette
  useEffect(() => {
    if (!onResolvedBusColors) return
    const colorMap: Record<string, string> = {}
    for (const b of resolvedBuses) {
      if (selectedInst && b.link.src_inst !== selectedInst && b.link.dst_inst !== selectedInst) continue
      const name = (b.link.bus_name || '').trim()
      if (name && b.color && !colorMap[name]) {
        colorMap[name] = b.color
      }
    }
    onResolvedBusColors(colorMap)
  }, [resolvedBuses, selectedInst, onResolvedBusColors])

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

  if (error) {
    return (
      <div className="fp-pane-empty" role="alert">
        <Cable size={20} aria-hidden="true" />
        <strong>TOP Bus 뷰 불러오기 오류</strong>
        <p>{error}</p>
        {onSwitchToLayout && (
          <button type="button" className="fp-cts-mini-btn" onClick={onSwitchToLayout}>
            도면으로 전환
          </button>
        )}
      </div>
    )
  }

  if (loading && !plan) {
    return (
      <div className="fp-pane-empty" role="status" aria-live="polite">
        <LoaderCircle size={22} className="spin" aria-hidden="true" />
        <strong>TOP Bus 뷰를 불러오는 중…</strong>
        <p>{projectName || 'TOP'} 계획 및 연결 버스 정보를 준비하고 있습니다.</p>
      </div>
    )
  }

  if (!plan) {
    return (
      <div className="fp-pane-empty">
        <Cable size={20} aria-hidden="true" />
        <strong>표시할 TOP Floorplan 데이터가 없습니다</strong>
        <p>{projectName || '현재 프로젝트'}에 TOP DEF 또는 저장된 TOP 계획이 등록되어 있지 않습니다.</p>
        {onSwitchToLayout && (
          <button type="button" className="fp-cts-mini-btn" onClick={onSwitchToLayout}>
            도면으로 전환
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="fp-pane-top-bus-host" data-testid="top-bus-split-pane">
      <TopFloorplanCanvas
        plan={plan}
        bundlesByFpId={bundlesByFpId}
        macroLayoutsByInst={macroLayoutsByInst}
        resolvedBuses={resolvedBuses}
        selectedInst={selectedInst}
        onSelectInst={setSelectedInst}
        selectedSet={selectedSet}
        onSelectedSetChange={handleSelectedSetChange}
        selectedBusId={selectedBusId}
        onSelectBusId={setSelectedBusId}
        hoveredBusId={hoveredBusId}
        onHoverBusId={setHoveredBusId}
        focusConnectedOnly={focusConnectedOnly}
        onToggleFocusConnectedOnly={() => setFocusConnectedOnly(v => !v)}
        protocolFilter="ALL"
        tool={tool}
        onToolChange={next => {
          if (next === 'place' || next === 'polygon') return
          setTool(next)
        }}
        layers={layers}
        onLayersChange={setLayers}
        snapEnabled={false}
        onSnapEnabledChange={NOOP}
        snapGrid={10}
        onSnapGridChange={NOOP}
        rulers={rulers}
        onRulersChange={setRulers}
        isFullscreen={false}
        onToggleFullscreen={NOOP}
        canWrite={false}
        isDirty={false}
        savingPlan={false}
        onSavePlan={NOOP_ASYNC}
        onPreviewPlanChange={NOOP}
        onCommitPlanChange={NOOP}
        canUndo={false}
        canRedo={false}
        onUndo={NOOP}
        onRedo={NOOP}
        fitSeq={fitSeq}
        embeddedReadOnly
        autoZoomSelectedBuses
      />
    </div>
  )
}
