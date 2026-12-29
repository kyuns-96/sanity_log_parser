/**
 * Shared heatmap rasterization primitives, Drive bin constants, CSV hierarchy lookup indexing,
 * and coverage/SAT raster sum helpers across `densityMap.ts`, `driveMapEngine.ts`, and `heatmap/*`:
 * - Perceptual color ramp interpolation (`sampleColorRamp`, `sampleColorRampInto`)
 * - Density-weighted coarse `g x g` bilinear grid sampling (`sampleCoarseBilinear`, `sampleCoarseBilinearChannels`)
 * - Offscreen `<canvas>` masked die rasterizer (`maxOutLong = 2048`, Y-flipped CAD world coords -> `ImageData` -> PNG `dataUrl`)
 * - 4x upsampled coarse bin grid fallback rasterizer
 * - Canonical Drive strength bin keys/weights & DEF/CSV hierarchy path reconciliation
 *   (`normalizeHierPath`, `stripHierRootPrefix`, `buildCsvHierarchyIndex`, `buildCsvVtSixLookup`)
 * - High-res `CellPackStore` coverage/attribute raster sum & integral image (`buildRasterSum`, `buildSat`, `rasterToBins`, `sampleCoarseUtil`)
 */

import type { CellPackStore } from './cellPack'
import type { FloorplanMetricsData, FloorplanScene } from './floorplanApi'

export type ColorRampStop = readonly [t: number, r: number, g: number, b: number]

export const DRIVE_SUB1X_BIN_KEYS = ['D0P5', 'D0P7'] as const
export const DRIVE_D1_D3_BIN_KEYS = ['D1', 'D2', 'D3'] as const
export const DRIVE_D4_PLUS_BIN_KEYS = ['D4', 'D5', 'D6', 'D7', 'D8', 'D10', 'D12', 'D14', 'D16'] as const
export const DRIVE_D8_PLUS_BIN_KEYS = ['D8', 'D10', 'D12', 'D14', 'D16'] as const

export const DRIVE_BIN_WEIGHTS: Readonly<Record<string, number>> = {
  D0P5: 0.5,
  D0P7: 0.7,
  D1: 1.0,
  D2: 2.0,
  D3: 3.0,
  D4: 4.0,
  D5: 5.0,
  D6: 6.0,
  D7: 7.0,
  D8: 8.0,
  D10: 10.0,
  D12: 12.0,
  D14: 14.0,
  D16: 16.0,
}

export function parseFinitePct(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, n))
}

export function sumDriveBinsPct(
  bins: Record<string, string | number> | null | undefined,
  keys: readonly string[],
  parsePct: (raw: unknown) => number | null = parseFinitePct,
): number | null {
  if (!bins) return null
  let total = 0
  let found = false
  for (const k of keys) {
    const v = parsePct(bins[k])
    if (v !== null) {
      total += v
      found = true
    }
  }
  return found ? Math.max(0, Math.min(100, total)) : null
}

export type VtDetailBinKey = 'lvt' | 'lvt_llp' | 'rvt' | 'rvt_llp' | 'hvt' | 'hvt_llp'

// [lvtReg, rvtReg, hvtReg, lvtLlp, rvtLlp, hvtLlp] mutually-exclusive fractions in [0, 1] (std-cell only area basis)
export type VtSixTuple = readonly [number, number, number, number, number, number]

export function pickVthDetailPct(
  vth: Record<string, string | number | null | undefined> | null | undefined,
  vtKey: VtDetailBinKey,
): number | null {
  if (!vth) return null
  if (vtKey === 'lvt') return parseFinitePct(vth.vt_lvt_pct)
  if (vtKey === 'lvt_llp') return parseFinitePct(vth.vt_lvt_llp_pct)
  if (vtKey === 'rvt') return parseFinitePct(vth.vt_rvt_pct)
  if (vtKey === 'rvt_llp') return parseFinitePct(vth.vt_rvt_llp_pct)
  if (vtKey === 'hvt') return parseFinitePct(vth.vt_hvt_pct)
  return parseFinitePct(vth.vt_hvt_llp_pct)
}

