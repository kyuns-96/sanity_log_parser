/** Multi-tier corner macro packing solver, ruler endpoint resolver, and grid hotspot detector. */
import { macroWorldPolygon, offsetPolygonHalo, orientedSize, pointInPolygon, polygonsOverlap, type EditableBlockage, type EffectiveMacroBox, type FloorplanScene, type Orient } from '../floorplanApi'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'
import { type RulerEndpointSpec, type SandboxPackCorner, type SandboxPackFlow } from '../floorplanCommandSchema'
import { findMatchingMacros, macroBoundsOf } from './engineTypesAndMatchers'

/* -------------------------------------------------------------------------- */
/* Multi-Tier Corner Macro Packing Solver (`sandbox.pack_grid`)               */
/* -------------------------------------------------------------------------- */

export interface PackPlacement {
  inst_name: string
  llx: number
  lly: number
  ow: number
  oh: number
  orient: Orient
  halo_um: [number, number, number, number]
  tierIndex: number
}

export interface PackGridResult {
  placements: PackPlacement[]
  tiersUsed: number
  preferredTiers: number
  maxTiers: number
  expandedFromPreferred: boolean
  fitsInDie: boolean
  overflowCount: number
  bbox: [number, number, number, number]
  avoidedObstacles: {
    macros: number
    blockages: number
    dieNotch: boolean
  }
}

export interface PackObstacle {
  source: 'macro' | 'blockage'
  key: string
  bx0: number
  by0: number
  bx1: number
  by1: number
  hx0: number
  hy0: number
  hx1: number
  hy1: number
  isPoly: boolean
  poly?: [number, number][]
}

