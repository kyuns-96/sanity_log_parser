/**
 * Spatial STD-cell Utilization calculation engine for Floorplan Review.
 *
 * Supports two core review workflows:
 *  1. Arbitrary Rect / Polygon Region STD Utilization (plus User Bound integration)
 *     - Effective (Placeable) Util = STD Area / (Region ∩ Die − Hard Macro − Halo − Hard Blockage)
 *     - Gross Util = STD Area / (Region ∩ Die)
 *     - Top-N contributing hierarchy instances & local peak utilization
 *  2. Instance (Hierarchy) Territory STD Utilization
 *     - Morphological Closing (separable O(W·H)) + 8-connected components on L0 coverage raster
 *     - Automatic Outlier separation (stray 1–2 cells / tiny islands) with transparent summary & markers
 *     - Multi-Cluster preservation (weighted aggregate + per-cluster breakdown, never merged into a huge BBox)
 *     - Dual territory modes: 'tight' (pixel-traced contour) and 'bbox' (per-cluster bounding box)
 *     - Dual numerator breakdown: Total STD Util = Self Instance Util + Other Instance Util
 */

import {
  macroWorldPolygon,
  offsetPolygonHalo,
  orientedSize,
  polygonArea,
  type EditableBlockage,
  type EffectiveMacroBox,
  type FloorplanScene,
} from './floorplanApi'
import type { CellPackStore, CellTreeNode } from './cellPack'
import { isAxisAlignedRect, rectToPolygon } from './boundCommands'

export const BLOCK_BIT_MACRO = 1
export const BLOCK_BIT_HALO = 2
export const BLOCK_BIT_HARD_BLK = 4
export const BLOCK_BIT_SOFT_BLK = 8
export const BLOCK_BIT_PARTIAL_BLK = 16
export const PLACEABLE_EXCLUSION_MASK = BLOCK_BIT_MACRO | BLOCK_BIT_HALO | BLOCK_BIT_HARD_BLK

export const UTIL_PROBE_PALETTE = [
  '#0891b2', // cyan-600
  '#7c3aed', // violet-600
  '#059669', // emerald-600
  '#d97706', // amber-600
  '#db2777', // pink-600
  '#2563eb', // blue-600
  '#dc2626', // red-600
  '#4f46e5', // indigo-600
] as const

export type UtilProbeShape = 'rect' | 'polygon'
export type InstanceTerritoryMode = 'tight' | 'bbox'

export interface UtilProbeRegion {
  id: string
  label: string
  shape: UtilProbeShape
  points: [number, number][]
  color: string
  visible?: boolean
  source?: 'user' | 'instance_cluster' | 'ai'
}

export interface StdUtilKindBreakdown {
  combUtilPct: number | null
  ffUtilPct: number | null
  latUtilPct: number | null
  clkUtilPct: number | null
  combAreaUm2: number
  ffAreaUm2: number
  latAreaUm2: number
  clkAreaUm2: number
  ffAreaSharePct: number | null
  source: 'kind_raster' | 'tree_nodes'
}

export interface StdUtilRasterContext {
  source: 'cell_pack' | 'density_grid'
  rw: number
  rh: number
  dieX0: number
  dieY0: number
  dieW: number
  dieH: number
  pixW: number
  pixH: number
  pixUm: number
  pixArea: number
  /** 1 if pixel center is inside die polygon/bbox, else 0 */
  inDie: Uint8Array
  /** Bitmask of BLOCK_BIT_* flags */
  blocked: Uint8Array
  /** Clamped [0..1] total std-cell coverage per pixel */
  totalStdCov: Float32Array
  /** Optional pixel-aligned per-kind std-cell coverage channels (comb/ff/lat/clk) */
  kindCov?: {
    comb: Float32Array
    ff: Float32Array
    lat: Float32Array
    clk: Float32Array
  } | null
  /** Coverage node IDs not yet decoded in CellPackStore */
  missingCoverageNodeIds: number[]
  /** Precomputed Integral Images (SAT, stride = rw + 1) for O(1) axis-aligned rect queries */
  satW: number
  satInDie: Uint32Array
  satPlaceable: Uint32Array
  satMacro: Uint32Array
  satHalo: Uint32Array
  satHardBlk: Uint32Array
  satSoftBlk: Uint32Array
  satStdCov: Float64Array
  satKindComb?: Float64Array
  satKindFf?: Float64Array
  satKindLat?: Float64Array
  satKindClk?: Float64Array
}

export interface RegionTopInstanceEntry {
  path: string
  name: string
  areaUm2: number
  /** Contribution to placeable utilization (%) */
  utilPct: number
  /** Share of STD cell area inside this region (%) */
  sharePct: number
}

export interface RegionStdUtilResult {
  source: 'cell_pack' | 'density_grid'
  bbox: [number, number, number, number]
  grossAreaUm2: number
  inDieAreaUm2: number
  placeableAreaUm2: number
  blockedAreaUm2: number
  macroAreaUm2: number
  haloAreaUm2: number
  hardBlockageAreaUm2: number
  softBlockageAreaUm2: number
  stdCellAreaUm2: number
  /** Main KPI: STD area / Placeable area (0..100, null if placeableArea === 0) */
  effectiveUtilPct: number | null
  /** Reference KPI: STD area / In-Die region area (0..100, null if inDieArea === 0) */
  grossUtilPct: number | null
  /** Peak local utilization (~20µm sliding window) within placeable region */
  peakLocalUtilPct: number | null
  /** Top contributing hierarchy instances inside the region */
  topInstances: RegionTopInstanceEntry[]
  /** Optional Combi / F/F / Latch / Clock utilization decomposition when kind_raster is available */
  kindBreakdown?: StdUtilKindBreakdown | null
  loading: boolean
}

export interface InstanceUtilOptions {
  territoryMode: InstanceTerritoryMode
  /** Physical morphological closing radius in µm (default 12) */
  mergeRadiusUm: number
  /** Islands below this % share (and <= outlierMaxCells) are classified as outliers (default 2.0) */
  outlierMaxSharePct: number
  /** Absolute cell count ceiling for outlier classification (default 30) */
  outlierMaxCells: number
  /** When true, include outliers in summary aggregate calculation (default false) */
  includeOutliers: boolean
}

export const DEFAULT_INSTANCE_UTIL_OPTIONS: InstanceUtilOptions = {
  territoryMode: 'tight',
  mergeRadiusUm: 12,
  outlierMaxSharePct: 2.0,
  outlierMaxCells: 30,
  includeOutliers: false,
}

export interface InstanceUtilCluster {
  clusterId: number
  rank: number
  bbox: [number, number, number, number]
  centroid: [number, number]
  /** Simplified closed world-coordinate polygons (CCW) representing the measured territory */
  outlinePolygons: [number, number][][]
  /** Share of this instance's total cell area contained in this cluster (0..100) */
  sharePct: number
  estimatedSelfCells: number
  selfAreaUm2: number
  totalStdAreaUm2: number
  otherStdAreaUm2: number
  placeableAreaUm2: number
  grossAreaUm2: number
  /** Effective Total STD Util inside this cluster's placeable territory (%) */
  effectiveTotalUtilPct: number | null
  /** Effective Self Instance Util inside this cluster's placeable territory (%) */
  effectiveSelfUtilPct: number | null
  /** Effective Other Instances Util inside this cluster's placeable territory (%) */
  effectiveOtherUtilPct: number | null
  /** Gross Total STD Util inside this cluster's gross territory (%) */
  grossTotalUtilPct: number | null
  /** Share of STD cells in this cluster belonging to this instance (Self / Total STD, %) */
  selfPurityPct: number | null
  isOutlier: boolean
}

export interface InstanceUtilOutlier {
  id: number
  centroid: [number, number]
  bbox: [number, number, number, number]
  sharePct: number
  estimatedSelfCells: number
  selfAreaUm2: number
}

export interface InstanceStdUtilResult {
  source: 'cell_pack' | 'module_regions'
  path: string
  name: string
  options: InstanceUtilOptions
  totalInstanceCells: number
  totalInstanceAreaUm2: number
  /** Valid (non-outlier) clusters sorted by selfArea descending */
  clusters: InstanceUtilCluster[]
  /** Detected stray/outlier islands sorted by selfArea descending */
  outliers: InstanceUtilOutlier[]
  outlierCellCount: number
  outlierAreaUm2: number
  outlierSharePct: number
  /** Weighted aggregate over active clusters (valid only, or all when includeOutliers=true) */
  summary: {
    includedClusterCount: number
    placeableAreaUm2: number
    grossAreaUm2: number
    totalStdAreaUm2: number
    selfStdAreaUm2: number
    otherStdAreaUm2: number
    effectiveTotalUtilPct: number | null
    effectiveSelfUtilPct: number | null
    effectiveOtherUtilPct: number | null
    grossTotalUtilPct: number | null
    selfPurityPct: number | null
    /** Optional Combi / F/F / Latch / Clock breakdown over the instance territory or subtree */
    kindBreakdown?: StdUtilKindBreakdown | null
    /** Overall bbox covering included clusters */
    bbox: [number, number, number, number]
  }
  missingCoverageNodeIds: number[]
  loading: boolean
}

export function pickUtilProbeColor(existing: readonly Pick<UtilProbeRegion, 'color'>[]): string {
  const used = new Set(existing.map(p => p.color.toLowerCase()))
  for (const c of UTIL_PROBE_PALETTE) {
    if (!used.has(c.toLowerCase())) return c
  }
  return UTIL_PROBE_PALETTE[existing.length % UTIL_PROBE_PALETTE.length]
}

export function utilSeverityTone(utilPct: number | null): 'low' | 'mid' | 'high' | 'none' {
  if (utilPct === null || !Number.isFinite(utilPct)) return 'none'
  if (utilPct >= 85) return 'high'
  if (utilPct >= 70) return 'mid'
  return 'low'
}