export function pickVthSix(
  vth: Record<string, string | number | null | undefined> | null | undefined,
): VtSixTuple | null {
  if (!vth) return null
  const l = pickVthDetailPct(vth, 'lvt')
  const r = pickVthDetailPct(vth, 'rvt')
  const h = pickVthDetailPct(vth, 'hvt')
  const ll = pickVthDetailPct(vth, 'lvt_llp')
  const rl = pickVthDetailPct(vth, 'rvt_llp')
  const hl = pickVthDetailPct(vth, 'hvt_llp')
  if (l === null && r === null && h === null && ll === null && rl === null && hl === null) return null
  return [(l ?? 0) / 100, (r ?? 0) / 100, (h ?? 0) / 100, (ll ?? 0) / 100, (rl ?? 0) / 100, (hl ?? 0) / 100]
}

export function normalizeHierPath(raw: string | null | undefined): string {
  return String(raw || '').replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
}

export function stripHierRootPrefix(rawPath: string | null | undefined, rootPrefix: string): string {
  const clean = normalizeHierPath(rawPath)
  const cleanRoot = normalizeHierPath(rootPrefix)
  if (cleanRoot && clean.startsWith(`${cleanRoot}/`)) {
    return clean.slice(cleanRoot.length + 1)
  }
  return clean
}

export interface CsvHierarchyIndex<T> {
  lookup: (rawPath: string) => T | null
  lookupStrict: (rawPath: string) => T | null
  hasAny: boolean
  mapSize: number
}

export function buildCsvHierarchyIndex<T>(
  metrics: FloorplanMetricsData | null | undefined,
  extractValue: (inst: FloorplanMetricsData['instances'][number]) => T | null,
  rootValue: T | null,
  samplePaths?: readonly string[],
  designName?: string,
): CsvHierarchyIndex<T> {
  const exactMap = new Map<string, T>()
  const lowerMap = new Map<string, T>()
  const instances = metrics?.instances || []

  let rootPrefix = normalizeHierPath(metrics?.root_path)
  if (!rootPrefix) {
    const rootInst = instances.find(inst => inst.depth === 0 && normalizeHierPath(inst.path))
    if (rootInst) rootPrefix = normalizeHierPath(rootInst.path)
  }

  const register = (key: string, val: T) => {
    if (!key) return
    if (!exactMap.has(key)) exactMap.set(key, val)
    const lower = key.toLowerCase()
    if (!lowerMap.has(lower)) lowerMap.set(lower, val)
  }

  for (const inst of instances) {
    const val = extractValue(inst)
    if (!val) continue
    const clean = normalizeHierPath(inst.path)
    if (!clean) continue
    if (inst.depth === 0 && clean === rootPrefix) continue
    if (rootPrefix && clean.startsWith(`${rootPrefix}/`)) {
      const stripped = clean.slice(rootPrefix.length + 1)
      if (stripped) register(stripped, val)
    }
    register(clean, val)
  }

  const lookupInMaps = (rawPath: string, prefix = ''): T | null => {
    const clean = normalizeHierPath(rawPath)
    if (!clean || clean === '(top)') return null
    const target = prefix ? `${prefix}/${clean}` : clean
    const minLen = prefix ? prefix.length + 1 : 0

    const exact = exactMap.get(target)
    if (exact !== undefined) return exact
    let cur = target
    while (cur.includes('/')) {
      const idx = cur.lastIndexOf('/')
      if (idx <= minLen) break
      cur = cur.slice(0, idx)
      const hit = exactMap.get(cur)
      if (hit !== undefined) return hit
    }

    const lowerTarget = target.toLowerCase()
    const lowerExact = lowerMap.get(lowerTarget)
    if (lowerExact !== undefined) return lowerExact
    let lowerCur = lowerTarget
    while (lowerCur.includes('/')) {
      const idx = lowerCur.lastIndexOf('/')
      if (idx <= minLen) break
      lowerCur = lowerCur.slice(0, idx)
      const hit = lowerMap.get(lowerCur)
      if (hit !== undefined) return hit
    }
    return null
  }

  let activePrefix = ''
  if (exactMap.size > 0 && samplePaths && samplePaths.length > 0) {
    const validSamples: string[] = []
    const seenSamples = new Set<string>()
    for (const raw of samplePaths) {
      const clean = normalizeHierPath(raw)
      if (!clean || clean === '(top)' || seenSamples.has(clean)) continue
      seenSamples.add(clean)
      validSamples.push(clean)
      if (validSamples.length >= 256) break
    }
    if (validSamples.length > 0) {
      let directHits = 0
      for (const s of validSamples) {
        if (lookupInMaps(s) !== null) directHits += 1
      }
      if (directHits === 0) {
        const candidatePrefixes = new Set<string>()
        for (const k of exactMap.keys()) {
          const s1 = k.indexOf('/')
          if (s1 > 0) {
            candidatePrefixes.add(k.slice(0, s1))
            const s2 = k.indexOf('/', s1 + 1)
            if (s2 > s1 + 1) candidatePrefixes.add(k.slice(0, s2))
          }
        }
        const designLower = normalizeHierPath(designName).toLowerCase()
        let bestPrefix = ''
        let bestHits = 0
        let bestMatchesDesign = false
        let tieCount = 0
        for (const pref of candidatePrefixes) {
          let hits = 0
          for (const s of validSamples) {
            if (lookupInMaps(s, pref) !== null) hits += 1
          }
          if (hits === 0) continue
          const leafLower = (pref.includes('/') ? pref.slice(pref.lastIndexOf('/') + 1) : pref).toLowerCase()
          const matchesDesign = Boolean(designLower && leafLower === designLower)
          if (hits > bestHits || (hits === bestHits && matchesDesign && !bestMatchesDesign)) {
            bestPrefix = pref
            bestHits = hits
            bestMatchesDesign = matchesDesign
            tieCount = 1
          } else if (hits === bestHits && matchesDesign === bestMatchesDesign) {
            tieCount += 1
          }
        }
        const minNeeded = bestMatchesDesign ? 1 : Math.min(2, validSamples.length)
        if (bestPrefix && bestHits >= minNeeded && (bestMatchesDesign || tieCount === 1)) {
          activePrefix = bestPrefix
        }
      }
    }
  }

  const hasAny = rootValue !== null || exactMap.size > 0
  const lookupStrict = (rawPath: string): T | null => lookupInMaps(rawPath, activePrefix)
  const lookup = (rawPath: string): T | null => lookupStrict(rawPath) ?? rootValue
  return { lookup, lookupStrict, hasAny, mapSize: exactMap.size }
}

