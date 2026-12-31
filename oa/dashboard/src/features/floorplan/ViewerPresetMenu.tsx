import { useEffect, useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import {
  Bookmark,
  ChevronDown,
  Globe2,
  LayoutGrid,
  Plus,
  Settings2,
  ShieldCheck,
  Trash2,
  User,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import type { ChecklistPresetScope } from './checklistReuse'
import {
  formatViewerPresetTags,
  type ViewerPreset,
  type ViewerPresetApplyMode,
  type ViewerPresetKind,
} from './viewerPresets'
import { Trans, useTranslation } from 'react-i18next'

export interface QuickSaveViewerPresetInput {
  name: string
  description?: string
  scope: ChecklistPresetScope
  presetKind: ViewerPresetKind
}

interface ViewerPresetMenuProps {
  personalPresets: ViewerPreset[]
  sharedPresets: ViewerPreset[]
  loading?: boolean
  canManageShared: boolean
  openWindowTabCount: number
  isWindowTabActive: boolean
  onSavePreset: (input: QuickSaveViewerPresetInput) => Promise<ViewerPreset>
  onApplyPreset: (preset: ViewerPreset, mode: ViewerPresetApplyMode, preserveCamera: boolean) => void
  onDeletePreset: (preset: ViewerPreset) => Promise<void>
  onOpenManager: () => void
  /** 'panel': 다른 팝오버(예: 도면 '보기 ▾') 안에 본문만 렌더링한다. */
  variant?: 'popover' | 'panel'
  /** panel 변형에서 적용·관리 이동 후 바깥 팝오버를 닫는다. */
  onClose?: () => void
}

export function ViewerPresetMenu({
  personalPresets,
  sharedPresets,
  loading = false,
  canManageShared,
  openWindowTabCount,
  isWindowTabActive,
  onSavePreset,
  onApplyPreset,
  onDeletePreset,
  onOpenManager,
  variant = 'popover',
  onClose,
}: ViewerPresetMenuProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveKind, setSaveKind] = useState<ViewerPresetKind>('single')
  const [saveName, setSaveName] = useState('')
  const [saveScope, setSaveScope] = useState<ChecklistPresetScope>('personal')
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [preserveCamera, setPreserveCamera] = useState(false)
  const [localError, setLocalError] = useState('')
  const nameInputRef = useRef<HTMLInputElement | null>(null)

  const totalCount = sharedPresets.length + personalPresets.length

  useEffect(() => {
    if (!open) {
      setSaveOpen(false)
      setLocalError('')
    }
  }, [open])

  useEffect(() => {
    if (saveOpen) {
      requestAnimationFrame(() => nameInputRef.current?.focus())
    }
  }, [saveOpen])

  async function handleQuickSave() {
    const trimmed = saveName.trim()
    if (!trimmed || saving) return
    setSaving(true)
    setLocalError('')
    try {
      await onSavePreset({
        name: trimmed,
        scope: canManageShared ? saveScope : 'personal',
        presetKind: saveKind,
      })
      setSaveName('')
      setSaveOpen(false)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t('뷰 프리셋을 저장하지 못했습니다.'))
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(preset: ViewerPreset) {
    if (deletingId) return
    setDeletingId(preset.id)
    setLocalError('')
    try {
      await onDeletePreset(preset)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t('뷰 프리셋을 삭제하지 못했습니다.'))
    } finally {
      setDeletingId(null)
    }
  }

  function triggerApply(preset: ViewerPreset, mode: ViewerPresetApplyMode) {
    onApplyPreset(preset, mode, preserveCamera)
    setOpen(false)
    onClose?.()
  }

  function renderPresetRow(preset: ViewerPreset) {
    const isTabset = preset.preset_kind === 'tabset'
    const tags = formatViewerPresetTags(preset.summary, preset.preset_kind)
    const canDel = preset.scope === 'personal' || canManageShared
    const tabListTitle = isTabset
      ? preset.views.map(v => v.title).join(' · ')
      : (preset.description || preset.name)
    const primaryMode: ViewerPresetApplyMode = isTabset ? 'replace-windows' : 'current'
    const secondaryMode: ViewerPresetApplyMode = isTabset ? 'append-tabs' : 'new-tab'
    const primaryTip = isTabset
      ? t('{{name}} — Window 탭 {{count}}개 세트로 교체 적용 ({{tabListTitle}})', { name: preset.name, count: preset.views.length, tabListTitle })
      : isWindowTabActive
        ? t('{{name}} — 현재 Window 탭에 적용{{description}}', { name: preset.name, description: preset.description ? ` · ${preset.description}` : '' })
        : t('{{name}} — 새 Window 탭으로 열기 (현재 체크리스트 탭 유지)', { name: preset.name })
    const secondaryTip = isTabset
      ? t('현재 열린 탭을 유지하고 이 프리셋 탭들을 뒤에 추가')
      : t('새 Window 탭으로 열기')

    return (
      <div key={`${preset.scope}:${preset.id}`} className="fp-vpreset-row">
        <button
          type="button"
          className="fp-vpreset-apply"
          title={primaryTip}
          onClick={() => triggerApply(preset, primaryMode)}
        >
          <span className="fp-vpreset-row-top">
            <span className="fp-vpreset-name">{preset.name}</span>
            {isTabset && (
              <span className="fp-vpreset-kind-pill">
                <LayoutGrid size={10} aria-hidden="true" />
                {t('{{viewCount}}탭', { viewCount: preset.views.length })}
              </span>
            )}
          </span>
          <span className="fp-vpreset-tags">
            {tags.map(tag => (
              <span key={tag} className="fp-vpreset-tag">{tag}</span>
            ))}
          </span>
        </button>
        <div className="fp-vpreset-row-actions">
          <button
            type="button"
            className="fp-vpreset-act-btn"
            title={secondaryTip}
            aria-label={`${preset.name} ${secondaryTip}`}
            onClick={() => triggerApply(preset, secondaryMode)}
          >
            <Plus size={12} aria-hidden="true" />
          </button>
          {canDel && (
            <button
              type="button"
              className="fp-vpreset-act-btn is-danger"
              title={t('프리셋 삭제')}
              aria-label={t('{{label}} 삭제', { label: preset.name })}
              disabled={deletingId === preset.id}
              onClick={() => void handleDelete(preset)}
            >
              <Trash2 size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    )
  }

  const body = (
    <>
      <div className="fp-vpreset-head">
        <span className="fp-vpreset-title">{t('뷰어 프리셋')}</span>
        <div className="fp-vpreset-head-btns">
          <button
            type="button"
            className={`fp-vpreset-head-btn${saveOpen ? ' is-active' : ''}`}
            onClick={() => {
              setSaveOpen(v => !v)
              setLocalError('')
            }}
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t('현재 뷰 저장')}</span>
          </button>
          <button
            type="button"
            className="fp-vpreset-head-btn"
            title={t('프리셋 라이브러리 · JSON 내보내기/가져오기')}
            onClick={() => {
              setOpen(false)
              onClose?.()
              onOpenManager()
            }}
          >
            <Settings2 size={12} aria-hidden="true" />
            <span>{t('관리')}</span>
          </button>
        </div>
      </div>

      {saveOpen && (
        <div className="fp-vpreset-save-box">
          <div className="fp-vpreset-kind-seg" role="group" aria-label={t('저장 단위')}>
            <button
              type="button"
              aria-pressed={saveKind === 'single'}
              onClick={() => setSaveKind('single')}
            >
              {t('현재 뷰 (1개)')}
            </button>
            <button
              type="button"
              aria-pressed={saveKind === 'tabset'}
              disabled={openWindowTabCount < 1}
              onClick={() => setSaveKind('tabset')}
            >
              {t('Window 탭 세트 ({{count}}개)', { count: openWindowTabCount })}
            </button>
          </div>
          <input
            ref={nameInputRef}
            type="text"
            className="fp-vpreset-input"
            maxLength={120}
            placeholder={saveKind === 'tabset' ? t('세트 이름 (예: 기본·BIST·밀도 3탭)') : t('프리셋 이름 (예: BIST + Halo 점검)')}
            aria-label={t('뷰 프리셋 이름')}
            value={saveName}
            onChange={e => setSaveName(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleQuickSave()
              }
            }}
          />
          {canManageShared && (
            <select
              className="fp-vpreset-select"
              aria-label={t('뷰 프리셋 저장 범위')}
              value={saveScope}
              onChange={e => setSaveScope(e.target.value as ChecklistPresetScope)}
            >
              <option value="personal">{t('내 프리셋 (본인 전용)')}</option>
              <option value="shared">{t('팀 표준 프리셋 (전체 공유)')}</option>
            </select>
          )}
          {canManageShared && saveScope === 'shared' && (
            <div className="fp-vpreset-sec-hint">
              <ShieldCheck size={11} aria-hidden="true" />
              <span>{t('프로젝트 고유 경로·카메라는 자동 제거됩니다.')}</span>
            </div>
          )}
          <div className="fp-vpreset-save-actions">
            <Button size="sm" disabled={saving || !saveName.trim()} onClick={() => void handleQuickSave()}>
              <StableLabel reserve={t('저장 중…')}>{saving ? t('저장 중…') : t('저장')}</StableLabel>
            </Button>
            <Button size="sm" variant="outline" onClick={() => setSaveOpen(false)}>
              {t('취소')}
            </Button>
          </div>
        </div>
      )}

      {localError && <div className="fp-vpreset-err" role="alert">{localError}</div>}

      <div className="fp-vpreset-list">
        {loading && totalCount === 0 ? (
          <div className="fp-vpreset-empty">{t('프리셋을 불러오는 중…')}</div>
        ) : totalCount === 0 ? (
          <div className="fp-vpreset-empty">
            <Trans t={t} i18nKey="저장된 뷰 프리셋이 없습니다.<brSlot /><strong>+ 현재 뷰 저장</strong>으로 레이어·색상·Density·CTS 조합을 저장해 보세요." components={{ brSlot: <br />, strong: <strong /> }} />
          </div>
        ) : (
          <>
            {sharedPresets.length > 0 && (
              <div className="fp-vpreset-section">
                <div className="fp-vpreset-sec-label">
                  <Globe2 size={11} aria-hidden="true" />
                  <span>{t('팀 표준 ({{sharedPresetCount}})', { sharedPresetCount: sharedPresets.length })}</span>
                </div>
                {sharedPresets.map(renderPresetRow)}
              </div>
            )}
            {personalPresets.length > 0 && (
              <div className="fp-vpreset-section">
                <div className="fp-vpreset-sec-label">
                  <User size={11} aria-hidden="true" />
                  <span>{t('내 프리셋 ({{personalPresetCount}})', { personalPresetCount: personalPresets.length })}</span>
                </div>
                {personalPresets.map(renderPresetRow)}
              </div>
            )}
          </>
        )}
      </div>

      <div className="fp-vpreset-foot">
        <label className="fp-vpreset-cam-check">
          <input
            type="checkbox"
            checked={preserveCamera}
            onChange={e => setPreserveCamera(e.target.checked)}
          />
          <span>{t('카메라 유지')}</span>
        </label>
        <span className="fp-vpreset-foot-hint">{t('클릭: 적용 · +: 새 탭')}</span>
      </div>
    </>
  )

  if (variant === 'panel') {
    return <div className="fp-vpreset-panel">{body}</div>
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="fp-menu-trigger fp-vpreset-trigger"
          title={t('일반 뷰어 프리셋 저장 · 적용 (단일 뷰 / Window 탭 세트)')}
        >
          <Bookmark size={14} aria-hidden="true" />
          <span>{t('뷰 프리셋')}</span>
          {totalCount > 0 && <span className="fp-menu-count">{totalCount}</span>}
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="fp-vpreset-popover"
          align="start"
          sideOffset={6}
          collisionPadding={12}
        >
          {body}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
