/**
 * Shared heatmap rasterization primitives across `densityMap.ts` and `driveMapEngine.ts`:
 * - Perceptual color ramp interpolation (`sampleColorRamp`, `sampleColorRampInto`)
 * - Density-weighted coarse `g x g` bilinear grid sampling (`sampleCoarseBilinear`, `sampleCoarseBilinearChannels`)
 * - Offscreen `<canvas>` masked die rasterizer (`maxOutLong = 2048`, Y-flipped CAD world coords -> `ImageData` -> PNG `dataUrl`)
 * - 4x upsampled coarse bin grid fallback rasterizer
 */

export type ColorRampStop = readonly [t: number, r: number, g: number, b: number]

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
  // Scale bin count with die size so large dies (5-10mm+) keep ~33 µm readout/KPI windows
  // instead of collapsing to 167 µm coarse blocks, while small blocks (<= 2.4mm) keep 60 bins.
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
    // Upsample low-res legacy rasters (e.g. 256px / 512px) to >=1024px so 1x initial overview
    // renders smooth contours with bilinear mask sampling instead of chunky mosaic blocks.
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
