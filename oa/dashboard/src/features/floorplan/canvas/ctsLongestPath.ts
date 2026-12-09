/**
 * CTS Target Clock Longest Path & Generated Point geometry engine.
 *
 * Computes per-clock worst-case (longest) clock paths from `CtsPackStore`:
 *  - Ranks sinks by maximum arrival latency (`arrivalPs`) when timing exists,
 *    falling back to maximum cumulative Manhattan path length / depth in DEF-only mode.
 *  - Reconstructs authentic orthogonal (Manhattan H/V) routing shapes using real
 *    `DAFPCTS1` clock route segments (`store.routes`) when connected, with crisp
 *    alternating H/V Manhattan L-routing fallback.
 *  - Extracts every Generated Clock creation point (`is_generated` / derived clock
 *    entry nodes + target clock `root_x`/`root_y` fallback) along the path.
 */

import {
  CTS_ROLE_LABELS,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  clockColorHex,
  type CtsClockSummary,
  type CtsPackStore,
  type CtsPathStage,
} from '../ctsPack'

export interface CtsRoutePoint {
  x: number
  y: number
}

export interface CtsLongestPathHop {
  fromStageIdx: number
  toStageIdx: number
  points: CtsRoutePoint[]
  usedActualRoute: boolean
  layerName: string | null
  manhattanUm: number
}

export interface CtsGeneratedPointMarker {
  clockId: number
  clockName: string
  parentClockName: string | null
  rootPin: string
  genRule: string
  roleLabel: string
  depth: number
  arrivalPs: number | null
  xUm: number
  yUm: number
  isTargetClock: boolean
  onPath: boolean
  stageIdx: number | null
}

export interface CtsClockLongestPath {
  clockId: number
  clockName: string
  color: string
  isGenerated: boolean
  genRule: string
  rootPin: string
  parentClockName: string | null
  ancestorChainNames: string[]
  usedFamilyFallback: boolean
  resolvedSinkClockName: string
  sinkCount: number
  macroSinkCount: number
  sinkIdx: number | null
  sinkLabel: string
  sinkKind: string
  depth: number
  arrivalPs: number | null
  skewPs: number | null
  slewPs: number | null
  outOfBound: boolean
  stages: CtsPathStage[]
  hops: CtsLongestPathHop[]
  routedPolyline: CtsRoutePoint[]
  totalManhattanUm: number
  actualRouteHopCount: number
  rootPoint: {
    clockName: string
    rootPin: string
    xUm: number
    yUm: number
    arrivalPs: number | null
  }
  generatedPoints: CtsGeneratedPointMarker[]
  endPoint: {
    label: string
    kind: string
    xUm: number
    yUm: number
    depth: number
    arrivalPs: number | null
  }
  bbox: [number, number, number, number]
}

interface CandidateSinkBest {
  sinkIdx: number
  hasTiming: boolean
  metric: number
  depth: number
  parentDist: number
}

function manhattan(ax: number, ay: number, bx: number, by: number): number {
  return Math.abs(bx - ax) + Math.abs(by - ay)
}

function simplifyOrthogonalPolyline(pts: CtsRoutePoint[]): CtsRoutePoint[] {
  if (pts.length <= 2) return pts
  const dedup: CtsRoutePoint[] = [pts[0]]
  for (let i = 1; i < pts.length; i++) {
    const prev = dedup[dedup.length - 1]
    const cur = pts[i]
    if (Math.abs(cur.x - prev.x) < 1e-3 && Math.abs(cur.y - prev.y) < 1e-3) continue
    dedup.push(cur)
  }
  if (dedup.length <= 2) return dedup
  const out: CtsRoutePoint[] = [dedup[0]]
  for (let i = 1; i < dedup.length - 1; i++) {
    const a = out[out.length - 1]
    const b = dedup[i]
    const c = dedup[i + 1]
    const sameX = Math.abs(a.x - b.x) < 1e-3 && Math.abs(b.x - c.x) < 1e-3
    const sameY = Math.abs(a.y - b.y) < 1e-3 && Math.abs(b.y - c.y) < 1e-3
    if (sameX || sameY) continue
    out.push(b)
  }
  out.push(dedup[dedup.length - 1])
  return out
}

function buildManhattanFallback(a: CtsRoutePoint, b: CtsRoutePoint, stageIdx: number): CtsRoutePoint[] {
  const dx = Math.abs(b.x - a.x)
  const dy = Math.abs(b.y - a.y)
  if (dx < 0.08 || dy < 0.08) return [a, b]
  // Alternate H-first / V-first by stage so multi-hop clock trunks look like orthogonal H/V metal routing
  const horizontalFirst = stageIdx % 2 === 0
  const bend: CtsRoutePoint = horizontalFirst ? { x: b.x, y: a.y } : { x: a.x, y: b.y }
  return [a, bend, b]
}

function appendOrthogonalStub(from: CtsRoutePoint, to: CtsRoutePoint, out: CtsRoutePoint[], hFirst: boolean) {
  const dx = Math.abs(to.x - from.x)
  const dy = Math.abs(to.y - from.y)
  if (dx < 0.05 && dy < 0.05) return
  if (dx >= 0.05 && dy >= 0.05) {
    out.push(hFirst ? { x: to.x, y: from.y } : { x: from.x, y: to.y })
  }
  out.push(to)
}

interface RouteEdge {
  to: number
  len: number
  layerIdx: number
}

/**
 * Attempt to trace an actual routed wire chain between `a` and `b` using `store.routes`
 * segments belonging to `allowedRawClockIds` inside the padded bounding box.
 */
