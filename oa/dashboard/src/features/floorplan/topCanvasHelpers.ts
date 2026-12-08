import {
  offsetPolygonHalo,
  orientedSize,
  type Orient,
} from './floorplanApi'
import {
  computeChopSegments,
  getRulerLegs,
  type Pt,
  type RulerItem,
  type RulerObstacle,
} from './rulerGeometry'
import type { ComputedRulerEntry } from './canvas/RulerOverlay'
import {
  exportTopPlanCsv,
  exportTopPlanTcl,
  subblockWorldBbox,
  subblockWorldPolygon,
  type TopFloorplanPlan,
  type TopSubblockEntry,
} from './topFloorplan'
import type { TopAlignEdge } from './topCommandSchema'

export type TopCanvasTool = 'place' | 'polygon' | 'bus' | 'ruler'

export type TopCanvasLayers = {
  internalMacros: boolean
  ports: boolean
  buses: boolean
  utilTint: boolean
  halo: boolean
  origOutline: boolean
  labels: boolean
}

export const DEFAULT_TOP_CANVAS_LAYERS: TopCanvasLayers = {
  internalMacros: true,
  ports: true,
  buses: true,
  utilTint: true,
  halo: true,
  origOutline: true,
  labels: true,
}

export const TOP_LAYER_META: { key: keyof TopCanvasLayers; label: string }[] = [
  { key: 'buses', label: 'Port / Bus 연결선' },
  { key: 'ports', label: 'Sub-block 경계 포트' },
  { key: 'internalMacros', label: '실제 DB 내부 SRAM/IP' },
  { key: 'utilTint', label: 'Utilization 상태 채색' },
  { key: 'halo', label: 'Halo Keepout 영역' },
  { key: 'origOutline', label: '리사이즈 시 원본 DB 외곽' },
  { key: 'labels', label: '블록 · Util · 버스 라벨' },
]

export type TopQuickSelectFilter = 'all' | 'subblock' | 'ip_macro' | 'real_db' | 'blackbox' | 'clear'

export const TOP_TOOL_HINT: Record<TopCanvasTool, string> = {
  place: '드래그 이동 · 빈 공간 드래그 다중 선택 · 우클릭 변/꼭짓점 편집 · Alt 스냅 해제 · R 회전 · K 자 · F 맞춤',
  polygon: '파란 변/꼭짓점 드래그로 L·T자 편집 · 변 우클릭 꼭짓점 추가 · 꼭짓점 우클릭 제거 · F 맞춤 · Esc 배치로',
  bus: '블록 클릭 시 연결 버스 강조 · 버스선 클릭 시 상세 인스펙터 이동 · Space/우클릭 이동 · Esc 배치로',
  ruler: '클릭·드래그 거리 측정 (Shift 대각선 · Alt 스냅 해제) · 빈 공간 더블클릭 채널 자동 측정 · Shift+K 모두 지우기 · Esc 배치로',
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function polyBbox(pts: Pt[]): [number, number, number, number] {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const [x, y] of pts) {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return [minX, minY, maxX, maxY]
}

export function selectTopSubblocksByFilter(
  subblocks: readonly TopSubblockEntry[],
  filter: TopQuickSelectFilter,
): string[] {
  if (filter === 'clear') return []
  if (filter === 'all') return subblocks.map(s => s.inst_name)
  if (filter === 'subblock') return subblocks.filter(s => s.kind === 'subblock').map(s => s.inst_name)
  if (filter === 'ip_macro') return subblocks.filter(s => s.kind === 'ip' || s.kind === 'macro').map(s => s.inst_name)
  if (filter === 'real_db') return subblocks.filter(s => s.mode === 'real_db').map(s => s.inst_name)
  if (filter === 'blackbox') return subblocks.filter(s => s.mode === 'blackbox').map(s => s.inst_name)
  return []
}

/**
 * Align selected TOP sub-blocks along an edge or center axis.
 * Mirrors Macro Place's `alignEdges`: locked members act as anchors when present.
 */
export function alignTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  edge: TopAlignEdge,
): { plan: TopFloorplanPlan; movedCount: number } {
  const targets = plan.subblocks.filter(s => selectedInsts.has(s.inst_name))
  if (targets.length < 2) return { plan, movedCount: 0 }
  const anchors = targets.filter(s => s.locked)
  const refSet = anchors.length > 0 ? anchors : targets
  const refBoxes = refSet.map(s => subblockWorldBbox(s))
  const minX = Math.min(...refBoxes.map(b => b[0]))
  const maxX = Math.max(...refBoxes.map(b => b[2]))
  const minY = Math.min(...refBoxes.map(b => b[1]))
  const maxY = Math.max(...refBoxes.map(b => b[3]))
  const midX = (minX + maxX) * 0.5
  const midY = (minY + maxY) * 0.5

  let movedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    if (!selectedInsts.has(sb.inst_name) || sb.locked) return sb
    const [x0, y0, x1, y1] = subblockWorldBbox(sb)
    const bw = x1 - x0
    const bh = y1 - y0
    let nx = sb.llx
    let ny = sb.lly
    if (edge === 'left') nx = round1(minX)
    else if (edge === 'right') nx = round1(maxX - bw)
    else if (edge === 'hcenter') nx = round1(midX - bw * 0.5)
    else if (edge === 'bottom') ny = round1(minY)
    else if (edge === 'top') ny = round1(maxY - bh)
    else if (edge === 'vcenter') ny = round1(midY - bh * 0.5)
    if (nx === sb.llx && ny === sb.lly) return sb
    movedCount += 1
    return { ...sb, llx: nx, lly: ny }
  })
  if (movedCount === 0) return { plan, movedCount: 0 }
  return { plan: { ...plan, subblocks: nextSubblocks }, movedCount }
}

