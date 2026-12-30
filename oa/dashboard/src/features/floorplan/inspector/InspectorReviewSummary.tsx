import { ChevronLeft, FolderInput, Plus, RotateCcw, Save, Send, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { StableLabel } from '@/components/ui/stable-label'
import {
  DEFAULT_SUBBLOCK_CHECKLIST_ITEMS,
  DEFAULT_TOP_CHECKLIST_ITEMS,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
} from '../floorplanApi'
import { summarizeViewConfig } from './InspectorPrimitives'
import type { FloorplanInspectorProps } from './inspectorTypes'
import { useTranslation } from 'react-i18next'
import { dataText } from '@/lib/dataText'

export function InspectorReviewHeaderCard({
  inspectorProps,
  activeItems,
  completedCount,
  verdictMap,
  safeWizardStep,
  onGoToStep,
  savingRev,
  onTriggerSaveReview,
  editingTpl,
  onEditingTplChange,
  newItemTitle,
  onNewItemTitleChange,
  newItemDesc,
  onNewItemDescChange,
}: {
  inspectorProps: FloorplanInspectorProps
  activeItems: ChecklistTemplateItem[]
  completedCount: number
  verdictMap: Map<string, ChecklistVerdict>
  safeWizardStep: number | 'summary'
  onGoToStep: (target: number | 'summary') => void
  savingRev: boolean
  onTriggerSaveReview: () => Promise<void>
  editingTpl: boolean
  onEditingTplChange: (updater: (prev: boolean) => boolean) => void
  newItemTitle: string
  onNewItemTitleChange: (next: string) => void
  newItemDesc: string
  onNewItemDescChange: (next: string) => void
}) {
  const { t } = useTranslation()
  const {
    isTop,
    canWrite,
    reviewDirty = false,
    checklistTemplate,
    checklistCopiedFrom = null,
    onSaveChecklistTemplate,
    onOpenChecklistReuse,
    onOpenConfluence,
  } = inspectorProps

  return (
    <section className="fp-card fp-wiz-head-card">
      <div className="fp-wiz-top-row">
        <span className="fp-wiz-progress">
          <strong>{t('체크리스트')}</strong>
          <span>{completedCount}/{activeItems.length}</span>
        </span>
        <div className="fp-row-btns">
          {canWrite && (
            <button
              type="button"
              className="fp-wiz-tool-btn"
              disabled={savingRev}
              title={reviewDirty ? t('리뷰 저장 — 저장하지 않은 변경이 있습니다') : t('리뷰 저장')}
              onClick={() => void onTriggerSaveReview()}
            >
              <Save size={12} aria-hidden="true" /><StableLabel reserve={t('저장*')}>{reviewDirty ? t('저장*') : t('저장')}</StableLabel>
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              className={`fp-wiz-tool-btn${editingTpl ? ' is-active' : ''}`}
              title={t('체크리스트 항목 관리')}
              onClick={() => onEditingTplChange(v => !v)}
            >
              <SlidersHorizontal size={12} aria-hidden="true" />{t('설정')}
            </button>
          )}
          {onOpenChecklistReuse && (
            <button
              type="button"
              className="fp-wiz-tool-btn"
              title={t('다른 프로젝트에서 불러오기 · 프리셋 저장/적용 · JSON')}
              onClick={onOpenChecklistReuse}
            >
              <FolderInput size={12} aria-hidden="true" />{t('재활용')}
            </button>
          )}
          {onOpenConfluence && (
            <button
              type="button"
              className="fp-wiz-tool-btn is-accent"
              title={t('Confluence 미리보기 · 내보내기')}
              onClick={onOpenConfluence}
            >
              <Send size={12} aria-hidden="true" />{t('내보내기')}
            </button>
          )}
        </div>
      </div>

      <div className="fp-wiz-stepper" role="tablist" aria-label={t('체크리스트 단계')}>
        {activeItems.map((item, idx) => {
          const v = verdictMap.get(item.id)?.verdict || 'PENDING'
          const isCur = safeWizardStep === idx
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={isCur}
              title={`${idx + 1}. ${dataText(item.title)}`}
              className={`fp-wiz-step-pill is-v-${v.toLowerCase().replace('/', '')}${isCur ? ' is-current' : ''}`}
              onClick={() => onGoToStep(idx)}
            >
              <i className="fp-wiz-vdot" aria-hidden="true" />
              <span>{idx + 1}</span>
            </button>
          )
        })}
        <button
          type="button"
          role="tab"
          aria-selected={safeWizardStep === 'summary'}
          title={t('종합 판정 · Confluence 내보내기')}
          className={`fp-wiz-step-pill is-summary${safeWizardStep === 'summary' ? ' is-current' : ''}`}
          onClick={() => onGoToStep('summary')}
        >
          {t('요약')}
        </button>
      </div>

      {editingTpl && canWrite && (
        <div className="fp-tpl-editor">
          <div className="fp-dp-row">
            <input
              type="text"
              placeholder={t('새 항목명')}
              value={newItemTitle}
              onChange={e => onNewItemTitleChange(e.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!newItemTitle.trim()}
              onClick={() => {
                const next: ChecklistTemplateItem[] = [
                  ...checklistTemplate,
                  { id: `custom_${Date.now()}`, title: newItemTitle.trim(), description: newItemDesc.trim(), active: true },
                ]
                onNewItemTitleChange('')
                onNewItemDescChange('')
                void onSaveChecklistTemplate(next)
              }}
            >
              <Plus size={13} />{t('추가')}
            </Button>
          </div>
          <div className="fp-tpl-toggle-list">
            {checklistTemplate.map(item => (
              <label key={item.id} className="fp-tpl-check">
                <input
                  type="checkbox"
                  checked={item.active}
                  onChange={e => {
                    const next = checklistTemplate.map(x => (x.id === item.id ? { ...x, active: e.target.checked } : x))
                    void onSaveChecklistTemplate(next)
                  }}
                />
                <span>{dataText(item.title)}</span>
              </label>
            ))}
          </div>
          <div className="fp-row-btns">
            <button
              type="button"
              className="fp-link-btn"
              onClick={() => void onSaveChecklistTemplate((isTop ? DEFAULT_TOP_CHECKLIST_ITEMS : DEFAULT_SUBBLOCK_CHECKLIST_ITEMS).map(x => ({ ...x })))}
            >
              <RotateCcw size={11} />{t('기본 복원')}
            </button>
            {onOpenChecklistReuse && (
              <button
                type="button"
                className="fp-link-btn"
                onClick={onOpenChecklistReuse}
              >
                <FolderInput size={11} />{t('타 프로젝트 · 프리셋')}
              </button>
            )}
          </div>
          {checklistCopiedFrom && (
            <small className="fp-tpl-origin-note">
              {t('출처:')} <strong>{checklistCopiedFrom.source_label}</strong>
            </small>
          )}
        </div>
      )}
    </section>
  )
}

export function InspectorReviewSummary({
  inspectorProps,
  activeItems,
  completedCount,
  verdictMap,
  onGoToStep,
  savingRev,
  onTriggerSaveReview,
}: {
  inspectorProps: FloorplanInspectorProps
  activeItems: ChecklistTemplateItem[]
  completedCount: number
  verdictMap: Map<string, ChecklistVerdict>
  onGoToStep: (target: number | 'summary') => void
  savingRev: boolean
  onTriggerSaveReview: () => Promise<void>
}) {
  const { t } = useTranslation()
  const {
    canWrite,
    reviewDirty = false,
    checklistViews = {},
    overallVerdict,
    onOverallVerdictChange,
    summaryNote,
    onSummaryNoteChange,
    customViews = [],
    activeCustomViewId = null,
    onSelectCustomView,
    onAddCustomView,
    onRemoveCustomView,
    onUpdateCustomViewCaption,
    onScheduleViewTransition,
    reviewPins,
    onReviewPinsChange,
    onOpenConfluence,
  } = inspectorProps

  const activeCv = customViews.length > 0
    ? (customViews.find(v => v.id === activeCustomViewId) || customViews[customViews.length - 1])
    : null

  return (
    <>
      <section className="fp-card">
        <div className="fp-card-head">
          <h4>{t('항목별 점검 요약 ({{completedCount}}/{{activeItemCount}})', { completedCount, activeItemCount: activeItems.length })}</h4>
          {onOpenConfluence && (
            <Button size="sm" onClick={onOpenConfluence}>
              <Send size={12} />{t('Confluence 내보내기')}
            </Button>
          )}
        </div>
        <div className="fp-wiz-summary-list">
          {activeItems.map((item, idx) => {
            const cur = verdictMap.get(item.id)
            const v = cur?.verdict || 'PENDING'
            const viewCnt = Math.max(1, checklistViews[item.id]?.length || 1)
            return (
              <button
                key={item.id}
                type="button"
                className="fp-wiz-sum-row"
                onClick={() => onGoToStep(idx)}
              >
                <span className="fp-wiz-sum-left">
                  <span className="fp-wiz-sum-num">{idx + 1}</span>
                  <span className="fp-wiz-sum-title">{dataText(item.title)}</span>
                </span>
                <span className="fp-wiz-sum-right">
                  <small>{t('{{count}}장', { count: viewCnt })}</small>
                  <em className={`fp-wiz-vbadge is-v-${v.toLowerCase().replace('/', '')}`}>
                    {v === 'PENDING' ? t('미검토') : v}
                  </em>
                </span>
              </button>
            )
          })}
        </div>
      </section>

      <section className="fp-card">
        <div className="fp-card-head">
          <h4>{t('종합 판정')}</h4>
          {canWrite && (
            <Button
              size="sm"
              variant="outline"
              disabled={savingRev}
              onClick={() => void onTriggerSaveReview()}
            >
              <Save size={12} /><StableLabel reserve={t('저장*')}>{reviewDirty ? t('저장*') : t('저장')}</StableLabel>
            </Button>
          )}
        </div>
        <div className="fp-verdict-pills">
          {(['PENDING', 'PASS', 'WARN', 'ACTION'] as const).map(v => (
            <button
              key={v}
              type="button"
              disabled={!canWrite}
              className={`fp-verdict-btn is-${v.toLowerCase()}${overallVerdict === v ? ' is-active' : ''}`}
              onClick={() => onOverallVerdictChange(v)}
            >
              {v}
            </button>
          ))}
        </div>
        <textarea
          rows={2}
          disabled={!canWrite}
          placeholder={t('종합 리뷰 요약 및 후속 조치')}
          value={summaryNote}
          onChange={e => onSummaryNoteChange(e.target.value)}
        />
      </section>

      {onAddCustomView && (
        <section className="fp-card">
          <div className="fp-card-head">
            <h4>{t('추가 뷰 ({{customViewCount}})', { customViewCount: customViews.length })}</h4>
            {canWrite && customViews.length < 16 && (
              <button type="button" className="fp-view-add-btn" onClick={onAddCustomView}>
                <Plus size={11} />{t('현재 화면 추가')}
              </button>
            )}
          </div>
          {customViews.length > 0 && (
            <div className="fp-view-strip">
              <div className="fp-view-tabs">
                {customViews.map((vw, vIdx) => (
                  <span key={vw.id} className={`fp-view-chip${activeCustomViewId === vw.id ? ' is-active' : ''}`}>
                    <button
                      type="button"
                      className="fp-view-chip-btn"
                      title={summarizeViewConfig(vw)}
                      onClick={() => {
                        if (!onSelectCustomView || activeCustomViewId === vw.id) return
                        if (onScheduleViewTransition) {
                          onScheduleViewTransition(t('추가 뷰 {{vIdx}} 불러오는 중…', { vIdx: vIdx + 1 }), () => onSelectCustomView(vw.id))
                        } else {
                          onSelectCustomView(vw.id)
                        }
                      }}
                    >
                      {t('뷰 {{vIdx}}', { vIdx: vIdx + 1 })}
                    </button>
                    {canWrite && onRemoveCustomView && (
                      <button type="button" className="fp-view-chip-x" aria-label={t('추가 뷰 {{cIdx}} 삭제', { cIdx: vIdx + 1 })} onClick={() => onRemoveCustomView(vw.id)}>
                        <X size={10} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {activeCv && (
                <input
                  type="text"
                  className="fp-wiz-caption-in"
                  disabled={!canWrite}
                  placeholder={t('추가 뷰 제목')}
                  value={activeCv.caption}
                  onChange={e => onUpdateCustomViewCaption?.(activeCv.id, e.target.value)}
                />
              )}
            </div>
          )}
        </section>
      )}

      {reviewPins.length > 0 && (
        <section className="fp-card">
          <h4>{t('도면 핀 코멘트 ({{reviewPinCount}})', { reviewPinCount: reviewPins.length })}</h4>
          <div className="fp-pin-list">
            {reviewPins.map(pin => (
              <div key={pin.id} className={`fp-pin-item${pin.resolved ? ' is-resolved' : ''}`}>
                <div className="fp-check-top">
                  <span className="fp-pin-meta">
                    <strong>#{pin.number}</strong> <Badge variant="outline">{pin.severity}</Badge> <code className="fp-coord-val">({pin.x}, {pin.y})</code>
                  </span>
                  {canWrite && (
                    <div className="fp-row-btns">
                      <label className="fp-tpl-check">
                        <input
                          type="checkbox"
                          checked={pin.resolved}
                          onChange={e => onReviewPinsChange(reviewPins.map(p => (p.id === pin.id ? { ...p, resolved: e.target.checked } : p)))}
                        />
                        <span>{t('해결')}</span>
                      </label>
                      <button
                        type="button"
                        className="fp-icon-btn"
                        onClick={() => onReviewPinsChange(reviewPins.filter(p => p.id !== pin.id).map((p, i) => ({ ...p, number: i + 1 })))}
                        aria-label={t('핀 삭제')}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  )}
                </div>
                <input
                  type="text"
                  disabled={!canWrite}
                  value={pin.title}
                  onChange={e => onReviewPinsChange(reviewPins.map(p => (p.id === pin.id ? { ...p, title: e.target.value } : p)))}
                  placeholder={t('이슈 제목')}
                />
              </div>
            ))}
          </div>
        </section>
      )}

      {activeItems.length > 0 && (
        <div className="fp-wiz-nav-bar">
          <Button size="sm" variant="outline" onClick={() => onGoToStep(activeItems.length - 1)}>
            <ChevronLeft size={13} />{t('{{count}}번으로', { count: activeItems.length })}
          </Button>
          {onOpenConfluence && (
            <Button size="sm" onClick={onOpenConfluence}>
              <Send size={12} />{t('Confluence 미리보기')}
            </Button>
          )}
        </div>
      )}
    </>
  )
}
