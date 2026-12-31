import aiCommandCatalog from './command/aiCommandCatalog.json'
import type { ResponseFormat } from '@/lib/fetchJson'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

export type AiStreamAuthRequestFn = <T>(
  path: string,
  body?: Record<string, unknown> | string,
  plain?: ResponseFormat,
  signal?: AbortSignal,
) => Promise<T>

export type AiLiveThinkingPhase =
  | 'preparing'
  | 'connecting'
  | 'thinking'
  | 'drafting'
  | 'querying'
  | 'validating'
  | 'retrying'
  | 'applying'

export interface AiLiveThinkingState {
  phase: AiLiveThinkingPhase
  label: string
  thinkingText: string
  draftReply: string
  hints: string[]
  querySummary: string
  hop: number
  maxHops: number
  modelLabel: string
  startedAt: number
}

export interface AiPlanStreamHandlers {
  onStatus?: (ev: { phase: AiLiveThinkingPhase; label: string; model?: string; attempt?: number }) => void
  onThinkingDelta?: (delta: string) => void
  onDraft?: (ev: { reply?: string; hints?: string[] }) => void
}

const MAX_CLIENT_THINKING_CHARS = 3000

/** Server-side sandboxed Python computation step returned alongside an OA AI plan. */
export interface AiComputationRecord {
  queryType: 'python.run'
  title: string
  summary: string
  code: string
  ok: boolean
  purpose?: string
  result?: unknown
  hasResult: boolean
  stdout?: string
  error?: string
  errorType?: string
  elapsedMs?: number
}

const MAX_CLIENT_COMPUTATIONS = 8

export function normalizeAiComputations(raw: unknown): AiComputationRecord[] {
  if (!Array.isArray(raw)) return []
  const out: AiComputationRecord[] = []
  for (const item of raw.slice(0, MAX_CLIENT_COMPUTATIONS)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.queryType !== 'python.run' || typeof rec.code !== 'string') continue
    out.push({
      queryType: 'python.run',
      title: typeof rec.title === 'string' && rec.title ? rec.title.slice(0, 80) : i18n.t('Python 계산'),
      summary: typeof rec.summary === 'string' ? rec.summary.slice(0, 400) : '',
      code: rec.code.slice(0, 6000),
      ok: rec.ok === true,
      purpose: typeof rec.purpose === 'string' ? rec.purpose.slice(0, 300) : undefined,
      result: rec.result,
      hasResult: Object.prototype.hasOwnProperty.call(rec, 'result'),
      stdout: typeof rec.stdout === 'string' ? rec.stdout.slice(0, 4000) : undefined,
      error: typeof rec.error === 'string' ? rec.error.slice(0, 600) : undefined,
      errorType: typeof rec.error_type === 'string' ? rec.error_type.slice(0, 60) : undefined,
      elapsedMs: typeof rec.elapsed_ms === 'number' ? rec.elapsed_ms : undefined,
    })
  }
  return out
}

/** Compact form carried into the next hop's `query_results` so the model can reuse prior computations. */
export function serializeAiComputation(rec: AiComputationRecord): Record<string, unknown> {
  return {
    queryType: rec.queryType,
    title: rec.title,
    summary: rec.summary,
    ok: rec.ok,
    code: rec.code.length > 800 ? `${rec.code.slice(0, 800)}…` : rec.code,
    ...(rec.hasResult ? { result: rec.result } : {}),
    ...(rec.stdout ? { stdout: rec.stdout.slice(0, 2000) } : {}),
    ...(rec.error ? { error: rec.error, error_type: rec.errorType } : {}),
  }
}

const HINT_LABELS: Record<string, string> = (() => {
  const map: Record<string, string> = { ...(aiCommandCatalog.extraHints || {}) }
  for (const [k, v] of Object.entries(aiCommandCatalog.reviewActions)) map[k] = v.hint
  for (const [k, v] of Object.entries(aiCommandCatalog.reviewQueries)) map[k] = v.hint
  for (const [k, v] of Object.entries(aiCommandCatalog.topActions)) map[k] = v.hint
  for (const [k, v] of Object.entries(aiCommandCatalog.topQueries)) map[k] = v.hint
  return map
})()

export function formatStreamHintLabel(type: string): string {
  return dataText(HINT_LABELS[type] || type)
}