/**
 * Stack selected TOP sub-blocks along X or Y with a uniform channel gap (µm),
 * respecting each block's halo margins (same convention as Macro Place).
 */
export function stackTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  axis: 'x' | 'y',
  gapUm: number,
): { plan: TopFloorplanPlan; movedCount: number } {
  const targets = plan.subblocks.filter(s => selectedInsts.has(s.inst_name))
  if (targets.length < 2) return { plan, movedCount: 0 }
  const safeGap = Math.max(0, Math.min(2000, Number.isFinite(gapUm) ? gapUm : 20))
  const sorted = [...targets].sort((a, b) => {
    const ba = subblockWorldBbox(a)
    const bb = subblockWorldBbox(b)
    return axis === 'x' ? ba[0] - bb[0] : ba[1] - bb[1]
  })
  const firstBox = subblockWorldBbox(sorted[0])
  let cursor = axis === 'x' ? firstBox[0] : firstBox[1]
  const fixedCross = axis === 'x' ? firstBox[1] : firstBox[0]
  const posMap = new Map<string, { llx: number; lly: number }>()

  for (let i = 0; i < sorted.length; i++) {
    const sb = sorted[i]
    const [x0, y0, x1, y1] = subblockWorldBbox(sb)
    const bw = x1 - x0
    const bh = y1 - y0
    const [hl, hb, hr, ht] = sb.halo_um
    if (sb.locked) {
      cursor = axis === 'x' ? x1 + hr + safeGap : y1 + ht + safeGap
      continue
    }
    if (axis === 'x') {
      const placeX = i === 0 ? cursor : cursor + hl
      posMap.set(sb.inst_name, { llx: round1(placeX), lly: round1(fixedCross) })
      cursor = placeX + bw + hr + safeGap
    } else {
      const placeY = i === 0 ? cursor : cursor + hb
      posMap.set(sb.inst_name, { llx: round1(fixedCross), lly: round1(placeY) })
      cursor = placeY + bh + ht + safeGap
    }
  }

  let movedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    const nextPos = posMap.get(sb.inst_name)
    if (!nextPos || (nextPos.llx === sb.llx && nextPos.lly === sb.lly)) return sb
    movedCount += 1
    return { ...sb, llx: nextPos.llx, lly: nextPos.lly }
  })
  if (movedCount === 0) return { plan, movedCount: 0 }
  return { plan: { ...plan, subblocks: nextSubblocks }, movedCount }
}

/** Rotate or mirror all unlocked selected TOP sub-blocks in place (preserving each center). */
export function orientTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  fn: (o: Orient) => Orient,
): { plan: TopFloorplanPlan; changedCount: number } {
  let changedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    if (!selectedInsts.has(sb.inst_name) || sb.locked) return sb
    const nextOrient = fn(sb.orient)
    if (nextOrient === sb.orient) return sb
    const [oldW, oldH] = orientedSize(sb.width, sb.height, sb.orient)
    const [newW, newH] = orientedSize(sb.width, sb.height, nextOrient)
    const cx = sb.llx + oldW * 0.5
    const cy = sb.lly + oldH * 0.5
    changedCount += 1
    return {
      ...sb,
      orient: nextOrient,
      llx: round1(cx - newW * 0.5),
      lly: round1(cy - newH * 0.5),
    }
  })
  if (changedCount === 0) return { plan, changedCount: 0 }
  return { plan: { ...plan, subblocks: nextSubblocks }, changedCount }
}

