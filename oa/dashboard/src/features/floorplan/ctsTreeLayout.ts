/**
 * Fusion Compiler-style Horizontal Clock Tree Layout Engine (`Left → Right`).
 *
 * Pure layout & timing-analysis helpers for `CtsAnalyzerDock`:
 *   - X-axis (Left → Right): Actual Arrival Latency (ps) in `latency` mode, or Logic Level (`L0..Lmax`) in `levels` mode.
 *   - Y-axis (Top → Bottom): Compact vertically stacked branches sorted cleanly by clock domain & latency profile.
 *   - Priority-guided representative selection for large clock trees (>420 cells) that ALWAYS preserves
 *     root→leaf spines to the worst (max latency), earliest (min latency), OOB, and selected paths,
 *     and rolls up sinks of pruned subtrees onto their nearest kept ancestor so zero sink spread data is lost.
 *   - Transparent timing classification (`exact` | `partial` | `sink_only` | `none`) with ancestor↔descendant
 *     interpolation for missing cell arrival times (never silently collapsing `NaN` cells to `0 ps`).
 */

import {
  CTS_SINK_FLAG_OUT_OF_BOUND,
  type CtsClockFamilyTotals,
  type CtsClockSummary,
  type CtsPackStore,
} from './ctsPack'

export type CtsTimingStatus = 'exact' | 'partial' | 'sink_only' | 'none'

export interface LeafSinkBand {
  count: number
  minLat: number
  medLat: number
  maxLat: number
  oobCount: number
  worstSinkIdx: number
  isRolledUp: boolean
}

export interface HorizontalTreeNode {
  nodeId: number
  parentId: number
  clockId: number
  isClockEntry: boolean
  depth: number
  role: number
  arrivalPs: number // raw decoded value (NaN if absent)
  plotArrivalPs: number // exact arrivalPs when finite, or interpolated when partial/sink_only, NaN when none
  isTimingEstimated: boolean
  stageDelayPs: number | null
  slewPs: number
  fanout: number
  sinkCount: number
  xUm: number
  yUm: number
  xVal: number // X coordinate in axis units (ps when useLatencyX, depth when !useLatencyX)
  ySlot: number // vertical leaf slot in [0 .. leafCount - 1]
  sinkBand: LeafSinkBand | null
  prunedChildCount: number
  prunedSinkCount: number
}

export interface HorizontalTreeLayout {
  nodes: HorizontalTreeNode[]
  edges: [HorizontalTreeNode, HorizontalTreeNode][]
  totalNodesInScope: number
  isPruned: boolean
  leafCount: number
  minDepth: number
  maxDepth: number // includes +1 Sinks column when showSinkBands
  nodeMaxDepth: number
  axisMin: number
  axisMax: number
  useLatencyX: boolean
  timingStatus: CtsTimingStatus
  timedNodeCount: number
  sinkMinLat: number | null
  sinkMedLat: number | null
  sinkMaxLat: number | null
}

export const MAX_CTS_TREE_NODES = 420
export const DEFAULT_CTS_TREE_LEAF_BUDGET = 72

/** Generate clean human-readable axis ticks (1, 2, 2.5, 5 × 10^k) for any zoomed latency window. */
export function computeNiceLatencyTicks(minVal: number, maxVal: number, targetCount = 6): number[] {
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return []
  const span = maxVal - minVal
  if (span <= 1e-6) return [Number(minVal.toFixed(1))]
  const rawStep = span / Math.max(2, targetCount)
  const mag = 10 ** Math.floor(Math.log10(rawStep))
  const norm = rawStep / mag
  let niceNorm = 1
  if (norm <= 1.2) niceNorm = 1
  else if (norm <= 2.2) niceNorm = 2
  else if (norm <= 3.0) niceNorm = 2.5
  else if (norm <= 6.5) niceNorm = 5
  else niceNorm = 10
  const step = Math.max(0.5, niceNorm * mag)
  const start = Math.ceil((minVal - step * 1e-6) / step) * step
  const ticks: number[] = []
  for (let v = start; v <= maxVal + step * 1e-6 && ticks.length < 40; v += step) {
    const clean = Math.abs(v) < 1e-9 ? 0 : Number(v.toFixed(step < 1 ? 1 : 0))
    ticks.push(clean)
  }
  return ticks
}

export function formatLatencyTick(val: number): string {
  if (!Number.isFinite(val)) return ''
  const rounded = Math.abs(val - Math.round(val)) < 0.05 ? Math.round(val) : Number(val.toFixed(1))
  return `${rounded}ps`
}

function snapAxisBounds(minData: number, maxData: number): [number, number] {
  const rawSpan = Math.max(1, maxData - minData)
  // Start at 0 when root is near 0ps; zoom into actual window when clock has a large source/parent latency offset.
  const rawLo = minData >= 0 && minData <= rawSpan * 0.25 ? 0 : minData - rawSpan * 0.04
  const rawHi = maxData + rawSpan * 0.03
  const span = Math.max(1, rawHi - rawLo)
  const rawStep = span / 8
  const mag = 10 ** Math.floor(Math.log10(rawStep))
  const norm = rawStep / mag
  const step = Math.max(0.5, (norm <= 1.2 ? 1 : norm <= 2.2 ? 2 : norm <= 3.0 ? 2.5 : norm <= 6.5 ? 5 : 10) * mag)
  const lo = rawLo === 0 ? 0 : Math.floor(rawLo / step) * step
  const hi = Math.max(lo + step, Math.ceil(rawHi / step) * step)
  return [lo, hi]
}