export function pointsBbox(points: readonly [number, number][]): [number, number, number, number] {
  if (!points.length) return [0, 0, 0, 0]
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const [x, y] of points) {
    if (x < x0) x0 = x
    if (y < y0) y0 = y
    if (x > x1) x1 = x
    if (y > y1) y1 = y
  }
  return [x0, y0, x1, y1]
}

/**
 * Scanline-rasterize one polygon into a bitmask buffer (`target[py * rw + px] |= bit`).
 * Supports arbitrary non-convex polygons; uses an O(1) fast path for axis-aligned rects.
 */
function rasterizePolygonIntoBits(
  pts: [number, number][],
  bit: number,
  target: Uint8Array,
  rw: number,
  rh: number,
  dieX0: number,
  dieY0: number,
  pixW: number,
  pixH: number,
  xOff = 0,
  yOff = 0,
  bufW = rw,
  bufH = rh,
): number {
  if (pts.length < 3) return 0
  const invPixW = 1 / pixW
  const invPixH = 1 / pixH
  const rect = isAxisAlignedRect(pts)
  let marked = 0

  if (rect) {
    const [rx0, ry0, rx1, ry1] = rect
    // Pixel center wx = dieX0 + (px + 0.5) * pixW lies inside [rx0, rx1]
    const px0 = Math.max(xOff, Math.ceil((rx0 - dieX0) * invPixW - 0.5))
    const px1 = Math.min(xOff + bufW - 1, Math.floor((rx1 - dieX0) * invPixW - 0.5))
    const py0 = Math.max(yOff, Math.ceil((ry0 - dieY0) * invPixH - 0.5))
    const py1 = Math.min(yOff + bufH - 1, Math.floor((ry1 - dieY0) * invPixH - 0.5))
    for (let py = py0; py <= py1; py++) {
      const row = (py - yOff) * bufW - xOff
      for (let px = px0; px <= px1; px++) {
        const idx = row + px
        if ((target[idx] & bit) === 0) marked++
        target[idx] |= bit
      }
    }
    return marked
  }

  const [, by0, , by1] = pointsBbox(pts)
  const py0 = Math.max(yOff, Math.floor((by0 - dieY0) * invPixH))
  const py1 = Math.min(yOff + bufH - 1, Math.ceil((by1 - dieY0) * invPixH))
  const n = pts.length
  const xs: number[] = []

  for (let py = py0; py <= py1; py++) {
    const wy = dieY0 + (py + 0.5) * pixH
    xs.length = 0
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const [xi, yi] = pts[i]
      const [xj, yj] = pts[j]
      if ((yi > wy) !== (yj > wy)) {
        const ix = xi + ((wy - yi) * (xj - xi)) / (yj - yi)
        xs.push(ix)
      }
    }
    if (xs.length < 2) continue
    xs.sort((a, b) => a - b)
    const row = (py - yOff) * bufW - xOff
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const segX0 = xs[k]
      const segX1 = xs[k + 1]
      const px0 = Math.max(xOff, Math.ceil((segX0 - dieX0) * invPixW - 0.5))
      const px1 = Math.min(xOff + bufW - 1, Math.floor((segX1 - dieX0) * invPixW - 0.5))
      for (let px = px0; px <= px1; px++) {
        const idx = row + px
        if ((target[idx] & bit) === 0) marked++
        target[idx] |= bit
      }
    }
  }
  return marked
}

function macroHaloWorldPolygon(m: EffectiveMacroBox): [number, number][] | null {
  const [hl, hb, hr, ht] = m.halo_um || [0, 0, 0, 0]
  if (hl <= 0 && hb <= 0 && hr <= 0 && ht <= 0) return null
  if (m.polygon && m.polygon.length >= 3) {
    return offsetPolygonHalo(macroWorldPolygon(m), [hl, hb, hr, ht])
  }
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  return rectToPolygon(m.llx - hl, m.lly - hb, m.llx + ow + hr, m.lly + oh + ht)
}

interface StdUtilGeomMaskCache {
  scene: FloorplanScene
  rw: number
  rh: number
  dieX0: number
  dieY0: number
  dieW: number
  dieH: number
  effectiveMacros: readonly EffectiveMacroBox[] | undefined
  effectiveBlockages: readonly EditableBlockage[] | undefined
  inDie: Uint8Array
  blocked: Uint8Array
}

let lastGeomMaskCache: StdUtilGeomMaskCache | null = null

/**
 * Build reusable die-wide STD Utilization raster context (inDie, Macro/Halo/Blockage masks, totalStdCov).
 * Should be memoized per `(scene, cellPackStore, cellPackRev, effectiveMacros, effectiveBlockages)`.
 */
