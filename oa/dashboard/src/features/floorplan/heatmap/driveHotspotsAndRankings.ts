/**
 * Drive-Strength Spatial Hotspot Clustering (`extractDriveHotspots`),
 * Module Index Grid Projection, and Impact-Weighted Per-Module Drive × Power × LVT
 * Triage Rankings (`computeDriveModuleRankings`, `sortDriveModuleRankings`).
 */

import type { FloorplanMetricsData, FloorplanPpaContext, FloorplanScene } from '../floorplanApi'
import { normalizeHierPath, stripHierRootPrefix } from '../heatmapRasterCommon'
import {
  DRIVE_POWER_VERDICT_META,
  extractCsvDriveRich,
  extractCsvLvtPct,
  parseFiniteNum,
  parsePositiveNum,
  shortModuleName,
  type DriveFocusBucket,
  type DriveHotspotCluster,
  type DriveMapComputeHelpers,
  type DriveModuleRanking,
  type DriveModuleSortMode,
  type DrivePowerVerdict,
  type DriveScaleParams,
} from './driveMapSpec'
import i18n from '@/lib/i18n'

export function buildModuleIndexGrid(
  scene: FloorplanScene,
  cols: number,
  rows: number,
): { moduleIndexGrid: Int16Array; modulePaths: string[] } {
  const totalBins = cols * rows
  const moduleIndexGrid = new Int16Array(totalBins)
  moduleIndexGrid.fill(-1)
  const bestOcc = new Float32Array(totalBins)
  const modulePaths: string[] = []
  const regions = scene.module_regions || []
  if (regions.length === 0) return { moduleIndexGrid, modulePaths }

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1e-6, x1 - x0)
  const dh = Math.max(1e-6, y1 - y0)

  for (const mr of regions) {
    const path = (mr.hier_path || '').trim()
    if (!path || path === '(top)') continue
    const mIdx = modulePaths.length
    modulePaths.push(path)
    if (mr.bins && mr.bins.length > 0) {
      const mg = Math.max(8, mr.bins_grid_size || 32)
      for (const [mx, my, occ] of mr.bins) {
        if (occ <= 0) continue
        const bx0 = Math.max(0, Math.min(cols - 1, Math.floor((mx / mg) * cols)))
        const bx1 = Math.max(bx0, Math.min(cols - 1, Math.ceil(((mx + 1) / mg) * cols) - 1))
        const by0 = Math.max(0, Math.min(rows - 1, Math.floor((my / mg) * rows)))
        const by1 = Math.max(by0, Math.min(rows - 1, Math.ceil(((my + 1) / mg) * rows) - 1))
        for (let by = by0; by <= by1; by++) {
          const rowOff = by * cols
          for (let bx = bx0; bx <= bx1; bx++) {
            const bi = rowOff + bx
            if (occ > bestOcc[bi]) {
              bestOcc[bi] = occ
              moduleIndexGrid[bi] = mIdx
            }
          }
        }
      }
    } else if (mr.p90_x > mr.p10_x && mr.p90_y > mr.p10_y) {
      const bx0 = Math.max(0, Math.min(cols - 1, Math.floor(((mr.p10_x - x0) / dw) * cols)))
      const bx1 = Math.max(bx0, Math.min(cols - 1, Math.floor(((mr.p90_x - x0) / dw) * cols)))
      const by0 = Math.max(0, Math.min(rows - 1, Math.floor(((mr.p10_y - y0) / dh) * rows)))
      const by1 = Math.max(by0, Math.min(rows - 1, Math.floor(((mr.p90_y - y0) / dh) * rows)))
      const w = Math.max(1, mr.cell_count || 1) * 0.001
      for (let by = by0; by <= by1; by++) {
        const rowOff = by * cols
        for (let bx = bx0; bx <= bx1; bx++) {
          const bi = rowOff + bx
          if (w > bestOcc[bi]) {
            bestOcc[bi] = w
            moduleIndexGrid[bi] = mIdx
          }
        }
      }
    }
  }
  return { moduleIndexGrid, modulePaths }
}

export function buildModuleTopBinsMap(
  metrics: FloorplanMetricsData | null | undefined,
  modulePaths: string[],
  helpers: DriveMapComputeHelpers,
): Record<string, [string, number][]> {
  const out: Record<string, [string, number][]> = {}
  if (!metrics) return out
  const richIdx = helpers.buildCsvHierarchyIndex(
    metrics,
    inst => extractCsvDriveRich(inst.drive, helpers.parseFinitePct),
    extractCsvDriveRich(metrics.root?.drive, helpers.parseFinitePct),
    modulePaths,
  )
  for (const p of modulePaths) {
    const entry = richIdx.lookupStrict(p)
    if (entry && entry.topBins.length > 0) {
      out[p] = entry.topBins
    }
  }
  return out
}

