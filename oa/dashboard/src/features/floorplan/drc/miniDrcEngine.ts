/**
 * Browser-side Geometric Mini-DRC Checker (Section 7.1).
 * Runs in a Web Worker using the user's browser CPU/RAM — does NOT invoke OpenROAD check_drc.
 *
 * Checks 5 pre-routing physical rules that cause downstream P&R / routing DRC violations:
 * 1. Legality: rectilinear die/core polygon Containment (100%) + Non-overlap (area = 0) + hard blockages
 * 2. Channel Width: inter-macro channel >= 10..20um (>= 10x std-cell height) & boundary clearance >= 10um
 * 3. Pocket & Notch: narrow (< c_w) enclosed whitespace pockets + S_notch, S_whitespace, S_pocket, S_alignment
 * 4. Halo & I/O Keepout: halo 2..5um check + boundary I/O pin keepout clearance
 * 5. PDN Grid Alignment: macro origin alignment error == 0 against PDN strap pitch/offset
 */
import type { EditableBlockage, FloorplanScene, MacroOverride, Orient } from '../api/types'
import {
  macroWorldBodyRects,
  macroWorldHaloRects,
  macroWorldPolygon,
  offsetPolygonHalo,
  orientedSize,
  pointInPolygon,
  polygonsOverlap,
  rectInsidePolygonExact,
  rectListsOverlap,
} from '../api/geometry'
import type { DrcMessage } from './drcMessage'

export type MiniDrcRuleId =
  | 'legality_containment'
  | 'legality_overlap'
  | 'legality_blockage'
  | 'channel_width'
  | 'pocket_notch'
  | 'halo_io_keepout'
  | 'pdn_grid_snap'

export interface MiniDrcViolation {
  id: string
  rule: MiniDrcRuleId
  severity: 'error' | 'warning'
  message: DrcMessage
  targets: string[]
  bbox: [number, number, number, number]
}

export interface MiniDrcPdnSpec {
  pitchXUm?: number | null
  pitchYUm?: number | null
  offsetXUm?: number
  offsetYUm?: number
}

export interface MiniDrcConfig {
  minChannelUm: number
  minBoundaryGapUm: number
  minHaloUm: number
  ioKeepoutUm: number
  /** Default false: DEF hard blockages are primarily std-cell keepouts and do not fail macro legality unless enabled. */
  respectBlockages?: boolean
  pdn?: MiniDrcPdnSpec | null
}

export interface MiniDrcReport {
  legalityPass: boolean
  errorCount: number
  warningCount: number
  countsByRule: Record<MiniDrcRuleId, number>
  scores: {
    notchScore: number
    whitespaceScore: number
    pocketScore: number
    alignmentScore: number
    compositeScore: number
    coreOpenPct: number
    pocketAreaRatio: number
  }
  violations: MiniDrcViolation[]
  pocketBoxes: [number, number, number, number][]
  elapsedMs: number
}

export interface MiniDrcWorkerInput {
  scene: FloorplanScene
  overrides: MacroOverride[]
  userBlockages: EditableBlockage[]
  config: MiniDrcConfig
}

const EPS = 0.02

function rectsOverlap(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  return a[0] < b[2] - EPS && a[2] > b[0] + EPS && a[1] < b[3] - EPS && a[3] > b[1] + EPS
}

function modError(val: number, offset: number, pitch: number): number {
  const rem = (((val - offset) % pitch) + pitch) % pitch
  return Math.min(rem, pitch - rem)
}