export function buildStdUtilContext(params: {
  scene: FloorplanScene
  cellPackStore?: CellPackStore | null
  effectiveMacros?: readonly EffectiveMacroBox[]
  effectiveBlockages?: readonly EditableBlockage[]
  /** Set `false` when only `computeInstanceStdUtilization` is needed (skips 7 full-grid SAT arrays). */
  includeSat?: boolean
}): StdUtilRasterContext {
  const { scene, cellPackStore } = params
  const [sdx0, sdy0, sdx1, sdy1] = scene.die_bbox
  let dieX0 = sdx0
  let dieY0 = sdy0
  let dieW = Math.max(1e-6, sdx1 - sdx0)
  let dieH = Math.max(1e-6, sdy1 - sdy0)

  let rw = 256
  let rh = 256
  let source: 'cell_pack' | 'density_grid' = 'density_grid'

  if (cellPackStore) {
    const idx = cellPackStore.index
    ;[rw, rh] = idx.coverage.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    dieX0 = dx0 * invDbu
    dieY0 = dy0 * invDbu
    dieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    dieH = Math.max(1e-6, (dy1 - dy0) * invDbu)
    source = 'cell_pack'
  } else {
    const targetLong = Math.max(128, Math.min(256, (scene.density_grid_size || 64) * 4))
    if (dieW >= dieH) {
      rw = targetLong
      rh = Math.max(16, Math.round(targetLong * (dieH / dieW)))
    } else {
      rh = targetLong
      rw = Math.max(16, Math.round(targetLong * (dieW / dieH)))
    }
  }

  const pixW = dieW / rw
  const pixH = dieH / rh
  const pixUm = Math.max(pixW, pixH)
  const pixArea = pixW * pixH
  const totalPx = rw * rh

  // 1 & 2. Die polygon + Macro / Halo / Placement Blockage masks (reused across coverage arrival ticks)
  let inDie: Uint8Array
  let blocked: Uint8Array
  if (
    lastGeomMaskCache
    && lastGeomMaskCache.scene === scene
    && lastGeomMaskCache.rw === rw
    && lastGeomMaskCache.rh === rh
    && lastGeomMaskCache.dieX0 === dieX0
    && lastGeomMaskCache.dieY0 === dieY0
    && lastGeomMaskCache.dieW === dieW
    && lastGeomMaskCache.dieH === dieH
    && lastGeomMaskCache.effectiveMacros === params.effectiveMacros
    && lastGeomMaskCache.effectiveBlockages === params.effectiveBlockages
  ) {
    inDie = lastGeomMaskCache.inDie
    blocked = lastGeomMaskCache.blocked
  } else {
    inDie = new Uint8Array(totalPx)
    const hasNonRectDie =
      scene.die_polygon.length >= 3 && isAxisAlignedRect(scene.die_polygon) === null
    if (hasNonRectDie) {
      rasterizePolygonIntoBits(scene.die_polygon, 1, inDie, rw, rh, dieX0, dieY0, pixW, pixH)
    } else {
      inDie.fill(1)
    }

    blocked = new Uint8Array(totalPx)
    const macros: readonly EffectiveMacroBox[] =
      params.effectiveMacros
      ?? scene.macros.map(m => ({ ...m, modified: false, changed: false, locked: false, unplaced: false }))

    for (const m of macros) {
      if (m.unplaced) continue
      const bodyPoly = macroWorldPolygon(m)
      rasterizePolygonIntoBits(bodyPoly, BLOCK_BIT_MACRO, blocked, rw, rh, dieX0, dieY0, pixW, pixH)
      const haloPoly = macroHaloWorldPolygon(m)
      if (haloPoly) {
        rasterizePolygonIntoBits(haloPoly, BLOCK_BIT_HALO, blocked, rw, rh, dieX0, dieY0, pixW, pixH)
      }
    }

    if (params.effectiveBlockages) {
      for (const blk of params.effectiveBlockages) {
        if (blk.deleted || blk.points.length < 3) continue
        const bit =
          blk.kind === 'blockage'
            ? BLOCK_BIT_HARD_BLK
            : blk.kind === 'soft_blockage'
              ? BLOCK_BIT_SOFT_BLK
              : BLOCK_BIT_PARTIAL_BLK
        rasterizePolygonIntoBits(blk.points, bit, blocked, rw, rh, dieX0, dieY0, pixW, pixH)
      }
    } else {
      for (const reg of scene.regions) {
        if ((reg.kind !== 'blockage' && reg.kind !== 'soft_blockage') || reg.points.length < 3) continue
        const bit = reg.kind === 'blockage' ? BLOCK_BIT_HARD_BLK : BLOCK_BIT_SOFT_BLK
        rasterizePolygonIntoBits(reg.points, bit, blocked, rw, rh, dieX0, dieY0, pixW, pixH)
      }
    }

    lastGeomMaskCache = {
      scene,
      rw,
      rh,
      dieX0,
      dieY0,
      dieW,
      dieH,
      effectiveMacros: params.effectiveMacros,
      effectiveBlockages: params.effectiveBlockages,
      inDie,
      blocked,
    }
  }

  // 3. Total std-cell coverage per pixel
  const totalStdCov = new Float32Array(totalPx)
  const missingCoverageNodeIds: number[] = []

  if (cellPackStore) {
    let anyCov = false
    for (const nid of cellPackStore.coverageMetaByNode.keys()) {
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) {
        missingCoverageNodeIds.push(nid)
        continue
      }
      anyCov = true
      for (let py = 0; py < cov.bh; py++) {
        const gy = cov.by + py
        if (gy < 0 || gy >= rh) continue
        const srcRow = py * cov.bw
        const dstRow = gy * rw
        for (let px = 0; px < cov.bw; px++) {
          const gx = cov.bx + px
          if (gx < 0 || gx >= rw) continue
          const v = cov.data[srcRow + px]
          if (v > 0) totalStdCov[dstRow + gx] += v / 255
        }
      }
    }
    if (anyCov) {
      for (let i = 0; i < totalPx; i++) {
        if (totalStdCov[i] > 1.0) totalStdCov[i] = 1.0
      }
    } else if (missingCoverageNodeIds.length === 0) {
      source = 'density_grid'
    }
  }

  if (source === 'density_grid') {
    const g = scene.density_grid_size
    if (g > 0 && scene.density_grid.length === g * g) {
      const sdw = Math.max(1e-6, sdx1 - sdx0)
      const sdh = Math.max(1e-6, sdy1 - sdy0)
      for (let py = 0; py < rh; py++) {
        const wy = dieY0 + (py + 0.5) * pixH
        const gy = Math.max(0, Math.min(g - 1, Math.floor(((wy - sdy0) / sdh) * g)))
        const row = py * rw
        for (let px = 0; px < rw; px++) {
          const wx = dieX0 + (px + 0.5) * pixW
          const gx = Math.max(0, Math.min(g - 1, Math.floor(((wx - sdx0) / sdw) * g)))
          const v = Number(scene.density_grid[gy * g + gx]) || 0
          totalStdCov[row + px] = Math.max(0, Math.min(1, v / 100))
        }
      }
    }
  }

  // 3b. Optional pixel-aligned Combi/FF/Latch/Clock coverage channels (`kind_raster`)
  let kindCov: StdUtilRasterContext['kindCov'] = null
  if (
    cellPackStore?.isKindRasterReady
    && cellPackStore.index.kind_raster
    && cellPackStore.index.kind_raster.raster[0] === rw
    && cellPackStore.index.kind_raster.raster[1] === rh
  ) {
    const kComb = new Float32Array(totalPx)
    const kFf = new Float32Array(totalPx)
    const kLat = new Float32Array(totalPx)
    const kClk = new Float32Array(totalPx)
    let anyKind = false
    const splatKind = (ch: 'comb' | 'ff' | 'lat' | 'clk', dst: Float32Array) => {
      const blk = cellPackStore.getKindRasterChannel(ch)
      if (!blk) return
      for (let py = 0; py < blk.bh; py++) {
        const gy = blk.by + py
        if (gy < 0 || gy >= rh) continue
        const sRow = py * blk.bw
        const dRow = gy * rw
        for (let px = 0; px < blk.bw; px++) {
          const gx = blk.bx + px
          if (gx < 0 || gx >= rw) continue
          const v = blk.data[sRow + px]
          if (v > 0) {
            anyKind = true
            dst[dRow + gx] += v / 255
          }
        }
      }
    }
    splatKind('comb', kComb)
    splatKind('ff', kFf)
    splatKind('lat', kLat)
    splatKind('clk', kClk)
    if (anyKind) {
      for (let i = 0; i < totalPx; i++) {
        const sumK = kComb[i] + kFf[i] + kLat[i] + kClk[i]
        if (sumK > 1.0) {
          const s = 1.0 / sumK
          kComb[i] *= s
          kFf[i] *= s
          kLat[i] *= s
          kClk[i] *= s
        }
      }
      kindCov = { comb: kComb, ff: kFf, lat: kLat, clk: kClk }
    }
  }

  // 4. Precompute 2D Summed-Area Tables (Integral Images) for O(1) real-time Rect resize/drag queries
  const buildSat = params.includeSat !== false
  const satW = buildSat ? rw + 1 : 0
  const satLen = buildSat ? satW * (rh + 1) : 0
  const satInDie = new Uint32Array(satLen)
  const satPlaceable = new Uint32Array(satLen)
  const satMacro = new Uint32Array(satLen)
  const satHalo = new Uint32Array(satLen)
  const satHardBlk = new Uint32Array(satLen)
  const satSoftBlk = new Uint32Array(satLen)
  const satStdCov = new Float64Array(satLen)
  const satKindComb = buildSat && kindCov ? new Float64Array(satLen) : undefined
  const satKindFf = buildSat && kindCov ? new Float64Array(satLen) : undefined
  const satKindLat = buildSat && kindCov ? new Float64Array(satLen) : undefined
  const satKindClk = buildSat && kindCov ? new Float64Array(satLen) : undefined

  if (buildSat) {
    for (let py = 0; py < rh; py++) {
      let rInDie = 0
      let rPlc = 0
      let rMac = 0
      let rHal = 0
      let rHbk = 0
      let rSbk = 0
      let rStd = 0
      let rKComb = 0
      let rKFf = 0
      let rKLat = 0
      let rKClk = 0
      const srcRow = py * rw
      const prevRow = py * satW
      const curRow = (py + 1) * satW
      for (let px = 0; px < rw; px++) {
        const gi = srcRow + px
        if (inDie[gi] !== 0) {
          rInDie += 1
          rStd += totalStdCov[gi]
          if (kindCov) {
            rKComb += kindCov.comb[gi]
            rKFf += kindCov.ff[gi]
            rKLat += kindCov.lat[gi]
            rKClk += kindCov.clk[gi]
          }
          const blk = blocked[gi]
          if (blk & BLOCK_BIT_MACRO) {
            rMac += 1
          } else if (blk & BLOCK_BIT_HALO) {
            rHal += 1
          } else if (blk & BLOCK_BIT_HARD_BLK) {
            rHbk += 1
          } else {
            rPlc += 1
            if (blk & BLOCK_BIT_SOFT_BLK) rSbk += 1
          }
        }
        const pIdx = prevRow + px + 1
        const cIdx = curRow + px + 1
        satInDie[cIdx] = satInDie[pIdx] + rInDie
        satPlaceable[cIdx] = satPlaceable[pIdx] + rPlc
        satMacro[cIdx] = satMacro[pIdx] + rMac
        satHalo[cIdx] = satHalo[pIdx] + rHal
        satHardBlk[cIdx] = satHardBlk[pIdx] + rHbk
        satSoftBlk[cIdx] = satSoftBlk[pIdx] + rSbk
        satStdCov[cIdx] = satStdCov[pIdx] + rStd
        if (satKindComb && satKindFf && satKindLat && satKindClk) {
          satKindComb[cIdx] = satKindComb[pIdx] + rKComb
          satKindFf[cIdx] = satKindFf[pIdx] + rKFf
          satKindLat[cIdx] = satKindLat[pIdx] + rKLat
          satKindClk[cIdx] = satKindClk[pIdx] + rKClk
        }
      }
    }
  }

  return {
    source,
    rw,
    rh,
    dieX0,
    dieY0,
    dieW,
    dieH,
    pixW,
    pixH,
    pixUm,
    pixArea,
    inDie,
    blocked,
    totalStdCov,
    kindCov,
    missingCoverageNodeIds,
    satW,
    satInDie,
    satPlaceable,
    satMacro,
    satHalo,
    satHardBlk,
    satSoftBlk,
    satStdCov,
    satKindComb,
    satKindFf,
    satKindLat,
    satKindClk,
  }
}

function buildKindBreakdown(
  combAreaUm2: number,
  ffAreaUm2: number,
  latAreaUm2: number,
  clkAreaUm2: number,
  placeableAreaUm2: number,
  source: 'kind_raster' | 'tree_nodes',
): StdUtilKindBreakdown | null {
  const sumA = combAreaUm2 + ffAreaUm2 + latAreaUm2 + clkAreaUm2
  if (sumA <= 1e-6) return null
  const toUtil = (a: number) => (placeableAreaUm2 > 1e-4 ? Math.min(100, (a / placeableAreaUm2) * 100) : null)
  return {
    combUtilPct: toUtil(combAreaUm2),
    ffUtilPct: toUtil(ffAreaUm2),
    latUtilPct: toUtil(latAreaUm2),
    clkUtilPct: toUtil(clkAreaUm2),
    combAreaUm2,
    ffAreaUm2,
    latAreaUm2,
    clkAreaUm2,
    ffAreaSharePct: Math.min(100, (ffAreaUm2 / sumA) * 100),
    source,
  }
}

/**
 * Compute STD Utilization inside one or more Rect/Polygon shapes (e.g. ROI probe or User Bound).
 */
