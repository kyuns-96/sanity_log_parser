import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RotateCcw, X } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { DEFAULT_VT_TARGET_LVT_PCT, computeVtTargetThresholds, formatVtPct } from './densityMap'
import { useTranslation } from 'react-i18next'

function normalizeVtTargetVal(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null
  return Math.round(Math.max(0.1, Math.min(100, raw)) * 10) / 10
}

function pctToTrackRatio(pct: number): number {
  return Math.max(0, Math.min(100, ((pct - 1) / 99) * 100))
}

export interface UseVtTargetEditorParams {
  targetLvtPct?: number | null
  resetKey: string
  canEditTargetLvt?: boolean
  canWrite: boolean
  onSaveTargetLvtPct?: (nextVal: number | null) => Promise<void> | void
  /** Optional externally shared live preview target (`null` = follow saved DB target or default). */
  liveTargetLvtPct?: number | null
  onLiveTargetLvtPctChange?: (nextVal: number | null) => void
}

export function useVtTargetEditor({
  targetLvtPct,
  resetKey,
  canEditTargetLvt,
  canWrite,
  onSaveTargetLvtPct,
  liveTargetLvtPct,
  onLiveTargetLvtPctChange,
}: UseVtTargetEditorParams) {
  const savedTargetLvtPct = normalizeVtTargetVal(targetLvtPct)
  const isControlled = onLiveTargetLvtPctChange !== undefined
  const [localDraftPct, setLocalDraftPct] = useState<number | null>(null)
  const [vtTargetSaving, setVtTargetSaving] = useState(false)
  const [vtTargetSavedFlash, setVtTargetSavedFlash] = useState(false)
  const vtTargetFlashRef = useRef<number | null>(null)
  const prevResetKeyRef = useRef<string>(resetKey)
  const prevSavedRef = useRef<number | null>(savedTargetLvtPct)

  const vtTargetDraftPct = normalizeVtTargetVal(isControlled ? liveTargetLvtPct : localDraftPct)

  const setVtTargetDraftPct = useCallback((next: number | null) => {
    const normalized = normalizeVtTargetVal(next)
    const resolved = normalized !== null && savedTargetLvtPct !== null && normalized === savedTargetLvtPct
      ? null
      : normalized
    if (isControlled) {
      onLiveTargetLvtPctChange?.(resolved)
    } else {
      setLocalDraftPct(resolved)
    }
  }, [isControlled, onLiveTargetLvtPctChange, savedTargetLvtPct])

  useEffect(() => {
    const resetChanged = prevResetKeyRef.current !== resetKey
    const savedChanged = prevSavedRef.current !== savedTargetLvtPct
    prevResetKeyRef.current = resetKey
    prevSavedRef.current = savedTargetLvtPct
    if (!resetChanged && !savedChanged) return
    if (!isControlled) {
      setLocalDraftPct(null)
    }
  }, [isControlled, resetKey, savedTargetLvtPct])

  useEffect(() => () => {
    if (vtTargetFlashRef.current !== null) window.clearTimeout(vtTargetFlashRef.current)
  }, [])

  const canPersistTargetLvt = Boolean((canEditTargetLvt ?? canWrite) && onSaveTargetLvtPct)
  const effectiveTargetLvtPct = vtTargetDraftPct !== null ? vtTargetDraftPct : savedTargetLvtPct
  const vtTargetDirty = vtTargetDraftPct !== null && vtTargetDraftPct !== savedTargetLvtPct

  const commitVtTarget = useCallback(async (nextVal: number | null) => {
    if (!canPersistTargetLvt || !onSaveTargetLvtPct || vtTargetSaving) return
    const normalized = normalizeVtTargetVal(nextVal)
    if (normalized === savedTargetLvtPct) {
      setVtTargetDraftPct(null)
      return
    }
    setVtTargetSaving(true)
    try {
      await onSaveTargetLvtPct(normalized)
      setVtTargetDraftPct(null)
      setVtTargetSavedFlash(true)
      if (vtTargetFlashRef.current !== null) window.clearTimeout(vtTargetFlashRef.current)
      vtTargetFlashRef.current = window.setTimeout(() => setVtTargetSavedFlash(false), 1600)
    } catch {
      setVtTargetDraftPct(null)
    } finally {
      setVtTargetSaving(false)
    }
  }, [canPersistTargetLvt, onSaveTargetLvtPct, savedTargetLvtPct, setVtTargetDraftPct, vtTargetSaving])

  return {
    vtTargetDraftPct,
    setVtTargetDraftPct,
    effectiveTargetLvtPct,
    vtTargetSaving,
    vtTargetSavedFlash,
    setVtTargetSavedFlash,
    canPersistTargetLvt,
    vtTargetDirty,
    commitVtTarget,
  }
}