function buildMacroBinMask(
  scene: FloorplanScene,
  dieBbox: [number, number, number, number],
  cols: number,
  rows: number,
  binUmW: number,
  binUmH: number,
): Uint8Array {
  const mask = new Uint8Array(cols * rows)
  const [x0, y0] = dieBbox
  const invBinW = 1 / Math.max(1e-6, binUmW)
  const invBinH = 1 / Math.max(1e-6, binUmH)
  for (const m of scene.macros || []) {
    const w = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW' ? m.height : m.width
    const h = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW' ? m.width : m.height
    const bx0 = Math.max(0, Math.min(cols - 1, Math.floor((m.llx - x0) * invBinW)))
    const bx1 = Math.max(bx0, Math.min(cols - 1, Math.floor((m.llx + w - x0) * invBinW)))
    const by0 = Math.max(0, Math.min(rows - 1, Math.floor((m.lly - y0) * invBinH)))
    const by1 = Math.max(by0, Math.min(rows - 1, Math.floor((m.lly + h - y0) * invBinH)))
    const hasPoly = Boolean(m.polygon && m.polygon.length >= 3)
    for (let by = by0; by <= by1; by++) {
      const cy = y0 + (by + 0.5) * binUmH
      if (cy < m.lly || cy > m.lly + h) continue
      const rowOff = by * cols
      for (let bx = bx0; bx <= bx1; bx++) {
        if (mask[rowOff + bx]) continue
        const cx = x0 + (bx + 0.5) * binUmW
        if (cx < m.llx || cx > m.llx + w) continue
        if (!hasPoly) {
          mask[rowOff + bx] = 1
          continue
        }
        const poly = m.polygon!
        const lx = cx - m.llx
        const ly = cy - m.lly
        let inside = false
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
          const xi = poly[i][0], yi = poly[i][1]
          const xj = poly[j][0], yj = poly[j][1]
          if (((yi > ly) !== (yj > ly)) && (lx < ((xj - xi) * (ly - yi)) / (yj - yi + 1e-12) + xi)) {
            inside = !inside
          }
        }
        if (inside) mask[rowOff + bx] = 1
      }
    }
  }
  return mask
}

