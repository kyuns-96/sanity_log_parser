import { useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { setUnsavedWork } from '@/lib/unsavedWork'
import type { ChecklistViewConfig, MacroOverride } from '../floorplanApi'
import i18n from '@/lib/i18n'

export const REVIEW_WORK = 'floorplan-review'
export const TOP_PLAN_WORK = 'floorplan-top-plan'

const namesOf = (views: ChecklistViewConfig[]) => views.map(view => [view.id, view.caption])

export interface UseUnsavedReviewParams {
  /** Review fields the save button writes. */
  content: unknown[]
  /** Views follow the camera while the drawing is only being looked at, so just adding, removing or renaming one counts. */
  checklistViews: Record<string, ChecklistViewConfig[]>
  customViews: ChecklistViewConfig[]
  overrides: Map<string, MacroOverride>
  /** Changes each time the server's review replaces the one on screen. */
  loadSeq: number
  versionLabel: string
  scope: { projectId: string; blockId: string }
  canWrite: boolean
  save: () => Promise<void>
}

/** Compares the review on screen with the one last loaded or saved. */
export function useUnsavedReview({
  content, checklistViews, customViews, overrides, loadSeq, versionLabel, scope, canWrite, save,
}: UseUnsavedReviewParams) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const contentText = useMemo(() => JSON.stringify(content), content)
  const viewText = useMemo(() => JSON.stringify([
    Object.entries(checklistViews).filter(([, views]) => views.length > 1).map(([id, views]) => [id, namesOf(views)]).sort(),
    namesOf(customViews),
  ]), [checklistViews, customViews])
  const review = contentText + viewText
  const moves = useMemo(() => JSON.stringify([...overrides.values()]), [overrides])

  const [savedSeq, setSavedSeq] = useState(0)
  const [saved, setSaved] = useState({ loadSeq, savedSeq, review, moves })
  // The render that first shows a loaded review holds exactly what the server sent. An effect would run
  // again whenever the hidden page comes back, and take the user's edits for saved ones.
  if (saved.loadSeq !== loadSeq) setSaved({ loadSeq, savedSeq, review, moves })
  else if (saved.savedSeq !== savedSeq) setSaved({ ...saved, savedSeq, review })
  /** The review as it was when the save was sent; later typing stays unsaved. */
  const markReviewSaved = useCallback(() => setSaved(previous => ({ ...previous, review })), [review])
  /** For a save that also changed the review on screen. */
  const markShownReviewSaved = useCallback(() => setSavedSeq(seq => seq + 1), [])

  const reviewDirty = loadSeq > 0 && review !== saved.review
  const movesDirty = loadSeq > 0 && overrides.size > 0 && moves !== saved.moves

  // No cleanup: a hidden page keeps its unsaved review, and returning to another block would still replace it.
  useLayoutEffect(() => {
    setUnsavedWork(REVIEW_WORK, reviewDirty || movesDirty ? {
      label: `${versionLabel} ${[reviewDirty && i18n.t('리뷰'), movesDirty && i18n.t('매크로 배치({{count}}개)', { count: overrides.size })].filter(Boolean).join(`${i18n.t('와')} `)}`,
      scope,
      save: canWrite && reviewDirty ? save : undefined,
      saveLabel: movesDirty ? i18n.t('리뷰만 저장') : undefined,
      note: movesDirty ? i18n.t('옮긴 매크로는 리뷰에 저장되지 않습니다. 남기려면 취소한 뒤 ‘제안안 저장’으로 저장하세요.') : undefined,
      discard: () => setSaved({ loadSeq, savedSeq, review, moves }),
    } : null)
  })

  return { reviewDirty, movesDirty, markReviewSaved, markShownReviewSaved }
}