export function buildCsvVtSixLookup(
  metrics: FloorplanMetricsData | null | undefined,
  samplePaths?: readonly string[],
  designName?: string,
): { lookup: (rawPath: string) => VtSixTuple | null; rootSix: VtSixTuple | null; hasAny: boolean; hasLlp: boolean } {
  const rootSix = pickVthSix(metrics?.root?.vth)
  let hasLlp = Boolean(rootSix && (rootSix[3] > 0 || rootSix[4] > 0 || rootSix[5] > 0))
  const idx = buildCsvHierarchyIndex(
    metrics,
    inst => {
      const six = pickVthSix(inst.vth)
      if (six && (six[3] > 0 || six[4] > 0 || six[5] > 0)) hasLlp = true
      return six
    },
    rootSix,
    samplePaths,
    designName,
  )
  return { lookup: idx.lookup, rootSix, hasAny: idx.hasAny, hasLlp }
}

export function sampleColorRampInto(
  t: number,
  stops: readonly ColorRampStop[],
  out: [number, number, number],
): [number, number, number] {
  const c = Math.max(0, Math.min(1, t))
  for (let i = 0; i < stops.length - 1; i++) {
    const s0 = stops[i]
    const s1 = stops[i + 1]
    if (c <= s1[0] || i === stops.length - 2) {
      const span = s1[0] - s0[0]
      const f = span > 0 ? Math.max(0, Math.min(1, (c - s0[0]) / span)) : 0
      out[0] = Math.round(s0[1] + (s1[1] - s0[1]) * f)
      out[1] = Math.round(s0[2] + (s1[2] - s0[2]) * f)
      out[2] = Math.round(s0[3] + (s1[3] - s0[3]) * f)
      return out
    }
  }
  const last = stops[stops.length - 1]
  out[0] = last[1]
  out[1] = last[2]
  out[2] = last[3]
  return out
}