export interface BuildHorizontalTreeArgs {
  store: CtsPackStore
  effectiveClockId: number
  graphClockIds: Set<number>
  activeClock: CtsClockSummary | null
  activeClockFamily: CtsClockFamilyTotals | null
  includeDerived: boolean
  graphMode: 'latency' | 'levels'
  showSinkBands: boolean
  skewGroupFilter: string
  selectedNodeId: number | null
  selectedSinkIdx: number | null
  maxNodes?: number
  maxLeaves?: number
}

export function computeTreeMidpointYSlots(opts: {
  roots: Iterable<number>
  allNodeIds: Iterable<number>
  getChildren: (id: number) => readonly number[] | undefined
  rootGap?: number
}): { ySlotById: Map<number, number>; leafCursor: number } {
  const ySlotById = new Map<number, number>()
  const yVisited = new Set<number>()
  const rootGap = opts.rootGap ?? 0
  let leafCursor = 0

  const placeY = (nid: number): number => {
    if (yVisited.has(nid)) return ySlotById.get(nid) ?? 0
    yVisited.add(nid)
    const kids = (opts.getChildren(nid) || []).filter(k => !yVisited.has(k))
    if (kids.length === 0) {
      const slot = leafCursor++
      ySlotById.set(nid, slot)
      return slot
    }
    let first = Infinity
    let last = -Infinity
    for (const ch of kids) {
      const sSlot = placeY(ch)
      if (sSlot < first) first = sSlot
      if (sSlot > last) last = sSlot
    }
    const mid = (first + last) * 0.5
    ySlotById.set(nid, mid)
    return mid
  }

  for (const r of opts.roots) {
    placeY(r)
    if (rootGap !== 0) leafCursor += rootGap
  }
  for (const nid of opts.allNodeIds) {
    if (!yVisited.has(nid)) placeY(nid)
  }
  return { ySlotById, leafCursor }
}

