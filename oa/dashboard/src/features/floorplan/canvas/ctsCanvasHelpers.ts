import {
  macroWorldPolygon,
  orientedSize,
  pointInPolygon,
  type EffectiveMacroBox,
} from '../floorplanApi'
import {
  CTS_SINK_FLAG_MACRO_CLK,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  depthColorHex,
  rgbToHex,
  spectrumRgb,
  type CtsMacroSink,
  type CtsPackStore,
  type CtsViewState,
} from '../ctsPack'
import { resolveCtsSinkColorHex } from '../ctsGl'
import type { CtsLongestPathSinkScale } from './ctsLongestPath'

export interface CtsMacroSinkBindings {
  indexed: { macroInst: string; ms: CtsMacroSink; sinkIdx: number | null }[]
  spatial: { macroInst: string; sinkIdx: number }[]
}

export function computeCtsMacroSinkBindings(
  ctsPackStore: CtsPackStore | null | undefined,
  effectiveMacros: EffectiveMacroBox[],
): CtsMacroSinkBindings {
  const sandbox = { effectiveMacros }
    const indexed: { macroInst: string; ms: CtsMacroSink; sinkIdx: number | null }[] = []
    const spatial: { macroInst: string; sinkIdx: number }[] = []
    if (!ctsPackStore || sandbox.effectiveMacros.length === 0) return { indexed, spatial }

    const normName = (raw: string) => raw.replace(/\\/g, '').trim().replace(/^\/+/, '')
    const exactMap = new Map<string, string>()
    const normMap = new Map<string, string>()
    const shortCounts = new Map<string, number>()
    const shortMap = new Map<string, string>()

    type HardMacroGeom = {
      inst: string
      x0: number
      y0: number
      x1: number
      y1: number
      poly: [number, number][] | null
    }
    const hardGeoms: HardMacroGeom[] = []
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity

    for (const m of sandbox.effectiveMacros) {
      exactMap.set(m.inst_name, m.inst_name)
      const nm = normName(m.inst_name)
      normMap.set(nm, m.inst_name)
      const sh = nm.split('/').pop() || nm
      shortCounts.set(sh, (shortCounts.get(sh) || 0) + 1)
      shortMap.set(sh, m.inst_name)

      if (m.kind !== 'subblock') {
        const [ow, oh] = orientedSize(m.width, m.height, m.orient)
        const poly = m.polygon && m.polygon.length >= 3 ? macroWorldPolygon(m) : null
        let gx0 = m.llx, gy0 = m.lly, gx1 = m.llx + ow, gy1 = m.lly + oh
        if (poly) {
          gx0 = Infinity; gy0 = Infinity; gx1 = -Infinity; gy1 = -Infinity
          for (const [pxu, pyu] of poly) {
            if (pxu < gx0) gx0 = pxu
            if (pyu < gy0) gy0 = pyu
            if (pxu > gx1) gx1 = pxu
            if (pyu > gy1) gy1 = pyu
          }
        }
        hardGeoms.push({ inst: m.inst_name, x0: gx0, y0: gy0, x1: gx1, y1: gy1, poly })
        if (gx0 < minX) minX = gx0
        if (gy0 < minY) minY = gy0
        if (gx1 > maxX) maxX = gx1
        if (gy1 > maxY) maxY = gy1
      }
    }

    const GRID = 32
    const spanX = Math.max(1, maxX - minX)
    const spanY = Math.max(1, maxY - minY)
    const buckets = new Map<number, number[]>()
    for (let gi = 0; gi < hardGeoms.length; gi++) {
      const g = hardGeoms[gi]
      const pad = 2.0
      const bx0 = Math.max(0, Math.min(GRID - 1, Math.floor(((g.x0 - pad) - minX) / spanX * GRID)))
      const bx1 = Math.max(0, Math.min(GRID - 1, Math.floor(((g.x1 + pad) - minX) / spanX * GRID)))
      const by0 = Math.max(0, Math.min(GRID - 1, Math.floor(((g.y0 - pad) - minY) / spanY * GRID)))
      const by1 = Math.max(0, Math.min(GRID - 1, Math.floor(((g.y1 + pad) - minY) / spanY * GRID)))
      for (let bx = bx0; bx <= bx1; bx++) {
        for (let by = by0; by <= by1; by++) {
          const bk = bx * GRID + by
          let arr = buckets.get(bk)
          if (!arr) { arr = []; buckets.set(bk, arr) }
          arr.push(gi)
        }
      }
    }

    const findHardMacroAt = (pxu: number, pyu: number, margin: number): string | null => {
      if (hardGeoms.length === 0) return null
      if (pxu < minX - margin || pxu > maxX + margin || pyu < minY - margin || pyu > maxY + margin) return null
      const bx = Math.max(0, Math.min(GRID - 1, Math.floor(((pxu - minX) / spanX) * GRID)))
      const by = Math.max(0, Math.min(GRID - 1, Math.floor(((pyu - minY) / spanY) * GRID)))
      const cands = buckets.get(bx * GRID + by)
      if (!cands) return null
      let bestInst: string | null = null
      let bestD2 = Infinity
      for (let ci = 0; ci < cands.length; ci++) {
        const g = hardGeoms[cands[ci]]
        if (margin <= 0) {
          const eps = Math.min(0.05, (g.x1 - g.x0) * 0.01, (g.y1 - g.y0) * 0.01)
          if (pxu <= g.x0 + eps || pxu >= g.x1 - eps || pyu <= g.y0 + eps || pyu >= g.y1 - eps) continue
          if (g.poly && !pointInPolygon(pxu, pyu, g.poly, false, 0.02)) continue
          return g.inst
        }
        if (pxu < g.x0 - margin || pxu > g.x1 + margin || pyu < g.y0 - margin || pyu > g.y1 + margin) continue
        const dx = pxu >= g.x0 && pxu <= g.x1 ? 0 : Math.min(Math.abs(pxu - g.x0), Math.abs(pxu - g.x1))
        const dy = pyu >= g.y0 && pyu <= g.y1 ? 0 : Math.min(Math.abs(pyu - g.y0), Math.abs(pyu - g.y1))
        if (dx === 0 && dy === 0 && g.poly && pointInPolygon(pxu, pyu, g.poly, true, 0.05)) return g.inst
        const d2 = dx * dx + dy * dy
        if (d2 <= margin * margin && d2 < bestD2) {
          bestD2 = d2
          bestInst = g.inst
        }
      }
      return bestInst
    }

    const resolveMacroInst = (rawInst: string, mx: number, my: number): string | null => {
      if (rawInst) {
        const ex = exactMap.get(rawInst)
        if (ex) return ex
        const nm = normName(rawInst)
        const nr = normMap.get(nm)
        if (nr) return nr
        const slash = nm.lastIndexOf('/')
        if (slash > 0) {
          const parentNr = normMap.get(nm.slice(0, slash))
          if (parentNr) return parentNr
        }
        const sh = nm.split('/').pop() || nm
        if (shortCounts.get(sh) === 1) return shortMap.get(sh) || null
        if (slash > 0) {
          const pSh = nm.slice(0, slash).split('/').pop() || ''
          if (pSh && shortCounts.get(pSh) === 1) return shortMap.get(pSh) || null
        }
      }
      return findHardMacroAt(mx, my, 2.0)
    }

    const sinkIdxByMacroSink = new Map<CtsMacroSink, number>()
    const boundSinkIdxSet = new Set<number>()
    for (const [sIdx, msObj] of ctsPackStore.macroSinkBySinkIdx.entries()) {
      if (!sinkIdxByMacroSink.has(msObj)) sinkIdxByMacroSink.set(msObj, sIdx)
      boundSinkIdxSet.add(sIdx)
    }

    for (const ms of ctsPackStore.index.macro_sinks) {
      const targetInst = resolveMacroInst(ms.macro_inst, ms.x, ms.y)
      if (targetInst) {
        indexed.push({ macroInst: targetInst, ms, sinkIdx: sinkIdxByMacroSink.get(ms) ?? null })
      }
    }

    // Also recover SRAM / Hard Macro sinks stored in SoA `sinks` without a matching `index.macro_sinks` row
    // (covers legacy packs or dumps where `is_macro` was unset or `macro_inst` was omitted).
    if (hardGeoms.length > 0 && ctsPackStore.sinks.count > 0) {
      const s = ctsPackStore.sinks
      for (let i = 0; i < s.count; i++) {
        if (boundSinkIdxSet.has(i)) continue
        const isMacFlag = (s.flags[i] & CTS_SINK_FLAG_MACRO_CLK) !== 0
        const hitInst = findHardMacroAt(s.xUm[i], s.yUm[i], isMacFlag ? 2.0 : 0.0)
        if (hitInst) {
          spatial.push({ macroInst: hitInst, sinkIdx: i })
        }
      }
    }

    return { indexed, spatial }
}

