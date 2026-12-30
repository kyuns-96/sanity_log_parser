/**
 * Editable Floorplan Placement Blockage & Macro Halo domain helpers.
 *
 * Bridges read-only DEF blockages (`scene.regions` where kind is `blockage` | `soft_blockage`)
 * with user-editable objects supporting Add, Move, Resize, Type/Density edit, Delete (with restore),
 * and Innovus / ICC2-FC Tcl export.
 */

import type { BoundResizeHandle } from '../boundCommands'
import type { BlockageKind, EditableBlockage, RegionBox } from '../api/types'
import i18n from '@/lib/i18n'

export const BLOCKAGE_KIND_META: Record<
  BlockageKind,
  { label: string; shortLabel: string; description: string }
> = {
  soft_blockage: {
    label: 'Soft Blockage',
    shortLabel: 'SOFT',
    get description() { return i18n.t('초기 배치(Coarse Placement) 제한 · 버퍼/최적화 셀 허용') },
  },
  blockage: {
    label: 'Hard Blockage',
    shortLabel: 'HARD',
    get description() { return i18n.t('모든 표준셀(Std-cell) 배치 완전 금지 영역') },
  },
  partial_blockage: {
    label: 'Partial Blockage',
    shortLabel: 'PARTIAL',
    get description() { return i18n.t('지정 최대 밀도(%) 이하로만 셀 배치 허용') },
  },
}

export function isBlockageRegion(reg: Pick<RegionBox, 'kind'>): boolean {
  return reg.kind === 'blockage' || reg.kind === 'soft_blockage'
}

export function defBlockageSourceKey(reg: Pick<RegionBox, 'name' | 'kind'>, idx: number): string {
  return `def:${idx}:${reg.name || reg.kind}`
}

export function makeRectPoints(x0: number, y0: number, x1: number, y1: number): [number, number][] {
  const lx = Number(Math.min(x0, x1).toFixed(2))
  const rx = Number(Math.max(x0, x1).toFixed(2))
  const by = Number(Math.min(y0, y1).toFixed(2))
  const ty = Number(Math.max(y0, y1).toFixed(2))
  return [
    [lx, by],
    [rx, by],
    [rx, ty],
    [lx, ty],
  ]
}

export function blockageBbox(points: readonly [number, number][]): [number, number, number, number] {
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

function pointInBlockagePoly(x: number, y: number, pts: readonly [number, number][]): boolean {
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]
    const [xj, yj] = pts[j]
    const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi)
    if (intersect) inside = !inside
  }
  return inside
}

/** Hit-test active blockages at world (µm) coordinate; smallest containing blockage wins. */
export function findBlockageAtPoint(
  blockages: readonly EditableBlockage[],
  x: number,
  y: number,
): EditableBlockage | null {
  let best: EditableBlockage | null = null
  let bestArea = Infinity
  for (const blk of blockages) {
    if (blk.deleted || blk.points.length < 3) continue
    const [x0, y0, x1, y1] = blockageBbox(blk.points)
    if (x < x0 || x > x1 || y < y0 || y > y1) continue
    if (!pointInBlockagePoly(x, y, blk.points)) continue
    const area = Math.max(0.01, (x1 - x0) * (y1 - y0))
    if (area <= bestArea) {
      bestArea = area
      best = blk
    }
  }
  return best
}

export function isAxisAlignedBlockageRect(points: readonly [number, number][]): boolean {
  if (points.length !== 4) return false
  const [x0, y0, x1, y1] = blockageBbox(points)
  if (x1 <= x0 || y1 <= y0) return false
  return points.every(([x, y]) =>
    (Math.abs(x - x0) < 0.05 || Math.abs(x - x1) < 0.05) &&
    (Math.abs(y - y0) < 0.05 || Math.abs(y - y1) < 0.05),
  )
}