export function computeRegionStdUtilization(
  ctx: StdUtilRasterContext,
  polygons: readonly [number, number][][],
  opts?: {
    cellPackStore?: CellPackStore | null
    topN?: number
    computePeak?: boolean
  },
): RegionStdUtilResult {
  const validPolys = polygons.filter(p => p.length >= 3)
  if (!validPolys.length) {
    return {
      source: ctx.source,
      bbox: [0, 0, 0, 0],
      grossAreaUm2: 0,
      inDieAreaUm2: 0,
      placeableAreaUm2: 0,
      blockedAreaUm2: 0,
      macroAreaUm2: 0,
      haloAreaUm2: 0,
      hardBlockageAreaUm2: 0,
      softBlockageAreaUm2: 0,
      stdCellAreaUm2: 0,
      effectiveUtilPct: null,
      grossUtilPct: null,
      peakLocalUtilPct: null,
      topInstances: [],
      loading: ctx.missingCoverageNodeIds.length > 0,
    }
  }

  let bx0 = Infinity
  let by0 = Infinity
  let bx1 = -Infinity
  let by1 = -Infinity
  let geomArea = 0
  for (const poly of validPolys) {
    geomArea += polygonArea(poly)
    const [x0, y0, x1, y1] = pointsBbox(poly)
    if (x0 < bx0) bx0 = x0
    if (y0 < by0) by0 = y0
    if (x1 > bx1) bx1 = x1
    if (y1 > by1) by1 = y1
  }

  const invPixW = 1 / ctx.pixW
  const invPixH = 1 / ctx.pixH

  // O(1) Integral Image fast path for single axis-aligned Rect when peak & topN are not needed
  // (used during 60fps interactive rect draw / resize / move and Bound live updates)
  const singleRect = validPolys.length === 1 ? isAxisAlignedRect(validPolys[0]) : null
  if (singleRect && ctx.satInDie.length > 0 && opts?.computePeak === false && (opts?.topN ?? 5) === 0) {
    const [rx0, ry0, rx1, ry1] = singleRect
    let rpx0 = Math.max(0, Math.ceil((rx0 - ctx.dieX0) * invPixW - 0.5))
    let rpx1 = Math.min(ctx.rw - 1, Math.floor((rx1 - ctx.dieX0) * invPixW - 0.5))
    let rpy0 = Math.max(0, Math.ceil((ry0 - ctx.dieY0) * invPixH - 0.5))
    let rpy1 = Math.min(ctx.rh - 1, Math.floor((ry1 - ctx.dieY0) * invPixH - 0.5))
    let markedCount = rpx1 >= rpx0 && rpy1 >= rpy0 ? (rpx1 - rpx0 + 1) * (rpy1 - rpy0 + 1) : 0
    if (markedCount === 0 && geomArea > 0) {
      const cpx = Math.max(0, Math.min(ctx.rw - 1, Math.floor(((rx0 + rx1) * 0.5 - ctx.dieX0) * invPixW)))
      const cpy = Math.max(0, Math.min(ctx.rh - 1, Math.floor(((ry0 + ry1) * 0.5 - ctx.dieY0) * invPixH)))
      rpx0 = cpx
      rpx1 = cpx
      rpy0 = cpy
      rpy1 = cpy
      markedCount = 1
    }
    const satRect = (arr: Uint32Array | Float64Array) => {
      if (markedCount === 0) return 0
      const s0 = rpy0 * ctx.satW
      const s1 = (rpy1 + 1) * ctx.satW
      return arr[s1 + rpx1 + 1] - arr[s0 + rpx1 + 1] - arr[s1 + rpx0] + arr[s0 + rpx0]
    }
    const inDiePx = satRect(ctx.satInDie)
    const placeablePx = satRect(ctx.satPlaceable)
    const macroPx = satRect(ctx.satMacro)
    const haloPx = satRect(ctx.satHalo)
    const hardBlkPx = satRect(ctx.satHardBlk)
    const softBlkPx = satRect(ctx.satSoftBlk)
    const stdCovSum = satRect(ctx.satStdCov)

    const pixelScale = markedCount < 4 && markedCount > 0 ? geomArea / (markedCount * ctx.pixArea) : 1
    const effPixArea = ctx.pixArea * pixelScale
    const inDieAreaUm2 = inDiePx * effPixArea
    const placeableAreaUm2 = placeablePx * effPixArea
    const macroAreaUm2 = macroPx * effPixArea
    const haloAreaUm2 = haloPx * effPixArea
    const hardBlockageAreaUm2 = hardBlkPx * effPixArea
    const softBlockageAreaUm2 = softBlkPx * effPixArea
    const blockedAreaUm2 = macroAreaUm2 + haloAreaUm2 + hardBlockageAreaUm2
    const stdCellAreaUm2 = stdCovSum * effPixArea
    const kindBreakdown =
      ctx.satKindComb && ctx.satKindFf && ctx.satKindLat && ctx.satKindClk
        ? buildKindBreakdown(
            satRect(ctx.satKindComb) * effPixArea,
            satRect(ctx.satKindFf) * effPixArea,
            satRect(ctx.satKindLat) * effPixArea,
            satRect(ctx.satKindClk) * effPixArea,
            placeableAreaUm2,
            'kind_raster',
          )
        : null
    return {
      source: ctx.source,
      bbox: [bx0, by0, bx1, by1],
      grossAreaUm2: geomArea,
      inDieAreaUm2,
      placeableAreaUm2,
      blockedAreaUm2,
      macroAreaUm2,
      haloAreaUm2,
      hardBlockageAreaUm2,
      softBlockageAreaUm2,
      stdCellAreaUm2,
      effectiveUtilPct: placeableAreaUm2 > 1e-4 ? Math.min(100, (stdCellAreaUm2 / placeableAreaUm2) * 100) : null,
      grossUtilPct: inDieAreaUm2 > 1e-4 ? Math.min(100, (stdCellAreaUm2 / inDieAreaUm2) * 100) : null,
      peakLocalUtilPct: null,
      topInstances: [],
      kindBreakdown,
      loading: ctx.missingCoverageNodeIds.length > 0,
    }
  }

  const px0 = Math.max(0, Math.floor((bx0 - ctx.dieX0) * invPixW))
  const px1 = Math.min(ctx.rw - 1, Math.ceil((bx1 - ctx.dieX0) * invPixW))
  const py0 = Math.max(0, Math.floor((by0 - ctx.dieY0) * invPixH))
  const py1 = Math.min(ctx.rh - 1, Math.ceil((by1 - ctx.dieY0) * invPixH))

  if (px1 < px0 || py1 < py0) {
    return {
      source: ctx.source,
      bbox: [bx0, by0, bx1, by1],
      grossAreaUm2: geomArea,
      inDieAreaUm2: 0,
      placeableAreaUm2: 0,
      blockedAreaUm2: 0,
      macroAreaUm2: 0,
      haloAreaUm2: 0,
      hardBlockageAreaUm2: 0,
      softBlockageAreaUm2: 0,
      stdCellAreaUm2: 0,
      effectiveUtilPct: null,
      grossUtilPct: null,
      peakLocalUtilPct: null,
      topInstances: [],
      loading: ctx.missingCoverageNodeIds.length > 0,
    }
  }

  const subW = px1 - px0 + 1
  const subH = py1 - py0 + 1
  const mask = new Uint8Array(subW * subH)
  let markedCount = 0
  for (const poly of validPolys) {
    markedCount += rasterizePolygonIntoBits(
      poly,
      1,
      mask,
      ctx.rw,
      ctx.rh,
      ctx.dieX0,
      ctx.dieY0,
      ctx.pixW,
      ctx.pixH,
      px0,
      py0,
      subW,
      subH,
    )
  }

  // Fallback for ultra-tiny regions smaller than 1 raster pixel: sample the centroid pixel
  if (markedCount === 0 && geomArea > 0) {
    const cx = (bx0 + bx1) * 0.5
    const cy = (by0 + by1) * 0.5
    const cpx = Math.max(px0, Math.min(px1, Math.floor((cx - ctx.dieX0) * invPixW)))
    const cpy = Math.max(py0, Math.min(py1, Math.floor((cy - ctx.dieY0) * invPixH)))
    mask[(cpy - py0) * subW + (cpx - px0)] = 1
    markedCount = 1
  }

  let inDiePx = 0
  let placeablePx = 0
  let macroPx = 0
  let haloPx = 0
  let hardBlkPx = 0
  let softBlkPx = 0
  let stdCovSum = 0
  let kCombSum = 0
  let kFfSum = 0
  let kLatSum = 0
  let kClkSum = 0
  const kc = ctx.kindCov

  for (let ly = 0; ly < subH; ly++) {
    const gy = py0 + ly
    const mRow = ly * subW
    const gRow = gy * ctx.rw + px0
    for (let lx = 0; lx < subW; lx++) {
      if (mask[mRow + lx] === 0) continue
      const gi = gRow + lx
      if (ctx.inDie[gi] === 0) continue
      inDiePx++
      stdCovSum += ctx.totalStdCov[gi]
      if (kc) {
        kCombSum += kc.comb[gi]
        kFfSum += kc.ff[gi]
        kLatSum += kc.lat[gi]
        kClkSum += kc.clk[gi]
      }
      const blk = ctx.blocked[gi]
      if (blk & BLOCK_BIT_MACRO) {
        macroPx++
      } else if (blk & BLOCK_BIT_HALO) {
        haloPx++
      } else if (blk & BLOCK_BIT_HARD_BLK) {
        hardBlkPx++
      } else {
        placeablePx++
        if (blk & BLOCK_BIT_SOFT_BLK) softBlkPx++
      }
    }
  }

  // When region is tiny (< 4 pixels), scale pixel area proportionally to exact geometric area
  const pixelScale = markedCount < 4 && markedCount > 0 ? geomArea / (markedCount * ctx.pixArea) : 1
  const effPixArea = ctx.pixArea * pixelScale

  const inDieAreaUm2 = inDiePx * effPixArea
  const placeableAreaUm2 = placeablePx * effPixArea
  const macroAreaUm2 = macroPx * effPixArea
  const haloAreaUm2 = haloPx * effPixArea
  const hardBlockageAreaUm2 = hardBlkPx * effPixArea
  const softBlockageAreaUm2 = softBlkPx * effPixArea
  const blockedAreaUm2 = macroAreaUm2 + haloAreaUm2 + hardBlockageAreaUm2
  const stdCellAreaUm2 = stdCovSum * effPixArea

  const effectiveUtilPct =
    placeableAreaUm2 > 1e-4 ? Math.min(100, (stdCellAreaUm2 / placeableAreaUm2) * 100) : null
  const grossUtilPct =
    inDieAreaUm2 > 1e-4 ? Math.min(100, (stdCellAreaUm2 / inDieAreaUm2) * 100) : null

  // Optional local peak utilization (~20 µm window within placeable pixels)
  let peakLocalUtilPct: number | null = null
  if (opts?.computePeak !== false && placeablePx >= 4) {
    const winPx = Math.max(3, Math.min(Math.round(20 / ctx.pixUm), Math.max(3, Math.min(subW, subH))))
    const half = Math.floor(winPx / 2)
    const satW = subW + 1
    const satStd = new Float64Array(satW * (subH + 1))
    const satPlc = new Int32Array(satW * (subH + 1))
    for (let ly = 0; ly < subH; ly++) {
      let rowStd = 0
      let rowPlc = 0
      const mRow = ly * subW
      const gRow = (py0 + ly) * ctx.rw + px0
      const curRow = (ly + 1) * satW
      const prevRow = ly * satW
      for (let lx = 0; lx < subW; lx++) {
        if (mask[mRow + lx] !== 0) {
          const gi = gRow + lx
          if (ctx.inDie[gi] !== 0 && (ctx.blocked[gi] & PLACEABLE_EXCLUSION_MASK) === 0) {
            rowStd += ctx.totalStdCov[gi]
            rowPlc += 1
          }
        }
        satStd[curRow + lx + 1] = satStd[prevRow + lx + 1] + rowStd
        satPlc[curRow + lx + 1] = satPlc[prevRow + lx + 1] + rowPlc
      }
    }
    const minWindowPlc = Math.max(2, Math.floor(winPx * winPx * 0.25))
    let peak = 0
    for (let ly = 0; ly < subH; ly++) {
      const mRow = ly * subW
      const gRow = (py0 + ly) * ctx.rw + px0
      const y0 = Math.max(0, ly - half)
      const y1 = Math.min(subH - 1, ly + half)
      const s0 = y0 * satW
      const s1 = (y1 + 1) * satW
      for (let lx = 0; lx < subW; lx++) {
        if (mask[mRow + lx] === 0) continue
        const gi = gRow + lx
        if (ctx.inDie[gi] === 0 || (ctx.blocked[gi] & PLACEABLE_EXCLUSION_MASK) !== 0) continue
        const x0 = Math.max(0, lx - half)
        const x1 = Math.min(subW - 1, lx + half)
        const plc = satPlc[s1 + x1 + 1] - satPlc[s0 + x1 + 1] - satPlc[s1 + x0] + satPlc[s0 + x0]
        if (plc < minWindowPlc) continue
        const sSum = satStd[s1 + x1 + 1] - satStd[s0 + x1 + 1] - satStd[s1 + x0] + satStd[s0 + x0]
        const u = Math.min(1, sSum / plc)
        if (u > peak) peak = u
      }
    }
    if (peak > 0 || effectiveUtilPct !== null) {
      peakLocalUtilPct = Math.round(peak * 1000) / 10
    }
  }

  // Top-N contributing hierarchy instances inside this region
  const topInstances: RegionTopInstanceEntry[] = []
  const topN = opts?.topN ?? 5
  const store = opts?.cellPackStore
  if (store && topN > 0 && stdCellAreaUm2 > 1e-4) {
    // Choose top-level roots; if there is a single wrapper root (e.g. top), descend one level for clarity
    const roots =
      store.treeRoots.length === 1 && store.treeRoots[0].children.length > 0
        ? store.treeRoots[0].children
        : store.treeRoots
    const candidates: { path: string; name: string; areaUm2: number }[] = []
    for (const root of roots) {
      let sumCov = 0
      for (const nid of root.descendantIds) {
        const cov = store.getCoverage(nid)
        if (!cov) continue
        const ox0 = Math.max(px0, cov.bx)
        const ox1 = Math.min(px1, cov.bx + cov.bw - 1)
        const oy0 = Math.max(py0, cov.by)
        const oy1 = Math.min(py1, cov.by + cov.bh - 1)
        if (ox1 < ox0 || oy1 < oy0) continue
        for (let gy = oy0; gy <= oy1; gy++) {
          const mRow = (gy - py0) * subW - px0
          const cRow = (gy - cov.by) * cov.bw - cov.bx
          const gRow = gy * ctx.rw
          for (let gx = ox0; gx <= ox1; gx++) {
            if (mask[mRow + gx] === 0 || ctx.inDie[gRow + gx] === 0) continue
            const v = cov.data[cRow + gx]
            if (v > 0) sumCov += v / 255
          }
        }
      }
      if (sumCov > 0) {
        candidates.push({
          path: root.node.path,
          name: root.node.name,
          areaUm2: sumCov * effPixArea,
        })
      }
    }
    candidates.sort((a, b) => b.areaUm2 - a.areaUm2)
    // Scale slightly if sum of raw node coverages slightly exceeds clamped totalStdCov
    const rawSum = candidates.reduce((acc, c) => acc + c.areaUm2, 0)
    const norm = rawSum > stdCellAreaUm2 && rawSum > 0 ? stdCellAreaUm2 / rawSum : 1
    for (const c of candidates.slice(0, topN)) {
      const area = c.areaUm2 * norm
      topInstances.push({
        path: c.path,
        name: c.name,
        areaUm2: area,
        utilPct: placeableAreaUm2 > 1e-4 ? Math.min(100, (area / placeableAreaUm2) * 100) : 0,
        sharePct: stdCellAreaUm2 > 1e-4 ? Math.min(100, (area / stdCellAreaUm2) * 100) : 0,
      })
    }
  }

  const kindBreakdown = kc
    ? buildKindBreakdown(
        kCombSum * effPixArea,
        kFfSum * effPixArea,
        kLatSum * effPixArea,
        kClkSum * effPixArea,
        placeableAreaUm2,
        'kind_raster',
      )
    : null

  return {
    source: ctx.source,
    bbox: [bx0, by0, bx1, by1],
    grossAreaUm2: geomArea,
    inDieAreaUm2,
    placeableAreaUm2,
    blockedAreaUm2,
    macroAreaUm2,
    haloAreaUm2,
    hardBlockageAreaUm2,
    softBlockageAreaUm2,
    stdCellAreaUm2,
    effectiveUtilPct,
    grossUtilPct,
    peakLocalUtilPct,
    topInstances,
    kindBreakdown,
    loading: ctx.missingCoverageNodeIds.length > 0,
  }
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Morphological Closing & Pixel Contour Tracing (for Instance Territory)
 * ───────────────────────────────────────────────────────────────────────────── */

/** O(W·H) separable box dilation with radius `r` on binary mask `src`. */
function dilateBox(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return new Uint8Array(src)
  const tmp = new Uint8Array(w * h)
  const out = new Uint8Array(w * h)
  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w
    let count = 0
    const initEnd = Math.min(w - 1, r)
    for (let x = 0; x <= initEnd; x++) count += src[row + x]
    for (let x = 0; x < w; x++) {
      if (count > 0) tmp[row + x] = 1
      const rem = x - r
      if (rem >= 0) count -= src[row + rem]
      const add = x + r + 1
      if (add < w) count += src[row + add]
    }
  }
  // Vertical pass
  for (let x = 0; x < w; x++) {
    let count = 0
    const initEnd = Math.min(h - 1, r)
    for (let y = 0; y <= initEnd; y++) count += tmp[y * w + x]
    for (let y = 0; y < h; y++) {
      if (count > 0) out[y * w + x] = 1
      const rem = y - r
      if (rem >= 0) count -= tmp[rem * w + x]
      const add = y + r + 1
      if (add < h) count += tmp[add * w + x]
    }
  }
  return out
}

