import type { EditableBlockage, MacroOverride } from '../floorplanApi'
import type { UserFloorplanBound } from '../boundCommands'
import i18n from '@/lib/i18n'

/** The three things a designer edits on the drawing. One Ctrl+Z order covers them all. */
export interface CanvasEdits {
  overrides: Map<string, MacroOverride>
  blockages: EditableBlockage[] | undefined
  bounds: UserFloorplanBound[] | undefined
}

export interface CanvasEditHistory {
  undo: CanvasEdits[]
  redo: CanvasEdits[]
  prev: CanvasEdits
  /** Version the steps belong to: they never carry over to another one. */
  versionKey: string
  applying: boolean
  inDrag: boolean
  dragPushed: boolean
}

export const EDIT_HISTORY_LIMIT = 100

export function createEditHistory(prev: CanvasEdits, versionKey: string): CanvasEditHistory {
  return { undo: [], redo: [], prev, versionKey, applying: false, inDrag: false, dragPushed: false }
}

const sameItems = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) =>
  a === b || JSON.stringify(a ?? []) === JSON.stringify(b ?? [])

export function changedEdits(from: CanvasEdits, to: CanvasEdits) {
  return {
    overrides: from.overrides !== to.overrides,
    blockages: !sameItems(from.blockages, to.blockages),
    bounds: !sameItems(from.bounds, to.bounds),
  }
}

export function describeEdits(changed: ReturnType<typeof changedEdits>): string {
  return [
    changed.overrides && i18n.t('매크로 배치'),
    changed.blockages && 'Blockage',
    changed.bounds && 'Bound',
  ].filter(Boolean).join(' · ')
}

/** Names what a step deleted, so the way back can be offered. A deleted DEF blockage stays listed as `deleted`. */
export function describeDeletion(from: CanvasEdits, to: CanvasEdits): string {
  const after = to.blockages ?? []
  const deletedBefore = new Set((from.blockages ?? []).filter(b => b.deleted).map(b => b.id))
  const blockageGone = after.some(b => b.deleted && !deletedBefore.has(b.id))
    || (from.blockages ?? []).some(b => !b.deleted && !b.source_key && !after.some(n => n.id === b.id))
  const boundGone = (from.bounds ?? []).some(b => !(to.bounds ?? []).some(n => n.id === b.id))
  return [blockageGone && 'Blockage', boundGone && 'Bound'].filter(Boolean).join(' · ')
}
