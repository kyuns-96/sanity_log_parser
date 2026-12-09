import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { DEFAULT_VT_TARGET_LVT_PCT, formatVtPct } from './densityMap'

export interface UseVtTargetEditorParams {
  targetLvtPct?: number | null
  resetKey: string
  canEditTargetLvt?: boolean
  canWrite: boolean
  onSaveTargetLvtPct?: (nextVal: number | null) => Promise<void> | void
}

export function useVtTargetEditor({
  targetLvtPct,
  resetKey,
  canEditTargetLvt,
  canWrite,
  onSaveTargetLvtPct,
}: UseVtTargetEditorParams) {
  const [vtTargetDraft, setVtTargetDraft] = useState<string>(() => (targetLvtPct != null ? formatVtPct(targetLvtPct) : ''))
  const [vtTargetSaving, setVtTargetSaving] = useState(false)
  const [vtTargetSavedFlash, setVtTargetSavedFlash] = useState(false)
  const vtTargetFlashRef = useRef<number | null>(null)

  useEffect(() => {
    setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
  }, [targetLvtPct, resetKey])

  useEffect(() => () => {
    if (vtTargetFlashRef.current !== null) window.clearTimeout(vtTargetFlashRef.current)
  }, [])

  const canPersistTargetLvt = Boolean((canEditTargetLvt ?? canWrite) && onSaveTargetLvtPct)
  const parsedVtTargetDraft = useMemo(() => {
    const trimmed = vtTargetDraft.trim()
    if (!trimmed) return null
    const n = Number(trimmed)
    if (!Number.isFinite(n) || n < 0.1 || n > 100) return undefined
    return Math.round(n * 10) / 10
  }, [vtTargetDraft])

  const vtTargetDirty =
    parsedVtTargetDraft !== undefined
    && parsedVtTargetDraft !== null
    && parsedVtTargetDraft !== (targetLvtPct ?? null)

  const commitVtTarget = async (nextVal: number | null) => {
    if (!canPersistTargetLvt || !onSaveTargetLvtPct || vtTargetSaving) return
    if (nextVal === (targetLvtPct ?? null)) {
      setVtTargetDraft(nextVal != null ? formatVtPct(nextVal) : '')
      return
    }
    setVtTargetSaving(true)
    try {
      await onSaveTargetLvtPct(nextVal)
      setVtTargetDraft(nextVal != null ? formatVtPct(nextVal) : '')
      setVtTargetSavedFlash(true)
      if (vtTargetFlashRef.current !== null) window.clearTimeout(vtTargetFlashRef.current)
      vtTargetFlashRef.current = window.setTimeout(() => setVtTargetSavedFlash(false), 1600)
    } catch {
      setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
    } finally {
      setVtTargetSaving(false)
    }
  }

  return {
    vtTargetDraft,
    setVtTargetDraft,
    vtTargetSaving,
    vtTargetSavedFlash,
    setVtTargetSavedFlash,
    canPersistTargetLvt,
    parsedVtTargetDraft,
    vtTargetDirty,
    commitVtTarget,
  }
}

export interface VtTargetControlProps {
  targetLvtPct?: number | null
  canPersistTargetLvt: boolean
  vtTargetDraft: string
  setVtTargetDraft: (v: string) => void
  vtTargetSaving: boolean
  vtTargetSavedFlash: boolean
  setVtTargetSavedFlash: (v: boolean) => void
  parsedVtTargetDraft: number | null | undefined
  vtTargetDirty: boolean
  commitVtTarget: (nextVal: number | null) => Promise<void>
  inputTitle?: string
  disableInputWhenReadOnly?: boolean
  stopKeyPropagation?: boolean
}

export function VtTargetControl({
  targetLvtPct,
  canPersistTargetLvt,
  vtTargetDraft,
  setVtTargetDraft,
  vtTargetSaving,
  vtTargetSavedFlash,
  setVtTargetSavedFlash,
  parsedVtTargetDraft,
  vtTargetDirty,
  commitVtTarget,
  inputTitle,
  disableInputWhenReadOnly = true,
  stopKeyPropagation = false,
}: VtTargetControlProps) {
  return (
    <div className="fp-vt-target-ctrl">
      <label className="fp-vt-target-input-wrap">
        <input
          type="number"
          min={0.1}
          max={100}
          step={1}
          inputMode="decimal"
          className="fp-vt-target-input"
          placeholder={String(DEFAULT_VT_TARGET_LVT_PCT)}
          aria-label="블록 목표 LVT 비율 (%)"
          title={inputTitle}
          value={vtTargetDraft}
          disabled={(disableInputWhenReadOnly && !canPersistTargetLvt) || vtTargetSaving}
          onChange={e => {
            setVtTargetSavedFlash(false)
            setVtTargetDraft(e.target.value)
          }}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (stopKeyPropagation) e.stopPropagation()
              if (canPersistTargetLvt && parsedVtTargetDraft !== undefined) {
                void commitVtTarget(parsedVtTargetDraft)
              }
            } else if (e.key === 'Escape') {
              e.preventDefault()
              if (stopKeyPropagation) e.stopPropagation()
              setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
              e.currentTarget.blur()
            }
          }}
          onBlur={() => {
            if (!canPersistTargetLvt) return
            if (vtTargetDirty && parsedVtTargetDraft !== undefined && parsedVtTargetDraft !== null) {
              void commitVtTarget(parsedVtTargetDraft)
            } else if (parsedVtTargetDraft === undefined || (vtTargetDraft.trim() === '' && targetLvtPct != null)) {
              setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
            }
          }}
        />
        <span className="fp-vt-target-unit">%</span>
      </label>
      {canPersistTargetLvt && targetLvtPct != null && (
        <button
          type="button"
          className="fp-vt-target-clear"
          aria-label="블록 목표 LVT 초기화"
          title={`저장된 블록 목표 해제 (기본 ${DEFAULT_VT_TARGET_LVT_PCT}%로 복귀)`}
          disabled={vtTargetSaving}
          onMouseDown={e => e.preventDefault()}
          onClick={() => void commitVtTarget(null)}
        >
          <X size={11} aria-hidden="true" />
        </button>
      )}
      {canPersistTargetLvt && (
        <button
          type="button"
          className={`fp-vt-target-save${vtTargetDirty ? ' is-dirty' : ''}${vtTargetSavedFlash && !vtTargetDirty ? ' is-saved' : ''}`}
          disabled={!vtTargetDirty || vtTargetSaving}
          onMouseDown={e => e.preventDefault()}
          onClick={() => {
            if (parsedVtTargetDraft !== undefined && parsedVtTargetDraft !== null) {
              void commitVtTarget(parsedVtTargetDraft)
            }
          }}
        >
          {vtTargetSaving ? '…' : vtTargetSavedFlash && !vtTargetDirty ? '저장됨' : '저장'}
        </button>
      )}
    </div>
  )
}
