/**
 * Hybrid fallback resolver for legacy `DAFPCTS1` packs that lack embedded `sink_names` blocks.
 *
 * When `ctsPackStore.hasSinkNames === false` and `cellNamePackStore` (`DAFPNAME` v1) is loaded,
 * resolves FF/Latch sink instance names on demand (hover, selection, Longest Path, visible table rows,
 * AI top-K queries) using already-cached `cellPackStore` bounding boxes when available to pin the
 * exact cell origin + hierarchy prefix, falling back to bounded spatial FF/Latch lookup in `DAFPNAME`.
 */

import { useSyncExternalStore } from 'react'
import type { CellPackStore } from './cellPack'
import type { CellKindFilter, CellNamePackStore } from './cellNamePack'
import { CTS_SINK_FLAG_LATCH, CTS_SINK_FLAG_MACRO_CLK, type CtsPackStore } from './ctsPack'

const allCellPackNodeIdsCache = new WeakMap<CellPackStore, Set<number>>()
const inFlightByCtsStore = new WeakMap<CtsPackStore, Set<number>>()

function getAllCellPackNodeIds(cellPackStore: CellPackStore): Set<number> {
  let cached = allCellPackNodeIdsCache.get(cellPackStore)
  if (!cached) {
    cached = new Set(cellPackStore.treeById.keys())
    allCellPackNodeIdsCache.set(cellPackStore, cached)
  }
  return cached
}

function getInFlightSet(ctsPackStore: CtsPackStore): Set<number> {
  let s = inFlightByCtsStore.get(ctsPackStore)
  if (!s) {
    s = new Set<number>()
    inFlightByCtsStore.set(ctsPackStore, s)
  }
  return s
}

const NOOP_UNSUB = () => {}
const ZERO_SNAP = () => 0

/** Subscribe a React component to legacy `cell_name_pack` fallback sink-name updates on `store`. */
export function useCtsFallbackSinkNameVersion(store: CtsPackStore | null | undefined): number {
  return useSyncExternalStore(
    cb => (store && !store.hasSinkNames ? store.subscribeFallbackSinkNames(cb) : NOOP_UNSUB),
    () => (store && !store.hasSinkNames ? store.getFallbackSinkNameVersion() : ZERO_SNAP()),
    ZERO_SNAP,
  )
}

export interface ResolveLegacySinkNamesOptions {
  maxBatch?: number
  concurrency?: number
  signal?: AbortSignal
}

/**
 * Resolve FF/Latch instance names for legacy CTS packs (`!ctsPackStore.hasSinkNames`)
 * via `cellPackStore` (cached bbox origin hint) + `cellNamePackStore` (`DAFPNAME` v1).
 *
 * No-op when `ctsPackStore.hasSinkNames === true` or `cellNamePackStore` is unavailable.
 */
export async function resolveLegacyCtsSinkNames(
  ctsPackStore: CtsPackStore | null | undefined,
  cellNamePackStore: CellNamePackStore | null | undefined,
  cellPackStore: CellPackStore | null | undefined,
  sinkIndices: Iterable<number>,
  opts?: ResolveLegacySinkNamesOptions,
): Promise<boolean> {
  if (!ctsPackStore || ctsPackStore.hasSinkNames || !cellNamePackStore) return false
  if (opts?.signal?.aborted) return false

  const maxBatch = Math.max(1, opts?.maxBatch ?? 32)
  const concurrency = Math.max(1, Math.min(4, opts?.concurrency ?? 4))
  const inFlight = getInFlightSet(ctsPackStore)

  const queue: number[] = []
  const seen = new Set<number>()
  for (const idx of sinkIndices) {
    if (queue.length >= maxBatch) break
    if (seen.has(idx) || inFlight.has(idx)) continue
    if (!ctsPackStore.needsFallbackSinkName(idx)) continue
    seen.add(idx)
    inFlight.add(idx)
    queue.push(idx)
  }
  if (!queue.length) return false

  const [dx0, dy0, dx1, dy1] = cellNamePackStore.index.die_bbox_um
  const qStep = Math.hypot((dx1 - dx0) / 65535, (dy1 - dy0) / 65535)
  const originTolUm = Math.max(0.5, qStep * 3.5)
  const directTolUm = Math.min(12.0, Math.max(4.5, qStep * 8.0))
  const allNodes = cellPackStore ? getAllCellPackNodeIds(cellPackStore) : null
  const s = ctsPackStore.sinks

  let changed = false
  let cursor = 0

  const worker = async () => {
    while (cursor < queue.length) {
      if (opts?.signal?.aborted) return
      const sinkIdx = queue[cursor++]
      try {
        const flg = s.flags[sinkIdx]
        if ((flg & CTS_SINK_FLAG_MACRO_CLK) !== 0) {
          ctsPackStore.setFallbackSinkName(sinkIdx, null)
          continue
        }
        const isLatch = (flg & CTS_SINK_FLAG_LATCH) !== 0
        const sx = s.xUm[sinkIdx]
        const sy = s.yUm[sinkIdx]
        const primaryKind: CellKindFilter = isLatch ? 'lat' : 'ff'
        const primaryMask = isLatch ? (1 << 2) : (1 << 1)
        const seqMask = (1 << 1) | (1 << 2)

        let queryX = sx
        let queryY = sy
        let preferredPrefixes: string[] | undefined
        let hasBoxHit = false
        if (cellPackStore && allNodes && allNodes.size > 0) {
          const cellHit =
            cellPackStore.findCellAt(sx, sy, { nodeIdLayers: [allNodes], kindMask: primaryMask, padUm: 0.25 })
            ?? cellPackStore.findCellAt(sx, sy, { nodeIdLayers: [allNodes], kindMask: seqMask, padUm: 0.25 })
          if (cellHit) {
            queryX = cellHit.hit.llx
            queryY = cellHit.hit.lly
            if (cellHit.hit.nodePath && cellHit.hit.nodePath !== '(top)') {
              preferredPrefixes = [cellHit.hit.nodePath]
            }
            hasBoxHit = true
          }
        }

        const tolUm = hasBoxHit ? originTolUm : directTolUm
        let hit = await cellNamePackStore.findNearestCellAt(
          queryX,
          queryY,
          tolUm,
          { kindFilter: primaryKind, preferredPrefixes, maxBlocks: 4 },
          opts?.signal,
        )
        if (!hit && !opts?.signal?.aborted) {
          hit = await cellNamePackStore.findNearestCellAt(
            queryX,
            queryY,
            tolUm,
            { kindFilter: 'seq', preferredPrefixes, maxBlocks: 4 },
            opts?.signal,
          )
        }
        if (opts?.signal?.aborted) return
        if (ctsPackStore.setFallbackSinkName(sinkIdx, hit ? hit.fullPath : null)) {
          changed = true
        }
      } catch {
        // Ignore transient network/abort errors; leave unresolved for future retry
      } finally {
        inFlight.delete(sinkIdx)
      }
    }
  }

  try {
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker())
    await Promise.all(workers)
  } finally {
    for (const idx of queue) inFlight.delete(idx)
    if (changed) ctsPackStore.notifyFallbackSinkNamesChanged()
  }
  return changed
}
