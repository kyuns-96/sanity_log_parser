/**
 * Free-space orthogonal (Manhattan) bus router for TOP Floorplan planning.
 *
 * Orchestrates:
 *   1. Exact rectilinear polygon-to-rectangle decomposition & channel grid construction (`top/busRouterGeometry.ts`).
 *   2. Direction-aware multi-source / multi-target A* cell routing (`top/busRouterGeometry.ts`).
 *   3. Maximal free-corridor expansion, 2D non-overlapping track assignment, and polyline materialization (`top/busTrackAssignment.ts`).
 *   4. Port-twin bend spacing, port-jog cleanup, and minimal-bend / parallel-twin polish (`top/busBendPlacer.ts`).
 */

import { round1 } from '@/lib/math'
import type { ResolvedTopBusGeometry, TopSubblockEntry } from './topFloorplan'
import { placeBendsOnFinalPolylines } from './top/busBendPlacer'
import {
  buildChannelRoutingGrid,
  busEndpointOutwardSides,
  computeBusPortGroups,
  computePolylineLength,
  decomposeRectilinearPolygonToRects,
  routeAllBusCellPathsAStar,
  type CardinalSide,
  type RoutedTopBusPath,
  type SolidRect,
} from './top/busRouterGeometry'
import { buildAndAssignBusTracksAndPolylines } from './top/busTrackAssignment'

export {
  busEndpointOutwardSides,
  decomposeRectilinearPolygonToRects,
  type CardinalSide,
  type RoutedTopBusPath,
  type SolidRect,
}

/**
 * Route all TOP buses orthogonally strictly through obstacle-free channels between
 * sub-block rectilinear polygons, utilizing full open space with zero-overlap tracks.
 */
export function routeTopBusesInFreeSpace(params: {
  dieW: number
  dieH: number
  diePolygon?: [number, number][] | null
  subblocks: TopSubblockEntry[]
  buses: ResolvedTopBusGeometry[]
}): Map<string, RoutedTopBusPath> {
  const { dieW, dieH, diePolygon, subblocks, buses } = params
  const result = new Map<string, RoutedTopBusPath>()
  if (buses.length === 0) return result

  const grid = buildChannelRoutingGrid({ dieW, dieH, diePolygon, subblocks, buses })
  const portGroups = computeBusPortGroups(buses, grid.minClearGap)
  const cellPaths = routeAllBusCellPathsAStar(buses, grid, portGroups)
  const { drafts, finalPoints } = buildAndAssignBusTracksAndPolylines(cellPaths, grid)

  placeBendsOnFinalPolylines({
    drafts,
    finalPoints,
    portGroupOf: portGroups.portGroupOf,
    portGroupMembers: portGroups.portGroupMembers,
    exitSides: portGroups.endpointSidesFor,
    solidRects: grid.solidRects,
    dieRects: grid.dieRects,
    minClearGap: grid.minClearGap,
    preferredWallPad: grid.preferredWallPad,
  })

  for (const draft of drafts) {
    const clean = finalPoints.get(draft.bus.link.id)!
    const totalLengthUm = round1(computePolylineLength(clean))
    const svgPathD = clean
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p[0].toFixed(2)} ${(dieH - p[1]).toFixed(2)}`)
      .join(' ')

    result.set(draft.bus.link.id, {
      busId: draft.bus.link.id,
      pointsWorld: clean,
      svgPathD,
      totalLengthUm,
      usedFallbackThroughBlock: draft.usedSolidFallback,
    })
  }

  return result
}