export function appendThinkingText(prev: string, delta: string): string {
  if (!delta) return prev
  const next = prev + delta
  if (next.length <= MAX_CLIENT_THINKING_CHARS) return next
  return next.slice(next.length - MAX_CLIENT_THINKING_CHARS)
}

function makeStreamError(message: string, code?: string, status?: number): Error & { code?: string; status?: number } {
  const err = new Error(message) as Error & { code?: string; status?: number }
  if (code) err.code = code
  if (typeof status === 'number') err.status = status
  return err
}

function normalizePhase(raw: unknown): AiLiveThinkingPhase {
  switch (raw) {
    case 'preparing':
    case 'connecting':
    case 'thinking':
    case 'drafting':
    case 'querying':
    case 'validating':
    case 'retrying':
    case 'applying':
      return raw
    default:
      return 'thinking'
  }
}

/**
 * Call `/api/floorplan/ai/plan/stream` over SSE and invoke live thinking/progress callbacks.
 * Gracefully falls back to legacy JSON `/api/floorplan/ai/plan` if the server/proxy returns 404/405
 * or does not expose a readable response body stream.
 */
export async function requestFloorplanAiPlanStream<T>(
  authRequest: AiStreamAuthRequestFn,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  handlers: AiPlanStreamHandlers,
): Promise<T> {
  let response: Response
  try {
    response = await authRequest<Response>(
      '/api/floorplan/ai/plan/stream',
      payload,
      'response',
      signal,
    )
  } catch (err) {
    const status = (err as { status?: number })?.status
    if (status === 404 || status === 405) {
      return authRequest<T>('/api/floorplan/ai/plan', payload, false, signal)
    }
    throw err
  }

  const contentType = (response.headers?.get('content-type') || '').toLowerCase()
  if (!contentType.includes('text/event-stream') || !response.body) {
    return await response.json() as T
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  let finalResult: T | null = null
  let streamErr: (Error & { code?: string; status?: number }) | null = null

  const processLine = (rawLine: string) => {
    const line = rawLine.trim()
    if (!line || line.startsWith(':') || !line.startsWith('data:')) return
    const jsonStr = line.slice(5).trim()
    if (!jsonStr || jsonStr === '[DONE]') return
    let evt: Record<string, unknown>
    try {
      evt = JSON.parse(jsonStr) as Record<string, unknown>
    } catch {
      return
    }
    const evType = evt.type
    if (evType === 'status') {
      handlers.onStatus?.({
        phase: normalizePhase(evt.phase),
        label: typeof evt.label === 'string' && evt.label.trim() ? evt.label.trim() : i18n.t('AI가 생각 중입니다…'),
        model: typeof evt.model === 'string' ? evt.model : undefined,
        attempt: typeof evt.attempt === 'number' ? evt.attempt : undefined,
      })
    } else if (evType === 'thinking') {
      if (typeof evt.delta === 'string' && evt.delta) {
        handlers.onThinkingDelta?.(evt.delta)
      }
    } else if (evType === 'draft') {
      handlers.onDraft?.({
        reply: typeof evt.reply === 'string' ? evt.reply : undefined,
        hints: Array.isArray(evt.hints)
          ? evt.hints.filter((h): h is string => typeof h === 'string')
          : typeof evt.hint === 'string'
            ? [evt.hint]
            : undefined,
      })
    } else if (evType === 'result') {
      finalResult = {
        plan: evt.plan,
        model_meta: evt.model_meta,
        ...(evt.computations !== undefined ? { computations: evt.computations } : {}),
      } as T
    } else if (evType === 'error') {
      const msg = typeof evt.message === 'string' && evt.message.trim()
        ? evt.message.trim()
        : i18n.t('OA AI 계획 수립에 실패했습니다.')
      const code = typeof evt.code === 'string' ? evt.code : 'AI_CALL_FAILED'
      const status = typeof evt.status === 'number' ? evt.status : 502
      streamErr = makeStreamError(msg, code, status)
    }
  }

  try {
    while (true) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (value) {
        buf += decoder.decode(value, { stream: !done })
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          processLine(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
          nl = buf.indexOf('\n')
        }
      }
      if (done) {
        const tail = decoder.decode()
        if (tail) buf += tail
        if (buf.trim()) processLine(buf)
        break
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore already released stream lock
    }
  }

  if (streamErr) throw streamErr
  if (finalResult !== null) return finalResult
  throw makeStreamError(i18n.t('OA AI 스트림이 결과 없이 종료되었습니다.'), 'INVALID_AI_RESPONSE', 502)
}