export function sampleColorRamp(t: number, stops: readonly ColorRampStop[]): [number, number, number] {
  return sampleColorRampInto(t, stops, [0, 0, 0])
}

/**
 * Sample a bilinear normalized grid value from a coarse `g x g` array with optional std-cell density weighting
 * so empty / Hard-Macro-only tiles never dilute neighboring std-cell ratios.
 */
export function sampleCoarseBilinear(
  arr: readonly number[] | null | undefined,
  g: number,
  nx: number,
  ny: number,
  densityGrid: readonly number[] | null,
  denom: number,
): number {
  if (!arr || arr.length !== g * g || g <= 0) return 0
  const fx = nx * g - 0.5
  const fy = ny * g - 0.5
  const xA = Math.max(0, Math.min(g - 1, Math.floor(fx)))
  const xB = Math.max(0, Math.min(g - 1, xA + 1))
  const yA = Math.max(0, Math.min(g - 1, Math.floor(fy)))
  const yB = Math.max(0, Math.min(g - 1, yA + 1))
  const tx = Math.max(0, Math.min(1, fx - xA))
  const ty = Math.max(0, Math.min(1, fy - yA))
  const corners: readonly [number, number][] = [
    [yA * g + xA, (1 - tx) * (1 - ty)],
    [yA * g + xB, tx * (1 - ty)],
    [yB * g + xA, (1 - tx) * ty],
    [yB * g + xB, tx * ty],
  ]
  let wSum = 0
  let vSum = 0
  for (const [ti, bw] of corners) {
    const val = (Number(arr[ti]) || 0) / denom
    const dens = densityGrid ? Math.max(0, Math.min(1, (Number(densityGrid[ti]) || 0) / 100)) : (val > 0 ? 1 : 0)
    if (dens <= 0 && val <= 0) continue
    const w = bw * Math.max(0.02, dens)
    vSum += val * w
    wSum += w
  }
  return wSum > 0 ? vSum / wSum : 0
}

/**
 * Multi-channel density-weighted coarse `g x g` bilinear grid sampler (e.g. 6-class Vth fractions).
 * Clamps each channel in `[0, 1]` and skips corners where both density and channel sum are zero.
 */
export function sampleCoarseBilinearChannels<T extends number[]>(
  channels: readonly (readonly number[] | null | undefined)[],
  g: number,
  nx: number,
  ny: number,
  densityGrid: readonly number[] | null,
  denom: number,
  out: T,
): T {
  const nCh = channels.length
  if (g <= 0) {
    for (let c = 0; c < nCh; c++) out[c] = 0
    return out
  }
  const fx = nx * g - 0.5
  const fy = ny * g - 0.5
  const xA = Math.max(0, Math.min(g - 1, Math.floor(fx)))
  const xB = Math.max(0, Math.min(g - 1, xA + 1))
  const yA = Math.max(0, Math.min(g - 1, Math.floor(fy)))
  const yB = Math.max(0, Math.min(g - 1, yA + 1))
  const tx = Math.max(0, Math.min(1, fx - xA))
  const ty = Math.max(0, Math.min(1, fy - yA))
  const corners: readonly [number, number][] = [
    [yA * g + xA, (1 - tx) * (1 - ty)],
    [yA * g + xB, tx * (1 - ty)],
    [yB * g + xA, (1 - tx) * ty],
    [yB * g + xB, tx * ty],
  ]

  let wSum = 0
  for (let c = 0; c < nCh; c++) out[c] = 0
  for (const [ti, bw] of corners) {
    let chSum = 0
    for (let c = 0; c < nCh; c++) {
      const arr = channels[c]
      const v = arr ? Math.max(0, Math.min(1, (Number(arr[ti]) || 0) / denom)) : 0
      chSum += v
    }
    const dens = densityGrid ? Math.max(0, Math.min(1, (Number(densityGrid[ti]) || 0) / 100)) : (chSum > 0 ? 1 : 0)
    if (dens <= 0 && chSum <= 0) continue
    const w = bw * Math.max(0.02, dens)
    for (let c = 0; c < nCh; c++) {
      const arr = channels[c]
      const v = arr ? Math.max(0, Math.min(1, (Number(arr[ti]) || 0) / denom)) : 0
      out[c] += v * w
    }
    wSum += w
  }
  if (wSum <= 0) {
    for (let c = 0; c < nCh; c++) out[c] = 0
    return out
  }
  const invW = 1 / wSum
  for (let c = 0; c < nCh; c++) {
    out[c] = Math.max(0, Math.min(1, out[c] * invW))
  }
  return out
}