export function resizeBlockageBbox(
  origBbox: [number, number, number, number],
  handle: BoundResizeHandle,
  curX: number,
  curY: number,
  minSize = 4,
): [number, number, number, number] {
  let [x0, y0, x1, y1] = origBbox
  if (handle === 'w' || handle === 'nw' || handle === 'sw') x0 = Math.min(curX, x1 - minSize)
  if (handle === 'e' || handle === 'ne' || handle === 'se') x1 = Math.max(curX, x0 + minSize)
  if (handle === 's' || handle === 'sw' || handle === 'se') y0 = Math.min(curY, y1 - minSize)
  if (handle === 'n' || handle === 'nw' || handle === 'ne') y1 = Math.max(curY, y0 + minSize)
  return [
    Number(x0.toFixed(2)),
    Number(y0.toFixed(2)),
    Number(x1.toFixed(2)),
    Number(y1.toFixed(2)),
  ]
}

export function translateBlockagePoints(
  origPoints: readonly [number, number][],
  dx: number,
  dy: number,
): [number, number][] {
  return origPoints.map(([x, y]) => [Number((x + dx).toFixed(2)), Number((y + dy).toFixed(2))])
}

/**
 * Resolve effective editable blockages by merging DEF `scene.regions` blockages
 * with user edits, deletions, and newly added blockages.
 */
export function resolveEffectiveBlockages(
  sceneRegions: readonly RegionBox[] | null | undefined,
  userBlockages: readonly EditableBlockage[] | null | undefined,
): { active: EditableBlockage[]; deletedDef: EditableBlockage[]; modifiedCount: number } {
  const editsBySourceKey = new Map<string, EditableBlockage>()
  const added: EditableBlockage[] = []
  for (const ub of userBlockages || []) {
    if (ub.source_key) {
      editsBySourceKey.set(ub.source_key, ub)
    } else if (!ub.deleted) {
      added.push(ub)
    }
  }

  const active: EditableBlockage[] = []
  const deletedDef: EditableBlockage[] = []
  let modifiedCount = added.length

  const regions = sceneRegions || []
  for (let idx = 0; idx < regions.length; idx++) {
    const reg = regions[idx]
    if (!isBlockageRegion(reg) || reg.points.length < 3) continue
    const sourceKey = defBlockageSourceKey(reg, idx)
    const edit = editsBySourceKey.get(sourceKey)
    if (edit) {
      modifiedCount += 1
      if (edit.deleted) {
        deletedDef.push({
          ...edit,
          source_key: sourceKey,
          points: edit.points.length >= 3 ? edit.points : reg.points.map(([x, y]) => [x, y] as [number, number]),
        })
      } else {
        active.push({ ...edit, source_key: sourceKey, modified: true })
      }
    } else {
      const kind: BlockageKind = reg.kind === 'soft_blockage' ? 'soft_blockage' : 'blockage'
      active.push({
        id: sourceKey,
        source_key: sourceKey,
        name: reg.name || (kind === 'soft_blockage' ? `SOFT_BLK_${idx + 1}` : `HARD_BLK_${idx + 1}`),
        kind,
        points: reg.points.map(([x, y]) => [x, y] as [number, number]),
        max_density_pct: null,
        deleted: false,
        modified: false,
      })
    }
  }

  for (const item of added) {
    active.push({ ...item, modified: true })
  }

  return { active, deletedDef, modifiedCount }
}

export function upsertUserBlockage(
  prev: readonly EditableBlockage[],
  nextItem: EditableBlockage,
): EditableBlockage[] {
  const matchIdx = prev.findIndex(b =>
    b.id === nextItem.id || (Boolean(nextItem.source_key) && b.source_key === nextItem.source_key),
  )
  const clean: EditableBlockage = {
    ...nextItem,
    deleted: false,
    modified: true,
    max_density_pct: nextItem.kind === 'partial_blockage'
      ? Math.max(1, Math.min(99, Math.round(nextItem.max_density_pct ?? 50)))
      : null,
  }
  if (matchIdx >= 0) {
    const out = [...prev]
    out[matchIdx] = clean
    return out
  }
  return [...prev, clean]
}

export function deleteUserBlockage(
  prev: readonly EditableBlockage[],
  target: EditableBlockage,
): EditableBlockage[] {
  if (!target.source_key) {
    return prev.filter(b => b.id !== target.id)
  }
  const tombstone: EditableBlockage = {
    ...target,
    deleted: true,
    modified: true,
  }
  const matchIdx = prev.findIndex(b => b.id === target.id || b.source_key === target.source_key)
  if (matchIdx >= 0) {
    const out = [...prev]
    out[matchIdx] = tombstone
    return out
  }
  return [...prev, tombstone]
}