export interface VtTargetControlProps {
  label: string
  labelTitle?: string
  targetLvtPct?: number | null
  effectiveTargetLvtPct: number | null
  canPersistTargetLvt: boolean
  vtTargetDraftPct: number | null
  setVtTargetDraftPct: (v: number | null) => void
  vtTargetSaving: boolean
  vtTargetSavedFlash: boolean
  setVtTargetSavedFlash: (v: boolean) => void
  vtTargetDirty: boolean
  commitVtTarget: (nextVal: number | null) => Promise<void>
  /** Optional actual LVT % (e.g., chip mean LVT) rendered as a subtle reference notch on the track. */
  actualLvtPct?: number | null
  /** Optional callback fired when the user actively slides (e.g., auto-enable Vth heatmap). */
  onUserSlideStart?: () => void
  sliderTitle?: string
  stopKeyPropagation?: boolean
  compact?: boolean
}

export function VtTargetControl({
  label,
  labelTitle,
  targetLvtPct,
  effectiveTargetLvtPct,
  canPersistTargetLvt,
  setVtTargetDraftPct,
  vtTargetSaving,
  vtTargetSavedFlash,
  setVtTargetSavedFlash,
  vtTargetDirty,
  commitVtTarget,
  actualLvtPct = null,
  onUserSlideStart,
  sliderTitle,
  stopKeyPropagation = false,
  compact = false,
}: VtTargetControlProps) {
  const { t } = useTranslation()
  const [localSliderPct, setLocalSliderPct] = useState<number | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const rafRef = useRef<number | null>(null)
  const pendingValRef = useRef<number | null>(null)

  const cancelPendingRaf = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  useEffect(() => () => {
    cancelPendingRaf()
  }, [cancelPendingRaf])

  const savedTarget = normalizeVtTargetVal(targetLvtPct)
  const displayPct = localSliderPct ?? effectiveTargetLvtPct ?? DEFAULT_VT_TARGET_LVT_PCT
  const thresholds = useMemo(
    () => computeVtTargetThresholds(localSliderPct ?? effectiveTargetLvtPct),
    [effectiveTargetLvtPct, localSliderPct],
  )
  const effectiveDirty = vtTargetDirty || (localSliderPct !== null && localSliderPct !== savedTarget)

  const scheduleDraftUpdate = useCallback((nextVal: number) => {
    setLocalSliderPct(nextVal)
    pendingValRef.current = nextVal
    if (rafRef.current !== null) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      const v = pendingValRef.current
      pendingValRef.current = null
      if (v !== null) {
        setVtTargetDraftPct(v)
      }
      setLocalSliderPct(null)
    })
  }, [setVtTargetDraftPct])

  const flushPendingSliderVal = useCallback((): number => {
    cancelPendingRaf()
    const pending = pendingValRef.current
    pendingValRef.current = null
    if (pending !== null) {
      setVtTargetDraftPct(pending)
      setLocalSliderPct(null)
      return pending
    }
    setLocalSliderPct(null)
    return displayPct
  }, [cancelPendingRaf, displayPct, setVtTargetDraftPct])

  const handleRevert = useCallback(() => {
    cancelPendingRaf()
    pendingValRef.current = null
    setLocalSliderPct(null)
    setVtTargetSavedFlash(false)
    setVtTargetDraftPct(null)
  }, [cancelPendingRaf, setVtTargetDraftPct, setVtTargetSavedFlash])

  const trackGradient = useMemo(() => {
    const nearPos = pctToTrackRatio(thresholds.nearPct)
    const targetPos = pctToTrackRatio(thresholds.targetPct)
    const hiPos = Math.min(100, pctToTrackRatio(thresholds.hiPct))
    const coolEnd = Math.max(0, nearPos - 0.8)
    const nearEnd = Math.max(nearPos, targetPos - 0.4)
    const overMid = Math.max(targetPos + 0.8, hiPos)
    return `linear-gradient(90deg, #16a34a 0%, #0891b2 ${(coolEnd * 0.48).toFixed(1)}%, #2563eb ${coolEnd.toFixed(1)}%, #facc15 ${nearPos.toFixed(1)}%, #f59e0b ${nearEnd.toFixed(1)}%, #f97316 ${targetPos.toFixed(1)}%, #ef4444 ${overMid.toFixed(1)}%, #b91c1c 100%)`
  }, [thresholds.hiPct, thresholds.nearPct, thresholds.targetPct])

  const savedMarkPct = effectiveDirty ? (savedTarget ?? DEFAULT_VT_TARGET_LVT_PCT) : null
  const validActualPct =
    typeof actualLvtPct === 'number' && Number.isFinite(actualLvtPct) && actualLvtPct >= 0 && actualLvtPct <= 100
      ? actualLvtPct
      : null

  return (
    <div
      className={`fp-vt-slider-box${isDragging ? ' is-dragging' : ''}${effectiveDirty ? ' is-dirty' : ''}${compact ? ' is-compact' : ''}`}
      onMouseDown={e => e.stopPropagation()}
      onPointerDown={e => e.stopPropagation()}
    >
      <div className="fp-vt-slider-head">
        <span className="fp-vt-target-lbl" title={labelTitle}>
          {label}
          {!thresholds.isCustomTarget && !effectiveDirty && (
            <em className="fp-vt-target-default-tag">{t('기본')}</em>
          )}
          {effectiveDirty && (
            <em className="fp-vt-target-preview-tag">{t('미리보기')}</em>
          )}
        </span>
        <div className="fp-vt-target-ctrl">
          <output
            className={`fp-vt-target-val${isDragging ? ' is-dragging' : ''}${effectiveDirty ? ' is-dirty' : ''}`}
            aria-live="polite"
          >
            {formatVtPct(displayPct)}%
          </output>
          {effectiveDirty ? (
            <button
              type="button"
              className="fp-vt-target-clear"
              aria-label={t('목표 LVT 미리보기 되돌리기')}
              title={
                savedTarget != null
                  ? t('저장된 블록 목표({{savedTarget}}%)로 되돌리기', { savedTarget: formatVtPct(savedTarget) })
                  : t('기본값({{defaultVtTargetLvtPct}}%)으로 되돌리기', { defaultVtTargetLvtPct: DEFAULT_VT_TARGET_LVT_PCT })
              }
              disabled={vtTargetSaving}
              onMouseDown={e => e.preventDefault()}
              onClick={handleRevert}
            >
              <RotateCcw size={11} aria-hidden="true" />
            </button>
          ) : (
            canPersistTargetLvt && savedTarget != null && (
              <button
                type="button"
                className="fp-vt-target-clear"
                aria-label={t('블록 목표 LVT 초기화')}
                title={t('저장된 블록 목표 해제 (기본 {{defaultVtTargetLvtPct}}%로 복귀)', { defaultVtTargetLvtPct: DEFAULT_VT_TARGET_LVT_PCT })}
                disabled={vtTargetSaving}
                onMouseDown={e => e.preventDefault()}
                onClick={() => void commitVtTarget(null)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            )
          )}
          {canPersistTargetLvt && (
            <button
              type="button"
              className={`fp-vt-target-save${effectiveDirty ? ' is-dirty' : ''}${vtTargetSavedFlash && !effectiveDirty ? ' is-saved' : ''}`}
              disabled={!effectiveDirty || vtTargetSaving}
              onMouseDown={e => e.preventDefault()}
              onClick={() => {
                const val = flushPendingSliderVal()
                void commitVtTarget(val)
              }}
            >
              <StableLabel reserve={t('저장됨')}>{vtTargetSaving ? '…' : vtTargetSavedFlash && !effectiveDirty ? t('저장됨') : t('저장')}</StableLabel>
            </button>
          )}
        </div>
      </div>

      <div className="fp-vt-slider-track-wrap">
        <div
          className="fp-vt-slider-track-bg"
          style={{ background: trackGradient }}
          aria-hidden="true"
        />
        {savedMarkPct !== null && (
          <span
            className="fp-vt-slider-saved-mark"
            style={{ left: `${pctToTrackRatio(savedMarkPct)}%` }}
            title={savedTarget != null ? t('저장된 블록 목표 {{savedTarget}}%', { savedTarget: formatVtPct(savedTarget) }) : t('기본 목표 {{defaultVtTargetLvtPct}}%', { defaultVtTargetLvtPct: DEFAULT_VT_TARGET_LVT_PCT })}
            aria-hidden="true"
          />
        )}
        {validActualPct !== null && (
          <span
            className="fp-vt-slider-actual-mark"
            style={{ left: `${pctToTrackRatio(validActualPct)}%` }}
            title={t('현재 평균 LVT {{validActualPct}}%', { validActualPct: formatVtPct(validActualPct) })}
            aria-hidden="true"
          />
        )}
        <input
          type="range"
          min={1}
          max={100}
          step={1}
          className="fp-vt-slider-input"
          aria-label={t('블록 목표 LVT 비율 (%)')}
          aria-valuetext={`${formatVtPct(displayPct)}%`}
          title={sliderTitle ?? t('슬라이더를 움직여 목표 LVT 기준을 실시간으로 조절합니다 (현재 {{displayPct}}%)', { displayPct: formatVtPct(displayPct) })}
          value={Math.max(1, Math.min(100, displayPct))}
          disabled={vtTargetSaving}
          onPointerDown={() => setIsDragging(true)}
          onPointerUp={() => {
            setIsDragging(false)
            flushPendingSliderVal()
          }}
          onPointerCancel={() => setIsDragging(false)}
          onBlur={() => {
            setIsDragging(false)
            flushPendingSliderVal()
          }}
          onChange={e => {
            const next = Math.max(1, Math.min(100, Number(e.target.value)))
            if (!Number.isFinite(next)) return
            setVtTargetSavedFlash(false)
            onUserSlideStart?.()
            scheduleDraftUpdate(next)
          }}
          onKeyDown={e => {
            if (stopKeyPropagation && (
              e.key === 'ArrowLeft' || e.key === 'ArrowRight'
              || e.key === 'ArrowUp' || e.key === 'ArrowDown'
              || e.key === 'Home' || e.key === 'End'
              || e.key === 'PageUp' || e.key === 'PageDown'
            )) {
              e.stopPropagation()
            }
            if (e.key === 'Enter') {
              e.preventDefault()
              if (stopKeyPropagation) e.stopPropagation()
              if (canPersistTargetLvt && effectiveDirty) {
                const val = flushPendingSliderVal()
                void commitVtTarget(val)
              }
            } else if (e.key === 'Escape') {
              e.preventDefault()
              if (stopKeyPropagation) e.stopPropagation()
              handleRevert()
              e.currentTarget.blur()
            }
          }}
        />
      </div>

      <div className="fp-vt-slider-scale" aria-hidden="true">
        <span>1%</span>
        <span>25%</span>
        <span>50%</span>
        <span>75%</span>
        <span>100%</span>
      </div>
    </div>
  )
}