export function computeHeatmapGridDims(
  dw: number,
  dh: number,
): { cols: number; rows: number; binUmW: number; binUmH: number; totalBins: number } {
  const safeW = Math.max(1, dw)
  const safeH = Math.max(1, dh)
  const longUm = Math.max(safeW, safeH)
  const targetLong = Math.max(60, Math.min(300, Math.round(longUm / 33)))
  const cols = safeW >= safeH ? targetLong : Math.max(24, Math.round((safeW / safeH) * targetLong))
  const rows = safeH > safeW ? targetLong : Math.max(24, Math.round((safeH / safeW) * targetLong))
  return { cols, rows, binUmW: safeW / cols, binUmH: safeH / rows, totalBins: cols * rows }
}

/**
 * Compute physical-scale SAT smoothing half-window (in L0 coverage raster pixels) so heatmaps
 * measure a consistent ~12-28 µm local neighborhood on both small blocks and 10mm+ full dies
 * instead of smearing across 150-300 µm macro channels on large chips.
 */
export function computePhysicalSatHalfPx(
  dieWUm: number,
  dieHUm: number,
  rw: number,
  rh: number,
  maxWinUm = 28,
): { halfW: number; halfH: number } {
  const longUm = Math.max(1, dieWUm, dieHUm)
  const targetWinUm = Math.max(12, Math.min(maxWinUm, longUm / 60))
  const pixUmX = Math.max(0.1, dieWUm / Math.max(1, rw))
  const pixUmY = Math.max(0.1, dieHUm / Math.max(1, rh))
  const winPxW = Math.max(1, Math.round(targetWinUm / pixUmX))
  const winPxH = Math.max(1, Math.round(targetWinUm / pixUmY))
  return {
    halfW: Math.floor(winPxW / 2),
    halfH: Math.floor(winPxH / 2),
  }
}

export function computeMaskedRasterDims(
  rw: number,
  rh: number,
  maxOutLong = 2048,
  minOutLong = 1024,
): { outW: number; outH: number } {
  const longSide = Math.max(1, rw, rh)
  let scale = 1
  if (longSide > maxOutLong) {
    scale = maxOutLong / longSide
  } else if (longSide < minOutLong) {
    scale = minOutLong / longSide
  }
  return {
    outW: Math.max(1, Math.round(rw * scale)),
    outH: Math.max(1, Math.round(rh * scale)),
  }
}

export interface MaskedDieRasterGeometry {
  dieX0: number
  dieY0: number
  dieW: number
  dieH: number
  pDieX0: number
  pDieY0: number
  pDieW: number
  pDieH: number
  rw: number
  rh: number
  maskBuf: Float32Array
  minCov?: number
  maxOutLong?: number
}