export function buildHorizontalCtsTreeLayout({
  store,
  effectiveClockId,
  graphClockIds,
  activeClock,
  activeClockFamily,
  includeDerived,
  graphMode,
  showSinkBands,
  skewGroupFilter,
  selectedNodeId,
  selectedSinkIdx,
  maxNodes = MAX_CTS_TREE_NODES,
  maxLeaves = DEFAULT_CTS_TREE_LEAF_BUDGET,
}: BuildHorizontalTreeArgs): HorizontalTreeLayout {
  const nd = store.nodes
  const s = store.sinks
  const empty: HorizontalTreeLayout = {
    nodes: [],
    edges: [],
    totalNodesInScope: 0,
    isPruned: false,
    leafCount: 1,
    minDepth: 0,
    maxDepth: 1,
    nodeMaxDepth: 1,
    axisMin: 0,
    axisMax: 100,
    useLatencyX: false,
    timingStatus: 'none',
    timedNodeCount: 0,
    sinkMinLat: null,
    sinkMedLat: null,
    sinkMaxLat: null,
  }
  if (nd.count === 0) return empty

  const effectiveDepthOf = (idx: number) =>
    store.getEffectiveDepth(nd.clockId[idx], nd.depth[idx], effectiveClockId)

  // 1. Resolve ALL true entry roots in scope (parent absent or outside graphClockIds),
  //    prioritizing roots of `effectiveClockId` and shallowest depth so parent→child edges are NEVER broken.
  const primaryRootSet = new Set<number>(store.rootsByClockId.get(effectiveClockId) || [])
  const initialRoots: number[] = []
  const seenRoot = new Set<number>()
  for (let i = 0; i < nd.count; i++) {
    if (!graphClockIds.has(nd.clockId[i])) continue
    const pid = nd.parentId[i]
    const pIdx = pid >= 0 ? store.nodeIdxById.get(pid) : undefined
    if (pid < 0 || pIdx === undefined || !graphClockIds.has(nd.clockId[pIdx])) {
      const nid = nd.nodeId[i]
      if (!seenRoot.has(nid)) {
        seenRoot.add(nid)
        initialRoots.push(nid)
      }
    }
  }
  if (initialRoots.length === 0) {
    for (const r of store.rootsByClockId.get(effectiveClockId) || []) {
      const idx = store.nodeIdxById.get(r)
      if (idx !== undefined && graphClockIds.has(nd.clockId[idx]) && !seenRoot.has(r)) {
        seenRoot.add(r)
        initialRoots.push(r)
      }
    }
  }
  if (initialRoots.length === 0) return empty

  initialRoots.sort((a, b) => {
    const pa = primaryRootSet.has(a) ? 0 : 1
    const pb = primaryRootSet.has(b) ? 0 : 1
    if (pa !== pb) return pa - pb
    const ia = store.nodeIdxById.get(a)!
    const ib = store.nodeIdxById.get(b)!
    const da = effectiveDepthOf(ia)
    const db = effectiveDepthOf(ib)
    if (da !== db) return da - db
    return (nd.sinkCount[ib] || 0) - (nd.sinkCount[ia] || 0)
  })

  // 2. Discover full reachable scope (cycle-safe) preserving every parent→child link inside graphClockIds.
  const scopeSet = new Set<number>()
  const scopeOrder: number[] = []
  const parentInScope = new Map<number, number>()
  const childrenInScope = new Map<number, number[]>()
  const bfsFrom = (seeds: number[]) => {
    const queue = [...seeds]
    let head = 0
    while (head < queue.length && scopeOrder.length < 100_000) {
      const nid = queue[head++]
      if (scopeSet.has(nid)) continue
      const idx = store.nodeIdxById.get(nid)
      if (idx === undefined || !graphClockIds.has(nd.clockId[idx])) continue
      scopeSet.add(nid)
      scopeOrder.push(nid)
      const kids = store.childrenByNodeId.get(nid)
      if (!kids || kids.length === 0) continue
      const keptKids: number[] = []
      for (let k = 0; k < kids.length; k++) {
        const ch = kids[k]
        if (scopeSet.has(ch) || ch === nid) continue
        const chIdx = store.nodeIdxById.get(ch)
        if (chIdx !== undefined && graphClockIds.has(nd.clockId[chIdx])) {
          if (!parentInScope.has(ch)) {
            parentInScope.set(ch, nid)
            keptKids.push(ch)
            queue.push(ch)
          }
        }
      }
      if (keptKids.length > 0) childrenInScope.set(nid, keptKids)
    }
  }
  bfsFrom(initialRoots)
  // Defensive pass for any cyclic/disconnected in-scope nodes not reached from initialRoots
  if (scopeOrder.length < 100_000) {
    const extraSeeds: number[] = []
    for (let i = 0; i < nd.count; i++) {
      if (!graphClockIds.has(nd.clockId[i])) continue
      const nid = nd.nodeId[i]
      if (!scopeSet.has(nid)) extraSeeds.push(nid)
    }
    if (extraSeeds.length > 0) {
      extraSeeds.sort((a, b) => effectiveDepthOf(store.nodeIdxById.get(a)!) - effectiveDepthOf(store.nodeIdxById.get(b)!))
      for (const sNid of extraSeeds) {
        if (!scopeSet.has(sNid)) bfsFrom([sNid])
      }
    }
  }
  if (scopeOrder.length === 0) return empty

  // 3. Collect deduplicated physical sinks in scope + global skew/latency extrema.
  const sgTarget = skewGroupFilter === 'all' ? -1 : store.index.skew_groups.indexOf(skewGroupFilter)
  const bestSinkByPhys = new Map<number, number>()
  for (let i = 0; i < s.count; i++) {
    if (!graphClockIds.has(s.clockId[i])) continue
    if (sgTarget >= 0 && s.skewGroupId[i] !== sgTarget) continue
    const pid = store.sinkPhysicalId[i]
    const prev = bestSinkByPhys.get(pid)
    if (prev === undefined || store.isBetterSinkRepresentative(i, prev)) {
      bestSinkByPhys.set(pid, i)
    }
  }

  let gMinSink = Infinity
  let gMaxSink = -Infinity
  let minSinkIdx = -1
  let maxSinkIdx = -1
  const oobSinkIndices: number[] = []
  const allSinkLats: number[] = []

  for (const i of bestSinkByPhys.values()) {
    const arr = s.arrivalPs[i]
    if (Number.isFinite(arr)) {
      if (arr < gMinSink) { gMinSink = arr; minSinkIdx = i }
      if (arr > gMaxSink) { gMaxSink = arr; maxSinkIdx = i }
      allSinkLats.push(arr)
    }
    if ((s.flags[i] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0 && oobSinkIndices.length < 3) {
      oobSinkIndices.push(i)
    }
  }

  allSinkLats.sort((a, b) => a - b)
  const fallbackMin = includeDerived
    ? (activeClockFamily?.minLat ?? activeClock?.min_latency_ps ?? null)
    : (activeClock?.min_latency_ps ?? null)
  const fallbackMax = includeDerived
    ? (activeClockFamily?.maxLat ?? activeClock?.max_latency_ps ?? null)
    : (activeClock?.max_latency_ps ?? null)
  const sinkMinLat = Number.isFinite(gMinSink) ? gMinSink : fallbackMin
  const sinkMaxLat = Number.isFinite(gMaxSink) ? gMaxSink : fallbackMax
  const sinkMedLat = allSinkLats.length > 0
    ? allSinkLats[Math.floor(allSinkLats.length / 2)]
    : (activeClock?.median_latency_ps ?? null)

  // 4. Select nodes to display:
  //    - Full tree when <= maxNodes.
  //    - Skeleton-preserving root→leaf branch sampling when > maxNodes so EVERY depth (L0..Lmax)
  //      retains a clean, balanced branching tree structure instead of exploding into 300+ shallow leaves.
  const nodeBudget = Math.max(64, maxNodes)
  const leafBudget = Math.max(24, maxLeaves)
  const kept = new Set<number>()
  const keptOrder: number[] = []

  if (scopeOrder.length <= nodeBudget) {
    for (const nid of scopeOrder) {
      kept.add(nid)
      keptOrder.push(nid)
    }
  } else {
    // Precompute bottom-up subtree descriptors in reverse BFS order (O(N)) so any chosen branch
    // can be expanded all the way to its real worst-late / earliest leaf driver.
    const subWorstLeaf = new Map<number, number>()
    const subBestLeaf = new Map<number, number>()
    const subMaxLat = new Map<number, number>()
    const subMinLat = new Map<number, number>()
    const subMaxDep = new Map<number, number>()
    const subSinkWeight = new Map<number, number>()
    const subHasGen = new Map<number, boolean>()

    for (let i = scopeOrder.length - 1; i >= 0; i--) {
      const nid = scopeOrder[i]
      const idx = store.nodeIdxById.get(nid)!
      const dep = effectiveDepthOf(idx)
      const rawArr = nd.arrivalPs[idx]
      const kids = childrenInScope.get(nid)
      const pid = parentInScope.get(nid)
      const pIdx = pid !== undefined ? store.nodeIdxById.get(pid) : undefined
      let hasGen = pIdx !== undefined && nd.clockId[pIdx] !== nd.clockId[idx]
      if (!kids || kids.length === 0) {
        subWorstLeaf.set(nid, nid)
        subBestLeaf.set(nid, nid)
        subMaxLat.set(nid, Number.isFinite(rawArr) ? rawArr : dep)
        subMinLat.set(nid, Number.isFinite(rawArr) ? rawArr : dep)
        subMaxDep.set(nid, dep)
        subSinkWeight.set(nid, Math.max(1, nd.sinkCount[idx] || 1))
        subHasGen.set(nid, hasGen)
      } else {
        let wLeaf = kids[0]
        let bLeaf = kids[0]
        let maxL = -Infinity
        let minL = Infinity
        let maxD = dep
        let sinkW = nd.sinkCount[idx] || 0
        let kidSinkSum = 0
        for (let k = 0; k < kids.length; k++) {
          const ch = kids[k]
          const cMaxL = subMaxLat.get(ch) ?? -Infinity
          const cMinL = subMinLat.get(ch) ?? Infinity
          const cMaxD = subMaxDep.get(ch) ?? dep
          const cSinkW = subSinkWeight.get(ch) ?? 1
          kidSinkSum += cSinkW
          if (subHasGen.get(ch)) hasGen = true
          if (cMaxD > maxD) maxD = cMaxD
          if (cMaxL > maxL || (cMaxL === maxL && cMaxD > (subMaxDep.get(wLeaf) ?? 0))) {
            maxL = cMaxL
            wLeaf = subWorstLeaf.get(ch) ?? ch
          }
          if (cMinL < minL) {
            minL = cMinL
            bLeaf = subBestLeaf.get(ch) ?? ch
          }
        }
        subWorstLeaf.set(nid, wLeaf)
        subBestLeaf.set(nid, bLeaf)
        subMaxLat.set(nid, Number.isFinite(maxL) ? maxL : (Number.isFinite(rawArr) ? rawArr : dep))
        subMinLat.set(nid, Number.isFinite(minL) ? minL : (Number.isFinite(rawArr) ? rawArr : dep))
        subMaxDep.set(nid, maxD)
        subSinkWeight.set(nid, Math.max(1, sinkW, kidSinkSum))
        subHasGen.set(nid, hasGen)
      }
    }

    const keptKidsCount = new Map<number, number>()
    let keptLeafCount = 0

    const addChain = (targetNid: number): boolean => {
      if (!scopeSet.has(targetNid) || kept.has(targetNid)) return false
      const chain: number[] = []
      let cur: number | undefined = targetNid
      const guard = new Set<number>()
      while (cur !== undefined && !guard.has(cur) && !kept.has(cur)) {
        guard.add(cur)
        chain.push(cur)
        cur = parentInScope.get(cur)
      }
      if (chain.length === 0) return false
      if (kept.size + chain.length > nodeBudget) return false
      for (let i = chain.length - 1; i >= 0; i--) {
        const nid = chain[i]
        if (kept.has(nid)) continue
        kept.add(nid)
        keptOrder.push(nid)
        const pid = parentInScope.get(nid)
        if (pid !== undefined && kept.has(pid)) {
          const prevCnt = keptKidsCount.get(pid) ?? 0
          keptKidsCount.set(pid, prevCnt + 1)
          if (prevCnt === 0) {
            // Parent was a leaf and now has a child -> net leaf count stays unchanged
          } else {
            keptLeafCount++
          }
        } else {
          // New root
          keptLeafCount++
        }
      }
      return true
    }

    // Priority 1: Always preserve roots (to deepest worst leaf), selected, worst-late, earliest, OOB, and generated-clock entries.
    for (const r of initialRoots.slice(0, 8)) {
      addChain(subWorstLeaf.get(r) ?? r)
    }
    if (selectedNodeId !== null) addChain(selectedNodeId)
    if (selectedSinkIdx !== null && selectedSinkIdx >= 0 && selectedSinkIdx < s.count) {
      addChain(s.parentNodeId[selectedSinkIdx])
    }
    if (maxSinkIdx >= 0) addChain(s.parentNodeId[maxSinkIdx])
    if (minSinkIdx >= 0) addChain(s.parentNodeId[minSinkIdx])
    for (const oi of oobSinkIndices) addChain(s.parentNodeId[oi])

    let entryBudget = 16
    for (const nid of scopeOrder) {
      if (entryBudget <= 0 || kept.size >= nodeBudget || keptLeafCount >= leafBudget) break
      const pid = parentInScope.get(nid)
      if (pid === undefined) continue
      const idx = store.nodeIdxById.get(nid)
      const pIdx = store.nodeIdxById.get(pid)
      if (idx !== undefined && pIdx !== undefined && nd.clockId[idx] !== nd.clockId[pIdx]) {
        if (addChain(subWorstLeaf.get(nid) ?? nid)) entryBudget--
      }
    }

    // Priority 2: Round-robin balanced branch expansion from shallowest levels downward.
    // Every time a branch is chosen, we extend a complete root→leaf spine so the tree structure
    // stays intact across ALL depths (L0 → L1 → ... → Lmax) with clean, readable branch spacing.
    let pickBestNext = false
    let madeProgress = true
    while (madeProgress && kept.size < nodeBudget && keptLeafCount < leafBudget) {
      madeProgress = false
      // Group currently kept internal nodes that still have unkept children by depth
      const parentsByDepth = new Map<number, number[]>()
      let minPDepth = Infinity
      let maxPDepth = -1
      for (let i = 0; i < keptOrder.length; i++) {
        const nid = keptOrder[i]
        const allKids = childrenInScope.get(nid)
        if (!allKids || allKids.length === 0) continue
        const shownKids = keptKidsCount.get(nid) ?? 0
        if (shownKids >= allKids.length) continue
        const dep = effectiveDepthOf(store.nodeIdxById.get(nid)!)
        let bucket = parentsByDepth.get(dep)
        if (!bucket) {
          bucket = []
          parentsByDepth.set(dep, bucket)
        }
        bucket.push(nid)
        if (dep < minPDepth) minPDepth = dep
        if (dep > maxPDepth) maxPDepth = dep
      }
      if (maxPDepth < minPDepth) break

      // Expand one representative child branch per depth level (broad upper trunk first, then mid/lower branches)
      for (let dep = minPDepth; dep <= maxPDepth && kept.size < nodeBudget && keptLeafCount < leafBudget; dep++) {
        const parents = parentsByDepth.get(dep)
        if (!parents || parents.length === 0) continue
        // Prioritize parents with fewer shown children first (even branching), then largest sink weight
        parents.sort((a, b) => {
          const ka = keptKidsCount.get(a) ?? 0
          const kb = keptKidsCount.get(b) ?? 0
          if (ka !== kb) return ka - kb
          return (subSinkWeight.get(b) ?? 0) - (subSinkWeight.get(a) ?? 0)
        })

        // Cap per-depth pass so shallow levels don't starve deeper levels
        const depthQuota = Math.max(2, Math.min(parents.length, dep <= 2 ? 6 : 4))
        let addedAtDepth = 0
        for (let pi = 0; pi < parents.length && addedAtDepth < depthQuota && kept.size < nodeBudget && keptLeafCount < leafBudget; pi++) {
          const pNid = parents[pi]
          const allKids = childrenInScope.get(pNid) || []
          // Pick the best unkept child: prefer generated-clock subtrees, then alternating latency extrema & heavy sink branches
          let bestCand = -1
          let bestScore = -Infinity
          for (let k = 0; k < allKids.length; k++) {
            const ch = allKids[k]
            if (kept.has(ch)) continue
            const hasG = subHasGen.get(ch) ? 1 : 0
            const w = subSinkWeight.get(ch) ?? 1
            const latScore = pickBestNext ? -(subMinLat.get(ch) ?? 0) : (subMaxLat.get(ch) ?? 0)
            const depSpan = subMaxDep.get(ch) ?? dep
            const score = hasG * 1e9 + depSpan * 1e5 + Math.log1p(w) * 1e3 + latScore
            if (score > bestScore) {
              bestScore = score
              bestCand = ch
            }
          }
          if (bestCand < 0) continue
          const targetLeaf = pickBestNext
            ? (subBestLeaf.get(bestCand) ?? bestCand)
            : (subWorstLeaf.get(bestCand) ?? bestCand)
          // Try full spine to leaf first; if near nodeBudget, attach the child directly
          if (addChain(targetLeaf) || addChain(bestCand)) {
            madeProgress = true
            addedAtDepth++
            pickBestNext = !pickBestNext
          }
        }
      }
    }
  }

  // 5. Build kept child adjacency & pruned child counts BEFORE sink band assignment so non-leaf
  //    internal nodes never draw horizontal rolled-up sink bars cutting across visible child branches.
  const keptChildrenById = new Map<number, number[]>()
  const prunedChildCountById = new Map<number, number>()
  const keptRoots: number[] = []
  for (const nid of keptOrder) {
    const pid = parentInScope.get(nid)
    if (pid === undefined || !kept.has(pid)) {
      keptRoots.push(nid)
    }
    const allKids = childrenInScope.get(nid) || []
    const visibleKids: number[] = []
    let prunedCnt = 0
    for (const ch of allKids) {
      if (kept.has(ch)) visibleKids.push(ch)
      else prunedCnt++
    }
    keptChildrenById.set(nid, visibleKids)
    if (prunedCnt > 0) prunedChildCountById.set(nid, prunedCnt)
  }

  // 6. Aggregate sink latency spread bars:
  //    - Direct sinks always attach to their driver node.
  //    - Sinks from pruned subtrees roll up onto their nearest kept ancestor ONLY if that ancestor
  //      is a displayed leaf (no visible children); otherwise count them in `prunedSinkCountById`
  //      so intermediate trunk nodes never draw stray sink boxes across child branches.
  const sinkArrsByParent = new Map<
    number,
    { vals: number[]; oob: number; worstIdx: number; worstLat: number; count: number; rolledUp: boolean }
  >()
  const prunedSinkCountById = new Map<number, number>()

  for (const i of bestSinkByPhys.values()) {
    const rawParent = s.parentNodeId[i]
    let anchor = rawParent
    let hops = 0
    while (anchor >= 0 && !kept.has(anchor) && hops < 256) {
      const nextP = parentInScope.get(anchor)
      if (nextP !== undefined) {
        anchor = nextP
      } else {
        const aIdx = store.nodeIdxById.get(anchor)
        if (aIdx === undefined) { anchor = -1; break }
        anchor = nd.parentId[aIdx]
      }
      hops++
    }
    if (anchor < 0 || !kept.has(anchor)) continue

    const isRolledUp = anchor !== rawParent
    const visibleKids = keptChildrenById.get(anchor)
    if (isRolledUp && visibleKids && visibleKids.length > 0) {
      prunedSinkCountById.set(anchor, (prunedSinkCountById.get(anchor) ?? 0) + 1)
      continue
    }

    const arr = s.arrivalPs[i]
    const isOob = (s.flags[i] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0
    let ent = sinkArrsByParent.get(anchor)
    if (!ent) {
      ent = {
        vals: [],
        oob: 0,
        worstIdx: i,
        worstLat: Number.isFinite(arr) ? arr : -Infinity,
        count: 0,
        rolledUp: isRolledUp,
      }
      sinkArrsByParent.set(anchor, ent)
    }
    ent.count++
    if (isRolledUp) ent.rolledUp = true
    if (isOob) ent.oob++
    if (Number.isFinite(arr)) {
      ent.vals.push(arr)
      if (arr > ent.worstLat) {
        ent.worstLat = arr
        ent.worstIdx = i
      }
    }
  }

  const sinkBandByNode = new Map<number, LeafSinkBand>()
  for (const [nid, ent] of sinkArrsByParent.entries()) {
    if (ent.vals.length > 0) {
      ent.vals.sort((a, b) => a - b)
      sinkBandByNode.set(nid, {
        count: ent.count,
        minLat: ent.vals[0],
        medLat: ent.vals[Math.floor(ent.vals.length / 2)],
        maxLat: ent.vals[ent.vals.length - 1],
        oobCount: ent.oob,
        worstSinkIdx: ent.worstIdx,
        isRolledUp: ent.rolledUp,
      })
    } else if (ent.count > 0) {
      sinkBandByNode.set(nid, {
        count: ent.count,
        minLat: Number.NaN,
        medLat: Number.NaN,
        maxLat: Number.NaN,
        oobCount: ent.oob,
        worstSinkIdx: ent.worstIdx,
        isRolledUp: ent.rolledUp,
      })
    }
  }

  // 7. Classify timing availability & compute exact or interpolated plotArrivalPs for every kept node.
  //    Guard against degenerate constant/zero dummy node arrival_ps across multi-level trees so
  //    nodes never collapse onto a single vertical line and destroy the tree structure.
  let timedNodeCount = 0
  let nodeMinDepth = Infinity
  let nodeMaxDepth = 0
  let minNodeArr = Infinity
  let maxNodeArr = -Infinity
  for (const nid of keptOrder) {
    const idx = store.nodeIdxById.get(nid)!
    const d = effectiveDepthOf(idx)
    if (d < nodeMinDepth) nodeMinDepth = d
    if (d > nodeMaxDepth) nodeMaxDepth = d
    const rawArr = nd.arrivalPs[idx]
    if (Number.isFinite(rawArr)) {
      timedNodeCount++
      if (rawArr < minNodeArr) minNodeArr = rawArr
      if (rawArr > maxNodeArr) maxNodeArr = rawArr
    }
  }
  if (!Number.isFinite(nodeMinDepth)) nodeMinDepth = 0
  if (nodeMaxDepth < nodeMinDepth) nodeMaxDepth = nodeMinDepth

  const hasSinkTiming = allSinkLats.length > 0 || (sinkMaxLat !== null && Number.isFinite(sinkMaxLat))
  const isDegenerateConstantNodes =
    timedNodeCount > 1 &&
    nodeMaxDepth > nodeMinDepth &&
    Number.isFinite(minNodeArr) &&
    Number.isFinite(maxNodeArr) &&
    (maxNodeArr - minNodeArr) <= 0.1

  const effectiveTimedCount = isDegenerateConstantNodes ? 0 : timedNodeCount
  const timingStatus: CtsTimingStatus =
    effectiveTimedCount === keptOrder.length && keptOrder.length > 0
      ? 'exact'
      : effectiveTimedCount > 0
        ? 'partial'
        : hasSinkTiming
          ? 'sink_only'
          : 'none'

  const useLatencyX = graphMode === 'latency' && timingStatus !== 'none'

  // Bottom-up downstream timing anchor for untimed nodes (only used when timingStatus is 'partial' or 'sink_only').
  const plotArrivalById = new Map<number, number>()
  const isEstById = new Map<number, boolean>()

  if (timingStatus === 'exact') {
    for (const nid of keptOrder) {
      const idx = store.nodeIdxById.get(nid)!
      plotArrivalById.set(nid, nd.arrivalPs[idx])
      isEstById.set(nid, false)
    }
  } else if (timingStatus === 'partial' || timingStatus === 'sink_only') {
    const rawCellArr = (idx: number) => (isDegenerateConstantNodes ? Number.NaN : nd.arrivalPs[idx])
    const descAnchor = new Map<number, { lat: number; depth: number } | null>()
    const anchorVisited = new Set<number>()
    const computeDescAnchor = (nid: number): { lat: number; depth: number } | null => {
      if (descAnchor.has(nid)) return descAnchor.get(nid)!
      if (anchorVisited.has(nid)) return null
      anchorVisited.add(nid)
      const idx = store.nodeIdxById.get(nid)!
      const raw = rawCellArr(idx)
      const dep = effectiveDepthOf(idx)
      if (Number.isFinite(raw)) {
        const res = { lat: raw, depth: dep }
        descAnchor.set(nid, res)
        return res
      }
      const kids = keptChildrenById.get(nid) || []
      let sumLat = 0
      let sumDepth = 0
      let cnt = 0
      for (const ch of kids) {
        const sub = computeDescAnchor(ch)
        if (sub) {
          sumLat += sub.lat
          sumDepth += sub.depth
          cnt++
        }
      }
      const sb = sinkBandByNode.get(nid)
      if (sb && Number.isFinite(sb.medLat)) {
        sumLat += sb.medLat
        sumDepth += dep + 1
        cnt++
      }
      const res = cnt > 0 ? { lat: sumLat / cnt, depth: sumDepth / cnt } : null
      descAnchor.set(nid, res)
      return res
    }
    for (const r of keptRoots) computeDescAnchor(r)
    for (const nid of keptOrder) {
      if (!descAnchor.has(nid)) computeDescAnchor(nid)
    }

    const fallbackSinkTarget = sinkMedLat ?? sinkMaxLat ?? 0
    const walkTopDown = (nid: number, ancLat: number, ancDepth: number, visited: Set<number>) => {
      if (visited.has(nid)) return
      visited.add(nid)
      const idx = store.nodeIdxById.get(nid)!
      const raw = rawCellArr(idx)
      const dep = effectiveDepthOf(idx)
      let resolved: number
      if (Number.isFinite(raw)) {
        resolved = raw
        isEstById.set(nid, false)
      } else {
        const da = descAnchor.get(nid)
        const targetLat = da ? da.lat : fallbackSinkTarget
        const targetDepth = da ? da.depth : Math.max(dep + 1, nodeMaxDepth + 1)
        const denom = targetDepth - ancDepth
        const frac = denom > 1e-6 ? Math.max(0, Math.min(1, (dep - ancDepth) / denom)) : 0
        resolved = ancLat + (targetLat - ancLat) * frac
        isEstById.set(nid, true)
      }
      plotArrivalById.set(nid, resolved)
      for (const ch of keptChildrenById.get(nid) || []) {
        walkTopDown(ch, resolved, dep, visited)
      }
    }
    const tdVisited = new Set<number>()
    const rootBaseLat = sinkMinLat !== null && sinkMinLat < 0 ? sinkMinLat : 0
    for (const r of keptRoots) {
      const rIdx = store.nodeIdxById.get(r)!
      const rRaw = rawCellArr(rIdx)
      walkTopDown(r, Number.isFinite(rRaw) ? rRaw : rootBaseLat, effectiveDepthOf(rIdx), tdVisited)
    }
    for (const nid of keptOrder) {
      if (!plotArrivalById.has(nid)) {
        const idx = store.nodeIdxById.get(nid)!
        walkTopDown(nid, rootBaseLat, effectiveDepthOf(idx), tdVisited)
      }
    }
  } else {
    for (const nid of keptOrder) {
      plotArrivalById.set(nid, Number.NaN)
      isEstById.set(nid, false)
    }
  }

  // 8. Sort sibling branches cleanly (same clock family grouped, ordered by subtree max latency -> readable skew profile)
  //    and assign compact vertical Y slots (`0 .. leafCount - 1`).
  const subtreeMaxLat = new Map<number, number>()
  const sortVisited = new Set<number>()
  const calcSubtreeMaxLat = (nid: number): number => {
    const cached = subtreeMaxLat.get(nid)
    if (cached !== undefined) return cached
    if (sortVisited.has(nid)) return 0
    sortVisited.add(nid)
    const pa = plotArrivalById.get(nid)
    let best = Number.isFinite(pa) ? pa! : effectiveDepthOf(store.nodeIdxById.get(nid)!)
    const sb = sinkBandByNode.get(nid)
    if (sb && Number.isFinite(sb.maxLat) && sb.maxLat > best) best = sb.maxLat
    for (const ch of keptChildrenById.get(nid) || []) {
      const sub = calcSubtreeMaxLat(ch)
      if (sub > best) best = sub
    }
    subtreeMaxLat.set(nid, best)
    return best
  }
  for (const r of keptRoots) calcSubtreeMaxLat(r)

  const compareSiblings = (a: number, b: number): number => {
    const ia = store.nodeIdxById.get(a)!
    const ib = store.nodeIdxById.get(b)!
    const ca = store.getPrimaryClockId(nd.clockId[ia])
    const cb = store.getPrimaryClockId(nd.clockId[ib])
    if (ca !== cb) return ca - cb
    const la = subtreeMaxLat.get(a) ?? 0
    const lb = subtreeMaxLat.get(b) ?? 0
    if (Math.abs(la - lb) > 0.05) return la - lb
    return a - b
  }
  keptRoots.sort(compareSiblings)
  for (const kids of keptChildrenById.values()) {
    if (kids.length > 1) kids.sort(compareSiblings)
  }

  const { ySlotById, leafCursor } = computeTreeMidpointYSlots({
    roots: keptRoots,
    allNodeIds: keptOrder,
    getChildren: nid => keptChildrenById.get(nid),
  })

  // 9. Compute exact X-axis bounds (Latency ps OR Logic Levels).
  const displayMaxDepth = Math.max(nodeMinDepth + 1, nodeMaxDepth + (showSinkBands ? 1 : 0))
  let axisMin = nodeMinDepth
  let axisMax = displayMaxDepth

  if (useLatencyX) {
    let minLat = Infinity
    let maxLat = -Infinity
    for (const nid of keptOrder) {
      const pa = plotArrivalById.get(nid)
      if (pa !== undefined && Number.isFinite(pa)) {
        if (pa < minLat) minLat = pa
        if (pa > maxLat) maxLat = pa
      }
      if (showSinkBands) {
        const sb = sinkBandByNode.get(nid)
        if (sb) {
          if (Number.isFinite(sb.minLat) && sb.minLat < minLat) minLat = sb.minLat
          if (Number.isFinite(sb.maxLat) && sb.maxLat > maxLat) maxLat = sb.maxLat
        }
      }
    }
    if (sinkMinLat !== null && Number.isFinite(sinkMinLat) && sinkMinLat < minLat) minLat = sinkMinLat
    if (sinkMaxLat !== null && Number.isFinite(sinkMaxLat) && sinkMaxLat > maxLat) maxLat = sinkMaxLat
    if (!Number.isFinite(minLat) || !Number.isFinite(maxLat)) {
      axisMin = 0
      axisMax = 100
    } else {
      const [lo, hi] = snapAxisBounds(minLat, maxLat)
      axisMin = lo
      axisMax = hi
    }
  }

  // 10. Assemble final node and edge arrays.
  const byId = new Map<number, HorizontalTreeNode>()
  const laidOut: HorizontalTreeNode[] = []
  for (const nid of keptOrder) {
    const idx = store.nodeIdxById.get(nid)!
    const dep = effectiveDepthOf(idx)
    const rawArr = nd.arrivalPs[idx]
    const plotArr = plotArrivalById.get(nid) ?? Number.NaN
    const pid = parentInScope.get(nid) ?? nd.parentId[idx]
    const cid = nd.clockId[idx]
    const pIdx = pid >= 0 ? store.nodeIdxById.get(pid) : undefined
    const pArr = pIdx !== undefined ? nd.arrivalPs[pIdx] : Number.NaN
    const isClockEntry = pIdx !== undefined && nd.clockId[pIdx] !== cid
    const stageDelayPs = !isDegenerateConstantNodes && Number.isFinite(rawArr) && Number.isFinite(pArr)
      ? Number((rawArr - pArr).toFixed(1))
      : null

    const item: HorizontalTreeNode = {
      nodeId: nid,
      parentId: pid,
      clockId: cid,
      isClockEntry,
      depth: dep,
      role: nd.role[idx],
      arrivalPs: isDegenerateConstantNodes ? Number.NaN : rawArr,
      plotArrivalPs: plotArr,
      isTimingEstimated: Boolean(isEstById.get(nid)),
      stageDelayPs,
      slewPs: nd.slewPs[idx],
      fanout: nd.fanout[idx],
      sinkCount: nd.sinkCount[idx],
      xUm: nd.xUm[idx],
      yUm: nd.yUm[idx],
      xVal: useLatencyX ? (Number.isFinite(plotArr) ? plotArr : axisMin) : dep,
      ySlot: ySlotById.get(nid) ?? 0,
      sinkBand: sinkBandByNode.get(nid) || null,
      prunedChildCount: prunedChildCountById.get(nid) ?? 0,
      prunedSinkCount: prunedSinkCountById.get(nid) ?? 0,
    }
    byId.set(nid, item)
    laidOut.push(item)
  }

  const edges: [HorizontalTreeNode, HorizontalTreeNode][] = []
  for (const item of laidOut) {
    const p = byId.get(item.parentId)
    if (p && p.nodeId !== item.nodeId) edges.push([p, item])
  }

  return {
    nodes: laidOut,
    edges,
    totalNodesInScope: scopeOrder.length,
    isPruned: scopeOrder.length > keptOrder.length,
    leafCount: Math.max(1, leafCursor),
    minDepth: nodeMinDepth,
    maxDepth: displayMaxDepth,
    nodeMaxDepth,
    axisMin,
    axisMax,
    useLatencyX,
    timingStatus,
    timedNodeCount: effectiveTimedCount,
    sinkMinLat,
    sinkMedLat,
    sinkMaxLat,
  }
}