export function runBrowserMiniDrc(input: MiniDrcWorkerInput): MiniDrcReport {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const { scene, overrides, userBlockages, config } = input
  const ovMap = new Map<string, MacroOverride>()
  for (const ov of overrides) ovMap.set(ov.inst_name, ov)

  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const diePoly: [number, number][] = scene.die_polygon.length >= 3
    ? scene.die_polygon
    : [[dx0, dy0], [dx1, dy0], [dx1, dy1], [dx0, dy1]]
  const cw = Math.max(1, dx1 - dx0)
  const ch = Math.max(1, dy1 - dy0)

  const countsByRule: Record<MiniDrcRuleId, number> = {
    legality_containment: 0,
    legality_overlap: 0,
    legality_blockage: 0,
    channel_width: 0,
    pocket_notch: 0,
    halo_io_keepout: 0,
    pdn_grid_snap: 0,
  }
  const violations: MiniDrcViolation[] = []
  let vid = 0
  const pushViolation = (
    rule: MiniDrcRuleId,
    severity: 'error' | 'warning',
    message: DrcMessage,
    targets: string[],
    bbox: [number, number, number, number],
  ) => {
    countsByRule[rule] += 1
    if (violations.length < 300) {
      violations.push({ id: `drc_${++vid}`, rule, severity, message, targets, bbox })
    }
  }

  // Resolve hard blockages (only checked when config.respectBlockages is explicitly enabled)
  const hardBlockages: { name: string; bbox: [number, number, number, number]; pts: [number, number][] }[] = []
  if (config.respectBlockages) {
    const deletedKeys = new Set(userBlockages.filter(b => b.deleted && b.source_key).map(b => b.source_key!))
    const editedKeys = new Set(userBlockages.filter(b => !b.deleted && b.source_key).map(b => b.source_key!))
    for (let idx = 0; idx < scene.regions.length; idx++) {
      const reg = scene.regions[idx]
      const srcKey = `def:${idx}:${reg.name || reg.kind}`
      if (deletedKeys.has(srcKey) || editedKeys.has(srcKey)) continue
      if (reg.kind === 'blockage' && reg.points.length >= 3) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        for (const [px, py] of reg.points) {
          if (px < x0) x0 = px
          if (py < y0) y0 = py
          if (px > x1) x1 = px
          if (py > y1) y1 = py
        }
        hardBlockages.push({ name: reg.name, bbox: [x0, y0, x1, y1], pts: reg.points })
      }
    }
    for (const blk of userBlockages) {
      if (!blk.deleted && blk.kind === 'blockage' && blk.points.length >= 3) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        for (const [px, py] of blk.points) {
          if (px < x0) x0 = px
          if (py < y0) y0 = py
          if (px > x1) x1 = px
          if (py > y1) y1 = py
        }
        hardBlockages.push({ name: blk.name, bbox: [x0, y0, x1, y1], pts: blk.points })
      }
    }
  }

  interface EffMacro {
    name: string
    x: number
    y: number
    ow: number
    oh: number
    orient: Orient
    halo: [number, number, number, number]
    body: [number, number, number, number]
    haloBox: [number, number, number, number]
    isPoly: boolean
    worldPoly: [number, number][]
    haloPoly: [number, number][]
    bodyRects: [number, number, number, number][] | null
    haloRects: [number, number, number, number][] | null
  }
  const placed: EffMacro[] = []

  for (const m of scene.macros) {
    const ov = ovMap.get(m.inst_name)
    if (ov?.unplaced) continue
    const x = ov ? ov.llx : m.llx
    const y = ov ? ov.lly : m.lly
    const orient: Orient = ov ? ov.orient : m.orient
    const halo: [number, number, number, number] = ov?.halo_um ?? m.halo_um
    const [ow, oh] = orientedSize(m.width, m.height, orient)
    const body: [number, number, number, number] = [x, y, x + ow, y + oh]
    const haloBox: [number, number, number, number] = [x - halo[0], y - halo[1], x + ow + halo[2], y + oh + halo[3]]
    const effM = { ...m, llx: x, lly: y, orient, halo_um: halo }
    const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
    const worldPoly = macroWorldPolygon(effM)
    const hasHalo = halo.some(v => v > 0)
    const haloPoly: [number, number][] = isPoly
      ? (hasHalo ? offsetPolygonHalo(worldPoly, halo) : worldPoly)
      : [[haloBox[0], haloBox[1]], [haloBox[2], haloBox[1]], [haloBox[2], haloBox[3]], [haloBox[0], haloBox[3]]]
    const bodyRects = macroWorldBodyRects(effM)
    const haloRects = macroWorldHaloRects(effM, true)
    placed.push({ name: m.inst_name, x, y, ow, oh, orient, halo, body, haloBox, isPoly, worldPoly, haloPoly, bodyRects, haloRects })
  }

  // 1. Containment, Hard Blockage, Halo minimum, I/O Keepout, PDN Snap
  const chMin = Math.max(4, config.minChannelUm || 15)
  const bMin = Math.max(0, config.minBoundaryGapUm || 10)
  const haloMin = Math.max(0, config.minHaloUm || 2)
  const ioKeep = Math.max(0, config.ioKeepoutUm || 10)

  for (const m of placed) {
    const insideOk = m.bodyRects
      ? m.bodyRects.every(r => rectInsidePolygonExact(r, diePoly, EPS))
      : m.worldPoly.every(([px, py]) => pointInPolygon(px, py, diePoly, true, EPS))
    if (!insideOk) {
      pushViolation('legality_containment', 'error', { id: 'containment', values: { name: m.name } }, [m.name], m.body)
    }
    for (const blk of hardBlockages) {
      if (rectsOverlap(m.body, blk.bbox)) {
        let hit = false
        if (m.isPoly) {
          hit = polygonsOverlap(m.worldPoly, blk.pts, EPS)
        } else if (blk.pts.length <= 4) {
          hit = true
        } else {
          const rectPoly: [number, number][] = [
            [m.body[0], m.body[1]], [m.body[2], m.body[1]], [m.body[2], m.body[3]], [m.body[0], m.body[3]],
          ]
          hit = polygonsOverlap(rectPoly, blk.pts, EPS)
        }
        if (hit) {
          pushViolation('legality_blockage', 'error', { id: 'hardBlockage', values: { name: m.name, name2: blk.name } }, [m.name, blk.name], m.body)
        }
      }
    }
    // Halo minimum check (2~5um recommendation)
    const minH = Math.min(m.halo[0], m.halo[1], m.halo[2], m.halo[3])
    if (haloMin > 0 && minH < haloMin - EPS) {
      pushViolation('halo_io_keepout', 'warning', { id: 'smallHalo', values: { name: m.name, minH: minH.toFixed(1), haloMin } }, [m.name], m.haloBox)
    }
    // Core boundary sliver check (narrow non-flush gap < bMin)
    const edgeGaps = [m.body[0] - dx0, dx1 - m.body[2], m.body[1] - dy0, dy1 - m.body[3]]
    for (const g of edgeGaps) {
      if (g > 1.0 && g < bMin - EPS) {
        pushViolation('channel_width', 'warning', { id: 'boundaryGap', values: { name: m.name, value: g.toFixed(1), bMin } }, [m.name], m.body)
        break
      }
    }
    // I/O keepout check
    if (ioKeep > 0 && scene.pins.length > 0) {
      const checkRects = m.bodyRects ?? [m.body]
      for (const pin of scene.pins) {
        let minD = Infinity
        for (const r of checkRects) {
          const dx = pin.x < r[0] ? r[0] - pin.x : pin.x > r[2] ? pin.x - r[2] : 0
          const dy = pin.y < r[1] ? r[1] - pin.y : pin.y > r[3] ? pin.y - r[3] : 0
          if (dx + dy < minD) minD = dx + dy
        }
        if (minD < ioKeep - EPS) {
          pushViolation('halo_io_keepout', 'warning', { id: 'ioKeepout', values: { name: m.name, name2: pin.name, ioKeep } }, [m.name, pin.name], m.body)
          break
        }
      }
    }
    // PDN Power-Strap Grid Snap alignment
    if (config.pdn) {
      const px = config.pdn.pitchXUm ?? 0
      const py = config.pdn.pitchYUm ?? 0
      const ox = config.pdn.offsetXUm ?? 0
      const oy = config.pdn.offsetYUm ?? 0
      const errX = px > 1e-4 ? modError(m.x, ox, px) : 0
      const errY = py > 1e-4 ? modError(m.y, oy, py) : 0
      if (errX > 0.05 || errY > 0.05) {
        pushViolation(
          'pdn_grid_snap',
          'warning',
          { id: 'pdnGrid', values: { name: m.name, errX: errX.toFixed(2), errY: errY.toFixed(2) } },
          [m.name],
          m.body,
        )
      }
    }
  }

  // 2. Pairwise Macro Overlap & Channel Width (exact polygon/sub-rect support for complex Analog IPs)
  for (let i = 0; i < placed.length; i++) {
    const a = placed[i]
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j]
      const bodyOv = rectsOverlap(a.body, b.body) && (
        !(a.isPoly || b.isPoly)
        || (a.bodyRects && b.bodyRects ? rectListsOverlap(a.bodyRects, b.bodyRects, EPS) : polygonsOverlap(a.worldPoly, b.worldPoly, EPS))
      )
      const haloOv = !bodyOv && rectsOverlap(a.haloBox, b.haloBox) && (
        !(a.isPoly || b.isPoly)
        || (a.haloRects && b.haloRects ? rectListsOverlap(a.haloRects, b.haloRects, EPS) : polygonsOverlap(a.haloPoly, b.haloPoly, EPS))
      )
      if (bodyOv) {
        const inter: [number, number, number, number] = [
          Math.max(a.body[0], b.body[0]), Math.max(a.body[1], b.body[1]),
          Math.min(a.body[2], b.body[2]), Math.min(a.body[3], b.body[3]),
        ]
        pushViolation('legality_overlap', 'error', { id: 'bodyOverlap', values: { name: a.name, name2: b.name } }, [a.name, b.name], inter)
      } else if (haloOv) {
        const inter: [number, number, number, number] = [
          Math.max(a.haloBox[0], b.haloBox[0]), Math.max(a.haloBox[1], b.haloBox[1]),
          Math.min(a.haloBox[2], b.haloBox[2]), Math.min(a.haloBox[3], b.haloBox[3]),
        ]
        pushViolation('legality_overlap', 'error', { id: 'haloOverlap', values: { name: a.name, name2: b.name } }, [a.name, b.name], inter)
      } else {
        const aRects = a.bodyRects ?? [a.body]
        const bRects = b.bodyRects ?? [b.body]
        let minGap = Infinity
        for (const ar of aRects) {
          for (const br of bRects) {
            const xOv = ar[0] < br[2] - EPS && ar[2] > br[0] + EPS
            const yOv = ar[1] < br[3] - EPS && ar[3] > br[1] + EPS
            const gapX = ar[2] < br[0] ? br[0] - ar[2] : br[2] < ar[0] ? ar[0] - br[2] : 0
            const gapY = ar[3] < br[1] ? br[1] - ar[3] : br[3] < ar[1] ? ar[1] - br[3] : 0
            const g = yOv && !xOv ? gapX : xOv && !yOv ? gapY : Infinity
            if (g < minGap) minGap = g
          }
        }
        const abutTol = Math.max(2, a.halo[0] + b.halo[2]) + 0.5
        if (minGap > abutTol && minGap < chMin - EPS) {
          const box: [number, number, number, number] = [
            Math.min(a.body[0], b.body[0]), Math.min(a.body[1], b.body[1]),
            Math.max(a.body[2], b.body[2]), Math.max(a.body[3], b.body[3]),
          ]
          pushViolation('channel_width', 'warning', { id: 'narrowChannel', values: { minGap: minGap.toFixed(1), chMin, name: a.name, name2: b.name } }, [a.name, b.name], box)
        }
      }
    }
  }

  // 3. 2D Occupancy Grid (48x48) for Whitespace, Pocket, and Notch Silhouette Scores
  const G = 48
  const gdx = cw / G
  const gdy = ch / G
  const grid = new Uint8Array(G * G) // 0=outside, 1=free, 2=occupied
  let coreCells = 0
  let freeCells = 0
  for (let gy = 0; gy < G; gy++) {
    const py = dy0 + (gy + 0.5) * gdy
    for (let gx = 0; gx < G; gx++) {
      const px = dx0 + (gx + 0.5) * gdx
      if (!pointInPolygon(px, py, diePoly, true, 0.05)) continue
      coreCells++
      let occ = false
      for (const m of placed) {
        if (px < m.haloBox[0] || px > m.haloBox[2] || py < m.haloBox[1] || py > m.haloBox[3]) continue
        if (m.isPoly) {
          if (m.haloRects) {
            if (m.haloRects.some(r => px >= r[0] && px <= r[2] && py >= r[1] && py <= r[3])) { occ = true; break }
          } else if (pointInPolygon(px, py, m.haloPoly, true, 0.02)) {
            occ = true; break
          }
        } else {
          occ = true
          break
        }
      }
      if (!occ) {
        for (const blk of hardBlockages) {
          if (px >= blk.bbox[0] && px <= blk.bbox[2] && py >= blk.bbox[1] && py <= blk.bbox[3]) {
            occ = true
            break
          }
        }
      }
      if (occ) {
        grid[gy * G + gx] = 2
      } else {
        grid[gy * G + gx] = 1
        freeCells++
      }
    }
  }

  // Largest connected component + narrow pocket cells
  const vis = new Uint8Array(G * G)
  let largestCc = 0
  const queue = new Int32Array(G * G)
  for (let i = 0; i < G * G; i++) {
    if (grid[i] !== 1 || vis[i]) continue
    let head = 0, tail = 0
    queue[tail++] = i
    vis[i] = 1
    while (head < tail) {
      const u = queue[head++]
      const ux = u % G, uy = (u / G) | 0
      if (ux > 0 && grid[u - 1] === 1 && !vis[u - 1]) { vis[u - 1] = 1; queue[tail++] = u - 1 }
      if (ux + 1 < G && grid[u + 1] === 1 && !vis[u + 1]) { vis[u + 1] = 1; queue[tail++] = u + 1 }
      if (uy > 0 && grid[u - G] === 1 && !vis[u - G]) { vis[u - G] = 1; queue[tail++] = u - G }
      if (uy + 1 < G && grid[u + G] === 1 && !vis[u + G]) { vis[u + G] = 1; queue[tail++] = u + G }
    }
    if (tail > largestCc) largestCc = tail
  }

  const minRunX = Math.max(1, Math.ceil(chMin / gdx))
  const minRunY = Math.max(1, Math.ceil(chMin / gdy))
  const hRun = new Uint16Array(G * G)
  const vRun = new Uint16Array(G * G)
  for (let gy = 0; gy < G; gy++) {
    let gx = 0
    while (gx < G) {
      if (grid[gy * G + gx] !== 1) { gx++; continue }
      const s = gx
      while (gx < G && grid[gy * G + gx] === 1) gx++
      const r = gx - s
      for (let x = s; x < gx; x++) hRun[gy * G + x] = r
    }
  }
  for (let gx = 0; gx < G; gx++) {
    let gy = 0
    while (gy < G) {
      if (grid[gy * G + gx] !== 1) { gy++; continue }
      const s = gy
      while (gy < G && grid[gy * G + gx] === 1) gy++
      const r = gy - s
      for (let y = s; y < gy; y++) vRun[y * G + gx] = r
    }
  }

  let pocketCells = 0
  const pocketMask = new Uint8Array(G * G)
  for (let i = 0; i < G * G; i++) {
    if (grid[i] === 1 && (hRun[i] < minRunX || vRun[i] < minRunY)) {
      pocketCells++
      pocketMask[i] = 1
    }
  }

  // Group pocket cells into compact highlight boxes
  const pocketBoxes: [number, number, number, number][] = []
  const pVis = new Uint8Array(G * G)
  for (let i = 0; i < G * G; i++) {
    if (!pocketMask[i] || pVis[i]) continue
    let head = 0, tail = 0
    queue[tail++] = i
    pVis[i] = 1
    let minX = G, minY = G, maxX = 0, maxY = 0
    while (head < tail) {
      const u = queue[head++]
      const ux = u % G, uy = (u / G) | 0
      if (ux < minX) minX = ux
      if (uy < minY) minY = uy
      if (ux > maxX) maxX = ux
      if (uy > maxY) maxY = uy
      if (ux > 0 && pocketMask[u - 1] && !pVis[u - 1]) { pVis[u - 1] = 1; queue[tail++] = u - 1 }
      if (ux + 1 < G && pocketMask[u + 1] && !pVis[u + 1]) { pVis[u + 1] = 1; queue[tail++] = u + 1 }
      if (uy > 0 && pocketMask[u - G] && !pVis[u - G]) { pVis[u - G] = 1; queue[tail++] = u - G }
      if (uy + 1 < G && pocketMask[u + G] && !pVis[u + G]) { pVis[u + G] = 1; queue[tail++] = u + G }
    }
    if (tail >= 2 && pocketBoxes.length < 24) {
      const pbox: [number, number, number, number] = [
        dx0 + minX * gdx, dy0 + minY * gdy,
        dx0 + (maxX + 1) * gdx, dy0 + (maxY + 1) * gdy,
      ]
      pocketBoxes.push(pbox)
      pushViolation('pocket_notch', 'warning', { id: 'narrowPocket', values: { pbox: (pbox[2] - pbox[0]).toFixed(1), pbox2: (pbox[3] - pbox[1]).toFixed(1) } }, [], pbox)
    }
  }

  // S_notch silhouette scan
  let notchAreaSum = 0
  const scanProf = (prof: Float64Array, stepLen: number) => {
    let i = 1
    while (i + 1 < prof.length) {
      if (prof[i] > 0) {
        let lMax = 0, rMax = 0
        for (let k = Math.max(0, i - 4); k < i; k++) if (prof[k] > lMax) lMax = prof[k]
        for (let k = i + 1; k < Math.min(prof.length, i + 5); k++) if (prof[k] > rMax) rMax = prof[k]
        const flank = Math.min(lMax, rMax)
        if (flank > prof[i] + 0.5 * chMin) {
          const s = i
          let dSum = 0
          while (i + 1 < prof.length && prof[i] < flank - 0.25 * chMin) {
            dSum += flank - prof[i]
            i++
          }
          const span = (i - s) * stepLen
          const avgD = dSum / Math.max(1, i - s)
          if (span >= 0.35 * chMin && avgD >= 0.35 * chMin) notchAreaSum += avgD * span
          continue
        }
      }
      i++
    }
  }
  const lProf = new Float64Array(G), rProf = new Float64Array(G)
  const bProf = new Float64Array(G), tProf = new Float64Array(G)
  for (let gy = 0; gy < G; gy++) {
    for (let gx = 0; gx < G / 2; gx++) if (grid[gy * G + gx] === 2) lProf[gy] = (gx + 1) * gdx
    for (let gx = G - 1; gx >= G / 2; gx--) if (grid[gy * G + gx] === 2) rProf[gy] = (G - gx) * gdx
  }
  for (let gx = 0; gx < G; gx++) {
    for (let gy = 0; gy < G / 2; gy++) if (grid[gy * G + gx] === 2) bProf[gx] = (gy + 1) * gdy
    for (let gy = G - 1; gy >= G / 2; gy--) if (grid[gy * G + gx] === 2) tProf[gx] = (G - gy) * gdy
  }
  scanProf(lProf, gdy)
  scanProf(rProf, gdy)
  scanProf(bProf, gdx)
  scanProf(tProf, gdx)

  const lTotal = Math.max(1, 2 * (cw + ch))
  const notchScore = Math.max(0, Math.min(1, 1 - notchAreaSum / (lTotal * 2 * chMin)))
  const pocketAreaRatio = freeCells > 0 ? pocketCells / freeCells : 1
  const pocketScore = Math.max(0, Math.min(1, 1 - pocketAreaRatio))
  const ccRatio = freeCells > 0 ? largestCc / freeCells : 0
  const whitespaceScore = Math.max(0, Math.min(1, 0.65 * ccRatio + 0.35 * pocketScore))

  let boundSum = 0, alignSum = 0
  const band = Math.max(chMin * 2, Math.min(cw, ch) * 0.25)
  for (let i = 0; i < placed.length; i++) {
    const b = placed[i].body
    const dEdge = Math.max(0, Math.min(b[0] - dx0, dx1 - b[2], b[1] - dy0, dy1 - b[3]))
    if (dEdge <= band) boundSum += 1 - Math.min(1, dEdge / band) * 0.35
    let peer = placed.length <= 1
    for (let j = 0; j < placed.length && !peer; j++) {
      if (i === j) continue
      const ob = placed[j].body
      if (Math.abs(b[0] - ob[0]) < 1 || Math.abs(b[2] - ob[2]) < 1 || Math.abs(b[1] - ob[1]) < 1 || Math.abs(b[3] - ob[3]) < 1) {
        peer = true
      }
    }
    if (peer) alignSum += 1
  }
  const nM = Math.max(1, placed.length)
  const alignmentScore = Math.max(0, Math.min(1, 0.55 * (boundSum / nM) + 0.45 * (alignSum / nM)))
  const compositeScore = Math.max(0, Math.min(1, 0.25 * notchScore + 0.30 * whitespaceScore + 0.25 * pocketScore + 0.20 * alignmentScore))
  const coreOpenPct = coreCells > 0 ? (100 * freeCells) / coreCells : 0

  const errorCount = countsByRule.legality_containment + countsByRule.legality_overlap + countsByRule.legality_blockage
  const warningCount = countsByRule.channel_width + countsByRule.pocket_notch + countsByRule.halo_io_keepout + countsByRule.pdn_grid_snap
  const elapsedMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) / 10

  return {
    legalityPass: errorCount === 0,
    errorCount,
    warningCount,
    countsByRule,
    scores: {
      notchScore: Math.round(notchScore * 1000) / 1000,
      whitespaceScore: Math.round(whitespaceScore * 1000) / 1000,
      pocketScore: Math.round(pocketScore * 1000) / 1000,
      alignmentScore: Math.round(alignmentScore * 1000) / 1000,
      compositeScore: Math.round(compositeScore * 1000) / 1000,
      coreOpenPct: Math.round(coreOpenPct * 10) / 10,
      pocketAreaRatio: Math.round(pocketAreaRatio * 1000) / 1000,
    },
    violations,
    pocketBoxes,
    elapsedMs,
  }
}