export function forEachMaskedDieRasterPixel(
  geom: MaskedDieRasterGeometry,
  visit: (
    byteOff: number,
    rx: number,
    ry: number,
    nx: number,
    ny: number,
    wx: number,
    wy: number,
    cov: number,
    cellCov: number,
  ) => void,
): { outW: number; outH: number } {
  const { dieX0, dieY0, dieW, dieH, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf } = geom
  const minCov = geom.minCov ?? 0.015
  const { outW, outH } = computeMaskedRasterDims(rw, rh, geom.maxOutLong ?? 2048)
  const invOutW = dieW / outW
  const invOutH = dieH / outH
  const invPDieW = rw / pDieW
  const invPDieH = rh / pDieH
  const useBilinearMask = outW > rw || outH > rh

  for (let oy = 0; oy < outH; oy++) {
    const wy = dieY0 + (outH - 0.5 - oy) * invOutH
    const fy = (wy - pDieY0) * invPDieH
    const ry = Math.floor(fy)
    if (ry < 0 || ry >= rh) continue
    const ny = (wy - dieY0) / dieH
    const rRow = ry * rw
    const dstRow = oy * outW
    let y0 = ry, y1 = ry, ty = 0
    if (useBilinearMask) {
      const fyc = fy - 0.5
      y0 = Math.max(0, Math.min(rh - 1, Math.floor(fyc)))
      y1 = Math.max(0, Math.min(rh - 1, y0 + 1))
      ty = Math.max(0, Math.min(1, fyc - y0))
    }
    const rRow0 = y0 * rw
    const rRow1 = y1 * rw
    for (let ox = 0; ox < outW; ox++) {
      const wx = dieX0 + (ox + 0.5) * invOutW
      const fx = (wx - pDieX0) * invPDieW
      const rx = Math.floor(fx)
      if (rx < 0 || rx >= rw) continue
      let cov: number
      if (useBilinearMask) {
        const fxc = fx - 0.5
        const x0 = Math.max(0, Math.min(rw - 1, Math.floor(fxc)))
        const x1 = Math.max(0, Math.min(rw - 1, x0 + 1))
        const tx = Math.max(0, Math.min(1, fxc - x0))
        const c00 = maskBuf[rRow0 + x0]
        const c10 = maskBuf[rRow0 + x1]
        const c01 = maskBuf[rRow1 + x0]
        const c11 = maskBuf[rRow1 + x1]
        cov = (c00 * (1 - tx) + c10 * tx) * (1 - ty) + (c01 * (1 - tx) + c11 * tx) * ty
      } else {
        cov = maskBuf[rRow + rx]
      }
      if (cov <= minCov) continue
      const nx = (wx - dieX0) / dieW
      const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
      visit((dstRow + ox) * 4, rx, ry, nx, ny, wx, wy, cov, cellCov)
    }
  }
  return { outW, outH }
}

export function forEachUpsampledCoarsePixel(
  cols: number,
  rows: number,
  visit: (byteOff: number, nx: number, ny: number, bx: number, by: number, bi: number) => void,
  upsample = 4,
): { outW: number; outH: number } {
  const outW = cols * upsample
  const outH = rows * upsample
  for (let oy = 0; oy < outH; oy++) {
    const ny = (outH - 0.5 - oy) / outH
    const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
    const dstRow = oy * outW
    for (let ox = 0; ox < outW; ox++) {
      const nx = (ox + 0.5) / outW
      const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
      const bi = by * cols + bx
      visit((dstRow + ox) * 4, nx, ny, bx, by, bi)
    }
  }
  return { outW, outH }
}

export function renderRgbaCanvasToDataUrl(
  outW: number,
  outH: number,
  fill: (data: Uint8ClampedArray, outW: number, outH: number) => void,
): string | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const img = ctx.createImageData(outW, outH)
  fill(img.data, outW, outH)
  ctx.putImageData(img, 0, 0)
  return canvas.toDataURL('image/png')
}

export function rasterizeMaskedDieToDataUrl(
  geom: MaskedDieRasterGeometry,
  shadePixel: (
    rx: number,
    ry: number,
    nx: number,
    ny: number,
    wx: number,
    wy: number,
    cov: number,
    cellCov: number,
  ) => readonly [number, number, number, number] | null,
): string | null {
  const { outW, outH } = computeMaskedRasterDims(geom.rw, geom.rh, geom.maxOutLong ?? 2048)
  return renderRgbaCanvasToDataUrl(outW, outH, data => {
    forEachMaskedDieRasterPixel(geom, (byteOff, rx, ry, nx, ny, wx, wy, cov, cellCov) => {
      const rgba = shadePixel(rx, ry, nx, ny, wx, wy, cov, cellCov)
      if (!rgba || rgba[3] <= 0) return
      data[byteOff] = rgba[0]
      data[byteOff + 1] = rgba[1]
      data[byteOff + 2] = rgba[2]
      data[byteOff + 3] = rgba[3]
    })
  })
}