function traceActualRouteHop(
  store: CtsPackStore,
  a: CtsRoutePoint,
  b: CtsRoutePoint,
  allowedRawClockIds: Set<number>,
  stageIdx: number,
): { points: CtsRoutePoint[]; layerName: string | null } | null {
  const r = store.routes
  if (r.count === 0) return null
  const directDist = manhattan(a.x, a.y, b.x, b.y)
  if (directDist < 0.2) return null

  const pad = Math.max(14, Math.min(180, directDist * 0.25))
  const minX = Math.min(a.x, b.x) - pad
  const maxX = Math.max(a.x, b.x) + pad
  const minY = Math.min(a.y, b.y) - pad
  const maxY = Math.max(a.y, b.y) + pad

  // Quantize route endpoints to 0.5 um grid to weld adjacent segments reliably
  const Q = 2 // 0.5 um resolution
  const keyToVid = new Map<string, number>()
  const vCoords: CtsRoutePoint[] = []
  const adj: RouteEdge[][] = []

  const getVid = (x: number, y: number): number => {
    const k = `${Math.round(x * Q)},${Math.round(y * Q)}`
    const existing = keyToVid.get(k)
    if (existing !== undefined) return existing
    const id = vCoords.length
    keyToVid.set(k, id)
    vCoords.push({ x, y })
    adj.push([])
    return id
  }

  let segMatches = 0
  const MAX_SEG_CANDIDATES = 1800
  for (let i = 0; i < r.count; i++) {
    if (!allowedRawClockIds.has(r.clockId[i])) continue
    const x0 = r.x0Um[i]
    const y0 = r.y0Um[i]
    const x1 = r.x1Um[i]
    const y1 = r.y1Um[i]
    if (
      Math.max(x0, x1) < minX ||
      Math.min(x0, x1) > maxX ||
      Math.max(y0, y1) < minY ||
      Math.min(y0, y1) > maxY
    ) {
      continue
    }
    const len = manhattan(x0, y0, x1, y1)
    if (len < 0.05) continue
    const u = getVid(x0, y0)
    const v = getVid(x1, y1)
    if (u === v) continue
    const lIdx = r.layerIdx[i]
    adj[u].push({ to: v, len, layerIdx: lIdx })
    adj[v].push({ to: u, len, layerIdx: lIdx })
    segMatches += 1
    if (segMatches >= MAX_SEG_CANDIDATES) break
  }

  if (vCoords.length < 2) return null

  const snapTol = Math.max(4, Math.min(18, directDist * 0.08))
  const startVids: { vid: number; dist: number }[] = []
  const goalDistByVid = new Map<number, number>()
  for (let vid = 0; vid < vCoords.length; vid++) {
    const pt = vCoords[vid]
    const da = manhattan(pt.x, pt.y, a.x, a.y)
    if (da <= snapTol) startVids.push({ vid, dist: da })
    const db = manhattan(pt.x, pt.y, b.x, b.y)
    if (db <= snapTol) goalDistByVid.set(vid, db)
  }
  if (startVids.length === 0 || goalDistByVid.size === 0) return null

  // Bounded Dijkstra over candidate vertices
  const maxAllowedLen = directDist * 2.25 + 40
  const bestCost = new Float64Array(vCoords.length).fill(Infinity)
  const prevVid = new Int32Array(vCoords.length).fill(-1)
  const prevLayer = new Int16Array(vCoords.length).fill(-1)
  const visited = new Uint8Array(vCoords.length)

  // Simple binary-free min-selection is fast for <= 1800 vertices; cap pops to 650
  const active: number[] = []
  for (const sv of startVids) {
    if (sv.dist < bestCost[sv.vid]) {
      bestCost[sv.vid] = sv.dist
      active.push(sv.vid)
    }
  }

  let bestGoalVid = -1
  let bestGoalTotal = maxAllowedLen
  let pops = 0
  while (active.length > 0 && pops < 650) {
    let minIdx = 0
    let minVal = bestCost[active[0]]
    for (let i = 1; i < active.length; i++) {
      const c = bestCost[active[i]]
      if (c < minVal) {
        minVal = c
        minIdx = i
      }
    }
    const u = active[minIdx]
    active[minIdx] = active[active.length - 1]
    active.pop()
    if (visited[u]) continue
    visited[u] = 1
    pops += 1
    if (minVal >= bestGoalTotal) break

    const gDist = goalDistByVid.get(u)
    if (gDist !== undefined && minVal + gDist < bestGoalTotal) {
      bestGoalTotal = minVal + gDist
      bestGoalVid = u
    }

    const edges = adj[u]
    for (let e = 0; e < edges.length; e++) {
      const ed = edges[e]
      if (visited[ed.to]) continue
      const nc = minVal + ed.len
      if (nc < bestCost[ed.to] && nc < bestGoalTotal) {
        const wasInf = bestCost[ed.to] === Infinity
        bestCost[ed.to] = nc
        prevVid[ed.to] = u
        prevLayer[ed.to] = ed.layerIdx
        if (wasInf) active.push(ed.to)
      }
    }
  }

  if (bestGoalVid < 0) return null

  const chain: CtsRoutePoint[] = []
  const layerCounts = new Map<number, number>()
  let cur = bestGoalVid
  while (cur >= 0) {
    chain.push(vCoords[cur])
    const li = prevLayer[cur]
    if (li >= 0) layerCounts.set(li, (layerCounts.get(li) || 0) + 1)
    cur = prevVid[cur]
  }
  chain.reverse()
  if (chain.length < 2) return null

  const out: CtsRoutePoint[] = [a]
  appendOrthogonalStub(a, chain[0], out, stageIdx % 2 === 0)
  for (let i = 1; i < chain.length; i++) {
    appendOrthogonalStub(out[out.length - 1], chain[i], out, (stageIdx + i) % 2 === 0)
  }
  appendOrthogonalStub(out[out.length - 1], b, out, stageIdx % 2 === 1)

  const simplified = simplifyOrthogonalPolyline(out)
  let domLayerIdx = -1
  let domCount = 0
  for (const [li, cnt] of layerCounts.entries()) {
    if (cnt > domCount) {
      domCount = cnt
      domLayerIdx = li
    }
  }
  const layerName = domLayerIdx >= 0 ? (store.index.metal_layers[domLayerIdx] || null) : null
  return { points: simplified, layerName }
}

function polylineManhattan(pts: CtsRoutePoint[]): number {
  let sum = 0
  for (let i = 1; i < pts.length; i++) {
    sum += manhattan(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y)
  }
  return sum
}

function computeNodeCumManhattan(store: CtsPackStore): Float64Array {
  const n = store.nodes
  const cum = new Float64Array(n.count).fill(-1)
  const resolve = (idx: number, guard = 0): number => {
    if (cum[idx] >= 0) return cum[idx]
    if (guard > 128) {
      cum[idx] = 0
      return 0
    }
    const pid = n.parentId[idx]
    if (pid < 0) {
      cum[idx] = 0
      return 0
    }
    const pIdx = store.nodeIdxById.get(pid)
    if (pIdx === undefined) {
      cum[idx] = 0
      return 0
    }
    const val = resolve(pIdx, guard + 1) + manhattan(n.xUm[pIdx], n.yUm[pIdx], n.xUm[idx], n.yUm[idx])
    cum[idx] = val
    return val
  }
  for (let i = 0; i < n.count; i++) resolve(i)
  return cum
}

function isBetterCandidate(
  candHasTiming: boolean,
  candMetric: number,
  candDepth: number,
  candParentDist: number,
  prev: CandidateSinkBest | undefined,
): boolean {
  if (!prev) return true
  if (candHasTiming !== prev.hasTiming) return candHasTiming
  if (candMetric !== prev.metric) return candMetric > prev.metric
  if (candDepth !== prev.depth) return candDepth > prev.depth
  return candParentDist > prev.parentDist
}

/**
 * Collect the full SDC lineage for `clockId`: self, all descendants, and all ancestors
 * (walking multi-parent DAG edges when present). Used to filter out unrelated generated
 * clocks that merely overlap via shared `clock_set` membership along a path.
 */