export function computeCtsMacroOutlineMap(params: {
  ctsPackStore: CtsPackStore | null | undefined
  ctsView: CtsViewState | null | undefined
  ctsSubtreeNodeIds: Set<number> | null
  ctsMacroSinkBindings: CtsMacroSinkBindings
  isDarkTheme: boolean
  longestPathSinkClockMap?: Map<number, number> | null
  longestPathSinkScale?: CtsLongestPathSinkScale | null
  focusedLongestClockId?: number | null
}) {
  const {
    ctsPackStore,
    ctsView,
    ctsSubtreeNodeIds,
    ctsMacroSinkBindings,
    isDarkTheme,
    longestPathSinkClockMap = null,
    longestPathSinkScale = null,
    focusedLongestClockId = null,
  } = params
    const out = new Map<string, { color: string; isSelected: boolean; isSibling: boolean; dimmed: boolean; primarySinkIdx: number | null; outOfBound: boolean }>()
    const longestPathSinksOnly = Boolean(
      ctsPackStore
      && ctsView
      && !ctsView.enabled
      && ctsView.showLongestPathSinks !== false
      && longestPathSinkClockMap
      && longestPathSinkClockMap.size > 0,
    )
    if (!ctsPackStore || (!longestPathSinksOnly && (!ctsView?.enabled || !ctsView.showMacroSinks))) return out
    const activeClockIds = longestPathSinksOnly ? null : ctsPackStore.resolveActiveClockIds(ctsView!)
    const selSinkIdx = ctsView?.selectedSinkIdx ?? null
    const selSinkParent = selSinkIdx !== null && selSinkIdx >= 0 && selSinkIdx < ctsPackStore.sinks.count
      ? ctsPackStore.sinks.parentNodeId[selSinkIdx]
      : null
    const resolveLpLatencyColor = (arrivalPs: number | null, depth: number): string => {
      if (longestPathSinkScale?.hasLatency && arrivalPs !== null && Number.isFinite(arrivalPs)) {
        return rgbToHex(spectrumRgb((arrivalPs - longestPathSinkScale.minLat) / longestPathSinkScale.latSpan, isDarkTheme))
      }
      return depthColorHex(
        depth,
        isDarkTheme,
        longestPathSinkScale ? { min: longestPathSinkScale.minDepth, max: longestPathSinkScale.maxDepth } : null,
      )
    }
    const worstArrivalByMacro = new Map<string, number>()

    const upsert = (
      macroInst: string,
      color: string,
      sinkIdx: number | null,
      parentNodeId: number,
      outOfBound: boolean,
      focusDimmed = false,
      arrivalPs: number | null = null,
    ) => {
      const isSel = selSinkIdx !== null && sinkIdx !== null && sinkIdx === selSinkIdx
      const isSib = selSinkParent !== null && parentNodeId === selSinkParent
      const dimmed = (selSinkIdx !== null && !isSel && !isSib) || (focusDimmed && !isSel)
      const prev = out.get(macroInst)
      if (!prev) {
        out.set(macroInst, { color, isSelected: isSel, isSibling: isSib, dimmed, primarySinkIdx: sinkIdx, outOfBound })
        if (arrivalPs !== null && Number.isFinite(arrivalPs)) worstArrivalByMacro.set(macroInst, arrivalPs)
        return
      }
      const nextSel = prev.isSelected || isSel
      const nextSib = prev.isSibling || isSib
      const nextDim = prev.dimmed && dimmed
      const prevArr = worstArrivalByMacro.get(macroInst)
      const isWorseLat = longestPathSinksOnly && arrivalPs !== null && Number.isFinite(arrivalPs) && (prevArr === undefined || arrivalPs > prevArr)
      if (isWorseLat && arrivalPs !== null) worstArrivalByMacro.set(macroInst, arrivalPs)
      const promoteColor = isSel || (prev.dimmed && !dimmed) || isWorseLat || (!longestPathSinksOnly && !prev.isSelected && outOfBound && !prev.outOfBound)
      out.set(macroInst, {
        color: promoteColor ? color : prev.color,
        isSelected: nextSel,
        isSibling: nextSib,
        dimmed: nextDim,
        primarySinkIdx: isSel ? sinkIdx : (prev.primarySinkIdx ?? sinkIdx),
        outOfBound: prev.outOfBound || outOfBound,
      })
    }

    for (const { macroInst, ms, sinkIdx } of ctsMacroSinkBindings.indexed) {
      if (longestPathSinksOnly) {
        const ownerCid = longestPathSinkClockMap!.get(ms.clock_id)
        if (ownerCid === undefined) continue
        const color = resolveLpLatencyColor(ms.arrival_ps, ms.depth)
        const focusDimmed = focusedLongestClockId !== null && ownerCid !== focusedLongestClockId
        upsert(macroInst, color, sinkIdx, ms.parent_node_id, ms.out_of_bound, focusDimmed, ms.arrival_ps)
        continue
      }
      if (activeClockIds !== null && !activeClockIds.has(ms.clock_id)) continue
      if (ctsView!.selectedDepth !== null && ms.depth !== ctsView!.selectedDepth) continue
      if (ctsView!.selectedBoundId !== null && ms.bound_id !== ctsView!.selectedBoundId) continue
      if (ctsSubtreeNodeIds && ctsSubtreeNodeIds.size > 0 && !ctsSubtreeNodeIds.has(ms.parent_node_id)) continue
      if (ctsView!.latencyRangePs && ms.arrival_ps !== null && (ms.arrival_ps < ctsView!.latencyRangePs[0] || ms.arrival_ps > ctsView!.latencyRangePs[1])) continue
      if (ctsView!.skewRangePs && ms.skew_ps !== null && (ms.skew_ps < ctsView!.skewRangePs[0] || ms.skew_ps > ctsView!.skewRangePs[1])) continue
      const color = resolveCtsSinkColorHex(ctsPackStore, ctsView!, {
        clockId: ms.clock_id,
        depth: ms.depth,
        parentNodeId: ms.parent_node_id,
        arrivalPs: ms.arrival_ps,
        skewPs: ms.skew_ps,
        slewPs: ms.slew_ps,
        boundId: ms.bound_id,
        outOfBound: ms.out_of_bound,
      }, isDarkTheme)
      upsert(macroInst, color, sinkIdx, ms.parent_node_id, ms.out_of_bound)
    }

    const s = ctsPackStore.sinks
    for (const { macroInst, sinkIdx } of ctsMacroSinkBindings.spatial) {
      const cid = s.clockId[sinkIdx]
      if (longestPathSinksOnly) {
        const ownerCid = longestPathSinkClockMap!.get(cid)
        if (ownerCid === undefined) continue
        const arr = Number.isFinite(s.arrivalPs[sinkIdx]) ? s.arrivalPs[sinkIdx] : null
        const color = resolveLpLatencyColor(arr, s.depth[sinkIdx])
        const focusDimmed = focusedLongestClockId !== null && ownerCid !== focusedLongestClockId
        const oob = (s.flags[sinkIdx] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0
        upsert(macroInst, color, sinkIdx, s.parentNodeId[sinkIdx], oob, focusDimmed, arr)
        continue
      }
      if (activeClockIds !== null && !activeClockIds.has(cid)) continue
      const dep = s.depth[sinkIdx]
      if (ctsView!.selectedDepth !== null && dep !== ctsView!.selectedDepth) continue
      const bid = s.boundId[sinkIdx]
      if (ctsView!.selectedBoundId !== null && bid !== ctsView!.selectedBoundId) continue
      const pNid = s.parentNodeId[sinkIdx]
      if (ctsSubtreeNodeIds && ctsSubtreeNodeIds.size > 0 && !ctsSubtreeNodeIds.has(pNid)) continue
      const arr = Number.isFinite(s.arrivalPs[sinkIdx]) ? s.arrivalPs[sinkIdx] : null
      const skw = Number.isFinite(s.skewPs[sinkIdx]) ? s.skewPs[sinkIdx] : null
      const slw = s.slewPs[sinkIdx] > 0 ? s.slewPs[sinkIdx] : null
      if (ctsView!.latencyRangePs && arr !== null && (arr < ctsView!.latencyRangePs[0] || arr > ctsView!.latencyRangePs[1])) continue
      if (ctsView!.skewRangePs && skw !== null && (skw < ctsView!.skewRangePs[0] || skw > ctsView!.skewRangePs[1])) continue
      const oob = (s.flags[sinkIdx] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0
      const color = resolveCtsSinkColorHex(ctsPackStore, ctsView!, {
        clockId: cid,
        depth: dep,
        parentNodeId: pNid,
        arrivalPs: arr,
        skewPs: skw,
        slewPs: slw,
        boundId: bid,
        outOfBound: oob,
      }, isDarkTheme)
      upsert(macroInst, color, sinkIdx, pNid, oob)
    }

    return out
}