export function rasterizeUpsampledCoarseToDataUrl(
  cols: number,
  rows: number,
  shadePixel: (
    nx: number,
    ny: number,
    bx: number,
    by: number,
    bi: number,
  ) => readonly [number, number, number, number] | null,
  upsample = 4,
): string | null {
  const outW = cols * upsample
  const outH = rows * upsample
  return renderRgbaCanvasToDataUrl(outW, outH, data => {
    forEachUpsampledCoarsePixel(
      cols,
      rows,
      (byteOff, nx, ny, bx, by, bi) => {
        const rgba = shadePixel(nx, ny, bx, by, bi)
        if (!rgba || rgba[3] <= 0) return
        data[byteOff] = rgba[0]
        data[byteOff + 1] = rgba[1]
        data[byteOff + 2] = rgba[2]
        data[byteOff + 3] = rgba[3]
      },
      upsample,
    )
  })
}

export interface RasterSumBuffer {
  buf: Float32Array
  rw: number
  rh: number
  x0: number
  y0: number
  w: number
  h: number
}

interface CachedRasterSum {
  store: CellPackStore
  covRev: number
  vtLoadedCount: number
  drvLoadedCount: number
  nodeIdsRef: readonly number[]
  nodeIdsLen: number
  result: RasterSumBuffer | null
}

const rasterSumCache: CachedRasterSum[] = []

export function buildRasterSum(
  store: CellPackStore | null,
  nodeIds: number[],
): RasterSumBuffer | null {
  if (!store || !nodeIds.length) return null
  const covRev = store.coverageRev
  const vtLoadedCount = store.loadedVtRasterCount
  const drvLoadedCount = store.loadedDriveRasterCount
  for (let i = 0; i < rasterSumCache.length; i++) {
    const entry = rasterSumCache[i]
    if (
      entry.store === store
      && entry.covRev === covRev
      && entry.vtLoadedCount === vtLoadedCount
      && entry.drvLoadedCount === drvLoadedCount
      && entry.nodeIdsRef === nodeIds
      && entry.nodeIdsLen === nodeIds.length
    ) {
      if (i > 0) {
        rasterSumCache.splice(i, 1)
        rasterSumCache.unshift(entry)
      }
      return entry.result
    }
  }
  const idx = store.index
  const [cw, ch] = idx.coverage.raster
  const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
  const invDbu = 1 / idx.dbu
  const covLong = Math.max(cw, ch)
  const isFullDieNodes = nodeIds.length >= store.coverageMetaByNode.size

  let result: RasterSumBuffer | null = null
  if (isFullDieNodes) {
    const vtIdx = store.isVtRasterReady ? idx.vt_raster : null
    const drvIdx = store.isDriveRasterReady ? idx.drive_raster : null
    const vtLong = vtIdx ? Math.max(vtIdx.raster[0], vtIdx.raster[1]) : 0
    const drvLong = drvIdx ? Math.max(drvIdx.raster[0], drvIdx.raster[1]) : 0
    if (vtIdx && vtLong > covLong && vtLong >= drvLong) {
      const [rw, rh] = vtIdx.raster
      const buf = new Float32Array(rw * rh)
      let anyNonZero = false
      for (const chName of vtIdx.channels) {
        const blk = store.getVtRasterChannel(chName)
        if (!blk) continue
        for (let py = 0; py < blk.bh; py++) {
          const gy = blk.by + py
          if (gy < 0 || gy >= rh) continue
          const srcRow = py * blk.bw
          const dstRow = gy * rw
          for (let px = 0; px < blk.bw; px++) {
            const gx = blk.bx + px
            if (gx < 0 || gx >= rw) continue
            const v = blk.data[srcRow + px]
            if (v > 0) {
              anyNonZero = true
              buf[dstRow + gx] += v / 255
            }
          }
        }
      }
      if (anyNonZero) {
        result = {
          buf,
          rw,
          rh,
          x0: dx0 * invDbu,
          y0: dy0 * invDbu,
          w: Math.max(1e-6, (dx1 - dx0) * invDbu),
          h: Math.max(1e-6, (dy1 - dy0) * invDbu),
        }
      }
    } else if (drvIdx && drvLong > covLong) {
      const [rw, rh] = drvIdx.raster
      const buf = new Float32Array(rw * rh)
      let anyNonZero = false
      for (const chName of drvIdx.channels) {
        const blk = store.getDriveRasterChannel(chName)
        if (!blk) continue
        for (let py = 0; py < blk.bh; py++) {
          const gy = blk.by + py
          if (gy < 0 || gy >= rh) continue
          const srcRow = py * blk.bw
          const dstRow = gy * rw
          for (let px = 0; px < blk.bw; px++) {
            const gx = blk.bx + px
            if (gx < 0 || gx >= rw) continue
            const v = blk.data[srcRow + px]
            if (v > 0) {
              anyNonZero = true
              buf[dstRow + gx] += v / 255
            }
          }
        }
      }
      if (anyNonZero) {
        result = {
          buf,
          rw,
          rh,
          x0: dx0 * invDbu,
          y0: dy0 * invDbu,
          w: Math.max(1e-6, (dx1 - dx0) * invDbu),
          h: Math.max(1e-6, (dy1 - dy0) * invDbu),
        }
      }
    }
  }

  if (!result) {
    const rw = cw
    const rh = ch
    const buf = new Float32Array(rw * rh)
    let anyCov = false
    for (const nid of nodeIds) {
      const cov = store.getCoverage(nid)
      if (!cov) continue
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
          if (v > 0) buf[dstRow + gx] += v / 255
        }
      }
    }
    result = anyCov
      ? {
          buf,
          rw,
          rh,
          x0: dx0 * invDbu,
          y0: dy0 * invDbu,
          w: Math.max(1e-6, (dx1 - dx0) * invDbu),
          h: Math.max(1e-6, (dy1 - dy0) * invDbu),
        }
      : null
  }
  rasterSumCache.unshift({ store, covRev, vtLoadedCount, drvLoadedCount, nodeIdsRef: nodeIds, nodeIdsLen: nodeIds.length, result })
  if (rasterSumCache.length > 3) rasterSumCache.length = 3
  return result
}