/** O(W·H) separable box erosion with radius `r` on binary mask `src` (outside treated as 0). */
function erodeBox(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return new Uint8Array(src)
  const tmp = new Uint8Array(w * h)
  const out = new Uint8Array(w * h)
  const full = 2 * r + 1
  // Horizontal pass: requires full window of 1s
  for (let y = 0; y < h; y++) {
    const row = y * w
    let zeros = 0
    for (let dx = -r; dx <= r; dx++) {
      if (dx < 0 || dx >= w || src[row + dx] === 0) zeros++
    }
    for (let x = 0; x < w; x++) {
      if (zeros === 0) tmp[row + x] = 1
      const rem = x - r
      if (rem < 0 || rem >= w || src[row + rem] === 0) zeros--
      const add = x + r + 1
      if (add < 0 || add >= w || src[row + add] === 0) zeros++
    }
  }
  // Vertical pass
  for (let x = 0; x < w; x++) {
    let zeros = 0
    for (let dy = -r; dy <= r; dy++) {
      if (dy < 0 || dy >= h || tmp[dy * w + x] === 0) zeros++
    }
    for (let y = 0; y < h; y++) {
      if (zeros === 0 && full > 0) out[y * w + x] = 1
      const rem = y - r
      if (rem < 0 || rem >= h || tmp[rem * w + x] === 0) zeros--
      const add = y + r + 1
      if (add < 0 || add >= h || tmp[add * w + x] === 0) zeros++
    }
  }
  return out
}

/**
 * Trace exact pixel-boundary closed polygons for a single cluster label in `labels[ly * w + lx] === targetLabel`.
 * Merges collinear consecutive segments to keep SVG paths clean and compact.
 */