function collectClockLineageIds(store: CtsPackStore, clockId: number): Set<number> {
  const lineage = store.collectClockFamilyIds(clockId)
  const ancSeen = new Set<number>([clockId])
  const ancStack = [clockId]
  while (ancStack.length > 0) {
    const cur = ancStack.pop()!
    const parents = store.parentClockIdsById.get(cur)
    if (parents && parents.length > 0) {
      for (const pid of parents) {
        if (!ancSeen.has(pid)) {
          ancSeen.add(pid)
          lineage.add(pid)
          ancStack.push(pid)
        }
      }
      continue
    }
    const primaryParent = store.parentClockIdById.get(cur)
    if (primaryParent !== undefined && primaryParent !== null && !ancSeen.has(primaryParent)) {
      ancSeen.add(primaryParent)
      lineage.add(primaryParent)
      ancStack.push(primaryParent)
    }
  }
  return lineage
}

/**
 * Trim any upstream prefix of `stages` that stepped outside `allowedLineageClockIds`
 * (e.g., when a shared `clock_set` node's single `parentId` points into an unrelated
 * peer clock's upstream tree across a MUX join). Walks backward from the tail so the
 * contiguous suffix belonging to the target clock's lineage is preserved.
 */
function trimStagesToClockLineage(
  store: CtsPackStore,
  stages: CtsPathStage[],
  allowedLineageClockIds: Set<number>,
): CtsPathStage[] {
  if (stages.length <= 1) return stages
  const n = store.nodes
  let keepFrom = stages.length - 1
  for (let i = stages.length - 1; i >= 0; i--) {
    const nid = stages[i].nodeId
    if (nid === null) {
      keepFrom = i
      continue
    }
    const idx = store.nodeIdxById.get(nid)
    if (idx === undefined) {
      keepFrom = i
      continue
    }
    const members = store.getMemberClockIds(n.clockId[idx])
    if (members.length > 0 && !members.some(mcid => allowedLineageClockIds.has(mcid))) {
      break
    }
    keepFrom = i
  }
  return keepFrom > 0 ? stages.slice(keepFrom) : stages
}

function buildStagesFromNodeIds(store: CtsPackStore, nodeIds: readonly number[]): CtsPathStage[] {
  const n = store.nodes
  const out: CtsPathStage[] = []
  let prevArr: number | null = null
  for (const nid of nodeIds) {
    const idx = store.nodeIdxById.get(nid)
    if (idx === undefined) continue
    const arrRaw = n.arrivalPs[idx]
    const arr = Number.isFinite(arrRaw) ? Number(arrRaw.toFixed(1)) : null
    const delta = arr !== null && prevArr !== null ? Number((arr - prevArr).toFixed(1)) : arr
    prevArr = arr
    out.push({
      kind: 'node',
      idLabel: `N#${nid}`,
      roleLabel: CTS_ROLE_LABELS[n.role[idx]] || 'BUF',
      depth: n.depth[idx],
      arrivalPs: arr,
      stageDelayPs: delta,
      slewPs: n.slewPs[idx] > 0 ? Number(n.slewPs[idx].toFixed(1)) : null,
      xUm: n.xUm[idx],
      yUm: n.yUm[idx],
      nodeId: nid,
    })
  }
  return out
}

function makeClockRootStage(store: CtsPackStore, clk: CtsClockSummary): CtsPathStage {
  const isGen = store.isClockGenerated(clk.id)
  return {
    kind: 'node',
    idLabel: clk.root_pin || clk.name,
    roleLabel: isGen ? 'GEN' : 'Root',
    depth: 0,
    arrivalPs: isGen ? null : 0,
    stageDelayPs: isGen ? null : 0,
    slewPs: null,
    xUm: clk.root_x,
    yUm: clk.root_y,
    nodeId: null,
  }
}

interface UpstreamFeederCandidate {
  kind: 'sink' | 'node'
  idx: number
  dist: number
  x: number
  y: number
}

/**
 * Stitch real upstream CTS tree stages from an ancestor clock (`parentClk`) leading into a
 * downstream generated clock's entry point `(entryX, entryY)` when the child clock's first
 * node is disconnected (`parentId === -1` across a divider/PLL/CMU boundary or after peer trim).
 * Rejects candidates that would cause a backwards detour away from `parentClk`'s root.
 */
