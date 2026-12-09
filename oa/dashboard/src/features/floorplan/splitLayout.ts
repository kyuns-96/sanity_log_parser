import type { CSSProperties } from 'react'

export type SplitAxis = 'row' | 'col'

export const PRIMARY_PANE_ID = 'pane-1'
export const MAX_SPLIT_PANES = 4
export const MIN_SPLIT_RATIO = 0.2
export const MAX_SPLIT_RATIO = 0.8
export const SPLIT_DIVIDER_HALF_GAP_PX = 4

export interface SplitLeafNode {
  kind: 'leaf'
  paneId: string
}

export interface SplitBranchNode {
  kind: 'branch'
  id: string
  axis: SplitAxis
  ratio: number
  first: SplitNode
  second: SplitNode
}

export type SplitNode = SplitLeafNode | SplitBranchNode

export interface NormalizedRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface SplitLeafRect extends NormalizedRect {
  paneId: string
  orderIndex: number
}

export interface SplitDividerRect {
  branchId: string
  axis: SplitAxis
  ratio: number
  splitPos: number
  parentRect: NormalizedRect
}

export function createSinglePaneTree(): SplitNode {
  return { kind: 'leaf', paneId: PRIMARY_PANE_ID }
}

export function listPaneIds(root: SplitNode): string[] {
  if (root.kind === 'leaf') return [root.paneId]
  return [...listPaneIds(root.first), ...listPaneIds(root.second)]
}

export function countPanes(root: SplitNode): number {
  if (root.kind === 'leaf') return 1
  return countPanes(root.first) + countPanes(root.second)
}

export function hasPaneId(root: SplitNode, paneId: string): boolean {
  if (root.kind === 'leaf') return root.paneId === paneId
  return hasPaneId(root.first, paneId) || hasPaneId(root.second, paneId)
}

export function allocateNextPaneId(root: SplitNode): string {
  const used = new Set(listPaneIds(root))
  let idx = 2
  while (used.has(`pane-${idx}`)) idx += 1
  return `pane-${idx}`
}

function firstLeafId(node: SplitNode): string {
  return node.kind === 'leaf' ? node.paneId : firstLeafId(node.first)
}

function lastLeafId(node: SplitNode): string {
  return node.kind === 'leaf' ? node.paneId : lastLeafId(node.second)
}

let branchSeq = 1
function nextBranchId(): string {
  branchSeq += 1
  return `split-${Date.now().toString(36)}-${branchSeq}`
}

export function splitLeaf(
  root: SplitNode,
  targetPaneId: string,
  newPaneId: string,
  axis: SplitAxis,
  ratio = 0.5,
  placement: 'after' | 'before' = 'after',
): SplitNode {
  if (countPanes(root) >= MAX_SPLIT_PANES) return root
  const clamped = Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, ratio))
  const visit = (node: SplitNode): SplitNode => {
    if (node.kind === 'leaf') {
      if (node.paneId !== targetPaneId) return node
      const newLeaf: SplitLeafNode = { kind: 'leaf', paneId: newPaneId }
      return {
        kind: 'branch',
        id: nextBranchId(),
        axis,
        ratio: clamped,
        first: placement === 'before' ? newLeaf : node,
        second: placement === 'before' ? node : newLeaf,
      }
    }
    const nextFirst = visit(node.first)
    if (nextFirst !== node.first) return { ...node, first: nextFirst }
    const nextSecond = visit(node.second)
    if (nextSecond !== node.second) return { ...node, second: nextSecond }
    return node
  }
  return visit(root)
}

export function removeLeaf(
  root: SplitNode,
  targetPaneId: string,
): { nextRoot: SplitNode; fallbackFocusId: string } | null {
  if (root.kind === 'leaf') return null
  let fallbackFocusId = ''
  const visit = (node: SplitNode): SplitNode | null => {
    if (node.kind === 'leaf') {
      return node.paneId === targetPaneId ? null : node
    }
    if (node.first.kind === 'leaf' && node.first.paneId === targetPaneId) {
      fallbackFocusId = firstLeafId(node.second)
      return node.second
    }
    if (node.second.kind === 'leaf' && node.second.paneId === targetPaneId) {
      fallbackFocusId = lastLeafId(node.first)
      return node.first
    }
    const nextFirst = visit(node.first)
    if (nextFirst !== node.first) {
      return nextFirst ? { ...node, first: nextFirst } : node.second
    }
    const nextSecond = visit(node.second)
    if (nextSecond !== node.second) {
      return nextSecond ? { ...node, second: nextSecond } : node.first
    }
    return node
  }
  const nextRoot = visit(root)
  if (!nextRoot || nextRoot === root) return null
  return { nextRoot, fallbackFocusId: fallbackFocusId || firstLeafId(nextRoot) }
}

export function replaceLeafId(root: SplitNode, fromPaneId: string, toPaneId: string): SplitNode {
  if (root.kind === 'leaf') {
    return root.paneId === fromPaneId ? { kind: 'leaf', paneId: toPaneId } : root
  }
  const nextFirst = replaceLeafId(root.first, fromPaneId, toPaneId)
  const nextSecond = replaceLeafId(root.second, fromPaneId, toPaneId)
  if (nextFirst === root.first && nextSecond === root.second) return root
  return { ...root, first: nextFirst, second: nextSecond }
}