export function extractDriveHotspots(params: {
  scene: FloorplanScene
  cols: number
  rows: number
  dieBbox: [number, number, number, number]
  binUmW: number
  binUmH: number
  focusBucket: DriveFocusBucket
  sub1xBins: Float32Array
  d1d3Bins: Float32Array
  d4PlusBins: Float32Array
  d8PlusBins: Float32Array | null
  d4AreaDensityBins: Float32Array
  powerLoadBins: Float32Array
  meanXBins: Float32Array
  lvtBins: Float32Array | null
  deltaD4Bins: Float32Array | null
  crossQuadBins: Uint8Array | null
  utilBins: Float32Array | null
  meanD4Plus: number
  meanD8Plus: number
  meanSub1x: number
  meanD1d3: number
  meanDriveX: number
  meanPowerLoad: number
  scale: DriveScaleParams
  moduleIndexGrid: Int16Array
  modulePaths: string[]
  moduleBinsByPath: Record<string, [string, number][]>
  modulePowerByPath: Record<string, { mw: number; sharePct: number | null }>
}): DriveHotspotCluster[] {
  const {
    scene, cols, rows, dieBbox, binUmW, binUmH, focusBucket,
    sub1xBins, d1d3Bins, d4PlusBins, d8PlusBins, d4AreaDensityBins, powerLoadBins,
    meanXBins, lvtBins, deltaD4Bins, crossQuadBins, utilBins,
    meanD4Plus, meanD8Plus, meanSub1x, meanD1d3, meanDriveX, meanPowerLoad, scale,
    moduleIndexGrid, modulePaths, moduleBinsByPath, modulePowerByPath,
  } = params
  const [x0, y0] = dieBbox
  const macroMask = buildMacroBinMask(scene, dieBbox, cols, rows, binUmW, binUmH)
  const candidates: { bi: number; bx: number; by: number; score: number }[] = []

  for (let by = 0; by < rows; by++) {
    const rowOff = by * cols
    for (let bx = 0; bx < cols; bx++) {
      const bi = rowOff + bx
      if (macroMask[bi]) continue
      const util = utilBins ? utilBins[bi] : 1
      if (focusBucket === 'all' && utilBins && util < 0.14) continue
      if (util < 0.05) continue
      const sv = sub1xBins[bi]
      const mv = d1d3Bins[bi]
      const hv = d4PlusBins[bi]
      if (sv + mv + hv < 0.02) continue

      let score = 0
      if (focusBucket === 'all') {
        const load = powerLoadBins[bi]
        const minLoad = Math.max(0.08, meanPowerLoad * 1.32)
        if (load < minLoad) continue
        const lvtBoost = lvtBins && lvtBins[bi] >= scale.lvtCut ? 1.15 : 1.0
        score = load * lvtBoost
      } else if (focusBucket === 'mean') {
        score = meanXBins[bi]
        if (score < Math.max(1.8, meanDriveX * 1.18)) continue
      } else if (focusBucket === 'd8_plus') {
        score = d8PlusBins ? d8PlusBins[bi] : 0
        if (score < Math.max(0.04, meanD8Plus * 1.25)) continue
      } else if (focusBucket === 'sub1x') {
        score = sv
        if (score < Math.max(0.12, meanSub1x * 1.2)) continue
      } else if (focusBucket === 'd1_d3') {
        score = mv
        if (score < Math.max(0.45, meanD1d3 * 1.05)) continue
      } else if (focusBucket === 'lvt_x_drive') {
        const q = crossQuadBins ? crossQuadBins[bi] : 0
        if (q < 3) continue
        const lv = lvtBins ? lvtBins[bi] : 0
        score = (q === 4 ? 2.0 : 1.0) + hv * Math.max(0.35, util) + lv * 0.8
      } else if (focusBucket === 'delta') {
        const d = deltaD4Bins ? deltaD4Bins[bi] : 0
        if (d < 4) continue
        score = d
      } else {
        score = hv
        if (score < Math.max(0.12, meanD4Plus * 1.2)) continue
      }
      candidates.push({ bi, bx, by, score })
    }
  }
  candidates.sort((a, b) => b.score - a.score)

  const scoreGrid = new Float32Array(cols * rows)
  for (const c of candidates) {
    scoreGrid[c.bi] = c.score
  }
  const visited = new Uint8Array(cols * rows)
  const minSep = Math.max(4, Math.round(Math.min(cols, rows) * 0.14))
  const picked: DriveHotspotCluster[] = []
  for (const c of candidates) {
    if (picked.length >= 5) break
    if (visited[c.bi]) continue
    let tooClose = false
    for (const p of picked) {
      const pbx = (p.xUm - x0) / binUmW
      const pby = (p.yUm - y0) / binUmH
      if (Math.hypot(c.bx - pbx, c.by - pby) < minSep) {
        tooClose = true
        break
      }
    }
    if (tooClose) continue

    const cutScore = c.score * 0.72
    const queue: number[] = [c.bi]
    visited[c.bi] = 1
    let minBx = c.bx
    let maxBx = c.bx
    let minBy = c.by
    let maxBy = c.by
    let sumX = 0
    let sumY = 0
    let sumW = 0
    const maxClusterBins = Math.max(64, Math.round(cols * rows * 0.18))
    let head = 0
    while (head < queue.length && queue.length < maxClusterBins) {
      const cur = queue[head++]
      const cyi = Math.floor(cur / cols)
      const cxi = cur - cyi * cols
      const w = Math.max(0.01, scoreGrid[cur])
      sumX += (cxi + 0.5) * w
      sumY += (cyi + 0.5) * w
      sumW += w
      if (cxi < minBx) minBx = cxi
      if (cxi > maxBx) maxBx = cxi
      if (cyi < minBy) minBy = cyi
      if (cyi > maxBy) maxBy = cyi
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cyi + dy
        if (ny < 0 || ny >= rows) continue
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue
          const nx = cxi + dx
          if (nx < 0 || nx >= cols) continue
          const nbi = ny * cols + nx
          if (visited[nbi]) continue
          if (scoreGrid[nbi] >= cutScore) {
            visited[nbi] = 1
            queue.push(nbi)
          }
        }
      }
    }
    for (let ny = Math.max(0, minBy - 2); ny <= Math.min(rows - 1, maxBy + 2); ny++) {
      for (let nx = Math.max(0, minBx - 2); nx <= Math.min(cols - 1, maxBx + 2); nx++) {
        visited[ny * cols + nx] = 1
      }
    }
    const centerBx = sumW > 0 ? sumX / sumW : (c.bx + 0.5)
    const centerBy = sumW > 0 ? sumY / sumW : (c.by + 0.5)

    const bi = c.bi
    const sub1xPct = Math.round(sub1xBins[bi] * 100)
    const d1d3Pct = Math.round(d1d3Bins[bi] * 100)
    const d4PlusPct = Math.round(d4PlusBins[bi] * 100)
    const d8PlusPct = d8PlusBins ? Math.round(d8PlusBins[bi] * 100) : null
    const cellUtilPct = Math.round((utilBins ? utilBins[bi] : 1) * 100)
    const d4AreaDensityPct = Math.round(d4AreaDensityBins[bi] * 100)
    const powerLoadPct = Math.round(powerLoadBins[bi] * 100)
    const meanX = Math.round(meanXBins[bi] * 10) / 10
    const lvtPct = lvtBins ? Math.round(lvtBins[bi] * 100) : null
    const deltaD4Pct = deltaD4Bins ? Math.round(deltaD4Bins[bi]) : null
    const baseMean = focusBucket === 'all'
      ? Math.max(0.02, meanPowerLoad)
      : focusBucket === 'mean'
        ? Math.max(0.5, meanDriveX)
        : focusBucket === 'd8_plus'
          ? Math.max(0.01, meanD8Plus)
          : focusBucket === 'sub1x'
            ? Math.max(0.02, meanSub1x)
            : Math.max(0.02, meanD4Plus)
    const activeVal = focusBucket === 'all'
      ? powerLoadBins[bi]
      : focusBucket === 'mean'
        ? meanXBins[bi]
        : focusBucket === 'd8_plus'
          ? (d8PlusBins ? d8PlusBins[bi] : 0)
          : focusBucket === 'sub1x'
            ? sub1xBins[bi]
            : d4PlusBins[bi]
    const ratioToMean = Math.round((activeVal / baseMean) * 10) / 10

    const mIdx = moduleIndexGrid[bi]
    const modulePath = mIdx >= 0 ? modulePaths[mIdx] : null
    const moduleTopBins = modulePath ? (moduleBinsByPath[modulePath] || []) : []
    const modulePowerMw = modulePath && modulePowerByPath[modulePath] ? modulePowerByPath[modulePath].mw : null

    let scoreLabel = i18n.t('밀도 {{d4AreaDensityPct}}%', { d4AreaDensityPct })
    if (focusBucket === 'd4_plus') scoreLabel = `D4+ ${d4PlusPct}%`
    else if (focusBucket === 'mean') scoreLabel = `${meanX.toFixed(1)}x`
    else if (focusBucket === 'd8_plus') scoreLabel = `D8+ ${d8PlusPct ?? 0}%`
    else if (focusBucket === 'sub1x') scoreLabel = `Sub-1x ${sub1xPct}%`
    else if (focusBucket === 'd1_d3') scoreLabel = `D1~3 ${d1d3Pct}%`
    else if (focusBucket === 'delta') scoreLabel = `${(deltaD4Pct ?? 0) >= 0 ? '+' : ''}${deltaD4Pct ?? 0}%p`
    else if (focusBucket === 'lvt_x_drive') scoreLabel = `L${lvtPct ?? 0}% · D4+ ${d4PlusPct}%`

    let reasonTag = i18n.t('고구동 밀집 (셀 {{cellUtilPct}}% × D4+ {{d4PlusPct}}%)', { cellUtilPct, d4PlusPct })
    let actionHint = i18n.t('고구동 집중 구역 — 다운사이징·경로 길이 점검')
    let severity: 'high' | 'warn' | 'info' = 'warn'
    if (focusBucket === 'delta' && deltaD4Pct !== null && deltaD4Pct >= 5) {
      reasonTag = i18n.t('이전 단계 대비 D4+ +{{deltaD4Pct}}%p 급증', { deltaD4Pct })
      actionHint = i18n.t('단계 전환 시 upsize 급증 — 타이밍/배치 회귀 확인')
      severity = deltaD4Pct >= 10 ? 'high' : 'warn'
    } else if (lvtPct !== null && lvtPct >= Math.round(scale.lvtCut * 100) && d4PlusPct >= Math.round(scale.driveCut * 100)) {
      reasonTag = i18n.t('이중병목 (LVT {{lvtPct}}% + D4+ {{d4PlusPct}}%)', { lvtPct, d4PlusPct })
      actionHint = i18n.t('동적+누설 이중 부담 — 경로 단축·셀 분산 검토')
      severity = 'high'
    } else if (d8PlusPct !== null && d8PlusPct >= 8) {
      reasonTag = i18n.t('초고구동 IR 주의 (D8+ {{d8PlusPct}}% · 셀 {{cellUtilPct}}%)', { d8PlusPct, cellUtilPct })
      actionHint = i18n.t('피크 전류/IR-drop 위험 — PG·고팬아웃 버퍼링 점검')
      severity = 'high'
    } else if (d4AreaDensityPct >= 20 && cellUtilPct >= 60) {
      reasonTag = i18n.t('고밀도 동적전력 집중 (셀 {{cellUtilPct}}% × D4+ {{d4PlusPct}}%)', { cellUtilPct, d4PlusPct })
      actionHint = i18n.t('단위 면적당 고구동 셀 밀집 — 다운사이징·전력망 우선 점검')
      severity = 'high'
    } else if (lvtPct !== null && lvtPct < Math.round(scale.lvtCut * 100) && d4PlusPct >= Math.round(scale.driveCut * 100)) {
      reasonTag = i18n.t('장거리 버퍼 · 클럭 스파인 (셀 {{cellUtilPct}}%)', { cellUtilPct })
      actionHint = i18n.t('Clock 제외 토글로 로직 버퍼 여부 확인 · 매크로 우회 점검')
      severity = 'warn'
    } else if (focusBucket === 'sub1x') {
      reasonTag = i18n.t('저구동 집중 (Sub-1x {{sub1xPct}}% · 평균 {{ratioToMean}}×)', { sub1xPct, ratioToMean: ratioToMean.toFixed(1) })
      actionHint = i18n.t('저전력 소구동 밀집 구역 — Slew/Transition 여유만 확인')
      severity = 'info'
    } else if (d4AreaDensityPct >= 16 || ratioToMean >= 1.8) {
      reasonTag = i18n.t('고밀도 전력 집중 (셀 {{cellUtilPct}}% × D4+ {{d4PlusPct}}%)', { cellUtilPct, d4PlusPct })
      actionHint = i18n.t('실제 고구동 실면적 밀집 — 전력/IR 우선 점검 구역')
      severity = 'high'
    }

    picked.push({
      rank: picked.length + 1,
      xUm: Math.round((x0 + centerBx * binUmW) * 10) / 10,
      yUm: Math.round((y0 + centerBy * binUmH) * 10) / 10,
      bboxUm: [
        Math.round((x0 + minBx * binUmW) * 10) / 10,
        Math.round((y0 + minBy * binUmH) * 10) / 10,
        Math.round((x0 + (maxBx + 1) * binUmW) * 10) / 10,
        Math.round((y0 + (maxBy + 1) * binUmH) * 10) / 10,
      ],
      sub1xPct,
      d1d3Pct,
      d4PlusPct,
      d8PlusPct,
      cellUtilPct,
      d4AreaDensityPct,
      powerLoadPct,
      meanX,
      lvtPct,
      deltaD4Pct,
      modulePowerMw,
      ratioToMean,
      scoreLabel,
      modulePath,
      moduleTopBins,
      reasonTag,
      actionHint,
      severity,
    })
  }

  return picked
}

