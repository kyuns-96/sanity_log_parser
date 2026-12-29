/**
 * Target Cell / Macro Matching & Bound Inside/Outside Containment Analysis.
 */

import { clamp, round3 } from '@/lib/math'
import {
  macroWorldPolygon,
  type EffectiveMacroBox,
  type FloorplanScene,
} from '../floorplanApi'
import {
  CELL_PACK_KIND_SHIFT,
  CELL_PACK_SIZE_MASK,
  type CellPackStore,
  type CellTreeNode,
  type ChunkBlockMeta,
} from '../cellPack'
import {
  boundAreaUm2,
  boundBbox,
  dedupStrings,
  pointInBound,
  type BoundContainmentSummary,
  type OutOfBoundZone,
  type UserFloorplanBound,
} from './boundGeometry'

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileBoundMemberMatcher(rawPattern: string): (candidate: string) => boolean {
  const clean = rawPattern.trim().replace(/^\/+/, '')
  if (!clean) return () => false

  const hasWildcard = clean.includes('*') || clean.includes('?')
  // Common PnR pattern `CMU_GPU/*` should match both node `CMU_GPU` and all descendants `CMU_GPU/...`
  const prefixNoSlashStar = clean.endsWith('/*') ? clean.slice(0, -2) : null
  if (prefixNoSlashStar && !prefixNoSlashStar.includes('*') && !prefixNoSlashStar.includes('?')) {
    const pLow = prefixNoSlashStar.toLowerCase()
    const pSlash = `${pLow}/`
    return (cand: string) => {
      const c = cand.toLowerCase()
      return c === pLow || c.startsWith(pSlash)
    }
  }

  if (hasWildcard) {
    const body = clean.split('*').map(part => part.split('?').map(escapeRegex).join('.')).join('.*')
    const fullRe = new RegExp(`^${body}$`, 'i')
    // Also match when pattern is `*CMU*` against a prefix of path
    return (cand: string) => fullRe.test(cand)
  }

  const low = clean.toLowerCase()
  const slash = `${low}/`
  return (cand: string) => {
    const c = cand.toLowerCase()
    return c === low || c.startsWith(slash)
  }
}

function selectShallowestMatchedTreeNodes(
  roots: CellTreeNode[],
  matchers: ((cand: string) => boolean)[],
): CellTreeNode[] {
  const hits: CellTreeNode[] = []
  const visit = (node: CellTreeNode) => {
    const p = node.node.path
    if (matchers.some(fn => fn(p))) {
      hits.push(node)
      return // Do not descend; descendant cells are already rolled up in this node
    }
    for (const ch of node.children) visit(ch)
  }
  for (const r of roots) visit(r)
  return hits
}