export function swapLeafIds(root: SplitNode, paneA: string, paneB: string): SplitNode {
  if (paneA === paneB) return root
  const visit = (node: SplitNode): SplitNode => {
    if (node.kind === 'leaf') {
      if (node.paneId === paneA) return { kind: 'leaf', paneId: paneB }
      if (node.paneId === paneB) return { kind: 'leaf', paneId: paneA }
      return node
    }
    const nextFirst = visit(node.first)
    const nextSecond = visit(node.second)
    if (nextFirst === node.first && nextSecond === node.second) return node
    return { ...node, first: nextFirst, second: nextSecond }
  }
  return visit(root)
}

export function updateBranchRatio(root: SplitNode, branchId: string, nextRatio: number): SplitNode {
  const clamped = Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, Math.round(nextRatio * 1000) / 1000))
  const visit = (node: SplitNode): SplitNode => {
    if (node.kind === 'leaf') return node
    if (node.id === branchId) {
      return Math.abs(node.ratio - clamped) < 1e-4 ? node : { ...node, ratio: clamped }
    }
    const nextFirst = visit(node.first)
    if (nextFirst !== node.first) return { ...node, first: nextFirst }
    const nextSecond = visit(node.second)
    if (nextSecond !== node.second) return { ...node, second: nextSecond }
    return node
  }
  return visit(root)
}

export function computeSplitLayout(root: SplitNode): {
  leaves: SplitLeafRect[]
  dividers: SplitDividerRect[]
} {
  const leaves: SplitLeafRect[] = []
  const dividers: SplitDividerRect[] = []
  const visit = (node: SplitNode, rect: NormalizedRect) => {
    if (node.kind === 'leaf') {
      leaves.push({
        paneId: node.paneId,
        ...rect,
        orderIndex: leaves.length,
      })
      return
    }
    if (node.axis === 'row') {
      const splitX = rect.x0 + (rect.x1 - rect.x0) * node.ratio
      dividers.push({
        branchId: node.id,
        axis: 'row',
        ratio: node.ratio,
        splitPos: splitX,
        parentRect: rect,
      })
      visit(node.first, { x0: rect.x0, y0: rect.y0, x1: splitX, y1: rect.y1 })
      visit(node.second, { x0: splitX, y0: rect.y0, x1: rect.x1, y1: rect.y1 })
    } else {
      const splitY = rect.y0 + (rect.y1 - rect.y0) * node.ratio
      dividers.push({
        branchId: node.id,
        axis: 'col',
        ratio: node.ratio,
        splitPos: splitY,
        parentRect: rect,
      })
      visit(node.first, { x0: rect.x0, y0: rect.y0, x1: rect.x1, y1: splitY })
      visit(node.second, { x0: rect.x0, y0: splitY, x1: rect.x1, y1: rect.y1 })
    }
  }
  visit(root, { x0: 0, y0: 0, x1: 1, y1: 1 })
  return { leaves, dividers }
}

function pct(v: number): string {
  return `${(v * 100).toFixed(4)}%`
}

export function leafRectToStyle(
  rect: NormalizedRect,
  halfGapPx = SPLIT_DIVIDER_HALF_GAP_PX,
): CSSProperties {
  const insetL = rect.x0 > 1e-5 ? halfGapPx : 0
  const insetR = rect.x1 < 1 - 1e-5 ? halfGapPx : 0
  const insetT = rect.y0 > 1e-5 ? halfGapPx : 0
  const insetB = rect.y1 < 1 - 1e-5 ? halfGapPx : 0
  const wPct = pct(rect.x1 - rect.x0)
  const hPct = pct(rect.y1 - rect.y0)
  return {
    left: insetL ? `calc(${pct(rect.x0)} + ${insetL}px)` : pct(rect.x0),
    top: insetT ? `calc(${pct(rect.y0)} + ${insetT}px)` : pct(rect.y0),
    width: insetL + insetR ? `calc(${wPct} - ${insetL + insetR}px)` : wPct,
    height: insetT + insetB ? `calc(${hPct} - ${insetT + insetB}px)` : hPct,
  }
}

export function dividerRectToStyle(
  div: SplitDividerRect,
  halfGapPx = SPLIT_DIVIDER_HALF_GAP_PX,
): CSSProperties {
  const { parentRect } = div
  const gapPx = halfGapPx * 2
  if (div.axis === 'row') {
    const insetT = parentRect.y0 > 1e-5 ? halfGapPx : 0
    const insetB = parentRect.y1 < 1 - 1e-5 ? halfGapPx : 0
    const hPct = pct(parentRect.y1 - parentRect.y0)
    return {
      left: `calc(${pct(div.splitPos)} - ${halfGapPx}px)`,
      width: `${gapPx}px`,
      top: insetT ? `calc(${pct(parentRect.y0)} + ${insetT}px)` : pct(parentRect.y0),
      height: insetT + insetB ? `calc(${hPct} - ${insetT + insetB}px)` : hPct,
    }
  }
  const insetL = parentRect.x0 > 1e-5 ? halfGapPx : 0
  const insetR = parentRect.x1 < 1 - 1e-5 ? halfGapPx : 0
  const wPct = pct(parentRect.x1 - parentRect.x0)
  return {
    top: `calc(${pct(div.splitPos)} - ${halfGapPx}px)`,
    height: `${gapPx}px`,
    left: insetL ? `calc(${pct(parentRect.x0)} + ${insetL}px)` : pct(parentRect.x0),
    width: insetL + insetR ? `calc(${wPct} - ${insetL + insetR}px)` : wPct,
  }
}