function traceClusterBoundaryPolygons(
  labels: Int32Array,
  targetLabel: number,
  w: number,
  h: number,
  xOff: number,
  yOff: number,
  dieX0: number,
  dieY0: number,
  pixW: number,
  pixH: number,
  minLx: number,
  maxLx: number,
  minLy: number,
  maxLy: number,
): [number, number][][] {
  const stride = w + 1
  const keyOf = (vx: number, vy: number) => vy * stride + vx
  // Map startVertexKey -> outgoing [endVx, endVy, dir] (dir: 0=R, 1=U, 2=L, 3=D)
  const outEdges = new Map<number, [number, number, number][]>()
  const addEdge = (x0: number, y0: number, x1: number, y1: number, dir: number) => {
    const k = keyOf(x0, y0)
    const list = outEdges.get(k)
    if (list) list.push([x1, y1, dir])
    else outEdges.set(k, [[x1, y1, dir]])
  }

  for (let ly = minLy; ly <= maxLy; ly++) {
    const row = ly * w
    for (let lx = minLx; lx <= maxLx; lx++) {
      if (labels[row + lx] !== targetLabel) continue
      // Bottom neighbor (ly - 1)
      if (ly === 0 || labels[(ly - 1) * w + lx] !== targetLabel) {
        addEdge(lx, ly, lx + 1, ly, 0) // right
      }
      // Right neighbor (lx + 1)
      if (lx + 1 >= w || labels[row + lx + 1] !== targetLabel) {
        addEdge(lx + 1, ly, lx + 1, ly + 1, 1) // up
      }
      // Top neighbor (ly + 1)
      if (ly + 1 >= h || labels[(ly + 1) * w + lx] !== targetLabel) {
        addEdge(lx + 1, ly + 1, lx, ly + 1, 2) // left
      }
      // Left neighbor (lx - 1)
      if (lx === 0 || labels[row + lx - 1] !== targetLabel) {
        addEdge(lx, ly + 1, lx, ly, 3) // down
      }
    }
  }

  const loops: [number, number][][] = []
  while (outEdges.size > 0) {
    const firstEntry = outEdges.entries().next().value as [number, [number, number, number][]] | undefined
    if (!firstEntry) break
    const [startKey, startList] = firstEntry
    const startVx = startKey % stride
    const startVy = Math.floor(startKey / stride)
    const first = startList.pop()!
    if (startList.length === 0) outEdges.delete(startKey)

    const rawPts: [number, number][] = [[startVx, startVy]]
    let curVx = first[0]
    let curVy = first[1]
    let curDir = first[2]
    let guard = 0
    const maxSteps = (maxLx - minLx + 2) * (maxLy - minLy + 2) * 4 + 16

    while ((curVx !== startVx || curVy !== startVy) && guard++ < maxSteps) {
      rawPts.push([curVx, curVy])
      const k = keyOf(curVx, curVy)
      const list = outEdges.get(k)
      if (!list || list.length === 0) break
      let pickIdx = 0
      if (list.length > 1) {
        // Turn right first (`(curDir + 3) % 4`) to keep outer & hole boundaries cleanly separated
        const preferOrder = [(curDir + 3) & 3, curDir, (curDir + 1) & 3, (curDir + 2) & 3]
        let bestRank = 99
        for (let i = 0; i < list.length; i++) {
          const rank = preferOrder.indexOf(list[i][2])
          if (rank >= 0 && rank < bestRank) {
            bestRank = rank
            pickIdx = i
          }
        }
      }
      const next = list.splice(pickIdx, 1)[0]
      if (list.length === 0) outEdges.delete(k)
      curVx = next[0]
      curVy = next[1]
      curDir = next[2]
    }

    // Simplify collinear vertices and convert grid corners to world µm
    if (rawPts.length >= 4) {
      const simplified: [number, number][] = []
      const n = rawPts.length
      for (let i = 0; i < n; i++) {
        const prev = rawPts[(i - 1 + n) % n]
        const cur = rawPts[i]
        const next = rawPts[(i + 1) % n]
        const dx1 = cur[0] - prev[0]
        const dy1 = cur[1] - prev[1]
        const dx2 = next[0] - cur[0]
        const dy2 = next[1] - cur[1]
        if (dx1 * dy2 === dy1 * dx2) continue
        simplified.push([
          Number((dieX0 + (xOff + cur[0]) * pixW).toFixed(2)),
          Number((dieY0 + (yOff + cur[1]) * pixH).toFixed(2)),
        ])
      }
      if (simplified.length >= 3) {
        loops.push(simplified)
      }
    }
  }

  // Largest loop first (outer boundary), followed by any holes
  loops.sort((a, b) => polygonArea(b) - polygonArea(a))
  return loops
}

export function findCellTreeNode(store: CellPackStore, path: string): CellTreeNode | null {
  const exact = store.treeByPath.get(path)
  if (exact) return exact
  const q = path.trim().toLowerCase()
  if (!q) return null
  for (const [p, node] of store.treeByPath) {
    if (p.toLowerCase() === q) return node
  }
  for (const [p, node] of store.treeByPath) {
    if (node.node.name.toLowerCase() === q || p.toLowerCase().endsWith(`/${q}`)) return node
  }
  return null
}

/**
 * Compute STD Utilization across a specific Instance (Hierarchy)'s placed territory,
 * separating stray Outliers from valid Multi-Clusters and breaking down Total vs Self STD utilization.
 */
