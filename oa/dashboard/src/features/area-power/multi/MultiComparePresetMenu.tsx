import { useEffect, useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import {
  Bookmark,
  Check,
  ChevronDown,
  Globe2,
  Plus,
  RefreshCw,
  Trash2,
  User,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '../components/workspace'
import type { MultiComparePreset, MultiComparePresetScope } from './multiCompareApi'
import { useTranslation } from 'react-i18next'

export interface QuickSaveMultiPresetInput {
  name: string
  description?: string
  scope: MultiComparePresetScope
  presetId?: string
}

interface MultiComparePresetMenuProps {
  personalPresets: MultiComparePreset[]
  sharedPresets: MultiComparePreset[]
  activePresetId: string | null
  canManageShared: boolean
  canSaveCurrent: boolean
  loading?: boolean
  defaultSaveName: string
  currentPreviewTags: string[]
  onSavePreset: (input: QuickSaveMultiPresetInput) => Promise<MultiComparePreset>
  onApplyPreset: (preset: MultiComparePreset) => void
  onDeletePreset: (preset: MultiComparePreset) => Promise<void>
}

export function MultiComparePresetMenu({
  personalPresets,
  sharedPresets,
  activePresetId,
  canManageShared,
  canSaveCurrent,
  loading = false,
  defaultSaveName,
  currentPreviewTags,
  onSavePreset,
  onApplyPreset,
  onDeletePreset,
}: MultiComparePresetMenuProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [saveScope, setSaveScope] = useState<MultiComparePresetScope>('personal')
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [localError, setLocalError] = useState('')
  const nameInputRef = useRef<HTMLInputElement | null>(null)

  const totalCount = personalPresets.length + sharedPresets.length
  const activePreset = [...personalPresets, ...sharedPresets].find(p => p.id === activePresetId) || null

  useEffect(() => {
    if (!open) {
      setSaveOpen(false)
      setLocalError('')
    }
  }, [open])

  useEffect(() => {
    if (saveOpen) {
      requestAnimationFrame(() => {
        nameInputRef.current?.focus()
        nameInputRef.current?.select()
      })
    }
  }, [saveOpen])

  async function handleQuickSave() {
    const trimmed = saveName.trim()
    if (!trimmed || saving || !canSaveCurrent) return
    setSaving(true)
    setLocalError('')
    try {
      await onSavePreset({
        name: trimmed,
        scope: canManageShared ? saveScope : 'personal',
      })
      setSaveName('')
      setSaveOpen(false)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t('프리셋을 저장하지 못했습니다.'))
    } finally {
      setSaving(false)
    }
  }

  async function handleOverwrite(preset: MultiComparePreset) {
    if (busyId || !canSaveCurrent) return
    setBusyId(preset.id)
    setLocalError('')
    try {
      await onSavePreset({
        name: preset.name,
        description: preset.description,
        scope: preset.scope,
        presetId: preset.id,
      })
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t('프리셋을 덮어쓰지 못했습니다.'))
    } finally {
      setBusyId(null)
    }
  }

  async function handleDelete(preset: MultiComparePreset) {
    if (busyId) return
    setBusyId(preset.id)
    setLocalError('')
    try {
      await onDeletePreset(preset)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t('프리셋을 삭제하지 못했습니다.'))
    } finally {
      setBusyId(null)
    }
  }

  function formatPresetTags(preset: MultiComparePreset): string[] {
    const s = preset.summary
    const tags: string[] = []
    if (s.block_name) tags.push(s.block_name)
    if (s.version_count > 0) {
      const preview = s.tags_preview.length
        ? ` (${s.tags_preview.slice(0, 3).join(' · ')}${s.version_count > s.tags_preview.length ? '…' : ''})`
        : ''
      tags.push(`${t('{{count}}개 버전', { count: s.version_count })}${preview}`)
    }
    if (s.gate_count) tags.push('Gate Count')
    if (s.chart_view_mode === 'stack') {
      tags.push(t('스택 {{count}}개', { count: s.stack_count }))
    } else if (s.chart_view_mode === 'both' && s.stack_count > 0) {
      tags.push(t('선+스택 {{count}}', { count: s.stack_count }))
    }
    if (s.column_count > 0) tags.push(t('지표 {{count}}개', { count: s.column_count }))
    if (s.has_focus) tags.push(t('특정 모듈'))
    if (s.has_search) tags.push(t('검색 필터'))
    return tags
  }

  function renderPresetRow(preset: MultiComparePreset) {
    const isActive = preset.id === activePresetId
    const canModify = preset.scope === 'personal' || canManageShared
    const isBusy = busyId === preset.id
    const tags = formatPresetTags(preset)

    return (
      <div key={`${preset.scope}:${preset.id}`} className={`multi-preset-row${isActive ? ' is-active' : ''}`}>
        <button
          type="button"
          className="multi-preset-apply"
          onClick={() => {
            onApplyPreset(preset)
            setOpen(false)
          }}
          title={t('클릭해 ‘{{name}}’ 화면을 그대로 불러오기', { name: preset.name })}
        >
          <span className="multi-preset-row-top">
            <span className="multi-preset-name">{preset.name}</span>
            {isActive && (
              <span className="multi-preset-active-pill">
                <Check size={10} aria-hidden="true" />
                {t('적용 중')}
              </span>
            )}
          </span>
          <span className="multi-preset-tags">
            {tags.map(tag => (
              <span key={tag} className="multi-preset-tag">{tag}</span>
            ))}
          </span>
        </button>
        {canModify && (
          <div className="multi-preset-row-actions">
            <button
              type="button"
              className="multi-preset-act-btn"
              disabled={!canSaveCurrent || isBusy}
              onClick={() => void handleOverwrite(preset)}
              title={canSaveCurrent ? t('현재 보고 있는 화면으로 덮어쓰기') : t('버전을 2개 이상 선택하면 저장할 수 있습니다.')}
              aria-label={t('{{name}} 현재 화면으로 덮어쓰기', { name: preset.name })}
            >
              <RefreshCw size={12} className={isBusy ? 'spin' : ''} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="multi-preset-act-btn is-danger"
              disabled={isBusy}
              onClick={() => void handleDelete(preset)}
              title={t('프리셋 삭제')}
              aria-label={t('{{name}} 프리셋 삭제', { name: preset.name })}
            >
              <Trash2 size={12} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`multi-preset-trigger${activePreset ? ' has-active' : ''}`}
          aria-label={t('화면 프리셋 메뉴 열기')}
          title={activePreset
            ? t('현재 적용 프리셋: {{name}} · 클릭해 다른 화면 프리셋을 불러오거나 저장합니다.', { name: activePreset.name })
            : t('현재 비교 화면을 프리셋으로 저장하거나 저장된 화면을 불러옵니다.')}
        >
          <Bookmark size={13} aria-hidden="true" />
          <StableLabel reserve={t('화면 프리셋')}>
            {t('화면 프리셋')}
          </StableLabel>
          {totalCount > 0 && <span className="multi-preset-count">{totalCount}</span>}
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          className="multi-preset-popover"
          align="end"
          sideOffset={6}
          collisionPadding={12}
        >
          <div className="multi-preset-head">
            <strong className="multi-preset-title">
              <Bookmark size={13} aria-hidden="true" />
              {t('화면 프리셋')}
            </strong>
            <button
              type="button"
              className={`multi-preset-add-btn${saveOpen ? ' is-active' : ''}`}
              disabled={!canSaveCurrent}
              title={canSaveCurrent ? t('현재 보고 있는 비교 화면을 프리셋으로 저장') : t('버전을 2개 이상 선택하면 저장할 수 있습니다.')}
              onClick={() => {
                setLocalError('')
                setSaveOpen(v => {
                  const next = !v
                  if (next && !saveName.trim()) setSaveName(defaultSaveName)
                  return next
                })
              }}
            >
              <Plus size={12} aria-hidden="true" />
              {t('현재 화면 저장')}
            </button>
          </div>

          {saveOpen && (
            <div className="multi-preset-save-box">
              <input
                ref={nameInputRef}
                type="text"
                className="multi-preset-input"
                maxLength={80}
                value={saveName}
                placeholder={defaultSaveName || t('프리셋 이름 입력')}
                aria-label={t('프리셋 이름')}
                onChange={e => setSaveName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void handleQuickSave()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    setSaveOpen(false)
                  }
                }}
              />
              {canManageShared && (
                <div className="multi-preset-scope-seg" role="group" aria-label={t('프리셋 저장 범위')}>
                  <button
                    type="button"
                    aria-pressed={saveScope === 'personal'}
                    onClick={() => setSaveScope('personal')}
                  >
                    <User size={11} aria-hidden="true" />
                    {t('내 프리셋')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={saveScope === 'shared'}
                    onClick={() => setSaveScope('shared')}
                  >
                    <Globe2 size={11} aria-hidden="true" />
                    {t('프로젝트 공유')}
                  </button>
                </div>
              )}
              {currentPreviewTags.length > 0 && (
                <div className="multi-preset-preview-tags">
                  {currentPreviewTags.map(tag => (
                    <span key={tag} className="multi-preset-tag">{tag}</span>
                  ))}
                </div>
              )}
              <div className="multi-preset-save-actions">
                <Button variant="ghost" size="xs" disabled={saving} onClick={() => setSaveOpen(false)}>
                  {t('취소')}
                </Button>
                <Button variant="default" size="xs" disabled={saving || !saveName.trim()} onClick={() => void handleQuickSave()}>
                  {saving ? t('저장 중…') : t('저장')}
                </Button>
              </div>
            </div>
          )}

          {localError && <div className="multi-preset-err" role="alert">{localError}</div>}

          <div className="multi-preset-list">
            {loading && totalCount === 0 ? (
              <p className="multi-preset-empty">{t('프리셋 불러오는 중…')}</p>
            ) : totalCount === 0 ? (
              <p className="multi-preset-empty">
                {t('저장된 프리셋이 없습니다. 현재 비교 화면을 저장해 두면 블록·버전·태그·차트·표 설정을 1클릭으로 그대로 불러올 수 있습니다.')}
              </p>
            ) : (
              <>
                {personalPresets.length > 0 && (
                  <div className="multi-preset-section">
                    <span className="multi-preset-sec-label">
                      <User size={11} aria-hidden="true" />
                      {t('내 프리셋 ({{count}})', { count: personalPresets.length })}
                    </span>
                    {personalPresets.map(renderPresetRow)}
                  </div>
                )}
                {sharedPresets.length > 0 && (
                  <div className="multi-preset-section">
                    <span className="multi-preset-sec-label">
                      <Globe2 size={11} aria-hidden="true" />
                      {t('프로젝트 공유 ({{count}})', { count: sharedPresets.length })}
                    </span>
                    {sharedPresets.map(renderPresetRow)}
                  </div>
                )}
              </>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