export function computeMultiTierPacking(
  macros: EffectiveMacroBox[],
  scene: FloorplanScene,
  obstacles: EffectiveMacroBox[],
  opts: {
    corner: SandboxPackCorner
    flow?: SandboxPackFlow
    gapXUm: number
    gapYUm: number
    obstacleGapXUm: number
    obstacleGapYUm: number
    marginUm: number
    explicitMargin: boolean
    tiers: number
    maxTiers: number
    sortBy: 'width_desc' | 'height_desc' | 'area_desc' | 'name'
    respectHalo: boolean
    userBlockages?: readonly EditableBlockage[]
  },
): PackGridResult {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dieW = Math.max(1, dx1 - dx0)
  const dieH = Math.max(1, dy1 - dy0)
  const hasPolyDie = scene.die_polygon.length > 4

  const flow: SandboxPackFlow = opts.flow
    ?? (opts.corner === 'top' || opts.corner === 'bottom' ? 'row_first' : 'column_first')

  const xGrowDir: 1 | -1 =
    opts.corner === 'bottom_right' || opts.corner === 'top_right' || opts.corner === 'right' ? -1 : 1
  const yGrowDir: 1 | -1 =
    opts.corner === 'top_left' || opts.corner === 'top_right' || opts.corner === 'top' ? -1 : 1

  const items = macros.map(m => {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const [hl, hb, hr, ht] = opts.respectHalo ? m.halo_um : [0, 0, 0, 0]
    return { m, ow, oh, hl, hb, hr, ht }
  })

  items.sort((a, b) => {
    if (opts.sortBy === 'name') {
      return a.m.inst_name.localeCompare(b.m.inst_name, undefined, { numeric: true })
    }
    if (opts.sortBy === 'width_desc') {
      const diff = b.ow - a.ow
      if (Math.abs(diff) > 0.01) return diff
    } else if (opts.sortBy === 'height_desc') {
      const diff = b.oh - a.oh
      if (Math.abs(diff) > 0.01) return diff
    } else {
      const diff = b.ow * b.oh - a.ow * a.oh
      if (Math.abs(diff) > 0.01) return diff
    }
    return a.m.inst_name.localeCompare(b.m.inst_name, undefined, { numeric: true })
  })

  const maxItemW = Math.max(...items.map(i => i.ow))
  const maxItemH = Math.max(...items.map(i => i.oh))
  const marginX = opts.explicitMargin
    ? opts.marginUm
    : Math.min(opts.marginUm, Math.max(0, (dieW - maxItemW) * 0.45))
  const marginY = opts.explicitMargin
    ? opts.marginUm
    : Math.min(opts.marginUm, Math.max(0, (dieH - maxItemH) * 0.45))

  const usableMinX = dx0 + marginX
  const usableMaxX = dx1 - marginX
  const usableMinY = dy0 + marginY
  const usableMaxY = dy1 - marginY

  // Build unified obstacle list: (1) placed non-moving / locked macros + halos/polygons, (2) active hard placement blockages
  const obsList: PackObstacle[] = []
  for (const o of obstacles) {
    if (o.unplaced) continue
    const [ow, oh] = orientedSize(o.width, o.height, o.orient)
    const [hl, hb, hr, ht] = opts.respectHalo ? o.halo_um : [0, 0, 0, 0]
    const isPoly = Boolean(o.polygon && o.polygon.length >= 3)
    const worldPoly = isPoly ? macroWorldPolygon(o) : undefined
    const haloPoly = isPoly && worldPoly
      ? (opts.respectHalo && (hl > 0 || hb > 0 || hr > 0 || ht > 0) ? offsetPolygonHalo(worldPoly, o.halo_um) : worldPoly)
      : undefined
    obsList.push({
      source: 'macro',
      key: `m:${o.inst_name}`,
      bx0: o.llx,
      by0: o.lly,
      bx1: o.llx + ow,
      by1: o.lly + oh,
      hx0: o.llx - hl,
      hy0: o.lly - hb,
      hx1: o.llx + ow + hr,
      hy1: o.lly + oh + ht,
      isPoly,
      poly: haloPoly,
    })
  }
  const activeBlockages = resolveEffectiveBlockages(scene.regions, opts.userBlockages).active
  for (let rIdx = 0; rIdx < activeBlockages.length; rIdx++) {
    const reg = activeBlockages[rIdx]
    if (reg.kind !== 'blockage') continue
    if (!reg.points || reg.points.length < 3) continue
    let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity
    for (const [px, py] of reg.points) {
      if (px < rx0) rx0 = px
      if (py < ry0) ry0 = py
      if (px > rx1) rx1 = px
      if (py > ry1) ry1 = py
    }
    if (rx1 - rx0 < 0.05 || ry1 - ry0 < 0.05) continue
    const isPoly = reg.points.length > 4
    obsList.push({
      source: 'blockage',
      key: `b:${reg.name || rIdx}`,
      bx0: rx0,
      by0: ry0,
      bx1: rx1,
      by1: ry1,
      hx0: rx0,
      hy0: ry0,
      hx1: rx1,
      hy1: ry1,
      isPoly,
      poly: isPoly ? reg.points : undefined,
    })
  }

  const diePolyXs = hasPolyDie ? Array.from(new Set(scene.die_polygon.map(p => p[0]))).sort((a, b) => a - b) : []
  const diePolyYs = hasPolyDie ? Array.from(new Set(scene.die_polygon.map(p => p[1]))).sort((a, b) => a - b) : []

  const isInsideDie = (llx: number, lly: number, ow: number, oh: number): boolean => {
    if (llx < usableMinX - 0.01 || llx + ow > usableMaxX + 0.01) return false
    if (lly < usableMinY - 0.01 || lly + oh > usableMaxY + 0.01) return false
    if (!hasPolyDie) return true
    const corners: [number, number][] = [
      [llx, lly],
      [llx + ow, lly],
      [llx + ow, lly + oh],
      [llx, lly + oh],
    ]
    return corners.every(([px, py]) => pointInPolygon(px, py, scene.die_polygon, true, 0.02))
  }

  interface ObstacleHit {
    ob: PackObstacle
    leftWall: number
    bottomWall: number
    rightWall: number
    topWall: number
  }

  const findOverlappingObstacle = (
    llx: number,
    lly: number,
    it: (typeof items)[number],
  ): ObstacleHit | null => {
    const cx0 = llx
    const cy0 = lly
    const cx1 = llx + it.ow
    const cy1 = lly + it.oh
    for (const ob of obsList) {
      // Combined clearance: satisfies BOTH halo non-overlap (DRC) AND obstacleGap channel spacing
      const leftWall = Math.min(ob.bx0 - opts.obstacleGapXUm, ob.hx0 - it.hr)
      const rightWall = Math.max(ob.bx1 + opts.obstacleGapXUm, ob.hx1 + it.hl)
      const bottomWall = Math.min(ob.by0 - opts.obstacleGapYUm, ob.hy0 - it.ht)
      const topWall = Math.max(ob.by1 + opts.obstacleGapYUm, ob.hy1 + it.hb)

      if (cx0 < rightWall - 0.01 && cx1 > leftWall + 0.01 && cy0 < topWall - 0.01 && cy1 > bottomWall + 0.01) {
        if (ob.isPoly && ob.poly) {
          const padL = Math.max(opts.obstacleGapXUm, it.hl)
          const padB = Math.max(opts.obstacleGapYUm, it.hb)
          const padR = Math.max(opts.obstacleGapXUm, it.hr)
          const padT = Math.max(opts.obstacleGapYUm, it.ht)
          const candPoly: [number, number][] = [
            [cx0 - padL, cy0 - padB],
            [cx1 + padR, cy0 - padB],
            [cx1 + padR, cy1 + padT],
            [cx0 - padL, cy1 + padT],
          ]
          if (!polygonsOverlap(candPoly, ob.poly, 0.01)) continue
        }
        return { ob, leftWall, bottomWall, rightWall, topWall }
      }
    }
    return null
  }

  const nextDiePolyCoord = (coords: number[], cur: number, dir: 1 | -1, pad: number): number | null => {
    if (!coords.length) return null
    if (dir === 1) {
      let best: number | null = null
      for (const v of coords) {
        for (const cand of [v, v + pad]) {
          if (cand > cur + 0.5 && (best === null || cand < best)) best = cand
        }
      }
      return best
    }
    let best: number | null = null
    for (const v of coords) {
      for (const cand of [v, v - pad]) {
        if (cand < cur - 0.5 && (best === null || cand > best)) best = cand
      }
    }
    return best
  }

  const preferredTiers = Math.max(1, Math.min(opts.tiers, items.length))
  const maxTiers = Math.max(preferredTiers, Math.min(opts.maxTiers, items.length))

  interface AttemptOutcome {
    placements: PackPlacement[]
    placedCount: number
    tiersUsed: number
    allFit: boolean
    avoidedMacroKeys: Set<string>
    avoidedBlockageKeys: Set<string>
    avoidedDieNotch: boolean
  }

  const runAttempt = (targetTiers: number, balanced: boolean): AttemptOutcome => {
    const placements: PackPlacement[] = []
    const avoidedMacroKeys = new Set<string>()
    const avoidedBlockageKeys = new Set<string>()
    let avoidedDieNotch = false
    let idx = 0
    let tierEdge = flow === 'column_first'
      ? (xGrowDir === 1 ? usableMinX : usableMaxX)
      : (yGrowDir === 1 ? usableMinY : usableMaxY)
    let tiersUsed = 0
    let emptyShifts = 0

    while (tiersUsed < targetTiers && idx < items.length && emptyShifts < 24) {
      const remainingItems = items.length - idx
      const remainingTiers = targetTiers - tiersUsed
      const maxInThisTier = balanced ? Math.ceil(remainingItems / remainingTiers) : remainingItems

      let primaryCursor = flow === 'column_first'
        ? (yGrowDir === 1 ? usableMinY : usableMaxY)
        : (xGrowDir === 1 ? usableMinX : usableMaxX)
      let prevPrimaryHaloTail = 0
      let hasPlacedInTier = false
      let tierMaxBodyPos = -Infinity
      let tierMinBodyPos = Infinity
      let tierMaxHaloPos = -Infinity
      let tierMinHaloPos = Infinity
      let placedInTier = 0

      const blockingHitsInStrip: ObstacleHit[] = []
      let hadNotchInStrip = false

      while (idx < items.length && placedInTier < maxInThisTier) {
        const it = items[idx]
        let placed = false

        // Advance primaryCursor past prior halo + gap when placing subsequent items in same tier
        let candidatePrimary = primaryCursor
        if (hasPlacedInTier) {
          if (flow === 'column_first') {
            if (yGrowDir === 1) {
              const haloStep = prevPrimaryHaloTail + it.hb
              candidatePrimary = primaryCursor + Math.max(opts.gapYUm, haloStep)
            } else {
              const haloStep = prevPrimaryHaloTail + it.ht
              candidatePrimary = primaryCursor - Math.max(opts.gapYUm, haloStep)
            }
          } else {
            if (xGrowDir === 1) {
              const haloStep = prevPrimaryHaloTail + it.hl
              candidatePrimary = primaryCursor + Math.max(opts.gapXUm, haloStep)
            } else {
              const haloStep = prevPrimaryHaloTail + it.hr
              candidatePrimary = primaryCursor - Math.max(opts.gapXUm, haloStep)
            }
          }
        }

        // Try up to 64 obstacle / polygon notch skips along primary axis
        for (let guard = 0; guard < 64; guard++) {
          const llx = flow === 'column_first'
            ? (xGrowDir === 1 ? tierEdge : tierEdge - it.ow)
            : (xGrowDir === 1 ? candidatePrimary : candidatePrimary - it.ow)
          const lly = flow === 'column_first'
            ? (yGrowDir === 1 ? candidatePrimary : candidatePrimary - it.oh)
            : (yGrowDir === 1 ? tierEdge : tierEdge - it.oh)

          // Primary or secondary outer die-bbox overflow -> end this strip
          if (flow === 'column_first') {
            if (yGrowDir === 1 && lly + it.oh > usableMaxY + 0.01) break
            if (yGrowDir === -1 && lly < usableMinY - 0.01) break
            if (xGrowDir === 1 && llx + it.ow > usableMaxX + 0.01) break
            if (xGrowDir === -1 && llx < usableMinX - 0.01) break
          } else {
            if (xGrowDir === 1 && llx + it.ow > usableMaxX + 0.01) break
            if (xGrowDir === -1 && llx < usableMinX - 0.01) break
            if (yGrowDir === 1 && lly + it.oh > usableMaxY + 0.01) break
            if (yGrowDir === -1 && lly < usableMinY - 0.01) break
          }

          const hit = findOverlappingObstacle(llx, lly, it)
          if (hit) {
            blockingHitsInStrip.push(hit)
            if (hit.ob.source === 'blockage') avoidedBlockageKeys.add(hit.ob.key)
            else avoidedMacroKeys.add(hit.ob.key)

            if (flow === 'column_first') {
              const stepFallback = Math.max(10, Math.min(it.ow, it.oh) * 0.2)
              if (yGrowDir === 1) {
                const targetY = hit.ob.isPoly
                  ? Math.min(hit.topWall, candidatePrimary + stepFallback)
                  : hit.topWall
                candidatePrimary = Math.max(candidatePrimary + 0.5, targetY)
              } else {
                const targetY = hit.ob.isPoly
                  ? Math.max(hit.bottomWall, candidatePrimary - stepFallback)
                  : hit.bottomWall
                candidatePrimary = Math.min(candidatePrimary - 0.5, targetY)
              }
            } else {
              const stepFallback = Math.max(10, Math.min(it.ow, it.oh) * 0.2)
              if (xGrowDir === 1) {
                const targetX = hit.ob.isPoly
                  ? Math.min(hit.rightWall, candidatePrimary + stepFallback)
                  : hit.rightWall
                candidatePrimary = Math.max(candidatePrimary + 0.5, targetX)
              } else {
                const targetX = hit.ob.isPoly
                  ? Math.max(hit.leftWall, candidatePrimary - stepFallback)
                  : hit.leftWall
                candidatePrimary = Math.min(candidatePrimary - 0.5, targetX)
              }
            }
            continue
          }

          if (!isInsideDie(llx, lly, it.ow, it.oh)) {
            avoidedDieNotch = true
            hadNotchInStrip = true
            const stepFallback = Math.max(10, Math.min(it.ow, it.oh) * 0.25)
            if (flow === 'column_first') {
              const polyNext = nextDiePolyCoord(diePolyYs, candidatePrimary, yGrowDir, marginY)
              candidatePrimary = polyNext !== null ? polyNext : (candidatePrimary + yGrowDir * stepFallback)
            } else {
              const polyNext = nextDiePolyCoord(diePolyXs, candidatePrimary, xGrowDir, marginX)
              candidatePrimary = polyNext !== null ? polyNext : (candidatePrimary + xGrowDir * stepFallback)
            }
            continue
          }

          placements.push({
            inst_name: it.m.inst_name,
            llx,
            lly,
            ow: it.ow,
            oh: it.oh,
            orient: it.m.orient,
            halo_um: it.m.halo_um,
            tierIndex: tiersUsed,
          })

          if (flow === 'column_first') {
            primaryCursor = yGrowDir === 1 ? lly + it.oh : lly
            prevPrimaryHaloTail = yGrowDir === 1 ? it.ht : it.hb
            tierMaxBodyPos = Math.max(tierMaxBodyPos, llx + it.ow)
            tierMinBodyPos = Math.min(tierMinBodyPos, llx)
            tierMaxHaloPos = Math.max(tierMaxHaloPos, llx + it.ow + it.hr)
            tierMinHaloPos = Math.min(tierMinHaloPos, llx - it.hl)
          } else {
            primaryCursor = xGrowDir === 1 ? llx + it.ow : llx
            prevPrimaryHaloTail = xGrowDir === 1 ? it.hr : it.hl
            tierMaxBodyPos = Math.max(tierMaxBodyPos, lly + it.oh)
            tierMinBodyPos = Math.min(tierMinBodyPos, lly)
            tierMaxHaloPos = Math.max(tierMaxHaloPos, lly + it.oh + it.ht)
            tierMinHaloPos = Math.min(tierMinHaloPos, lly - it.hb)
          }

          hasPlacedInTier = true
          placedInTier++
          idx++
          placed = true
          break
        }

        if (!placed) break
      }

      if (hasPlacedInTier) {
        tiersUsed++
        emptyShifts = 0
        // Advance secondary tier edge for next tier
        const nextRemaining = items.slice(idx)
        if (flow === 'column_first') {
          if (xGrowDir === 1) {
            const maxNextHl = nextRemaining.length ? Math.max(...nextRemaining.map(r => r.hl)) : 0
            tierEdge = Math.max(tierMaxBodyPos + opts.gapXUm, tierMaxHaloPos + maxNextHl)
          } else {
            const maxNextHr = nextRemaining.length ? Math.max(...nextRemaining.map(r => r.hr)) : 0
            tierEdge = Math.min(tierMinBodyPos - opts.gapXUm, tierMinHaloPos - maxNextHr)
          }
        } else {
          if (yGrowDir === 1) {
            const maxNextHb = nextRemaining.length ? Math.max(...nextRemaining.map(r => r.hb)) : 0
            tierEdge = Math.max(tierMaxBodyPos + opts.gapYUm, tierMaxHaloPos + maxNextHb)
          } else {
            const maxNextHt = nextRemaining.length ? Math.max(...nextRemaining.map(r => r.ht)) : 0
            tierEdge = Math.min(tierMinBodyPos - opts.gapYUm, tierMinHaloPos - maxNextHt)
          }
        }
      } else {
        // Entire strip was blocked by obstacle(s) or die polygon notch: auto-shift tierEdge inward without burning a tier!
        emptyShifts++
        const nextIt = items[idx]
        const secDir = flow === 'column_first' ? xGrowDir : yGrowDir
        const candidates: number[] = []

        for (const h of blockingHitsInStrip) {
          const jump = flow === 'column_first'
            ? (xGrowDir === 1 ? h.rightWall : h.leftWall)
            : (yGrowDir === 1 ? h.topWall : h.bottomWall)
          if (secDir === 1 ? jump > tierEdge + 0.5 : jump < tierEdge - 0.5) {
            candidates.push(jump)
          }
        }
        if (hadNotchInStrip && hasPolyDie) {
          const polyJump = flow === 'column_first'
            ? nextDiePolyCoord(diePolyXs, tierEdge, xGrowDir, marginX)
            : nextDiePolyCoord(diePolyYs, tierEdge, yGrowDir, marginY)
          if (polyJump !== null) candidates.push(polyJump)
        }

        if (candidates.length > 0) {
          tierEdge = secDir === 1 ? Math.min(...candidates) : Math.max(...candidates)
        } else {
          const fallbackStep = Math.max(15, (flow === 'column_first' ? nextIt.ow : nextIt.oh) * 0.5)
          tierEdge += secDir * fallbackStep
        }

        if (flow === 'column_first') {
          if (xGrowDir === 1 && tierEdge + nextIt.ow > usableMaxX + 0.01) break
          if (xGrowDir === -1 && tierEdge - nextIt.ow < usableMinX - 0.01) break
        } else {
          if (yGrowDir === 1 && tierEdge + nextIt.oh > usableMaxY + 0.01) break
          if (yGrowDir === -1 && tierEdge - nextIt.oh < usableMinY - 0.01) break
        }
      }
    }

    return {
      placements,
      placedCount: placements.length,
      tiersUsed,
      allFit: placements.length === items.length,
      avoidedMacroKeys,
      avoidedBlockageKeys,
      avoidedDieNotch,
    }
  }

  // Try preferredTiers first (balanced -> greedy), then expand up to maxTiers if overflow
  let chosen: AttemptOutcome | null = null
  for (let t = preferredTiers; t <= maxTiers; t++) {
    const bal = runAttempt(t, true)
    if (bal.allFit) {
      chosen = bal
      break
    }
    const greedy = runAttempt(t, false)
    if (greedy.allFit) {
      chosen = greedy
      break
    }
    if (!chosen || greedy.placedCount > chosen.placedCount) {
      chosen = greedy
    }
  }

  const finalPlacements = chosen ? [...chosen.placements] : []
  const placedNames = new Set(finalPlacements.map(p => p.inst_name))
  const unplaced = items.filter(it => !placedNames.has(it.m.inst_name))
  const overflowCount = unplaced.length

  // Place any overflow macros cleanly beyond the last tier (no overlap, clearly flagged as out-of-die)
  if (unplaced.length > 0) {
    const baseSecondary = flow === 'column_first'
      ? (xGrowDir === 1
        ? (finalPlacements.length ? Math.max(...finalPlacements.map(p => p.llx + p.ow)) + opts.gapXUm : usableMinX)
        : (finalPlacements.length ? Math.min(...finalPlacements.map(p => p.llx)) - opts.gapXUm : usableMaxX))
      : (yGrowDir === 1
        ? (finalPlacements.length ? Math.max(...finalPlacements.map(p => p.lly + p.oh)) + opts.gapYUm : usableMinY)
        : (finalPlacements.length ? Math.min(...finalPlacements.map(p => p.lly)) - opts.gapYUm : usableMaxY))
    let primCursor = flow === 'column_first'
      ? (yGrowDir === 1 ? usableMinY : usableMaxY)
      : (xGrowDir === 1 ? usableMinX : usableMaxX)
    for (const it of unplaced) {
      const llx = flow === 'column_first'
        ? (xGrowDir === 1 ? baseSecondary : baseSecondary - it.ow)
        : (xGrowDir === 1 ? primCursor : primCursor - it.ow)
      const lly = flow === 'column_first'
        ? (yGrowDir === 1 ? primCursor : primCursor - it.oh)
        : (yGrowDir === 1 ? baseSecondary : baseSecondary - it.oh)
      finalPlacements.push({
        inst_name: it.m.inst_name,
        llx,
        lly,
        ow: it.ow,
        oh: it.oh,
        orient: it.m.orient,
        halo_um: it.m.halo_um,
        tierIndex: Math.max(0, maxTiers - 1),
      })
      if (flow === 'column_first') {
        primCursor += yGrowDir * (it.oh + Math.max(opts.gapYUm, it.ht + it.hb))
      } else {
        primCursor += xGrowDir * (it.ow + Math.max(opts.gapXUm, it.hr + it.hl))
      }
    }
  }

  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
  for (const p of finalPlacements) {
    if (p.llx < bx0) bx0 = p.llx
    if (p.lly < by0) by0 = p.lly
    if (p.llx + p.ow > bx1) bx1 = p.llx + p.ow
    if (p.lly + p.oh > by1) by1 = p.lly + p.oh
  }
  const bbox: [number, number, number, number] = Number.isFinite(bx0) ? [bx0, by0, bx1, by1] : scene.die_bbox
  const tiersUsed = chosen ? Math.max(1, chosen.tiersUsed) : 1

  return {
    placements: finalPlacements,
    tiersUsed,
    preferredTiers,
    maxTiers,
    expandedFromPreferred: tiersUsed > preferredTiers,
    fitsInDie: overflowCount === 0 && Boolean(chosen?.allFit),
    overflowCount,
    bbox,
    avoidedObstacles: {
      macros: chosen ? chosen.avoidedMacroKeys.size : 0,
      blockages: chosen ? chosen.avoidedBlockageKeys.size : 0,
      dieNotch: Boolean(chosen?.avoidedDieNotch),
    },
  }
}