export function sortDriveModuleRankings(
  rankings: readonly DriveModuleRanking[],
  sortMode: DriveModuleSortMode,
): DriveModuleRanking[] {
  const copy = [...rankings]
  if (sortMode === 'power') {
    copy.sort((a, b) =>
      (b.powerMw ?? -1) - (a.powerMw ?? -1)
      || b.d4AreaUm2 - a.d4AreaUm2
      || b.d4PlusPct - a.d4PlusPct,
    )
  } else if (sortMode === 'ratio') {
    copy.sort((a, b) =>
      b.d4PlusPct - a.d4PlusPct
      || (b.d8PlusPct ?? -1) - (a.d8PlusPct ?? -1)
      || b.d4AreaUm2 - a.d4AreaUm2,
    )
  } else {
    copy.sort((a, b) =>
      b.d4AreaUm2 - a.d4AreaUm2
      || (b.powerMw ?? -1) - (a.powerMw ?? -1)
      || b.d4PlusPct - a.d4PlusPct,
    )
  }
  return copy
}

export function computeDriveModuleRankings(
  scene: FloorplanScene,
  metrics: FloorplanMetricsData | null | undefined,
  focusBucket: DriveFocusBucket,
  sub1xBins: Float32Array | null,
  d1d3Bins: Float32Array | null,
  d4PlusBins: Float32Array | null,
  d8PlusBins: Float32Array | null,
  meanXBins: Float32Array | null,
  cols: number,
  rows: number,
  parseFinitePctFn: (raw: unknown) => number | null,
  extra?: {
    lvtBins?: Float32Array | null
    ppaContext?: FloorplanPpaContext | null
    vtTargetLvtPct?: number | null
  },
): DriveModuleRanking[] {
  const regionByPath = new Map<string, FloorplanScene['module_regions'][number]>()
  const regionByLower = new Map<string, FloorplanScene['module_regions'][number]>()
  for (const mr of scene.module_regions || []) {
    const clean = normalizeHierPath(mr.hier_path)
    if (!clean || clean === '(top)') continue
    regionByPath.set(clean, mr)
    regionByLower.set(clean.toLowerCase(), mr)
  }

  const rootPrefix = normalizeHierPath(metrics?.root_path)
  const stripRoot = (rawPath: string) => stripHierRootPrefix(rawPath, rootPrefix)

  const findRegion = (rawPath: string) => {
    const clean = normalizeHierPath(rawPath)
    if (regionByPath.has(clean)) return regionByPath.get(clean)!
    if (regionByLower.has(clean.toLowerCase())) return regionByLower.get(clean.toLowerCase())!
    const stripped = stripRoot(clean)
    if (stripped !== clean) {
      if (regionByPath.has(stripped)) return regionByPath.get(stripped)!
      if (regionByLower.has(stripped.toLowerCase())) return regionByLower.get(stripped.toLowerCase())!
    }
    return null
  }

  const deltaByLower = new Map<string, { mw: number | null; pct: number | null }>()
  for (const d of extra?.ppaContext?.per_hier_deltas || []) {
    const k = stripRoot(d.path || '').toLowerCase()
    if (!k) continue
    deltaByLower.set(k, {
      mw: parseFiniteNum(d.power_delta_mw),
      pct: parseFiniteNum(d.power_delta_pct),
    })
  }

  const rootRich = extractCsvDriveRich(metrics?.root?.drive, parseFinitePctFn)
  const rootLogicArea = parsePositiveNum(metrics?.root?.area?.logic_area)
    ?? parsePositiveNum(metrics?.root?.area?.total_area)
    ?? parsePositiveNum(scene.stats?.std_cell_area_um2)
    ?? 0
  const rootPowerMw = parsePositiveNum(metrics?.root?.power?.total_mw)
    ?? parsePositiveNum(metrics?.root?.power?.logic_mw)
    ?? 0
  const rootLvtPct = extractCsvLvtPct(metrics?.root?.vth, parseFinitePctFn)
  const lvtCutPct = (typeof extra?.vtTargetLvtPct === 'number' && Number.isFinite(extra.vtTargetLvtPct) && extra.vtTargetLvtPct >= 1)
    ? extra.vtTargetLvtPct
    : Math.max(20, Math.min(50, (rootLvtPct ?? 25) * 1.15))

  interface RawModuleRow {
    path: string
    shortName: string
    sub1xPct: number
    d1d3Pct: number
    d4PlusPct: number
    d8PlusPct: number | null
    meanX: number
    logicArea: number
    d4AreaUm2: number
    lvtPct: number | null
    powerMw: number | null
    powerDeltaMw: number | null
    powerDeltaPct: number | null
    topBins: [string, number][]
    cxUm: number | null
    cyUm: number | null
    bboxUm: [number, number, number, number] | null
    source: 'csv' | 'def_spatial'
  }

  const rawRows: RawModuleRow[] = []

  const instances = metrics?.instances || []
  for (const inst of instances) {
    if (inst.depth === 0) continue
    const rich = extractCsvDriveRich(inst.drive, parseFinitePctFn)
    if (!rich) continue
    const mr = findRegion(inst.path)
    const logicArea = parsePositiveNum(inst.area?.logic_area)
      ?? parsePositiveNum(inst.area?.total_area)
      ?? (mr && mr.area_um2 > 0 ? mr.area_um2 : 0)
    const d4AreaUm2 = logicArea * rich.d4Plus
    const powerMw = parsePositiveNum(inst.power?.total_mw)
      ?? parsePositiveNum(inst.power?.logic_mw)
    const lvtPct = extractCsvLvtPct(inst.vth, parseFinitePctFn)
    const cleanPath = normalizeHierPath(mr?.hier_path || stripRoot(inst.path))
    const deltaRec = deltaByLower.get(cleanPath.toLowerCase()) ?? deltaByLower.get(stripRoot(inst.path).toLowerCase())
    const bboxUm: [number, number, number, number] | null = mr && mr.p90_x > mr.p10_x && mr.p90_y > mr.p10_y
      ? [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y]
      : null
    rawRows.push({
      path: cleanPath,
      shortName: shortModuleName(cleanPath),
      sub1xPct: Math.round(rich.sub1x * 1000) / 10,
      d1d3Pct: Math.round(rich.d1d3 * 1000) / 10,
      d4PlusPct: Math.round(rich.d4Plus * 1000) / 10,
      d8PlusPct: rich.d8Plus !== null ? Math.round(rich.d8Plus * 1000) / 10 : null,
      meanX: Math.round(rich.meanX * 100) / 100,
      logicArea,
      d4AreaUm2,
      lvtPct,
      powerMw: powerMw !== null ? Math.round(powerMw * 100) / 100 : null,
      powerDeltaMw: deltaRec?.mw !== null && deltaRec?.mw !== undefined ? Math.round(deltaRec.mw * 100) / 100 : null,
      powerDeltaPct: deltaRec?.pct !== null && deltaRec?.pct !== undefined ? Math.round(deltaRec.pct * 10) / 10 : null,
      topBins: rich.topBins,
      cxUm: mr ? mr.cx : null,
      cyUm: mr ? mr.cy : null,
      bboxUm,
      source: 'csv',
    })
  }

  const lvtBins = extra?.lvtBins ?? null
  if (rawRows.length === 0 && sub1xBins && d1d3Bins && d4PlusBins && meanXBins && cols > 0 && rows > 0) {
    const [x0, y0, x1, y1] = scene.die_bbox
    const dw = Math.max(1e-6, x1 - x0)
    const dh = Math.max(1e-6, y1 - y0)
    for (const mr of scene.module_regions || []) {
      const clean = normalizeHierPath(mr.hier_path)
      if (!clean || clean === '(top)') continue
      let wSum = 0
      let sSum = 0
      let mSum = 0
      let hSum = 0
      let d8Sum = 0
      let xSum = 0
      let lSum = 0
      if (mr.bins && mr.bins.length > 0) {
        const mg = Math.max(8, mr.bins_grid_size || 32)
        for (const [mx, my, occ] of mr.bins) {
          if (occ <= 0) continue
          const bx = Math.max(0, Math.min(cols - 1, Math.floor(((mx + 0.5) / mg) * cols)))
          const by = Math.max(0, Math.min(rows - 1, Math.floor(((my + 0.5) / mg) * rows)))
          const bi = by * cols + bx
          if (sub1xBins[bi] + d1d3Bins[bi] + d4PlusBins[bi] < 0.01) continue
          sSum += sub1xBins[bi] * occ
          mSum += d1d3Bins[bi] * occ
          hSum += d4PlusBins[bi] * occ
          if (d8PlusBins) d8Sum += d8PlusBins[bi] * occ
          xSum += meanXBins[bi] * occ
          if (lvtBins) lSum += lvtBins[bi] * occ
          wSum += occ
        }
      } else {
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(((mr.cx - x0) / dw) * cols)))
        const by = Math.max(0, Math.min(rows - 1, Math.floor(((mr.cy - y0) / dh) * rows)))
        const bi = by * cols + bx
        if (sub1xBins[bi] + d1d3Bins[bi] + d4PlusBins[bi] >= 0.01) {
          sSum = sub1xBins[bi]
          mSum = d1d3Bins[bi]
          hSum = d4PlusBins[bi]
          if (d8PlusBins) d8Sum = d8PlusBins[bi]
          xSum = meanXBins[bi]
          if (lvtBins) lSum = lvtBins[bi]
          wSum = 1
        }
      }
      if (wSum <= 0) continue
      const hFrac = hSum / wSum
      const modArea = mr.area_um2 > 0 ? mr.area_um2 : Math.max(1, mr.cell_count || 1)
      const deltaRec = deltaByLower.get(clean.toLowerCase())
      const bboxUm: [number, number, number, number] | null = mr.p90_x > mr.p10_x && mr.p90_y > mr.p10_y
        ? [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y]
        : null
      rawRows.push({
        path: clean,
        shortName: shortModuleName(clean),
        sub1xPct: Math.round((sSum / wSum) * 1000) / 10,
        d1d3Pct: Math.round((mSum / wSum) * 1000) / 10,
        d4PlusPct: Math.round(hFrac * 1000) / 10,
        d8PlusPct: d8PlusBins ? Math.round((d8Sum / wSum) * 1000) / 10 : null,
        meanX: Math.round((xSum / wSum) * 100) / 100,
        logicArea: modArea,
        d4AreaUm2: modArea * hFrac,
        lvtPct: lvtBins ? Math.round((lSum / wSum) * 1000) / 10 : null,
        powerMw: null,
        powerDeltaMw: deltaRec?.mw !== null && deltaRec?.mw !== undefined ? Math.round(deltaRec.mw * 100) / 100 : null,
        powerDeltaPct: deltaRec?.pct !== null && deltaRec?.pct !== undefined ? Math.round(deltaRec.pct * 10) / 10 : null,
        topBins: [],
        cxUm: mr.cx,
        cyUm: mr.cy,
        bboxUm,
        source: 'def_spatial',
      })
    }
  }

  if (rawRows.length === 0) return []

  const filteredRows = rawRows.filter(parent => {
    if (parent.logicArea <= 0) return true
    const prefix = `${parent.path}/`
    return !rawRows.some(
      child => child.path.startsWith(prefix) && child.logicArea >= parent.logicArea * 0.94,
    )
  })
  const workingRows = filteredRows.length > 0 ? filteredRows : rawRows

  const topDepthRows = workingRows.filter(r => !workingRows.some(other => r.path.startsWith(`${other.path}/`)))
  const sumTopD4Area = topDepthRows.reduce((acc, r) => acc + r.d4AreaUm2, 0)
  const sumTopArea = topDepthRows.reduce((acc, r) => acc + r.logicArea, 0)
  const sumTopPower = topDepthRows.reduce((acc, r) => acc + (r.powerMw ?? 0), 0)

  const blockTotalD4Area = (rootLogicArea > 0 && rootRich && rootRich.d4Plus > 0)
    ? rootLogicArea * rootRich.d4Plus
    : (sumTopD4Area > 0 ? sumTopD4Area : workingRows.reduce((m, r) => Math.max(m, r.d4AreaUm2), 1))
  const blockTotalArea = rootLogicArea > 0 ? rootLogicArea : (sumTopArea > 0 ? sumTopArea : 1)
  const blockTotalPower = rootPowerMw > 0 ? rootPowerMw : sumTopPower
  const blockPowerDensity = blockTotalPower > 0 && blockTotalArea > 0 ? blockTotalPower / blockTotalArea : 0
  const blockMeanD4Pct = rootRich
    ? rootRich.d4Plus * 100
    : (sumTopArea > 0 ? (sumTopD4Area / sumTopArea) * 100 : 18)

  const enriched: DriveModuleRanking[] = workingRows.map(r => {
    const d4SharePct = blockTotalD4Area > 0
      ? Math.max(0, Math.min(100, Math.round((r.d4AreaUm2 / blockTotalD4Area) * 1000) / 10))
      : 0
    const powerSharePct = r.powerMw !== null && blockTotalPower > 0
      ? Math.max(0, Math.min(100, Math.round((r.powerMw / blockTotalPower) * 1000) / 10))
      : null
    const modPowerDensity = r.powerMw !== null && r.logicArea > 0 ? r.powerMw / r.logicArea : 0

    const isTinyImpact = d4SharePct < 2.0 && (powerSharePct === null || powerSharePct < 1.5)
    const isHighDrive = r.d4PlusPct >= Math.max(15, blockMeanD4Pct * 1.15) || d4SharePct >= 14
    const isUltraDrive = (r.d8PlusPct ?? 0) >= 6
    const isHighLvt = r.lvtPct !== null && r.lvtPct >= lvtCutPct
    const isHighPower = r.powerMw !== null && !isTinyImpact && (
      (powerSharePct !== null && powerSharePct >= 8)
      || (blockPowerDensity > 0 && modPowerDensity >= blockPowerDensity * 1.25)
    )
    const isLowPower = r.powerMw !== null && (
      (powerSharePct !== null && powerSharePct < 3)
      && (isTinyImpact || (blockPowerDensity > 0 && modPowerDensity < blockPowerDensity * 0.75))
    )
    const isRegression = !isTinyImpact && (
      (r.powerDeltaPct !== null && r.powerDeltaPct >= 8)
      || (r.powerDeltaMw !== null && blockTotalPower > 0 && (r.powerDeltaMw / blockTotalPower) >= 0.03)
    )

    let verdict: DrivePowerVerdict = 'normal'
    if (isRegression && isHighDrive) verdict = 'regression'
    else if (isTinyImpact && isHighDrive) verdict = isLowPower ? 'low_toggle' : 'buffer_clock'
    else if (isHighDrive && isHighLvt && !isLowPower) verdict = 'bottleneck'
    else if (isHighDrive && isHighPower) verdict = 'hotspot'
    else if (isUltraDrive && !isLowPower) verdict = 'em_ir'
    else if (isHighDrive && isLowPower) verdict = 'low_toggle'
    else if (!isHighDrive && isHighPower) verdict = 'leak_or_toggle'
    else if (isHighDrive) verdict = 'buffer_clock'

    const meta = DRIVE_POWER_VERDICT_META[verdict]
    return {
      path: r.path,
      shortName: r.shortName,
      sub1xPct: r.sub1xPct,
      d1d3Pct: r.d1d3Pct,
      d4PlusPct: r.d4PlusPct,
      d8PlusPct: r.d8PlusPct,
      meanX: r.meanX,
      logicArea: r.logicArea > 0 ? Math.round(r.logicArea * 10) / 10 : undefined,
      d4AreaUm2: Math.round(r.d4AreaUm2 * 10) / 10,
      d4SharePct,
      lvtPct: r.lvtPct,
      powerMw: r.powerMw,
      powerSharePct,
      powerDeltaMw: r.powerDeltaMw,
      powerDeltaPct: r.powerDeltaPct,
      verdict,
      verdictLabel: meta.shortLabel,
      actionHint: meta.desc,
      topBins: r.topBins,
      cxUm: r.cxUm,
      cyUm: r.cyUm,
      bboxUm: r.bboxUm,
      source: r.source,
    }
  })

  const picked = new Map<string, DriveModuleRanking>()
  const addTop = (list: DriveModuleRanking[], n: number) => {
    for (const item of list.slice(0, n)) {
      if (!picked.has(item.path)) picked.set(item.path, item)
    }
  }
  addTop(sortDriveModuleRankings(enriched, 'impact'), 10)
  if (blockTotalPower > 0) addTop(sortDriveModuleRankings(enriched, 'power'), 8)
  addTop(sortDriveModuleRankings(enriched, 'ratio'), 6)

  const defaultSort: DriveModuleSortMode =
    focusBucket === 'd8_plus' || focusBucket === 'sub1x' || focusBucket === 'mean'
      ? 'ratio'
      : 'impact'
  return sortDriveModuleRankings(Array.from(picked.values()), defaultSort).slice(0, 14)
}
