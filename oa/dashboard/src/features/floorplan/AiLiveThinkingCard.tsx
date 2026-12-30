import { useEffect, useRef, useState } from 'react'
import { Brain, Database, LoaderCircle } from 'lucide-react'
import { formatStreamHintLabel, type AiLiveThinkingState } from './aiCommandStream'
import { useTranslation } from 'react-i18next'
import { dataText } from '@/lib/dataText'

interface AiLiveThinkingCardProps {
  state: AiLiveThinkingState
}

export function AiLiveThinkingCard({ state }: AiLiveThinkingCardProps) {
  const { t } = useTranslation()
  const [elapsedSec, setElapsedSec] = useState(() => Math.max(0, (Date.now() - state.startedAt) / 1000))
  const bodyRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const update = () => setElapsedSec(Math.max(0, (Date.now() - state.startedAt) / 1000))
    update()
    const id = window.setInterval(update, 200)
    return () => window.clearInterval(id)
  }, [state.startedAt])

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight
    }
  }, [state.thinkingText, state.draftReply])

  const trimmedThinking = state.thinkingText.trim()
  const trimmedDraft = state.draftReply.trim()
  const hasLiveText = Boolean(trimmedThinking || trimmedDraft)

  return (
    <div className="fp-ai-thinking-card" role="status" aria-live="polite" data-phase={state.phase}>
      <div className="fp-ai-thinking-head">
        <span className="fp-ai-thinking-title">
          {state.phase === 'thinking' ? (
            <Brain size={13} className="fp-ai-thinking-pulse" aria-hidden="true" />
          ) : (
            <LoaderCircle size={13} className="spin" aria-hidden="true" />
          )}
          <span>{dataText(state.label)}</span>
        </span>
        <span className="fp-ai-thinking-meta">
          {state.hop > 0 && (
            <span className="fp-ai-thinking-hop">
              {t('{{hop}}/{{maxHops}}단계', { hop: state.hop + 1, maxHops: state.maxHops })}
            </span>
          )}
          <span className="fp-ai-thinking-timer">{elapsedSec.toFixed(1)}s</span>
        </span>
      </div>

      {state.querySummary && (
        <div className="fp-ai-thinking-query">
          <Database size={11} aria-hidden="true" />
          <span>{dataText(state.querySummary)}</span>
        </div>
      )}

      {state.hints.length > 0 && (
        <div className="fp-ai-thinking-hints">
          {state.hints.map(h => (
            <span key={h} className="fp-ai-thinking-hint-chip">
              {formatStreamHintLabel(h)}
            </span>
          ))}
        </div>
      )}

      {hasLiveText && (
        <div ref={bodyRef} className="fp-ai-thinking-body">
          {trimmedThinking ? (
            <div className="fp-ai-thinking-stream">
              {trimmedThinking}
              <span className="fp-ai-thinking-caret" aria-hidden="true" />
            </div>
          ) : (
            <div className="fp-ai-thinking-draft">
              <span className="fp-ai-thinking-draft-tag">{t('구상 중')}</span>
              <span>{trimmedDraft}</span>
              <span className="fp-ai-thinking-caret" aria-hidden="true" />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