export function buildSat(buf: Float32Array, rw: number, rh: number): Float64Array {
  const satW = rw + 1
  const sat = new Float64Array(satW * (rh + 1))
  for (let ry = 0; ry < rh; ry++) {
    let rowAcc = 0
    const srcRow = ry * rw
    const curRow = (ry + 1) * satW
    const prevRow = ry * satW
    for (let rx = 0; rx < rw; rx++) {
      rowAcc += Math.min(1.0, buf[srcRow + rx])
      sat[curRow + rx + 1] = sat[prevRow + rx + 1] + rowAcc
    }
  }
  return sat
}

export function sampleCoarseUtil(scene: FloorplanScene, cols: number, rows: number): Float32Array | null {
  const g = scene.density_grid_size
  if (!(g > 0 && scene.density_grid.length === g * g)) return null
  const out = new Float32Array(cols * rows)
  for (let by = 0; by < rows; by++) {
    const gy = Math.max(0, Math.min(g - 1, Math.floor(((by + 0.5) / rows) * g)))
    for (let bx = 0; bx < cols; bx++) {
      const gx = Math.max(0, Math.min(g - 1, Math.floor(((bx + 0.5) / cols) * g)))
      out[by * cols + bx] = Math.max(0, Math.min(1, (Number(scene.density_grid[gy * g + gx]) || 0) / 100))
    }
  }
  return out
}

export function rasterToBins(
  r: RasterSumBuffer,
  dieBbox: [number, number, number, number],
  cols: number,
  rows: number,
): Float32Array {
  const [x0, y0, x1, y1] = dieBbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)
  const out = new Float32Array(cols * rows)
  const cnt = new Uint32Array(cols * rows)
  for (let ry = 0; ry < r.rh; ry++) {
    const wy = r.y0 + ((ry + 0.5) / r.rh) * r.h
    const by = Math.floor(((wy - y0) / dh) * rows)
    if (by < 0 || by >= rows) continue
    const rRow = ry * r.rw
    const bRow = by * cols
    for (let rx = 0; rx < r.rw; rx++) {
      const wx = r.x0 + ((rx + 0.5) / r.rw) * r.w
      const bx = Math.floor(((wx - x0) / dw) * cols)
      if (bx < 0 || bx >= cols) continue
      const bi = bRow + bx
      out[bi] += Math.min(1.15, r.buf[rRow + rx])
      cnt[bi] += 1
    }
  }
  for (let i = 0; i < out.length; i++) {
    if (cnt[i] > 0) out[i] = Math.min(1.0, out[i] / cnt[i])
  }
  return out
}