function findUpstreamFeederStages(
  store: CtsPackStore,
  parentClk: CtsClockSummary,
  entryX: number,
  entryY: number,
  usedNodeIds: Set<number>,
  allowedLineageClockIds: Set<number>,
  hasExplicitParentRoot: boolean,
): CtsPathStage[] {
  const s = store.sinks
  const n = store.nodes
  const parentRawIds = store.expandWithSharedClockSets(new Set([parentClk.id]))

  let bestPrimaryNodeIdx = -1
  let bestPrimaryNodeDist = Infinity
  let bestSharedNodeIdx = -1
  let bestSharedNodeDist = Infinity
  for (let i = 0; i < n.count; i++) {
    const rcid = n.clockId[i]
    if (!parentRawIds.has(rcid)) continue
    if (usedNodeIds.has(n.nodeId[i])) continue
    const d = manhattan(n.xUm[i], n.yUm[i], entryX, entryY)
    if (store.getPrimaryClockId(rcid) === parentClk.id) {
      if (d < bestPrimaryNodeDist) {
        bestPrimaryNodeDist = d
        bestPrimaryNodeIdx = i
      }
    } else if (d < bestSharedNodeDist) {
      bestSharedNodeDist = d
      bestSharedNodeIdx = i
    }
  }

  let bestPrimarySinkIdx = -1
  let bestPrimarySinkDist = Infinity
  let bestSharedSinkIdx = -1
  let bestSharedSinkDist = Infinity
  for (let i = 0; i < s.count; i++) {
    const rcid = s.clockId[i]
    if (!parentRawIds.has(rcid)) continue
    const pNid = s.parentNodeId[i]
    if (pNid < 0 || usedNodeIds.has(pNid)) continue
    const d = manhattan(s.xUm[i], s.yUm[i], entryX, entryY)
    if (store.getPrimaryClockId(rcid) === parentClk.id) {
      if (d < bestPrimarySinkDist) {
        bestPrimarySinkDist = d
        bestPrimarySinkIdx = i
      }
    } else if (d < bestSharedSinkDist) {
      bestSharedSinkDist = d
      bestSharedSinkIdx = i
    }
  }

  const pickCloser = (
    sinkIdx: number,
    sinkDist: number,
    nodeIdx: number,
    nodeDist: number,
  ): UpstreamFeederCandidate | null => {
    const hasSink = sinkIdx >= 0
    const hasNode = nodeIdx >= 0
    if (!hasSink && !hasNode) return null
    if (hasSink && (!hasNode || sinkDist <= nodeDist + 5)) {
      return { kind: 'sink', idx: sinkIdx, dist: sinkDist, x: s.xUm[sinkIdx], y: s.yUm[sinkIdx] }
    }
    return { kind: 'node', idx: nodeIdx, dist: nodeDist, x: n.xUm[nodeIdx], y: n.yUm[nodeIdx] }
  }

  const bestPrim = pickCloser(bestPrimarySinkIdx, bestPrimarySinkDist, bestPrimaryNodeIdx, bestPrimaryNodeDist)
  const bestSh = pickCloser(bestSharedSinkIdx, bestSharedSinkDist, bestSharedNodeIdx, bestSharedNodeDist)

  const ordered: UpstreamFeederCandidate[] = []
  if (bestPrim && bestSh) {
    if (bestSh.dist <= 60 && bestSh.dist + 25 < bestPrim.dist) {
      ordered.push(bestSh, bestPrim)
    } else {
      ordered.push(bestPrim, bestSh)
    }
  } else if (bestPrim) {
    ordered.push(bestPrim)
  } else if (bestSh) {
    ordered.push(bestSh)
  }

  const directToParentRoot = hasExplicitParentRoot
    ? manhattan(parentClk.root_x, parentClk.root_y, entryX, entryY)
    : Infinity

  for (const cand of ordered) {
    if (hasExplicitParentRoot) {
      if (cand.dist >= directToParentRoot - 1.0) continue
      if (cand.dist > 60) {
        if (cand.dist >= directToParentRoot * 0.75) continue
        const fromParentRoot = manhattan(parentClk.root_x, parentClk.root_y, cand.x, cand.y)
        if (fromParentRoot >= directToParentRoot * 1.15 + 60) continue
      }
    }

    const feederNodeId = cand.kind === 'sink' ? s.parentNodeId[cand.idx] : n.nodeId[cand.idx]
    const ancIds = store.getNodeAncestors(feederNodeId)
    if (ancIds.length === 0 || ancIds.some(nid => usedNodeIds.has(nid))) continue

    const rawStages = buildStagesFromNodeIds(store, ancIds)
    const trimmed = trimStagesToClockLineage(store, rawStages, allowedLineageClockIds)
    if (trimmed.length === 0) continue

    if (cand.kind === 'sink') {
      const lastParent = trimmed[trimmed.length - 1]
      if (
        manhattan(cand.x, cand.y, entryX, entryY) > 2.5 &&
        manhattan(cand.x, cand.y, lastParent.xUm, lastParent.yUm) > 2.5
      ) {
        const rec = store.getSinkRecord(cand.idx)
        const arrRaw = s.arrivalPs[cand.idx]
        const arr = Number.isFinite(arrRaw) ? Number(arrRaw.toFixed(1)) : null
        const delta =
          arr !== null && lastParent.arrivalPs !== null
            ? Number((arr - lastParent.arrivalPs).toFixed(1))
            : null
        trimmed.push({
          kind: 'node',
          idLabel: rec?.label || `S#${cand.idx}`,
          roleLabel: 'CLK',
          depth: s.depth[cand.idx],
          arrivalPs: arr,
          stageDelayPs: delta,
          slewPs: s.slewPs[cand.idx] > 0 ? Number(s.slewPs[cand.idx].toFixed(1)) : null,
          xUm: cand.x,
          yUm: cand.y,
          nodeId: null,
        })
      }
    }

    return trimmed
  }

  return []
}

/**
 * Compute longest clock paths (with routing-shape geometry and generated point markers)
 * for all selected Target Clocks in one fast pass.
 */