export function restoreDefBlockage(
  prev: readonly EditableBlockage[],
  sourceKey: string,
): EditableBlockage[] {
  return prev.filter(b => b.source_key !== sourceKey && b.id !== sourceKey)
}

export function allocateBlockageName(
  existing: readonly EditableBlockage[],
  kind: BlockageKind,
): string {
  const prefix = kind === 'soft_blockage'
    ? 'SOFT_BLK'
    : kind === 'partial_blockage'
      ? 'PARTIAL_BLK'
      : 'HARD_BLK'
  const used = new Set(existing.map(b => b.name.toUpperCase()))
  let n = 1
  while (used.has(`${prefix}_${n}`)) n += 1
  return `${prefix}_${n}`
}

export function createNewBlockage(
  existing: readonly EditableBlockage[],
  kind: BlockageKind,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): EditableBlockage {
  return {
    id: `blk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    source_key: null,
    name: allocateBlockageName(existing, kind),
    kind,
    points: makeRectPoints(x0, y0, x1, y1),
    max_density_pct: kind === 'partial_blockage' ? 50 : null,
    deleted: false,
    modified: true,
  }
}

/** Generate Innovus / ICC2-FC Tcl snippet for edited, added, or deleted placement blockages. */
export function formatBlockagesTcl(
  active: readonly EditableBlockage[],
  deletedDef: readonly EditableBlockage[],
  format: 'innovus' | 'icc2',
  onlyChanged = false,
): string[] {
  const toEmit = onlyChanged ? active.filter(b => b.modified) : active
  if (toEmit.length === 0 && deletedDef.length === 0) return []
  const lines: string[] = [
    '',
    `# Placement Blockages (${format === 'innovus' ? 'Cadence Innovus' : 'Synopsys ICC2 / FC'})`,
  ]
  for (const del of deletedDef) {
    if (format === 'innovus') {
      lines.push(`deletePlaceBlockage {${del.name}} ;# DELETED DEF BLOCKAGE`)
    } else {
      lines.push(`remove_placement_blockages -quiet [get_placement_blockages -quiet {${del.name}}] ;# DELETED DEF BLOCKAGE`)
    }
  }
  for (const blk of toEmit) {
    const [x0, y0, x1, y1] = blockageBbox(blk.points)
    const isRect = isAxisAlignedBlockageRect(blk.points)
    const polyStr = blk.points.map(([x, y]) => `{${x.toFixed(2)} ${y.toFixed(2)}}`).join(' ')
    const tag = blk.source_key ? (blk.modified ? ' ;# MODIFIED' : '') : ' ;# ADDED'
    if (format === 'innovus') {
      if (blk.source_key && blk.modified) {
        lines.push(`deletePlaceBlockage {${blk.name}}`)
      }
      const typeFlag = blk.kind === 'soft_blockage'
        ? '-type soft'
        : blk.kind === 'partial_blockage'
          ? `-type partial -density ${Math.max(1, Math.min(99, Math.round(blk.max_density_pct ?? 50)))}`
          : '-type hard'
      const geomFlag = isRect
        ? `-box {${x0.toFixed(2)} ${y0.toFixed(2)} ${x1.toFixed(2)} ${y1.toFixed(2)}}`
        : `-polygon {${blk.points.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(' ')}}`
      lines.push(`createPlaceBlockage -name {${blk.name}} ${typeFlag} ${geomFlag}${tag}`)
    } else {
      if (blk.source_key && blk.modified) {
        lines.push(`remove_placement_blockages -quiet [get_placement_blockages -quiet {${blk.name}}]`)
      }
      const typeFlag = blk.kind === 'soft_blockage'
        ? '-type soft'
        : blk.kind === 'partial_blockage'
          ? `-type partial -blocked_percentage ${Math.max(1, Math.min(99, 100 - Math.round(blk.max_density_pct ?? 50)))}`
          : '-type hard'
      const boundary = isRect
        ? `{{${x0.toFixed(2)} ${y0.toFixed(2)}} {${x1.toFixed(2)} ${y1.toFixed(2)}}}`
        : `{${polyStr}}`
      lines.push(`create_placement_blockage -name {${blk.name}} ${typeFlag} -boundary ${boundary}${tag}`)
    }
  }
  return lines
}
