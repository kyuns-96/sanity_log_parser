/**
 * Client loader and macro-orient-aware coordinate helpers for `DAFPNETL` v2 Data Flylines.
 */
import {
  orientedSize,
  type EffectiveMacroBox,
  type FlylineQueryParams,
  type FlylineQueryResponse,
  type MacroBox,
  type MacroDataflowResponse,
  type Orient,
  type PlacementAnchorParams,
  type PlacementAnchorResponse,
} from './floorplanApi'

export async function fetchConnectivityFlylines(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  fpVersionId: string,
  params: FlylineQueryParams,
  signal?: AbortSignal,
): Promise<FlylineQueryResponse> {
  return authRequest<FlylineQueryResponse>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/connectivity/flylines`,
    params as unknown as Record<string, unknown>,
    undefined,
    signal,
  )
}

export async function fetchPlacementAnchors(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  fpVersionId: string,
  params: PlacementAnchorParams,
): Promise<PlacementAnchorResponse> {
  return authRequest<PlacementAnchorResponse>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/connectivity/placement-anchors`,
    params as unknown as Record<string, unknown>,
  )
}

export async function fetchMacroDataflow(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  fpVersionId: string,
  params: { targets: string[]; data_in_pins?: string[]; data_out_pins?: string[] },
): Promise<MacroDataflowResponse> {
  return authRequest<MacroDataflowResponse>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/connectivity/macro-dataflow`,
    params as unknown as Record<string, unknown>,
  )
}

export function applyCenterOrient(dx: number, dy: number, orient: Orient): [number, number] {
  switch (orient) {
    case 'N': return [dx, dy]
    case 'S': return [-dx, -dy]
    case 'FN': return [-dx, dy]
    case 'FS': return [dx, -dy]
    case 'W': return [-dy, dx]
    case 'E': return [dy, -dx]
    case 'FW': return [dy, dx]
    case 'FE': return [-dy, -dx]
    default: return [dx, dy]
  }
}

export function invertCenterOrient(dx: number, dy: number, orient: Orient): [number, number] {
  switch (orient) {
    case 'W': return applyCenterOrient(dx, dy, 'E')
    case 'E': return applyCenterOrient(dx, dy, 'W')
    default: return applyCenterOrient(dx, dy, orient)
  }
}

export interface LiveMacroTransform {
  cx: number
  cy: number
  origOrient: Orient
  curOrient: Orient
}

const origMacroIndexCache = new WeakMap<readonly MacroBox[], Map<string, MacroBox>>()

function getOrigMacroIndex(origMacros: readonly MacroBox[]): Map<string, MacroBox> {
  let index = origMacroIndexCache.get(origMacros)
  if (!index) {
    index = new Map<string, MacroBox>()
    for (let i = 0; i < origMacros.length; i++) {
      const m = origMacros[i]
      index.set(m.inst_name, m)
    }
    origMacroIndexCache.set(origMacros, index)
  }
  return index
}

/**
 * Build a fast map of currently moved/rotated macros so Data Flylines follow interactive
 * macro drag and orientation changes (R0/MX/MY/R180) in real time like Fusion Compiler.
 */
export function buildLiveMacroTransformMap(
  origMacros: readonly MacroBox[] | undefined,
  effectiveMacros: readonly EffectiveMacroBox[],
): Map<string, LiveMacroTransform> {
  const map = new Map<string, LiveMacroTransform>()
  if (!origMacros?.length || !effectiveMacros.length) return map
  const origByInst = getOrigMacroIndex(origMacros)
  for (let i = 0; i < effectiveMacros.length; i++) {
    const em = effectiveMacros[i]
    const om = origByInst.get(em.inst_name)
    if (!om) continue
    const [ow, oh] = orientedSize(em.width, em.height, em.orient)
    const cx = em.llx + ow * 0.5
    const cy = em.lly + oh * 0.5
    map.set(em.inst_name, {
      cx,
      cy,
      origOrient: om.orient,
      curOrient: em.orient,
    })
  }
  return map
}

export function resolveFlylinePointUm(
  nodeName: string,
  nodeKind: string,
  baseX: number,
  baseY: number,
  pinDx: number,
  pinDy: number,
  macroTransforms: Map<string, LiveMacroTransform>,
): [number, number] {
  if (nodeKind === 'macro') {
    const tr = macroTransforms.get(nodeName)
    if (tr) {
      if (tr.origOrient === tr.curOrient) {
        return [tr.cx + pinDx, tr.cy + pinDy]
      }
      const [lx, ly] = invertCenterOrient(pinDx, pinDy, tr.origOrient)
      const [rx, ry] = applyCenterOrient(lx, ly, tr.curOrient)
      return [tr.cx + rx, tr.cy + ry]
    }
  }
  return [baseX + pinDx, baseY + pinDy]
}