export function toggleLockTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  explicitLock?: boolean,
): { plan: TopFloorplanPlan; locked: boolean; changedCount: number } {
  const targets = plan.subblocks.filter(s => selectedInsts.has(s.inst_name))
  if (!targets.length) return { plan, locked: false, changedCount: 0 }
  const allLocked = targets.every(s => s.locked)
  const targetLocked = explicitLock !== undefined ? explicitLock : !allLocked
  let changedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    if (!selectedInsts.has(sb.inst_name) || sb.locked === targetLocked) return sb
    changedCount += 1
    return { ...sb, locked: targetLocked }
  })
  return {
    plan: changedCount > 0 ? { ...plan, subblocks: nextSubblocks } : plan,
    locked: targetLocked,
    changedCount,
  }
}

export function nudgeTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  dxUm: number,
  dyUm: number,
): { plan: TopFloorplanPlan; movedCount: number } {
  if (dxUm === 0 && dyUm === 0) return { plan, movedCount: 0 }
  let movedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    if (!selectedInsts.has(sb.inst_name) || sb.locked) return sb
    movedCount += 1
    return {
      ...sb,
      llx: round1(sb.llx + dxUm),
      lly: round1(sb.lly + dyUm),
    }
  })
  if (movedCount === 0) return { plan, movedCount: 0 }
  return { plan: { ...plan, subblocks: nextSubblocks }, movedCount }
}

/** Build shared RulerObstacle polygons from a TOP Floorplan plan so RulerOverlay works identically to Macro Place. */
export function buildTopRulerObstacles(
  plan: TopFloorplanPlan,
  includeHalo: boolean,
): RulerObstacle[] {
  const out: RulerObstacle[] = []
  const dieW = Math.max(100, plan.die_width_um)
  const dieH = Math.max(100, plan.die_height_um)
  const diePts: Pt[] = plan.die_polygon && plan.die_polygon.length >= 3
    ? (plan.die_polygon as Pt[])
    : [[0, 0], [dieW, 0], [dieW, dieH], [0, dieH]]
  out.push({ kind: 'die', name: 'DIE', points: diePts, bbox: polyBbox(diePts) })

  for (const sb of plan.subblocks) {
    const pts = subblockWorldPolygon(sb) as Pt[]
    if (pts.length < 3) continue
    out.push({ kind: 'macro', name: sb.inst_name, points: pts, bbox: polyBbox(pts) })
    if (includeHalo && sb.halo_um.some(v => v > 0)) {
      const hPts = offsetPolygonHalo(pts, sb.halo_um) as Pt[]
      if (hPts.length >= 3) {
        out.push({ kind: 'halo', name: `${sb.inst_name} halo`, points: hPts, bbox: polyBbox(hPts) })
      }
    }
  }
  return out
}

export function computeTopRulerEntry(
  ruler: RulerItem,
  obstacles: RulerObstacle[],
): ComputedRulerEntry {
  const legItems = getRulerLegs(ruler)
  let totalUm = 0
  const legs = legItems.map(leg => {
    const allSegs = computeChopSegments(leg, obstacles)
    const visibleSegs = leg.autoChop && leg.channelsOnly
      ? allSegs.filter(s => s.kind === 'channel')
      : allSegs
    const segsToUse = visibleSegs.length > 0 ? visibleSegs : allSegs
    for (const s of allSegs) totalUm += s.lengthUm
    return {
      x1: leg.x1,
      y1: leg.y1,
      x2: leg.x2,
      y2: leg.y2,
      allSegs,
      visibleSegs: segsToUse,
    }
  })
  return { ruler, legs, totalUm }
}

export function downloadTopPlanExport(
  plan: TopFloorplanPlan,
  format: 'innovus' | 'icc2' | 'csv',
): void {
  const safeBase = (plan.title || 'top_floorplan')
    .replace(/[^\w.-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'top_floorplan'
  const content = format === 'csv'
    ? exportTopPlanCsv(plan)
    : exportTopPlanTcl(plan, format)
  const ext = format === 'csv' ? 'csv' : 'tcl'
  const suffix = format === 'csv' ? '' : `_${format}`
  const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8'
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${safeBase}${suffix}.${ext}`
  a.click()
  URL.revokeObjectURL(url)
}