export function computeInstanceStdUtilization(params: {
  ctx: StdUtilRasterContext
  scene: FloorplanScene
  path: string
  cellPackStore?: CellPackStore | null
  options?: Partial<InstanceUtilOptions>
}): InstanceStdUtilResult | null {
  const { ctx, scene, path, cellPackStore } = params
  const options: InstanceUtilOptions = {
    ...DEFAULT_INSTANCE_UTIL_OPTIONS,
    ...params.options,
    mergeRadiusUm: Math.max(2, Math.min(60, Number(params.options?.mergeRadiusUm ?? DEFAULT_INSTANCE_UTIL_OPTIONS.mergeRadiusUm))),
    outlierMaxSharePct: Math.max(0, Math.min(25, Number(params.options?.outlierMaxSharePct ?? DEFAULT_INSTANCE_UTIL_OPTIONS.outlierMaxSharePct))),
    outlierMaxCells: Math.max(0, Math.min(5000, Math.round(Number(params.options?.outlierMaxCells ?? DEFAULT_INSTANCE_UTIL_OPTIONS.outlierMaxCells)))),
  }

  let source: 'cell_pack' | 'module_regions' = 'cell_pack'
  let resolvedPath = path
  let resolvedName = path.split('/').pop() || path
  let totalInstanceCells = 0
  let totalInstanceAreaUm2 = 0
  const missingCoverageNodeIds: number[] = []

  // Collect bounding box of this instance's pixels in raster coordinates
  let minPx = ctx.rw
  let maxPx = -1
  let minPy = ctx.rh
  let maxPy = -1

  const treeNode = cellPackStore ? findCellTreeNode(cellPackStore, path) : null

  if (cellPackStore && treeNode) {
    resolvedPath = treeNode.node.path
    resolvedName = treeNode.node.name
    totalInstanceCells = treeNode.subtreeCellCount
    totalInstanceAreaUm2 = treeNode.subtreeAreaUm2
    for (const nid of treeNode.descendantIds) {
      const meta = cellPackStore.coverageMetaByNode.get(nid)
      if (!meta) continue
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) {
        missingCoverageNodeIds.push(nid)
        continue
      }
      if (cov.bx < minPx) minPx = cov.bx
      if (cov.bx + cov.bw - 1 > maxPx) maxPx = cov.bx + cov.bw - 1
      if (cov.by < minPy) minPy = cov.by
      if (cov.by + cov.bh - 1 > maxPy) maxPy = cov.by + cov.bh - 1
    }
  } else {
    source = 'module_regions'
    const q = path.trim().toLowerCase()
    const matchedRegions = scene.module_regions.filter(
      mr => mr.hier_path === path || mr.hier_path.toLowerCase() === q || mr.hier_path.toLowerCase().startsWith(`${q}/`),
    )
    if (!matchedRegions.length) return null
    resolvedPath = matchedRegions[0].hier_path
    resolvedName = resolvedPath.split('/').pop() || resolvedPath
    for (const mr of matchedRegions) {
      totalInstanceCells += mr.cell_count
      totalInstanceAreaUm2 += mr.area_um2
    }
    minPx = 0
    maxPx = ctx.rw - 1
    minPy = 0
    maxPy = ctx.rh - 1
  }

  const emptyResult = (): InstanceStdUtilResult => ({
    source,
    path: resolvedPath,
    name: resolvedName,
    options,
    totalInstanceCells,
    totalInstanceAreaUm2,
    clusters: [],
    outliers: [],
    outlierCellCount: 0,
    outlierAreaUm2: 0,
    outlierSharePct: 0,
    summary: {
      includedClusterCount: 0,
      placeableAreaUm2: 0,
      grossAreaUm2: 0,
      totalStdAreaUm2: 0,
      selfStdAreaUm2: 0,
      otherStdAreaUm2: 0,
      effectiveTotalUtilPct: null,
      effectiveSelfUtilPct: null,
      effectiveOtherUtilPct: null,
      grossTotalUtilPct: null,
      selfPurityPct: null,
      bbox: [0, 0, 0, 0],
    },
    missingCoverageNodeIds,
    loading: missingCoverageNodeIds.length > 0 || ctx.missingCoverageNodeIds.length > 0,
  })

  if (maxPx < minPx || maxPy < minPy) {
    return emptyResult()
  }

  const rPx = Math.max(1, Math.min(28, Math.round(options.mergeRadiusUm / ctx.pixUm)))
  const pad = rPx + 1
  const xOff = Math.max(0, minPx - pad)
  const yOff = Math.max(0, minPy - pad)
  const xEnd = Math.min(ctx.rw - 1, maxPx + pad)
  const yEnd = Math.min(ctx.rh - 1, maxPy + pad)
  const subW = xEnd - xOff + 1
  const subH = yEnd - yOff + 1
  const subN = subW * subH

  const selfCov = new Float32Array(subN)
  const selfMask = new Uint8Array(subN)
  let totalSelfCovSum = 0

  if (source === 'cell_pack' && cellPackStore && treeNode) {
    for (const nid of treeNode.descendantIds) {
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) continue
      const ox0 = Math.max(xOff, cov.bx)
      const ox1 = Math.min(xEnd, cov.bx + cov.bw - 1)
      const oy0 = Math.max(yOff, cov.by)
      const oy1 = Math.min(yEnd, cov.by + cov.bh - 1)
      for (let gy = oy0; gy <= oy1; gy++) {
        const dstRow = (gy - yOff) * subW - xOff
        const srcRow = (gy - cov.by) * cov.bw - cov.bx
        for (let gx = ox0; gx <= ox1; gx++) {
          const v = cov.data[srcRow + gx]
          if (v > 0) {
            selfCov[dstRow + gx] += v / 255
          }
        }
      }
    }
    for (let i = 0; i < subN; i++) {
      if (selfCov[i] > 0) {
        // Clamp self coverage to physical pixel max (<= totalStdCov when available)
        const ly = Math.floor(i / subW)
        const lx = i - ly * subW
        const gi = (yOff + ly) * ctx.rw + (xOff + lx)
        const cap = ctx.totalStdCov[gi] > 0 ? Math.min(1.0, ctx.totalStdCov[gi]) : 1.0
        if (selfCov[i] > cap) selfCov[i] = cap
        selfMask[i] = 1
        totalSelfCovSum += selfCov[i]
      }
    }
  } else {
    const q = path.trim().toLowerCase()
    const matchedRegions = scene.module_regions.filter(
      mr => mr.hier_path === path || mr.hier_path.toLowerCase() === q || mr.hier_path.toLowerCase().startsWith(`${q}/`),
    )
    const [sdx0, sdy0, sdx1, sdy1] = scene.die_bbox
    const sdw = Math.max(1e-6, sdx1 - sdx0)
    const sdh = Math.max(1e-6, sdy1 - sdy0)
    for (const mr of matchedRegions) {
      const g = Math.max(1, mr.bins_grid_size || 32)
      const tileArea = (sdw / g) * (sdh / g)
      const weightSum = mr.bin_metric === 'rel_pct' ? Math.max(1, mr.bins.reduce((s, b) => s + b[2], 0)) : 1
      for (const [bx, by, val] of mr.bins) {
        if (val <= 0) continue
        const occ =
          mr.bin_metric === 'occ_permille'
            ? Math.min(1, val / 1000)
            : Math.min(1, ((val / weightSum) * mr.area_um2) / Math.max(1e-6, tileArea))
        if (occ <= 0.002) continue
        const tx0 = sdx0 + (bx / g) * sdw
        const tx1 = sdx0 + ((bx + 1) / g) * sdw
        const ty0 = sdy0 + (by / g) * sdh
        const ty1 = sdy0 + ((by + 1) / g) * sdh
        const p0 = Math.max(xOff, Math.floor((tx0 - ctx.dieX0) / ctx.pixW))
        const p1 = Math.min(xEnd, Math.ceil((tx1 - ctx.dieX0) / ctx.pixW) - 1)
        const q0 = Math.max(yOff, Math.floor((ty0 - ctx.dieY0) / ctx.pixH))
        const q1 = Math.min(yEnd, Math.ceil((ty1 - ctx.dieY0) / ctx.pixH) - 1)
        for (let gy = q0; gy <= q1; gy++) {
          const dstRow = (gy - yOff) * subW - xOff
          for (let gx = p0; gx <= p1; gx++) {
            selfCov[dstRow + gx] = Math.min(1, selfCov[dstRow + gx] + occ)
          }
        }
      }
    }
    for (let i = 0; i < subN; i++) {
      if (selfCov[i] > 0) {
        selfMask[i] = 1
        totalSelfCovSum += selfCov[i]
      }
    }
  }

  if (totalSelfCovSum <= 0) {
    return emptyResult()
  }

  // 1. Morphological Closing (dilate -> erode) to bridge row/interleaving gaps without inflating exterior
  const dilated = dilateBox(selfMask, subW, subH, rPx)
  const closed = erodeBox(dilated, subW, subH, rPx)

  // Combine with original self pixels & clip strictly to placeable die space so macros split separate channels
  const territoryMask = new Uint8Array(subN)
  let placeableSelfCount = 0
  for (let ly = 0; ly < subH; ly++) {
    const row = ly * subW
    const gRow = (yOff + ly) * ctx.rw + xOff
    for (let lx = 0; lx < subW; lx++) {
      const idx = row + lx
      if (closed[idx] === 0 && selfMask[idx] === 0) continue
      const gi = gRow + lx
      if (ctx.inDie[gi] === 0) continue
      if ((ctx.blocked[gi] & PLACEABLE_EXCLUSION_MASK) !== 0) continue
      territoryMask[idx] = 1
      if (selfMask[idx]) placeableSelfCount++
    }
  }

  // Edge fallback: if every self pixel sat on a blocked/boundary pixel, fall back to inDie mask
  if (placeableSelfCount === 0) {
    for (let ly = 0; ly < subH; ly++) {
      const row = ly * subW
      const gRow = (yOff + ly) * ctx.rw + xOff
      for (let lx = 0; lx < subW; lx++) {
        const idx = row + lx
        if ((closed[idx] || selfMask[idx]) && ctx.inDie[gRow + lx]) {
          territoryMask[idx] = 1
        }
      }
    }
  }

  // 2. 8-connected components labeling (BFS)
  const labels = new Int32Array(subN)
  const queue = new Int32Array(subN)
  let nextLabel = 0

  interface RawIsland {
    label: number
    minLx: number
    maxLx: number
    minLy: number
    maxLy: number
    pxCount: number
    selfCovSum: number
    totalStdCovSum: number
    centSumX: number
    centSumY: number
  }
  const islands: RawIsland[] = []

  for (let ly = 0; ly < subH; ly++) {
    const row = ly * subW
    for (let lx = 0; lx < subW; lx++) {
      const start = row + lx
      if (territoryMask[start] === 0 || labels[start] !== 0) continue
      const label = ++nextLabel
      let head = 0
      let tail = 0
      queue[tail++] = start
      labels[start] = label

      let minLx = lx
      let maxLx = lx
      let minLy = ly
      let maxLy = ly
      let pxCount = 0
      let selfSum = 0
      let totalSum = 0
      let centX = 0
      let centY = 0

      while (head < tail) {
        const cur = queue[head++]
        const cy = Math.floor(cur / subW)
        const cx = cur - cy * subW
        if (cx < minLx) minLx = cx
        if (cx > maxLx) maxLx = cx
        if (cy < minLy) minLy = cy
        if (cy > maxLy) maxLy = cy
        pxCount++

        const sc = selfCov[cur]
        const gi = (yOff + cy) * ctx.rw + (xOff + cx)
        const tc = ctx.totalStdCov[gi]
        selfSum += sc
        totalSum += Math.max(sc, tc)
        const wgt = sc > 0 ? sc : 1e-4
        centX += (xOff + cx + 0.5) * wgt
        centY += (yOff + cy + 0.5) * wgt

        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy
          if (ny < 0 || ny >= subH) continue
          const nRow = ny * subW
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue
            const nx = cx + dx
            if (nx < 0 || nx >= subW) continue
            const nIdx = nRow + nx
            if (territoryMask[nIdx] !== 0 && labels[nIdx] === 0) {
              labels[nIdx] = label
              queue[tail++] = nIdx
            }
          }
        }
      }

      if (selfSum > 0) {
        islands.push({
          label,
          minLx,
          maxLx,
          minLy,
          maxLy,
          pxCount,
          selfCovSum: selfSum,
          totalStdCovSum: totalSum,
          centSumX: centX,
          centSumY: centY,
        })
      }
    }
  }

  if (!islands.length) return emptyResult()

  islands.sort((a, b) => b.selfCovSum - a.selfCovSum)
  const islandSelfTotal = islands.reduce((acc, isl) => acc + isl.selfCovSum, 0)
  const refSelfArea = totalInstanceAreaUm2 > 0 ? totalInstanceAreaUm2 : islandSelfTotal * ctx.pixArea

  // 3. Classify Outliers vs Valid Multi-Clusters
  const evaluated: InstanceUtilCluster[] = islands.map((isl, idx) => {
    const shareFrac = islandSelfTotal > 0 ? isl.selfCovSum / islandSelfTotal : 0
    const sharePct = shareFrac * 100
    const estimatedSelfCells =
      totalInstanceCells > 0
        ? Math.max(1, Math.round(totalInstanceCells * shareFrac))
        : Math.max(1, Math.round(isl.selfCovSum))

    const isTinyShareOutlier =
      options.outlierMaxSharePct > 0
      && sharePct < options.outlierMaxSharePct
      && estimatedSelfCells <= options.outlierMaxCells
    const isStrayOneTwoCells =
      options.outlierMaxSharePct > 0
      && totalInstanceCells >= 8
      && estimatedSelfCells <= 2
      && sharePct < 15
    const isOutlier = idx > 0 && (isTinyShareOutlier || isStrayOneTwoCells)

    const bx0 = Number((ctx.dieX0 + (xOff + isl.minLx) * ctx.pixW).toFixed(2))
    const by0 = Number((ctx.dieY0 + (yOff + isl.minLy) * ctx.pixH).toFixed(2))
    const bx1 = Number((ctx.dieX0 + (xOff + isl.maxLx + 1) * ctx.pixW).toFixed(2))
    const by1 = Number((ctx.dieY0 + (yOff + isl.maxLy + 1) * ctx.pixH).toFixed(2))
    const weightDenom = isl.selfCovSum > 0 ? isl.selfCovSum : isl.pxCount * 1e-4
    const cxUm = Number((ctx.dieX0 + (isl.centSumX / weightDenom) * ctx.pixW).toFixed(2))
    const cyUm = Number((ctx.dieY0 + (isl.centSumY / weightDenom) * ctx.pixH).toFixed(2))

    let placeableAreaUm2 = 0
    let grossAreaUm2 = 0
    let totalStdAreaUm2 = 0
    let selfStdAreaUm2 = 0
    let outlinePolygons: [number, number][][] = []

    if (options.territoryMode === 'bbox') {
      // Evaluate entire cluster BBox (excluding Macro/Halo/Hard Blockage from placeable denominator)
      let inDieCount = 0
      let plcCount = 0
      let totCov = 0
      let slfCov = 0
      for (let ly = isl.minLy; ly <= isl.maxLy; ly++) {
        const gRow = (yOff + ly) * ctx.rw + xOff
        const sRow = ly * subW
        for (let lx = isl.minLx; lx <= isl.maxLx; lx++) {
          const gi = gRow + lx
          if (ctx.inDie[gi] === 0) continue
          inDieCount++
          const sc = selfCov[sRow + lx]
          const tc = Math.max(sc, ctx.totalStdCov[gi])
          totCov += tc
          slfCov += sc
          if ((ctx.blocked[gi] & PLACEABLE_EXCLUSION_MASK) === 0) {
            plcCount++
          }
        }
      }
      grossAreaUm2 = inDieCount * ctx.pixArea
      placeableAreaUm2 = plcCount * ctx.pixArea
      totalStdAreaUm2 = totCov * ctx.pixArea
      selfStdAreaUm2 = slfCov * ctx.pixArea
      outlinePolygons = [rectToPolygon(bx0, by0, bx1, by1)]
    } else {
      // Tight contour mode: pixels belonging strictly to this cluster's placeable territory
      placeableAreaUm2 = isl.pxCount * ctx.pixArea
      totalStdAreaUm2 = isl.totalStdCovSum * ctx.pixArea
      selfStdAreaUm2 = isl.selfCovSum * ctx.pixArea
      if (!isOutlier || options.includeOutliers) {
        outlinePolygons = traceClusterBoundaryPolygons(
          labels,
          isl.label,
          subW,
          subH,
          xOff,
          yOff,
          ctx.dieX0,
          ctx.dieY0,
          ctx.pixW,
          ctx.pixH,
          isl.minLx,
          isl.maxLx,
          isl.minLy,
          isl.maxLy,
        )
      }
      grossAreaUm2 = outlinePolygons.length > 0
        ? Math.max(placeableAreaUm2, polygonArea(outlinePolygons[0]))
        : placeableAreaUm2
    }

    const otherStdAreaUm2 = Math.max(0, totalStdAreaUm2 - selfStdAreaUm2)
    const effectiveTotalUtilPct =
      placeableAreaUm2 > 1e-4 ? Math.min(100, (totalStdAreaUm2 / placeableAreaUm2) * 100) : null
    const effectiveSelfUtilPct =
      placeableAreaUm2 > 1e-4 ? Math.min(100, (selfStdAreaUm2 / placeableAreaUm2) * 100) : null
    const effectiveOtherUtilPct =
      effectiveTotalUtilPct !== null && effectiveSelfUtilPct !== null
        ? Math.max(0, effectiveTotalUtilPct - effectiveSelfUtilPct)
        : null
    const grossTotalUtilPct =
      grossAreaUm2 > 1e-4 ? Math.min(100, (totalStdAreaUm2 / grossAreaUm2) * 100) : null
    const selfPurityPct =
      totalStdAreaUm2 > 1e-4 ? Math.min(100, (selfStdAreaUm2 / totalStdAreaUm2) * 100) : null

    return {
      clusterId: isl.label,
      rank: idx + 1,
      bbox: [bx0, by0, bx1, by1],
      centroid: [cxUm, cyUm],
      outlinePolygons,
      sharePct,
      estimatedSelfCells,
      selfAreaUm2: refSelfArea * shareFrac,
      totalStdAreaUm2,
      otherStdAreaUm2,
      placeableAreaUm2,
      grossAreaUm2,
      effectiveTotalUtilPct,
      effectiveSelfUtilPct,
      effectiveOtherUtilPct,
      grossTotalUtilPct,
      selfPurityPct,
      isOutlier,
    }
  })

  const clusters = evaluated.filter(c => !c.isOutlier)
  const outlierClusters = evaluated.filter(c => c.isOutlier)
  const outliers: InstanceUtilOutlier[] = outlierClusters.map((c, idx) => ({
    id: idx + 1,
    centroid: c.centroid,
    bbox: c.bbox,
    sharePct: c.sharePct,
    estimatedSelfCells: c.estimatedSelfCells,
    selfAreaUm2: c.selfAreaUm2,
  }))
  const outlierCellCount = outliers.reduce((s, o) => s + o.estimatedSelfCells, 0)
  const outlierAreaUm2 = outliers.reduce((s, o) => s + o.selfAreaUm2, 0)
  const outlierSharePct = outliers.reduce((s, o) => s + o.sharePct, 0)

  // 4. Deduplicated union summary across included clusters
  const included = options.includeOutliers ? evaluated : clusters
  const includedLabelSet = new Set(included.map(c => c.clusterId))
  let sumPlcPx = 0
  let sumGrossPx = 0
  let sumTotalStdCov = 0
  let sumSelfStdCov = 0
  let sumKComb = 0
  let sumKFf = 0
  let sumKLat = 0
  let sumKClk = 0
  const instKc = ctx.kindCov
  let aggX0 = Infinity
  let aggY0 = Infinity
  let aggX1 = -Infinity
  let aggY1 = -Infinity

  for (const c of included) {
    if (c.bbox[0] < aggX0) aggX0 = c.bbox[0]
    if (c.bbox[1] < aggY0) aggY0 = c.bbox[1]
    if (c.bbox[2] > aggX1) aggX1 = c.bbox[2]
    if (c.bbox[3] > aggY1) aggY1 = c.bbox[3]
  }

  if (options.territoryMode === 'bbox') {
    // Build union mask of included cluster bboxes so overlapping bboxes are never double-counted
    const unionMask = new Uint8Array(subN)
    for (const isl of islands) {
      if (!includedLabelSet.has(isl.label)) continue
      for (let ly = isl.minLy; ly <= isl.maxLy; ly++) {
        const row = ly * subW
        for (let lx = isl.minLx; lx <= isl.maxLx; lx++) {
          unionMask[row + lx] = 1
        }
      }
    }
    for (let ly = 0; ly < subH; ly++) {
      const row = ly * subW
      const gRow = (yOff + ly) * ctx.rw + xOff
      for (let lx = 0; lx < subW; lx++) {
        if (unionMask[row + lx] === 0) continue
        const gi = gRow + lx
        if (ctx.inDie[gi] === 0) continue
        sumGrossPx++
        const sc = selfCov[row + lx]
        sumSelfStdCov += sc
        sumTotalStdCov += Math.max(sc, ctx.totalStdCov[gi])
        if (instKc) {
          sumKComb += instKc.comb[gi]
          sumKFf += instKc.ff[gi]
          sumKLat += instKc.lat[gi]
          sumKClk += instKc.clk[gi]
        }
        if ((ctx.blocked[gi] & PLACEABLE_EXCLUSION_MASK) === 0) sumPlcPx++
      }
    }
  } else {
    for (let i = 0; i < subN; i++) {
      const lbl = labels[i]
      if (lbl === 0 || !includedLabelSet.has(lbl)) continue
      const ly = Math.floor(i / subW)
      const lx = i - ly * subW
      const gi = (yOff + ly) * ctx.rw + (xOff + lx)
      sumPlcPx++
      sumGrossPx++
      const sc = selfCov[i]
      sumSelfStdCov += sc
      sumTotalStdCov += Math.max(sc, ctx.totalStdCov[gi])
      if (instKc) {
        sumKComb += instKc.comb[gi]
        sumKFf += instKc.ff[gi]
        sumKLat += instKc.lat[gi]
        sumKClk += instKc.clk[gi]
      }
    }
  }

  const placeableAreaUm2 = sumPlcPx * ctx.pixArea
  const grossAreaUm2 =
    options.territoryMode === 'tight'
      ? Math.max(placeableAreaUm2, included.reduce((acc, c) => acc + c.grossAreaUm2, 0))
      : sumGrossPx * ctx.pixArea
  const totalStdAreaUm2 = sumTotalStdCov * ctx.pixArea
  const selfStdAreaUm2 = sumSelfStdCov * ctx.pixArea
  const otherStdAreaUm2 = Math.max(0, totalStdAreaUm2 - selfStdAreaUm2)
  const effectiveTotalUtilPct =
    placeableAreaUm2 > 1e-4 ? Math.min(100, (totalStdAreaUm2 / placeableAreaUm2) * 100) : null
  const effectiveSelfUtilPct =
    placeableAreaUm2 > 1e-4 ? Math.min(100, (selfStdAreaUm2 / placeableAreaUm2) * 100) : null
  const effectiveOtherUtilPct =
    effectiveTotalUtilPct !== null && effectiveSelfUtilPct !== null
      ? Math.max(0, effectiveTotalUtilPct - effectiveSelfUtilPct)
      : null
  const grossTotalUtilPct =
    grossAreaUm2 > 1e-4 ? Math.min(100, (totalStdAreaUm2 / grossAreaUm2) * 100) : null
  const selfPurityPct =
    totalStdAreaUm2 > 1e-4 ? Math.min(100, (selfStdAreaUm2 / totalStdAreaUm2) * 100) : null
  const summaryKindBreakdown = instKc
    ? buildKindBreakdown(
        sumKComb * ctx.pixArea,
        sumKFf * ctx.pixArea,
        sumKLat * ctx.pixArea,
        sumKClk * ctx.pixArea,
        placeableAreaUm2,
        'kind_raster',
      )
    : (treeNode?.hasSubtreeKindAreas
        ? buildKindBreakdown(
            treeNode.subtreeCombAreaUm2,
            treeNode.subtreeFfAreaUm2,
            treeNode.subtreeLatAreaUm2,
            treeNode.subtreeClkAreaUm2,
            placeableAreaUm2,
            'tree_nodes',
          )
        : null)

  return {
    source,
    path: resolvedPath,
    name: resolvedName,
    options,
    totalInstanceCells,
    totalInstanceAreaUm2,
    clusters,
    outliers,
    outlierCellCount,
    outlierAreaUm2,
    outlierSharePct,
    summary: {
      includedClusterCount: included.length,
      placeableAreaUm2,
      grossAreaUm2,
      totalStdAreaUm2,
      selfStdAreaUm2,
      otherStdAreaUm2,
      effectiveTotalUtilPct,
      effectiveSelfUtilPct,
      effectiveOtherUtilPct,
      grossTotalUtilPct,
      selfPurityPct,
      kindBreakdown: summaryKindBreakdown,
      bbox: Number.isFinite(aggX0) ? [aggX0, aggY0, aggX1, aggY1] : [0, 0, 0, 0],
    },
    missingCoverageNodeIds,
    loading: missingCoverageNodeIds.length > 0 || ctx.missingCoverageNodeIds.length > 0,
  }
}