export function evaluateBoundContainment(
  bound: UserFloorplanBound,
  opts: {
    scene: FloorplanScene
    cellPackStore?: CellPackStore | null
    effectiveMacros?: EffectiveMacroBox[]
  },
): BoundContainmentSummary {
  const ffOnly = Boolean(bound.ff_only)
  const bbox = boundBbox(bound)
  const area = boundAreaUm2(bound)
  const macros = opts.effectiveMacros || opts.scene.macros.map(m => ({ ...m, modified: false, locked: false }))
  const explicitPatterns = dedupStrings(bound.member_patterns || [])
  let inferredFromName = false
  const matchers = explicitPatterns.map(compileBoundMemberMatcher)

  const runMatch = (ms: ((cand: string) => boolean)[]) => {
    const treeHits = opts.cellPackStore && ms.length
      ? selectShallowestMatchedTreeNodes(opts.cellPackStore.treeRoots, ms)
      : []
    const regionHits = (!opts.cellPackStore && ms.length)
      ? opts.scene.module_regions.filter(mr => ms.some(fn => fn(mr.hier_path)))
      : []
    // Hard macros are excluded from FF-only (sequential std-cell) bounds
    const macroHits = !ffOnly && ms.length
      ? macros.filter(m => ms.some(fn => fn(m.inst_name)))
      : []
    return { treeHits, regionHits, macroHits }
  }

  let matched = runMatch(matchers)

  // Innovus `createFence CMU_GPU ...` or FF-only `[all_registers]` often names the module directly
  if (
    explicitPatterns.length === 0
    && bound.name.trim()
  ) {
    const cleanName = bound.name.trim()
    const strippedPrefix = cleanName.replace(/^(?:BND|BOUND|FENCE|GUIDE|REG|REGION|GRP|GROUP)_/i, '')
    const strippedBoth = strippedPrefix.replace(/_(?:FF_ONLY|FF|FLOP|SEQ|REG|REGS)$/i, '')
    const candidates = dedupStrings([
      cleanName,
      ...(strippedPrefix.length >= 3 ? [strippedPrefix] : []),
      ...(strippedBoth.length >= 3 ? [strippedBoth] : []),
    ])
    const nameMatchers = candidates.map(compileBoundMemberMatcher)
    const inferred = runMatch(nameMatchers)
    if (inferred.treeHits.length || inferred.regionHits.length || inferred.macroHits.length) {
      matched = inferred
      inferredFromName = true
    }
  }

  const matchedNodePaths = matched.treeHits.length
    ? matched.treeHits.map(t => t.node.path)
    : matched.regionHits.map(mr => mr.hier_path)
  const matchedMacroNames = matched.macroHits.map(m => m.inst_name)

  // 1. Evaluate Hard Macros inside vs outside (skipped for FF-only bounds)
  const outsideMacros: string[] = []
  let macroInsideCount = 0
  let macroCentX = 0
  let macroCentY = 0
  let macroWeight = 0
  for (const m of matched.macroHits) {
    const poly = macroWorldPolygon(m)
    const allIn = poly.every(([vx, vy]) => pointInBound(vx, vy, bound))
    if (allIn) macroInsideCount++
    else outsideMacros.push(m.inst_name)
    const cx = poly.reduce((a, p) => a + p[0], 0) / Math.max(poly.length, 1)
    const cy = poly.reduce((a, p) => a + p[1], 0) / Math.max(poly.length, 1)
    const w = Math.max(m.width * m.height, 1)
    macroCentX += cx * w
    macroCentY += cy * w
    macroWeight += w
  }

  // 2. Evaluate Std-Cells (exact FF+Latch chunks when ffOnly, else L0 coverage raster / fallback)
  let totalCells = 0
  let insideWeight = 0
  let outsideWeight = 0
  let centSumX = 0
  let centSumY = 0
  let centWeight = 0
  let isApproximate = false
  let ffDataUnavailable = false
  const needsCoverageNodeIds: number[] = []
  const needsChunks: ChunkBlockMeta[] = []

  // Coarse 48x48 spatial grid across the die for crisp out-of-bound zone visualization
  const [dieX0, dieY0, dieX1, dieY1] = opts.scene.die_bbox
  const dieW = Math.max(dieX1 - dieX0, 1e-6)
  const dieH = Math.max(dieY1 - dieY0, 1e-6)
  const zoneGridN = 48
  const zoneWeights = new Map<number, number>()
  let maxZoneWeight = 0

  const addOutSample = (ux: number, uy: number, w: number) => {
    const gx = clamp(Math.floor(((ux - dieX0) / dieW) * zoneGridN), 0, zoneGridN - 1)
    const gy = clamp(Math.floor(((uy - dieY0) / dieH) * zoneGridN), 0, zoneGridN - 1)
    const key = gy * zoneGridN + gx
    const next = (zoneWeights.get(key) || 0) + w
    zoneWeights.set(key, next)
    if (next > maxZoneWeight) maxZoneWeight = next
  }

  if (ffOnly) {
    if (!opts.cellPackStore || !opts.cellPackStore.hasCellKinds) {
      ffDataUnavailable = true
    } else if (matched.treeHits.length > 0) {
      const store = opts.cellPackStore
      const [dx0, dy0] = store.index.die_bbox_dbu
      const invDbu = 1 / store.index.dbu
      const qUm = store.index.pos_quantum_dbu * invDbu
      const [spanX, spanY] = store.index.chunk_span_dbu
      const sizeTable = store.index.size_table_dbu

      let metaSeqTotal = 0
      const leafIds = new Set<number>()
      for (const hit of matched.treeHits) {
        metaSeqTotal += hit.subtreeFfCount + hit.subtreeLatCount
        for (const nid of hit.descendantIds) {
          if (store.chunksMetaByNode.has(nid)) leafIds.add(nid)
        }
      }

      const MAX_FF_BOUND_CELL_BUDGET = 800_000
      let inspectedBudgetCells = 0
      let budgetExceeded = false
      const chunksToInspect: ChunkBlockMeta[] = []
      for (const nid of leafIds) {
        const chunks = store.chunksMetaByNode.get(nid)
        if (!chunks?.length) continue
        for (const ch of chunks) {
          if (inspectedBudgetCells + ch.cellCount > MAX_FF_BOUND_CELL_BUDGET && chunksToInspect.length > 0) {
            budgetExceeded = true
            break
          }
          inspectedBudgetCells += ch.cellCount
          chunksToInspect.push(ch)
        }
        if (budgetExceeded) break
      }

      for (const ch of chunksToInspect) {
        const dec = store.getChunk(ch.key)
        if (!dec) {
          needsChunks.push(ch)
          isApproximate = true
          continue
        }
        const origX = (dx0 + dec.cx * spanX) * invDbu
        const origY = (dy0 + dec.cy * spanY) * invDbu
        const n = dec.cellCount
        const xs = dec.xs
        const ys = dec.ys
        const sids = dec.sizeIdx
        for (let i = 0; i < n; i++) {
          const rawSid = sids[i]
          const kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
          // Sequential = FF (1) + Latch (2), excluding combinational std-cells (0)
          if (kindCode !== 1 && kindCode !== 2) continue
          const sz = sizeTable[rawSid & CELL_PACK_SIZE_MASK]
          const cw = sz ? sz[0] * invDbu : 0
          const chH = sz ? sz[1] * invDbu : 0
          const ux = origX + xs[i] * qUm + cw * 0.5
          const uy = origY + ys[i] * qUm + chH * 0.5
          centSumX += ux
          centSumY += uy
          centWeight += 1
          if (pointInBound(ux, uy, bound)) {
            insideWeight += 1
          } else {
            outsideWeight += 1
            addOutSample(ux, uy, 1)
          }
        }
      }

      if (needsChunks.length === 0 && !budgetExceeded) {
        totalCells = Math.round(insideWeight + outsideWeight)
      } else {
        totalCells = Math.max(metaSeqTotal, Math.round(insideWeight + outsideWeight))
        isApproximate = true
      }
    }
  } else if (opts.cellPackStore && matched.treeHits.length > 0) {
    const store = opts.cellPackStore
    const [dx0, dy0, dx1, dy1] = store.index.die_bbox_dbu
    const invDbu = 1 / store.index.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max((dx1 - dx0) * invDbu, 1e-6)
    const pDieH = Math.max((dy1 - dy0) * invDbu, 1e-6)
    const [rw, rh] = store.index.coverage.raster
    const [spanX, spanY] = store.index.chunk_span_dbu
    const spanXUm = spanX * invDbu
    const spanYUm = spanY * invDbu

    const leafIds = new Set<number>()
    for (const hit of matched.treeHits) {
      totalCells += hit.subtreeCellCount
      for (const nid of hit.descendantIds) {
        if (store.coverageMetaByNode.has(nid) || store.chunksMetaByNode.has(nid)) {
          leafIds.add(nid)
        }
      }
    }

    for (const nid of leafIds) {
      const cov = store.getCoverage(nid)
      if (cov && cov.bw > 0 && cov.bh > 0) {
        const nodeCellWeight = Math.max(store.treeById.get(nid)?.node.cell_count || 1, 1)
        let covSum = 0
        for (let k = 0; k < cov.data.length; k++) covSum += cov.data[k]
        const scale = covSum > 0 ? nodeCellWeight / covSum : 1
        // Stride for very large coverage blocks so containment runs in < 2ms during live drag
        const stride = cov.bw * cov.bh > 12000 ? 2 : 1
        for (let py = 0; py < cov.bh; py += stride) {
          const uy = pDieY0 + ((cov.by + py + 0.5) / rh) * pDieH
          const rowOff = py * cov.bw
          for (let px = 0; px < cov.bw; px += stride) {
            const v = cov.data[rowOff + px]
            if (!v) continue
            const ux = pDieX0 + ((cov.bx + px + 0.5) / rw) * pDieW
            const w = v * scale * stride * stride
            centSumX += ux * w
            centSumY += uy * w
            centWeight += w
            if (pointInBound(ux, uy, bound)) {
              insideWeight += w
            } else {
              outsideWeight += w
              addOutSample(ux, uy, w)
            }
          }
        }
      } else {
        if (store.coverageMetaByNode.has(nid)) needsCoverageNodeIds.push(nid)
        const chunks = store.chunksMetaByNode.get(nid)
        if (chunks?.length) {
          isApproximate = true
          for (const ch of chunks) {
            const cxUm = Math.min(pDieX0 + pDieW, pDieX0 + (ch.cx + 0.5) * spanXUm)
            const cyUm = Math.min(pDieY0 + pDieH, pDieY0 + (ch.cy + 0.5) * spanYUm)
            const w = ch.cellCount
            centSumX += cxUm * w
            centSumY += cyUm * w
            centWeight += w
            if (pointInBound(cxUm, cyUm, bound)) {
              insideWeight += w
            } else {
              outsideWeight += w
              addOutSample(cxUm, cyUm, w)
            }
          }
        }
      }
    }
  } else if (matched.regionHits.length > 0) {
    for (const mr of matched.regionHits) {
      totalCells += mr.cell_count
      if (mr.bins.length > 0) {
        const g = mr.bins_grid_size || 32
        let binSum = 0
        for (const [, , bv] of mr.bins) binSum += Math.max(bv, 1)
        const scale = binSum > 0 ? Math.max(mr.cell_count, 1) / binSum : 1
        for (const [bx, by, bv] of mr.bins) {
          const ux = dieX0 + ((bx + 0.5) / g) * dieW
          const uy = dieY0 + ((by + 0.5) / g) * dieH
          const w = Math.max(bv, 1) * scale
          centSumX += ux * w
          centSumY += uy * w
          centWeight += w
          if (pointInBound(ux, uy, bound)) insideWeight += w
          else {
            outsideWeight += w
            addOutSample(ux, uy, w)
          }
        }
      } else {
        isApproximate = true
        const w = Math.max(mr.cell_count, 1)
        centSumX += mr.cx * w
        centSumY += mr.cy * w
        centWeight += w
        if (pointInBound(mr.cx, mr.cy, bound)) insideWeight += w
        else {
          outsideWeight += w
          addOutSample(mr.cx, mr.cy, w)
        }
      }
    }
  }

  // Convert coarse out-of-bound cells into merged horizontal bands for clean SVG rendering
  const outsideZones: OutOfBoundZone[] = []
  if (zoneWeights.size > 0 && maxZoneWeight > 0) {
    const cellW = dieW / zoneGridN
    const cellH = dieH / zoneGridN
    for (let gy = 0; gy < zoneGridN; gy++) {
      let runStart = -1
      let runMax = 0
      const flushRun = (endGx: number) => {
        if (runStart < 0) return
        outsideZones.push({
          x0: round3(dieX0 + runStart * cellW),
          y0: round3(dieY0 + gy * cellH),
          x1: round3(dieX0 + endGx * cellW),
          y1: round3(dieY0 + (gy + 1) * cellH),
          intensity: clamp(runMax / maxZoneWeight, 0.2, 1),
        })
        runStart = -1
        runMax = 0
      }
      for (let gx = 0; gx < zoneGridN; gx++) {
        const w = zoneWeights.get(gy * zoneGridN + gx) || 0
        if (w > 0) {
          if (runStart < 0) runStart = gx
          if (w > runMax) runMax = w
        } else {
          flushRun(gx)
        }
      }
      flushRun(zoneGridN)
    }
  }

  // Compute summary percentages & status
  const totalWeight = insideWeight + outsideWeight
  let insidePct: number | null = null
  let outsidePct: number | null = null
  let estimatedInsideCells = 0
  let estimatedOutsideCells = 0

  if (totalWeight > 0) {
    const frac = insideWeight / totalWeight
    insidePct = Number((frac * 100).toFixed(1))
    outsidePct = Number(((1 - frac) * 100).toFixed(1))
    if (ffOnly && !isApproximate) {
      estimatedInsideCells = Math.round(insideWeight)
      estimatedOutsideCells = Math.round(outsideWeight)
    } else {
      estimatedInsideCells = Math.round(totalCells * frac)
      estimatedOutsideCells = Math.max(0, totalCells - estimatedInsideCells)
    }
  } else if (matched.macroHits.length > 0) {
    const frac = macroInsideCount / matched.macroHits.length
    insidePct = Number((frac * 100).toFixed(1))
    outsidePct = Number(((1 - frac) * 100).toFixed(1))
  }

  const targetCentroid: [number, number] | null =
    centWeight > 0
      ? [round3(centSumX / centWeight), round3(centSumY / centWeight)]
      : macroWeight > 0
        ? [round3(macroCentX / macroWeight), round3(macroCentY / macroWeight)]
        : null

  let status: BoundContainmentSummary['status'] = 'unmatched'
  if (insidePct !== null) {
    if (insidePct >= 99.5 && outsideMacros.length === 0) status = 'ok'
    else if (insidePct >= 80 && outsideMacros.length === 0) status = 'warn'
    else status = 'fail'
  }

  return {
    boundId: bound.id,
    matchedNodePaths,
    matchedMacroNames,
    totalCells,
    insidePct,
    outsidePct,
    estimatedInsideCells,
    estimatedOutsideCells,
    outsideMacros,
    outsideZones,
    boundBbox: bbox,
    boundAreaUm2: round3(area),
    targetCentroid,
    status,
    inferredFromName,
    isApproximate,
    needsCoverageNodeIds,
    needsChunks,
    ffOnly,
    ffDataUnavailable,
  }
}
