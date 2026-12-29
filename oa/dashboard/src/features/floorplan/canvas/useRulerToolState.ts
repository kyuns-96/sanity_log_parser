import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  computeChopSegments,
  getRulerLegs,
  type RulerDragGuide,
  type RulerItem,
  type RulerObstacle,
  type RulerSnapResult,
} from '../rulerGeometry'
import type { ComputedRulerEntry, ComputedRulerLeg } from './RulerOverlay'

export interface RulerDraftState {
  x1: number
  y1: number
  x2: number
  y2: number
  manhattan?: 'hv' | 'vh'
  clickMode: boolean
}

export interface ComputeRulerEntryOptions {
  /** When `autoChop && channelsOnly` filters out all segments, fall back to `allSegs` (used in TOP planning). */
  fallbackAllWhenEmpty?: boolean
}

export function computeRulerEntry(
  ruler: RulerItem,
  obstacles: RulerObstacle[],
  options?: ComputeRulerEntryOptions,
): ComputedRulerEntry {
  const rawLegs = getRulerLegs(ruler)
  const fallbackAll = Boolean(options?.fallbackAllWhenEmpty)
  let segTotalUm = 0
  const legs: ComputedRulerLeg[] = rawLegs.map(leg => {
    const allSegs = computeChopSegments(leg, obstacles)
    for (const s of allSegs) segTotalUm += s.lengthUm
    const filtered = leg.autoChop && leg.channelsOnly
      ? allSegs.filter(s => s.kind === 'channel')
      : allSegs
    const visibleSegs = fallbackAll && filtered.length === 0 ? allSegs : filtered
    return {
      x1: leg.x1,
      y1: leg.y1,
      x2: leg.x2,
      y2: leg.y2,
      allSegs,
      visibleSegs,
    }
  })
  const totalUm = fallbackAll
    ? segTotalUm
    : ruler.manhattan && legs.length === 2
      ? Math.abs(ruler.x2 - ruler.x1) + Math.abs(ruler.y2 - ruler.y1)
      : Math.hypot(ruler.x2 - ruler.x1, ruler.y2 - ruler.y1)
  return { ruler, legs, totalUm }
}

export function useComputedRulers(params: {
  rulers: RulerItem[]
  rulerDraft: RulerDraftState | null
  rulerAutoChop: boolean
  rulerChannelsOnly: boolean
  rulerObstacles: RulerObstacle[]
  fallbackAllWhenEmpty?: boolean
}) {
  const {
    rulers,
    rulerDraft,
    rulerAutoChop,
    rulerChannelsOnly,
    rulerObstacles,
    fallbackAllWhenEmpty = false,
  } = params

  const computedRulers = useMemo(
    () => rulers.map(r => computeRulerEntry(r, rulerObstacles, { fallbackAllWhenEmpty })),
    [rulers, rulerObstacles, fallbackAllWhenEmpty],
  )

  const draftComputed = useMemo(() => {
    if (!rulerDraft) return null
    const draftItem: RulerItem = {
      id: '__draft__',
      x1: rulerDraft.x1,
      y1: rulerDraft.y1,
      x2: rulerDraft.x2,
      y2: rulerDraft.y2,
      autoChop: rulerAutoChop,
      channelsOnly: rulerChannelsOnly,
      manhattan: rulerDraft.manhattan,
    }
    return computeRulerEntry(draftItem, rulerObstacles, { fallbackAllWhenEmpty })
  }, [rulerDraft, rulerAutoChop, rulerChannelsOnly, rulerObstacles, fallbackAllWhenEmpty])

  const hasAutoChoppedRuler = useMemo(
    () => computedRulers.some(cr => cr.legs.length > 1 || cr.legs.some(leg => cr.ruler.autoChop && leg.allSegs.length > 1)),
    [computedRulers],
  )

  return { computedRulers, draftComputed, hasAutoChoppedRuler }
}

/**
 * Shared EDA Ruler tool transient UI state (auto-chop, channels-only, draft, snap preview, guide ref)
 * shared across `FloorplanCanvas` and `TopFloorplanCanvas`.
 */
export function useRulerToolState(options?: {
  active?: boolean
  idPrefix?: string
  useTimestampId?: boolean
}) {
  const active = options?.active
  const idPrefix = options?.idPrefix ?? 'r-'
  const useTimestampId = Boolean(options?.useTimestampId)

  const rulerSeqRef = useRef(1)
  const [rulerAutoChop, setRulerAutoChop] = useState(true)
  const [rulerChannelsOnly, setRulerChannelsOnly] = useState(false)
  const [rulerDraft, setRulerDraft] = useState<RulerDraftState | null>(null)
  const [rulerSnapPreview, setRulerSnapPreview] = useState<RulerSnapResult | null>(null)
  const rulerGuideRef = useRef<RulerDragGuide>({ primaryAxis: null, unfolded: false })

  useEffect(() => {
    if (active === false) {
      setRulerDraft(null)
      setRulerSnapPreview(null)
      rulerGuideRef.current = { primaryAxis: null, unfolded: false }
    }
  }, [active])

  const makeRulerId = useCallback(() => {
    if (useTimestampId) {
      return `${idPrefix}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
    }
    return `${idPrefix}${rulerSeqRef.current++}`
  }, [idPrefix, useTimestampId])

  const resetRulerDraft = useCallback(() => {
    setRulerDraft(null)
    setRulerSnapPreview(null)
    rulerGuideRef.current = { primaryAxis: null, unfolded: false }
  }, [])

  return {
    rulerAutoChop,
    setRulerAutoChop,
    rulerChannelsOnly,
    setRulerChannelsOnly,
    rulerDraft,
    setRulerDraft,
    rulerSnapPreview,
    setRulerSnapPreview,
    rulerGuideRef,
    makeRulerId,
    resetRulerDraft,
  }
}