export function resolveRulerPoint(
  spec: RulerEndpointSpec,
  macros: EffectiveMacroBox[],
): { x: number; y: number; label: string } | null {
  if ('x' in spec && 'y' in spec) {
    return { x: spec.x, y: spec.y, label: `(${Math.round(spec.x)}, ${Math.round(spec.y)})` }
  }
  const hit = findMatchingMacros(macros, spec.macro)[0]
  if (!hit) return null
  const [x0, y0, x1, y1] = macroBoundsOf(hit)
  return { x: (x0 + x1) * 0.5, y: (y0 + y1) * 0.5, label: hit.inst_name }
}

/* -------------------------------------------------------------------------- */
/* Spatial Hotspot Peak Finder (Grid Non-Max Suppression)                     */
/* -------------------------------------------------------------------------- */

export interface HotspotRegion {
  rank: number
  peakPct: number
  meanPct: number
  binCount: number
  bbox: [number, number, number, number]
  center: [number, number]
  layerName?: string
}

export function findGridHotspots(
  valuesPct: Float32Array | Uint8Array,
  cols: number,
  rows: number,
  dieBbox: [number, number, number, number],
  opts: { thresholdPct: number; topN: number; layerName?: string },
): HotspotRegion[] {
  const [dx0, dy0, dx1, dy1] = dieBbox
  const dw = Math.max(1, dx1 - dx0)
  const dh = Math.max(1, dy1 - dy0)
  const binW = dw / cols
  const binH = dh / rows

  // Collect candidate bins above threshold (or top bins if nothing crosses threshold)
  const candidates: { gx: number; gy: number; val: number }[] = []
  let maxVal = -Infinity
  for (let gy = 0; gy < rows; gy++) {
    const rowOff = gy * cols
    for (let gx = 0; gx < cols; gx++) {
      const val = valuesPct[rowOff + gx]
      if (val > maxVal) maxVal = val
      if (val >= opts.thresholdPct) {
        candidates.push({ gx, gy, val })
      }
    }
  }

  // Fallback: if nothing exceeded threshold, relax to 75% of maxVal (if > 0)
  if (!candidates.length && maxVal > 0) {
    const relaxed = maxVal * 0.75
    for (let gy = 0; gy < rows; gy++) {
      const rowOff = gy * cols
      for (let gx = 0; gx < cols; gx++) {
        const val = valuesPct[rowOff + gx]
        if (val >= relaxed) candidates.push({ gx, gy, val })
      }
    }
  }

  candidates.sort((a, b) => b.val - a.val)

  // Non-maximum suppression radius (~6% of grid size, minimum 2 bins)
  const radius = Math.max(2, Math.round(Math.min(cols, rows) * 0.06))
  const claimed = new Uint8Array(cols * rows)
  const regions: HotspotRegion[] = []

  for (const cand of candidates) {
    if (regions.length >= opts.topN) break
    if (claimed[cand.gy * cols + cand.gx]) continue

    let minGx = cand.gx
    let maxGx = cand.gx
    let minGy = cand.gy
    let maxGy = cand.gy
    let sum = 0
    let count = 0
    const localCut = Math.max(opts.thresholdPct * 0.85, cand.val * 0.72)

    const yLo = Math.max(0, cand.gy - radius)
    const yHi = Math.min(rows - 1, cand.gy + radius)
    const xLo = Math.max(0, cand.gx - radius)
    const xHi = Math.min(cols - 1, cand.gx + radius)

    for (let gy = yLo; gy <= yHi; gy++) {
      for (let gx = xLo; gx <= xHi; gx++) {
        const idx = gy * cols + gx
        claimed[idx] = 1
        const v = valuesPct[idx]
        if (v >= localCut) {
          if (gx < minGx) minGx = gx
          if (gx > maxGx) maxGx = gx
          if (gy < minGy) minGy = gy
          if (gy > maxGy) maxGy = gy
          sum += v
          count += 1
        }
      }
    }

    const bx0 = Number((dx0 + minGx * binW).toFixed(2))
    const by0 = Number((dy0 + minGy * binH).toFixed(2))
    const bx1 = Number((dx0 + (maxGx + 1) * binW).toFixed(2))
    const by1 = Number((dy0 + (maxGy + 1) * binH).toFixed(2))
    regions.push({
      rank: regions.length + 1,
      peakPct: Number(cand.val.toFixed(1)),
      meanPct: Number((count > 0 ? sum / count : cand.val).toFixed(1)),
      binCount: Math.max(1, count),
      bbox: [bx0, by0, bx1, by1],
      center: [Number(((bx0 + bx1) * 0.5).toFixed(2)), Number(((by0 + by1) * 0.5).toFixed(2))],
      ...(opts.layerName ? { layerName: opts.layerName } : {}),
    })
  }

  return regions
}