export function computeClockLongestPaths(
  store: CtsPackStore | null | undefined,
  targetClockIds: readonly number[] | null | undefined,
  isDarkTheme = false,
): CtsClockLongestPath[] {
  if (!store || !targetClockIds || targetClockIds.length === 0) return []

  const uniqueTargetIds: number[] = []
  const seenTargets = new Set<number>()
  for (const cid of targetClockIds) {
    if (!seenTargets.has(cid) && store.clockById.has(cid)) {
      seenTargets.add(cid)
      uniqueTargetIds.push(cid)
    }
  }
  if (uniqueTargetIds.length === 0) return []

  // Pre-map rawClockId -> target clockIds for O(N) single scan of all sinks.
  // Prioritize sinks whose primary owner is the target clock (or its family) so a
  // shared `clock_set` owned by an unrelated peer clock never hijacks arrival/parentId.
  // Keep non-primary shared `clock_set` candidates only as a last-resort fallback for
  // clocks whose 100% of sinks sit behind a shared MUX.
  const directPrimaryTargetsByRawCid = new Map<number, number[]>()
  const familyPrimaryTargetsByRawCid = new Map<number, number[]>()
  const directSharedTargetsByRawCid = new Map<number, number[]>()
  const familySharedTargetsByRawCid = new Map<number, number[]>()
  const pushTarget = (map: Map<number, number[]>, rcid: number, tid: number) => {
    let arr = map.get(rcid)
    if (!arr) {
      arr = []
      map.set(rcid, arr)
    }
    arr.push(tid)
  }
  const familyIdsByTarget = new Map<number, Set<number>>()
  for (const tid of uniqueTargetIds) {
    const familyIds = store.collectClockFamilyIds(tid)
    familyIdsByTarget.set(tid, familyIds)
    const directRaw = store.expandWithSharedClockSets(new Set([tid]))
    for (const rcid of directRaw) {
      if (store.getPrimaryClockId(rcid) === tid) {
        pushTarget(directPrimaryTargetsByRawCid, rcid, tid)
      } else {
        pushTarget(directSharedTargetsByRawCid, rcid, tid)
      }
    }
    const famRaw = store.expandWithSharedClockSets(familyIds)
    for (const rcid of famRaw) {
      if (familyIds.has(store.getPrimaryClockId(rcid))) {
        pushTarget(familyPrimaryTargetsByRawCid, rcid, tid)
      } else {
        pushTarget(familySharedTargetsByRawCid, rcid, tid)
      }
    }
  }

  // Only compute node cumulative Manhattan lengths if any target clock lacks timing data
  const anyClockWithoutTiming = uniqueTargetIds.some(tid => {
    const ck = store.clockById.get(tid)
    return !ck?.has_timing
  })
  const nodeCumDist = anyClockWithoutTiming ? computeNodeCumManhattan(store) : null

  const bestDirectPrimary = new Map<number, CandidateSinkBest>()
  const bestFamilyPrimary = new Map<number, CandidateSinkBest>()
  const bestDirectShared = new Map<number, CandidateSinkBest>()
  const bestFamilyShared = new Map<number, CandidateSinkBest>()

  const s = store.sinks
  const n = store.nodes
  const updateBest = (
    targets: number[] | undefined,
    bestMap: Map<number, CandidateSinkBest>,
    sinkIdx: number,
    hasTiming: boolean,
    metric: number,
    depth: number,
    parentDist: number,
  ) => {
    if (!targets) return
    for (let t = 0; t < targets.length; t++) {
      const tid = targets[t]
      if (isBetterCandidate(hasTiming, metric, depth, parentDist, bestMap.get(tid))) {
        bestMap.set(tid, { sinkIdx, hasTiming, metric, depth, parentDist })
      }
    }
  }

  for (let i = 0; i < s.count; i++) {
    const rcid = s.clockId[i]
    const dpTargets = directPrimaryTargetsByRawCid.get(rcid)
    const fpTargets = familyPrimaryTargetsByRawCid.get(rcid)
    const dsTargets = directSharedTargetsByRawCid.get(rcid)
    const fsTargets = familySharedTargetsByRawCid.get(rcid)
    if (!dpTargets && !fpTargets && !dsTargets && !fsTargets) continue

    const arr = s.arrivalPs[i]
    const hasTiming = Number.isFinite(arr)
    const depth = s.depth[i]
    const pNid = s.parentNodeId[i]
    const pIdx = pNid >= 0 ? store.nodeIdxById.get(pNid) : undefined
    const parentDist = pIdx !== undefined
      ? manhattan(n.xUm[pIdx], n.yUm[pIdx], s.xUm[i], s.yUm[i])
      : 0
    const metric = hasTiming
      ? arr
      : (pIdx !== undefined && nodeCumDist ? nodeCumDist[pIdx] : 0) + parentDist

    updateBest(dpTargets, bestDirectPrimary, i, hasTiming, metric, depth, parentDist)
    updateBest(fpTargets, bestFamilyPrimary, i, hasTiming, metric, depth, parentDist)
    updateBest(dsTargets, bestDirectShared, i, hasTiming, metric, depth, parentDist)
    updateBest(fsTargets, bestFamilyShared, i, hasTiming, metric, depth, parentDist)
  }

  const [dx0, dy0, dx1, dy1] = store.index.die_bbox_um
  const isInsideDie = (x: number, y: number): boolean =>
    Number.isFinite(x) && Number.isFinite(y) &&
    (x !== 0 || y !== 0) &&
    x >= dx0 - 50 && x <= dx1 + 50 && y >= dy0 - 50 && y <= dy1 + 50

  const results: CtsClockLongestPath[] = []

  for (const tid of uniqueTargetIds) {
    const ck = store.clockById.get(tid)
    if (!ck) continue

    const directPrimaryHit = bestDirectPrimary.get(tid)
    const familyPrimaryHit = bestFamilyPrimary.get(tid)
    const directSharedHit = bestDirectShared.get(tid)
    const familySharedHit = bestFamilyShared.get(tid)
    const chosen = directPrimaryHit ?? familyPrimaryHit ?? directSharedHit ?? familySharedHit
    const usedFamilyFallback =
      (!directPrimaryHit && Boolean(familyPrimaryHit)) ||
      (!directPrimaryHit && !familyPrimaryHit && !directSharedHit && Boolean(familySharedHit))
    const targetFamilyIds = familyIdsByTarget.get(tid) ?? store.collectClockFamilyIds(tid)
    const allowedLineageClockIds = collectClockLineageIds(store, tid)

    let stages: CtsPathStage[] = []
    let sinkIdx: number | null = null
    let sinkLabel = ck.name
    let sinkKind = 'Clock Node'
    let resolvedSinkClockName = ck.name
    let depth = ck.max_depth
    let arrivalPs: number | null = ck.max_latency_ps
    let skewPs: number | null = null
    let slewPs: number | null = ck.max_slew_ps
    let outOfBound = false

    if (chosen) {
      sinkIdx = chosen.sinkIdx
      const rec = store.getSinkRecord(sinkIdx)
      stages = store.getSinkPathToRoot(sinkIdx)
      if (rec) {
        sinkLabel = rec.label
        sinkKind = rec.kind
        resolvedSinkClockName = rec.clockName
        depth = rec.depth
        arrivalPs = rec.arrivalPs
        skewPs = rec.skewPs
        slewPs = rec.slewPs
        outOfBound = rec.outOfBound
      }
    } else if (n.count > 0) {
      // Fallback when a clock has nodes but zero sinks (e.g. DEF trunk-only):
      // prefer primary-owned nodes in target family before non-primary shared sets.
      const famRaw = store.expandWithSharedClockSets(targetFamilyIds)
      let bestPrimaryNodeIdx = -1
      let bestPrimaryScore = -Infinity
      let bestSharedNodeIdx = -1
      let bestSharedScore = -Infinity
      for (let i = 0; i < n.count; i++) {
        const rcid = n.clockId[i]
        if (!famRaw.has(rcid)) continue
        const a = n.arrivalPs[i]
        const sc = Number.isFinite(a) ? a * 1000 + n.depth[i] : n.depth[i] * 10000 + (nodeCumDist ? nodeCumDist[i] : 0)
        if (targetFamilyIds.has(store.getPrimaryClockId(rcid))) {
          if (sc > bestPrimaryScore) {
            bestPrimaryScore = sc
            bestPrimaryNodeIdx = i
          }
        } else if (sc > bestSharedScore) {
          bestSharedScore = sc
          bestSharedNodeIdx = i
        }
      }
      const bestNodeIdx = bestPrimaryNodeIdx >= 0 ? bestPrimaryNodeIdx : bestSharedNodeIdx
      if (bestNodeIdx >= 0) {
        stages = buildStagesFromNodeIds(store, store.getNodeAncestors(n.nodeId[bestNodeIdx]))
        const lastSt = stages[stages.length - 1]
        if (lastSt) {
          sinkLabel = `${lastSt.roleLabel} (${lastSt.idLabel})`
          sinkKind = lastSt.roleLabel
          depth = lastSt.depth
          arrivalPs = lastSt.arrivalPs
          slewPs = lastSt.slewPs
        }
      }
    }

    // Prevent traced paths from walking upstream into an unrelated peer clock domain
    // via a shared `clock_set` node's single `parentId` pointer.
    if (stages.length > 1) {
      stages = trimStagesToClockLineage(store, stages, allowedLineageClockIds)
    }

    // If still no stages, synthesize single-point marker from clock root_x/root_y if valid
    if (stages.length === 0) {
      if (!isInsideDie(ck.root_x, ck.root_y)) continue
      stages = [{
        kind: 'node',
        idLabel: ck.root_pin || ck.name,
        roleLabel: store.isClockGenerated(tid) ? 'GEN' : 'Root',
        depth: 0,
        arrivalPs: ck.max_latency_ps,
        stageDelayPs: null,
        slewPs: ck.max_slew_ps,
        xUm: ck.root_x,
        yUm: ck.root_y,
        nodeId: null,
      }]
    }

    // Walk upstream along the clock ancestor hierarchy so every generated clock path starts
    // from its `create_clock` master root (`ancClocks[0]`) and stitches real upstream ancestor
    // CTS tree nodes whenever available, without re-entering peer clocks or phantom die corners.
    const ancClocks = store.getClockAncestorChain(tid)
    const hasExplicitRootCoord = (clk: CtsClockSummary): boolean =>
      isInsideDie(clk.root_x, clk.root_y) &&
      (Boolean(clk.root_pin) || Math.abs(clk.root_x - dx0) > 1e-3 || Math.abs(clk.root_y - dy0) > 1e-3)

    const syntheticStageClockId = new Map<CtsPathStage, number>()
    if (stages[0] && stages[0].nodeId === null) {
      syntheticStageClockId.set(stages[0], tid)
    }

    const usedNodeIds = new Set<number>()
    for (const st of stages) {
      if (st.nodeId !== null) usedNodeIds.add(st.nodeId)
    }

    let walkAncClocks: CtsClockSummary[] = ancClocks
    const findHighestAncIdx = (st: CtsPathStage | undefined, chain: CtsClockSummary[]): number => {
      if (!st) return -1
      const synCid = syntheticStageClockId.get(st)
      if (synCid !== undefined) return chain.findIndex(c => c.id === synCid)
      if (st.nodeId === null) return -1
      const idx = store.nodeIdxById.get(st.nodeId)
      if (idx === undefined) return -1
      const members = store.getMemberClockIds(n.clockId[idx])
      for (let ci = 0; ci < chain.length; ci++) {
        if (members.includes(chain[ci].id)) return ci
      }
      return -1
    }

    let curIdx = findHighestAncIdx(stages[0], walkAncClocks)
    if (curIdx < 0 && stages[0] && stages[0].nodeId !== null) {
      const firstIdx = store.nodeIdxById.get(stages[0].nodeId)
      const firstMembers = firstIdx !== undefined ? store.getMemberClockIds(n.clockId[firstIdx]) : []
      const altAncId = firstMembers.find(mcid => allowedLineageClockIds.has(mcid) && !targetFamilyIds.has(mcid))
      if (altAncId !== undefined) {
        walkAncClocks = store.getClockAncestorChain(altAncId)
        curIdx = walkAncClocks.length - 1
      } else {
        const childCid = firstIdx !== undefined ? store.getPrimaryClockId(n.clockId[firstIdx]) : -1
        const childClk =
          childCid >= 0 && childCid !== tid && targetFamilyIds.has(childCid)
            ? store.clockById.get(childCid)
            : undefined
        if (
          childClk &&
          hasExplicitRootCoord(childClk) &&
          manhattan(childClk.root_x, childClk.root_y, stages[0].xUm, stages[0].yUm) > 2.5
        ) {
          const syn = makeClockRootStage(store, childClk)
          syntheticStageClockId.set(syn, childClk.id)
          stages = [syn, ...stages]
        }
        curIdx = walkAncClocks.length
      }
    } else if (curIdx < 0) {
      curIdx = Math.max(0, walkAncClocks.length - 1)
    }

    const maybePrependClockRoot = (clk: CtsClockSummary | undefined) => {
      if (!clk || stages.length === 0) return
      if (
        hasExplicitRootCoord(clk) &&
        manhattan(clk.root_x, clk.root_y, stages[0].xUm, stages[0].yUm) > 2.5
      ) {
        const syn = makeClockRootStage(store, clk)
        syntheticStageClockId.set(syn, clk.id)
        stages = [syn, ...stages]
      }
    }

    if (curIdx >= 0 && curIdx < walkAncClocks.length) {
      maybePrependClockRoot(walkAncClocks[curIdx])
    }

    let safety = walkAncClocks.length + 2
    while (curIdx > 0 && safety-- > 0) {
      const parentClk = walkAncClocks[curIdx - 1]
      const entryStage = stages[0]
      if (!parentClk || !entryStage) break

      const stitched = findUpstreamFeederStages(
        store,
        parentClk,
        entryStage.xUm,
        entryStage.yUm,
        usedNodeIds,
        allowedLineageClockIds,
        hasExplicitRootCoord(parentClk),
      )

      if (stitched.length > 0) {
        for (const st of stitched) {
          if (st.nodeId !== null) usedNodeIds.add(st.nodeId)
        }
        stages = [...stitched, ...stages]
        const landedIdx = findHighestAncIdx(stages[0], walkAncClocks)
        curIdx = landedIdx >= 0 && landedIdx < curIdx ? landedIdx : curIdx - 1
      } else {
        curIdx -= 1
      }

      maybePrependClockRoot(walkAncClocks[curIdx])
    }

    const finalRootIdx = findHighestAncIdx(stages[0], walkAncClocks)
    const masterClk = walkAncClocks[0]
    const reachedMaster =
      finalRootIdx === 0 ||
      Boolean(
        masterClk &&
        stages[0] &&
        hasExplicitRootCoord(masterClk) &&
        manhattan(masterClk.root_x, masterClk.root_y, stages[0].xUm, stages[0].yUm) <= 2.5,
      )
    const rootClock =
      reachedMaster && masterClk
        ? masterClk
        : (finalRootIdx >= 0
            ? walkAncClocks[finalRootIdx]
            : (syntheticStageClockId.has(stages[0])
                ? (store.clockById.get(syntheticStageClockId.get(stages[0])!) ?? ck)
                : (walkAncClocks[0] || ck)))

    // Collect all raw clock IDs traversed by this path (for matching real route segments)
    const pathClockIds = new Set<number>([tid])
    for (const ac of ancClocks) pathClockIds.add(ac.id)
    for (const ac of walkAncClocks) pathClockIds.add(ac.id)
    for (const st of stages) {
      if (st.nodeId !== null) {
        const idx = store.nodeIdxById.get(st.nodeId)
        if (idx !== undefined) {
          for (const mcid of store.getMemberClockIds(n.clockId[idx])) pathClockIds.add(mcid)
        }
      }
    }
    if (sinkIdx !== null) {
      for (const mcid of store.getMemberClockIds(s.clockId[sinkIdx])) pathClockIds.add(mcid)
    }
    const allowedRouteClockIds = store.expandWithSharedClockSets(pathClockIds)

    // Reconstruct routing-shaped hops between consecutive stages
    const hops: CtsLongestPathHop[] = []
    const fullPoly: CtsRoutePoint[] = [{ x: stages[0].xUm, y: stages[0].yUm }]
    let totalManhattanUm = 0
    let actualRouteHopCount = 0

    for (let i = 0; i < stages.length - 1; i++) {
      const a: CtsRoutePoint = { x: stages[i].xUm, y: stages[i].yUm }
      const b: CtsRoutePoint = { x: stages[i + 1].xUm, y: stages[i + 1].yUm }
      if (manhattan(a.x, a.y, b.x, b.y) < 0.05) continue

      const actual = traceActualRouteHop(store, a, b, allowedRouteClockIds, i)
      const pts = actual ? actual.points : buildManhattanFallback(a, b, i)
      const hopLen = polylineManhattan(pts)
      totalManhattanUm += hopLen
      if (actual) actualRouteHopCount += 1

      hops.push({
        fromStageIdx: i,
        toStageIdx: i + 1,
        points: pts,
        usedActualRoute: Boolean(actual),
        layerName: actual?.layerName ?? null,
        manhattanUm: Number(hopLen.toFixed(1)),
      })

      for (let p = 1; p < pts.length; p++) {
        fullPoly.push(pts[p])
      }
    }
    const routedPolyline = simplifyOrthogonalPolyline(fullPoly)

    // Extract Generated Points along the traced path (target lineage only: self, ancestors, descendants)
    const allowedGenClockIds = allowedLineageClockIds
    const generatedPoints: CtsGeneratedPointMarker[] = []
    const seenGenClkIds = new Set<number>()
    let prevClockMembers = new Set<number>()

    const recordGenPoint = (mcid: number, st: CtsPathStage, stageIdx: number) => {
      if (seenGenClkIds.has(mcid)) return
      if (!allowedGenClockIds.has(mcid)) return
      if (!store.isClockGenerated(mcid)) return
      const gck = store.clockById.get(mcid)
      if (!gck) return
      const pCid = store.parentClockIdById.get(mcid) ?? gck.parent_clock_id ?? null
      const pName = pCid !== null ? (store.clockById.get(pCid)?.name || null) : null
      seenGenClkIds.add(mcid)
      generatedPoints.push({
        clockId: mcid,
        clockName: gck.name,
        parentClockName: pName,
        rootPin: gck.root_pin || '',
        genRule: gck.gen_rule || '',
        roleLabel: st.roleLabel,
        depth: st.depth,
        arrivalPs: st.arrivalPs,
        xUm: st.xUm,
        yUm: st.yUm,
        isTargetClock: mcid === tid,
        onPath: true,
        stageIdx,
      })
    }

    for (let i = 0; i < stages.length; i++) {
      const st = stages[i]
      const synCid = syntheticStageClockId.get(st)
      if (synCid !== undefined) {
        if (!prevClockMembers.has(synCid)) {
          recordGenPoint(synCid, st, i)
        }
        prevClockMembers = new Set([synCid])
        continue
      }
      if (st.nodeId === null) continue
      const idx = store.nodeIdxById.get(st.nodeId)
      if (idx === undefined) continue
      const members = store.getMemberClockIds(n.clockId[idx])
      for (const mcid of members) {
        if (!prevClockMembers.has(mcid)) {
          recordGenPoint(mcid, st, i)
        }
      }
      prevClockMembers = new Set(members)
    }

    // Guarantee the selected target clock's own Generated Point is marked if it is a generated clock
    if (store.isClockGenerated(tid) && !seenGenClkIds.has(tid)) {
      const pCid = store.parentClockIdById.get(tid) ?? ck.parent_clock_id ?? null
      const pName = pCid !== null ? (store.clockById.get(pCid)?.name || null) : null
      const useRootCoord = hasExplicitRootCoord(ck)
      let bestStageIdx = 0
      if (useRootCoord) {
        let bestDist = Infinity
        for (let i = 0; i < stages.length; i++) {
          const d = manhattan(ck.root_x, ck.root_y, stages[i].xUm, stages[i].yUm)
          if (d < bestDist) {
            bestDist = d
            bestStageIdx = i
          }
        }
      }
      const fallbackStage = stages[bestStageIdx]
      generatedPoints.push({
        clockId: tid,
        clockName: ck.name,
        parentClockName: pName,
        rootPin: ck.root_pin || '',
        genRule: ck.gen_rule || '',
        roleLabel: 'GEN',
        depth: fallbackStage.depth,
        arrivalPs: fallbackStage.arrivalPs,
        xUm: useRootCoord ? ck.root_x : fallbackStage.xUm,
        yUm: useRootCoord ? ck.root_y : fallbackStage.yUm,
        isTargetClock: true,
        onPath: !useRootCoord || manhattan(ck.root_x, ck.root_y, fallbackStage.xUm, fallbackStage.yUm) < 2.5,
        stageIdx: bestStageIdx,
      })
    }

    // Compute bounding box covering full routed polyline + generated points
    let bx0 = Infinity
    let by0 = Infinity
    let bx1 = -Infinity
    let by1 = -Infinity
    for (const pt of routedPolyline) {
      if (pt.x < bx0) bx0 = pt.x
      if (pt.y < by0) by0 = pt.y
      if (pt.x > bx1) bx1 = pt.x
      if (pt.y > by1) by1 = pt.y
    }
    for (const gp of generatedPoints) {
      if (gp.xUm < bx0) bx0 = gp.xUm
      if (gp.yUm < by0) by0 = gp.yUm
      if (gp.xUm > bx1) bx1 = gp.xUm
      if (gp.yUm > by1) by1 = gp.yUm
    }
    if (!Number.isFinite(bx0)) {
      bx0 = dx0
      by0 = dy0
      bx1 = dx1
      by1 = dy1
    }

    const parentCid = store.parentClockIdById.get(tid) ?? ck.parent_clock_id ?? null
    const parentClockName = parentCid !== null ? (store.clockById.get(parentCid)?.name || null) : null
    const lastStage = stages[stages.length - 1]
    const sinkOobFlag = sinkIdx !== null ? (s.flags[sinkIdx] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0 : outOfBound
    const famTotals = store.clockFamilyTotalsById.get(tid)
    const sinkCount = usedFamilyFallback
      ? (famTotals ? famTotals.familySinks : ck.sink_count)
      : (famTotals ? famTotals.directSinks : ck.sink_count)
    let macroSinkCount = ck.macro_sink_count || 0
    if (usedFamilyFallback) {
      macroSinkCount = 0
      for (const fcid of store.collectClockFamilyIds(tid)) {
        macroSinkCount += store.clockById.get(fcid)?.macro_sink_count || 0
      }
    }

    results.push({
      clockId: tid,
      clockName: ck.name,
      color: clockColorHex(tid, isDarkTheme),
      isGenerated: store.isClockGenerated(tid),
      genRule: ck.gen_rule || '',
      rootPin: ck.root_pin || '',
      parentClockName,
      ancestorChainNames: ancClocks.map(c => c.name),
      usedFamilyFallback,
      resolvedSinkClockName,
      sinkCount,
      macroSinkCount,
      sinkIdx,
      sinkLabel,
      sinkKind,
      depth,
      arrivalPs,
      skewPs,
      slewPs,
      outOfBound: sinkOobFlag,
      stages,
      hops,
      routedPolyline,
      totalManhattanUm: Number(totalManhattanUm.toFixed(1)),
      actualRouteHopCount,
      rootPoint: {
        clockName: rootClock.name,
        rootPin: rootClock.root_pin || rootClock.name,
        xUm: stages[0].xUm,
        yUm: stages[0].yUm,
        arrivalPs: stages[0].arrivalPs,
      },
      generatedPoints,
      endPoint: {
        label: sinkLabel,
        kind: sinkKind,
        xUm: lastStage.xUm,
        yUm: lastStage.yUm,
        depth: lastStage.depth,
        arrivalPs: lastStage.arrivalPs,
      },
      bbox: [bx0, by0, bx1, by1],
    })
  }

  return results
}

/**
 * Resolve every raw `clock_id` (including shared `clock_set` IDs and family fallback descendants
 * when a Master/parent clock has zero direct sinks) to its owning selected Target Clock ID.
 * Used to render all sink pins/cells of the selected Longest Path clock(s) in matching colors.
 */
export function resolveLongestPathSinkClockMap(
  store: CtsPackStore | null | undefined,
  targetClockIds: readonly number[] | null | undefined,
  focusedClockId: number | null = null,
): Map<number, number> {
  const out = new Map<number, number>()
  if (!store || !targetClockIds || targetClockIds.length === 0) return out

  const validTargets: number[] = []
  const seen = new Set<number>()
  for (const cid of targetClockIds) {
    if (!seen.has(cid) && store.clockById.has(cid)) {
      seen.add(cid)
      validTargets.push(cid)
    }
  }
  if (validTargets.length === 0) return out

  const priorityByRaw = new Map<number, number>()
  const assign = (rcid: number, tid: number, isDirect: boolean) => {
    const depth = store.clockDepthById.get(tid) ?? 0
    const isFocused = focusedClockId !== null && tid === focusedClockId
    const prio = (isFocused ? 1_000_000 : 0) + (isDirect ? 10_000 : 0) + depth * 10
    const prev = priorityByRaw.get(rcid)
    if (prev === undefined || prio > prev) {
      priorityByRaw.set(rcid, prio)
      out.set(rcid, tid)
    }
  }

  for (const tid of validTargets) {
    const fam = store.clockFamilyTotalsById.get(tid)
    const directCount = fam ? fam.directSinks : (store.clockById.get(tid)?.sink_count ?? 0)
    const directRaw = store.expandWithSharedClockSets(new Set([tid]))
    for (const rcid of directRaw) {
      assign(rcid, tid, true)
    }
    if (directCount === 0) {
      const famRaw = store.collectActiveRawClockIds(tid, true)
      for (const rcid of famRaw) {
        if (!directRaw.has(rcid)) {
          assign(rcid, tid, false)
        }
      }
    }
  }

  return out
}

export interface CtsLongestPathSinkScale {
  hasLatency: boolean
  minLat: number
  maxLat: number
  latSpan: number
  absMinLat: number
  absMaxLat: number
  minDepth: number
  maxDepth: number
}

/**
 * Compute P2..P98 latency bounds (and depth fallback bounds) strictly across the sinks
 * belonging to the currently selected Longest Path clock(s), so the latency colormap
 * spans the full dynamic range of the selected clock(s).
 */
export function computeLongestPathSinkScale(
  store: CtsPackStore | null | undefined,
  sinkClockMap: Map<number, number> | null | undefined,
): CtsLongestPathSinkScale | null {
  if (!store || !sinkClockMap || sinkClockMap.size === 0) return null
  const s = store.sinks
  if (s.count === 0) return null

  const latSamples: number[] = []
  let absMinLat = Infinity
  let absMaxLat = -Infinity
  let minDepth = 255
  let maxDepth = 0

  const stride = Math.max(1, Math.floor(s.count / 16384))
  const scan = (step: number) => {
    for (let i = 0; i < s.count; i += step) {
      if (!sinkClockMap.has(s.clockId[i])) continue
      const dep = s.depth[i]
      if (dep < minDepth) minDepth = dep
      if (dep > maxDepth) maxDepth = dep
      const arr = s.arrivalPs[i]
      if (Number.isFinite(arr)) {
        latSamples.push(arr)
        if (arr < absMinLat) absMinLat = arr
        if (arr > absMaxLat) absMaxLat = arr
        if (latSamples.length >= 16384 && step === 1) break
      }
    }
  }

  scan(stride)
  if (latSamples.length === 0 && minDepth === 255 && stride > 1) {
    scan(1)
  }

  if (minDepth === 255) {
    minDepth = 0
    maxDepth = 1
  }

  const hasLatency = latSamples.length > 0 && Number.isFinite(absMinLat) && Number.isFinite(absMaxLat)
  let minLat = 0
  let maxLat = 100
  if (hasLatency) {
    latSamples.sort((a, b) => a - b)
    const p2 = latSamples.length >= 24 ? latSamples[Math.floor((latSamples.length - 1) * 0.02)] : latSamples[0]
    const p98 = latSamples.length >= 24 ? latSamples[Math.floor((latSamples.length - 1) * 0.98)] : latSamples[latSamples.length - 1]
    minLat = p2
    maxLat = p98 > p2 ? p98 : absMaxLat
    if (maxLat <= minLat) {
      minLat = absMinLat
      maxLat = absMaxLat > absMinLat ? absMaxLat : absMinLat + 1
    }
  }

  return {
    hasLatency,
    minLat,
    maxLat,
    latSpan: Math.max(1, maxLat - minLat),
    absMinLat: hasLatency ? absMinLat : 0,
    absMaxLat: hasLatency ? absMaxLat : 0,
    minDepth,
    maxDepth: Math.max(minDepth + 1, maxDepth),
  }
}

/**
 * Compute gentle perpendicular lane offsets (in CAD um, scaled by `laneGapUm`) so
 * multiple selected Target Clocks sharing a common trunk segment remain individually visible.
 */
export function buildOffsetPolylinePath(
  polyline: readonly CtsRoutePoint[],
  laneShiftUm: number,
): CtsRoutePoint[] {
  if (polyline.length < 2 || Math.abs(laneShiftUm) < 1e-4) return [...polyline]
  const n = polyline.length
  const out: CtsRoutePoint[] = []

  const segNormal = (a: CtsRoutePoint, b: CtsRoutePoint): [number, number] => {
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len = Math.hypot(dx, dy)
    if (len < 1e-5) return [0, 0]
    // Consistent orientation for H/V segments so parallel clocks always fan out cleanly
    if (Math.abs(dx) >= Math.abs(dy)) return [0, 1]
    return [1, 0]
  }

  for (let i = 0; i < n; i++) {
    const cur = polyline[i]
    if (i === 0) {
      const [nx, ny] = segNormal(cur, polyline[1])
      out.push({ x: cur.x + nx * laneShiftUm, y: cur.y + ny * laneShiftUm })
    } else if (i === n - 1) {
      const [nx, ny] = segNormal(polyline[i - 1], cur)
      out.push({ x: cur.x + nx * laneShiftUm, y: cur.y + ny * laneShiftUm })
    } else {
      const [n1x, n1y] = segNormal(polyline[i - 1], cur)
      const [n2x, n2y] = segNormal(cur, polyline[i + 1])
      // At a 90° H<->V corner, sum of orthogonal unit normals gives exact miter offset (laneShiftUm, laneShiftUm)!
      if (n1x === n2x && n1y === n2y) {
        out.push({ x: cur.x + n1x * laneShiftUm, y: cur.y + n1y * laneShiftUm })
      } else {
        out.push({
          x: cur.x + (n1x + n2x) * laneShiftUm,
          y: cur.y + (n1y + n2y) * laneShiftUm,
        })
      }
    }
  }
  return out
}
