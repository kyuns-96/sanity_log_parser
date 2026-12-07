import { CheckCircle2, ChevronRight, Terminal, XCircle } from 'lucide-react'
import type { AiComputationRecord } from './aiCommandStream'

function formatResultValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** Read-only log cards for server-side sandboxed Python computations used by the OA AI planner. */
export function AiComputationCards({ items }: { items?: AiComputationRecord[] }) {
  if (!items || items.length === 0) return null
  return (
    <div className="fp-ai-compute-list">
      {items.map((c, idx) => (
        <div key={`comp-${idx}`} className={`fp-ai-compute-card${c.ok ? ' is-ok' : ' is-error'}`}>
          <div className="fp-ai-compute-head">
            <Terminal size={12} aria-hidden="true" />
            <strong>{c.title}</strong>
            {c.ok
              ? <CheckCircle2 size={12} className="fp-ai-compute-status" aria-label="성공" />
              : <XCircle size={12} className="fp-ai-compute-status" aria-label="오류" />}
            {typeof c.elapsedMs === 'number' && <span className="fp-ai-compute-ms">{c.elapsedMs}ms</span>}
          </div>
          {c.purpose && <div className="fp-ai-compute-purpose">{c.purpose}</div>}
          {c.ok && c.hasResult && (
            <pre className="fp-ai-compute-out">{formatResultValue(c.result)}</pre>
          )}
          {c.stdout && <pre className="fp-ai-compute-out is-stdout">{c.stdout}</pre>}
          {!c.ok && (
            <div className="fp-ai-compute-err">{c.errorType ? `${c.errorType}: ` : ''}{c.error || c.summary}</div>
          )}
          <details className="fp-ai-compute-code">
            <summary>
              <ChevronRight size={11} aria-hidden="true" />
              <span>실행 코드 보기</span>
            </summary>
            <pre>{c.code}</pre>
          </details>
        </div>
      ))}
    </div>
  )
}
