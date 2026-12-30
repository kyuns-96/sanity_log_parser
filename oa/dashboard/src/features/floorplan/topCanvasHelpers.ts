import { downloadText } from '@/lib/download'
import { clamp, round1 } from '@/lib/math'
import {
  offsetPolygonHalo,
  orientedSize,
  type Orient,
} from './floorplanApi'
import {
  polygonBbox,
  type Pt,
  type RulerItem,
  type RulerObstacle,
} from './rulerGeometry'
import type { ComputedRulerEntry } from './canvas/RulerOverlay'
import { computeRulerEntry } from './canvas/useRulerToolState'
import {
  exportTopPlanCsv,
  exportTopPlanTcl,
  subblockWorldBbox,
  subblockWorldPolygon,
  type TopFloorplanPlan,
  type TopSubblockEntry,
} from './topFloorplan'
import type { TopAlignEdge } from './topCommandSchema'
import i18n from '@/lib/i18n'

export {
  bboxIntersectsRect,
  clipPolygonToRect,
  clipPolylineToRect,
  clipSegmentToRect,
  DASH_CLIP_THRESHOLD_PX,
  pointInRect,
  polylinePerimeter,
  svgPointsAttr,
  svgRectCorners,
  type ClippedDashSegment,
  type SvgClipRect,
} from './canvas/svgViewportPrimitives'

export type TopCanvasTool = 'inspect' | 'place' | 'polygon' | 'bus' | 'ruler'

export type TopCanvasLayers = {
  internalMacros: boolean
  ports: boolean
  buses: boolean
  utilTint: boolean
  halo: boolean
  origOutline: boolean
  labels: boolean
  /** Names of Hard IP / Macro entries (under `labels`). */
  macroLabels: boolean
  /** Pads named on the source drawing. */
  pads: boolean
  /** What is left of the source drawing, as a thin background. */
  drawing: boolean
  /** Show only the last hierarchy segment of instance names (`u_soc/u_ddr/u_phy0` → `u_phy0`). */
  leafNames: boolean
}

export const DEFAULT_TOP_CANVAS_LAYERS: TopCanvasLayers = {
  internalMacros: true,
  ports: true,
  buses: true,
  utilTint: true,
  halo: true,
  origOutline: true,
  labels: true,
  macroLabels: true,
  pads: true,
  drawing: true,
  leafNames: true,
}

export const TOP_LAYER_META: { key: keyof TopCanvasLayers; label: string }[] = [
  { key: 'buses', get label() { return i18n.t('Port / Bus 연결선') } },
  { key: 'ports', get label() { return i18n.t('Sub-block 경계 포트') } },
  { key: 'internalMacros', get label() { return i18n.t('실제 DB 내부 SRAM/IP') } },
  { key: 'utilTint', get label() { return i18n.t('Utilization 상태 채색') } },
  { key: 'halo', get label() { return i18n.t('Halo Keepout 영역') } },
  { key: 'origOutline', get label() { return i18n.t('리사이즈 시 원본 DB 외곽') } },
  { key: 'labels', get label() { return i18n.t('블록 · Util · 버스 라벨') } },
  { key: 'macroLabels', get label() { return i18n.t('Hard IP · Macro 이름') } },
  { key: 'pads', get label() { return i18n.t('Pad·핀') } },
  { key: 'drawing', get label() { return i18n.t('원본 도면 배경') } },
]

/** Name display options listed under the layers (not counted as layers). */
export const TOP_NAME_OPTION_META: { key: keyof TopCanvasLayers; label: string }[] = [
  { key: 'leafNames', get label() { return i18n.t('마지막 셀 이름만 (계층 경로 생략)') } },
]

/** Last hierarchy segment of an instance name; escaped slashes (`\/`) stay part of the name. */
export function leafInstName(name: string): string {
  const parts = name.split(/(?<!\\)\//).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : name
}

export type TopQuickSelectFilter = 'all' | 'subblock' | 'macro' | 'real_db' | 'blackbox' | 'clear'

export const TOP_TOOL_HINT: Record<TopCanvasTool, string> = {
  get inspect() { return i18n.t('클릭 선택 · 빈 공간 드래그 화면 이동 · Shift+드래그 다중 선택 · 방향키 이동 · K 자 · F 맞춤 · 배치 버튼으로 이동/편집 진입') },
  get place() { return i18n.t('드래그 이동 · 빈 공간 드래그 다중 선택 · 우클릭 변/꼭짓점 편집 · Alt 스냅 해제 · R 회전 · K 자 · F 맞춤 · Esc 선택으로') },
  get polygon() { return i18n.t('파란 변/꼭짓점 드래그로 L·T자 편집 · 변 우클릭 꼭짓점 추가 · 꼭짓점 우클릭 제거 · F 맞춤 · Esc 선택으로') },
  get bus() { return i18n.t('블록 클릭 시 연결 버스 강조 · 버스선 클릭 시 상세 인스펙터 이동 · 드래그 화면 이동 · Esc 선택으로') },
  get ruler() { return i18n.t('클릭·드래그 거리 측정 (Shift 대각선 · Alt 스냅 해제) · 빈 공간 더블클릭 채널 자동 측정 · Shift+K 모두 지우기 · Esc 선택으로') },
}

export function selectTopSubblocksByFilter(
  subblocks: readonly TopSubblockEntry[],
  filter: TopQuickSelectFilter,
): string[] {
  if (filter === 'clear') return []
  if (filter === 'all') return subblocks.map(s => s.inst_name)
  if (filter === 'subblock') return subblocks.filter(s => s.kind === 'subblock').map(s => s.inst_name)
  if (filter === 'macro') return subblocks.filter(s => s.kind === 'macro').map(s => s.inst_name)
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
  const safeGap = clamp(Number.isFinite(gapUm) ? gapUm : 20, 0, 2000)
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
  out.push({ kind: 'die', name: 'DIE', points: diePts, bbox: polygonBbox(diePts) })

  for (const sb of plan.subblocks) {
    const pts = subblockWorldPolygon(sb) as Pt[]
    if (pts.length < 3) continue
    out.push({ kind: 'macro', name: sb.inst_name, points: pts, bbox: polygonBbox(pts) })
    if (includeHalo && sb.halo_um.some(v => v > 0)) {
      const hPts = offsetPolygonHalo(pts, sb.halo_um) as Pt[]
      if (hPts.length >= 3) {
        out.push({ kind: 'halo', name: `${sb.inst_name} halo`, points: hPts, bbox: polygonBbox(hPts) })
      }
    }
  }
  return out
}

export function computeTopRulerEntry(
  ruler: RulerItem,
  obstacles: RulerObstacle[],
): ComputedRulerEntry {
  return computeRulerEntry(ruler, obstacles, { fallbackAllWhenEmpty: true })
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
  downloadText(content, `${safeBase}${suffix}.${ext}`, mime)
}
