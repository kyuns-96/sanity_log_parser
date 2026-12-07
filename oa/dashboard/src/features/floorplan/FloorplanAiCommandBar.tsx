import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import {
  AlertTriangle,
  Ban,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  CornerDownLeft,
  Cpu,
  Crosshair,
  HelpCircle,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  X,
  Zap,
} from 'lucide-react'
import { FloatingLegendPanel } from './FloatingLegendPanel'
import { AiLiveThinkingCard } from './AiLiveThinkingCard'
import { AiComputationCards } from './AiComputationCards'
import {
  appendThinkingText,
  normalizeAiComputations,
  requestFloorplanAiPlanStream,
  serializeAiComputation,
  type AiComputationRecord,
  type AiLiveThinkingState,
} from './aiCommandStream'
import { formatTelemetryBadge, isTransientOaAiError } from './TopAiCommandBar'
import type { ResponseFormat } from '@/lib/fetchJson'
import {
  describeActionShort,
  validatePlanEnvelope,
  type FloorplanAction,
  type FloorplanAiPlanEnvelope,
  type FloorplanClarification,
  type FloorplanClarificationOption,
  type FloorplanUnsupportedReasonCode,
} from './floorplanCommandSchema'
import {
  buildFloorplanContextDigest,
  executeConfirmedTier2Action,
  executeFloorplanActions,
  guardPlanCapabilities,
  interpretLocalCommand,
  restoreUndoSnapshot,
  runFloorplanQuery,
  runFloorplanQueryAsync,
  type ActionTraceItem,
  type FloorplanCommandHost,
  type FloorplanUndoSnapshot,
  type QueryResultEntry,
} from './floorplanCommandEngine'

export interface OaFloorplanConnectionChoice {
  id: string
  label: string
  model: string
  models: string[]
  credential_ready: boolean
  credential_error?: string | null
  issuance_url?: string | null
}

export interface OaFloorplanModelsResponse {
  available: boolean
  connections: OaFloorplanConnectionChoice[]
  default_connection_id: string | null
  default_model_id: string | null
  legacy_env_ready: boolean
  legacy_models: string[]
  notice?: string | null
}

interface OaFloorplanPlanResponse {
  plan: unknown
  model_meta?: {
    model?: string | null
    requested_model?: string | null
    connection_label?: string | null
    prompt_version?: string | null
    usage?: Record<string, number>
    timing_ms?: { auth_ms?: number; llm_ms?: number; total_ms?: number }
    prompt_bytes?: number
    reasoning_adjusted?: string | null
    repaired?: boolean
    attempts?: number
    retries?: number
  }
  computations?: unknown
}

export type AiEngineSource = 'oa_ai' | 'local'

export interface AiCommandLogEntry {
  id: string
  timestamp: string
  input: string
  reply: string
  source: AiEngineSource
  modelLabel?: string
  hopCount?: number
  timingMs?: { auth_ms?: number; llm_ms?: number; total_ms?: number }
  usage?: Record<string, number>
  repaired?: boolean
  reasoningAdjusted?: string | null
  retries?: number
  envelope: FloorplanAiPlanEnvelope
  applied: ActionTraceItem[]
  skipped: ActionTraceItem[]
  queries: QueryResultEntry[]
  computations?: AiComputationRecord[]
  pendingConfirmations: {
    action: FloorplanAction
    status: 'pending' | 'confirmed' | 'cancelled' | 'error'
    detail?: string
  }[]
  warnings?: string[]
  undoSnapshotId?: string
  capturedSnapshotDataUrl?: string
  clarifyResolved?: boolean
}

export type FloorplanAuthRequestFn = <T>(
  path: string,
  body?: Record<string, unknown> | string,
  plain?: ResponseFormat,
  signal?: AbortSignal,
) => Promise<T>

export interface FloorplanAiCommandBarProps {
  hostRef: RefObject<FloorplanCommandHost | null>
  stageRef: RefObject<HTMLDivElement | null>
  stageBounds: { w: number; h: number; topInset: number; bottomInset: number }
  collapsed: boolean
  onToggleCollapse: () => void
  focusSignal: number
  zIndex: number
  onFocus: () => void
  onInteractingChange?: (interacting: boolean) => void
  authRequest: FloorplanAuthRequestFn
  demo: boolean
  areaProjectId?: string
  hasCtsPack: boolean
  hasRoutingPack: boolean
  hasCompareScene: boolean
  isSplit: boolean
  focusedPaneNumber: number
  canWrite: boolean
}

const STORAGE_KEY = 'design_atlas.fp.ai_cmd_bar.v1'
const MAX_LOG_ENTRIES = 30
const MAX_UNDO_STACK = 20
const MAX_AI_HOPS = 3
const MAX_HISTORY_TURNS = 10
// Covers every hop plus server-side sandboxed Python compute turns (nginx /api/floorplan allows 120s).
const CLIENT_REQUEST_TIMEOUT_MS = 100_000

const UNSUPPORTED_REASON_LABELS: Record<FloorplanUnsupportedReasonCode, string> = {
  capability_not_supported: '뷰어 기능 미지원',
  data_not_loaded: '데이터 미로드',
  permission_denied: '권한 부족',
  external_tool_required: '외부 EDA 도구 필요',
  out_of_scope: '보안·범위 제한',
}

function isDeterministicLocalInput(raw: string): boolean {
  const t = raw.trim()
  if (!t) return true
  if (t.startsWith('/') || t.startsWith('{') || t.startsWith('[')) return true
  if (/^(?:get_cells|get_nets|get_pins)\b/i.test(t)) return true
  return /\b(?:create_bound|createFence|createGuide|createInstGroup|addInstToInstGroup|setObjFPlanBox)\b/i.test(t)
}

function formatAiNoticeLabel(notice?: string | null): string {
  if (!notice) return 'OA AI 미연결'
  if (notice === 'AI_USER_TOKEN_REQUIRED') return '개인 AI 토큰 필요'
  if (notice === 'AI_USER_TOKEN_EXPIRED') return '개인 AI 토큰 만료'
  if (notice === 'AI_CREDENTIAL_SCOPE_CHANGED') return 'AI 토큰 재등록 필요'
  if (notice === 'AI_OA_CONNECTION_REQUIRED') return 'OA 직접 연결 필요'
  return 'OA AI 미설정'
}

export function FloorplanAiCommandBar({
  hostRef,
  stageRef,
  stageBounds,
  collapsed,
  onToggleCollapse,
  focusSignal,
  zIndex,
  onFocus,
  onInteractingChange,
  authRequest,
  demo,
  areaProjectId,
  hasCtsPack,
  hasRoutingPack,
  hasCompareScene,
  isSplit,
  focusedPaneNumber,
  canWrite,
}: FloorplanAiCommandBarProps) {
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [liveThinking, setLiveThinking] = useState<AiLiveThinkingState | null>(null)
  const [entries, setEntries] = useState<AiCommandLogEntry[]>([])
  const [undoStack, setUndoStack] = useState<{ id: string; snapshot: FloorplanUndoSnapshot }[]>([])
  const [expandedJsonIds, setExpandedJsonIds] = useState<Set<string>>(() => new Set())
  const [historyIdx, setHistoryIdx] = useState(-1)

  // Phase 2 OA AI model discovery & selection
  const [modelsInfo, setModelsInfo] = useState<OaFloorplanModelsResponse | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [engineSource, setEngineSource] = useState<AiEngineSource>('local')
  const [selectedConnectionId, setSelectedConnectionId] = useState<string>('')
  const [selectedModelId, setSelectedModelId] = useState<string>('')
  const [localFirstFastPath, setLocalFirstFastPath] = useState(false)

  const promptHistoryRef = useRef<string[]>([])
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const feedRef = useRef<HTMLDivElement | null>(null)
  const abortCtrlRef = useRef<AbortController | null>(null)

  const loadOaModels = useCallback(async (opts?: { force?: boolean }) => {
    if (demo && !opts?.force) {
      setModelsInfo({
        available: false,
        connections: [],
        default_connection_id: null,
        default_model_id: null,
        legacy_env_ready: false,
        legacy_models: [],
        notice: 'AI_NOT_CONFIGURED',
      })
      return
    }
    setModelsLoading(true)
    try {
      const info = await authRequest<OaFloorplanModelsResponse>('/api/floorplan/ai/models')
      setModelsInfo(info)
      if (info.default_connection_id) {
        setSelectedConnectionId(prev => (
          prev && info.connections.some(c => c.id === prev) ? prev : info.default_connection_id!
        ))
      }
      if (info.default_model_id) {
        setSelectedModelId(prev => prev || info.default_model_id!)
      }
      if (info.available) {
        setEngineSource('oa_ai')
      }
    } catch {
      // Keep local engine usable cleanly when OA AI endpoint is unconfigured/unavailable
      setModelsInfo(prev => prev || {
        available: false,
        connections: [],
        default_connection_id: null,
        default_model_id: null,
        legacy_env_ready: false,
        legacy_models: [],
        notice: 'AI_NOT_CONFIGURED',
      })
    } finally {
      setModelsLoading(false)
    }
  }, [authRequest, demo])

  useEffect(() => {
    void loadOaModels()
  }, [loadOaModels])

  useEffect(() => () => {
    abortCtrlRef.current?.abort()
  }, [])

  useEffect(() => {
    if (!collapsed && focusSignal > 0) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus()
      })
    }
  }, [collapsed, focusSignal])

  useEffect(() => {
    if (feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight
    }
  }, [entries.length, liveThinking?.phase, liveThinking?.label, liveThinking?.thinkingText, liveThinking?.draftReply])

  const activeConnection = useMemo(
    () => modelsInfo?.connections.find(c => c.id === selectedConnectionId) || modelsInfo?.connections[0] || null,
    [modelsInfo, selectedConnectionId],
  )

  const activeModelChoices = useMemo(() => {
    if (activeConnection) return activeConnection.models
    if (modelsInfo?.legacy_env_ready) return modelsInfo.legacy_models
    return []
  }, [activeConnection, modelsInfo])

  useEffect(() => {
    if (!activeModelChoices.length) return
    if (!selectedModelId || !activeModelChoices.includes(selectedModelId)) {
      setSelectedModelId(activeConnection?.model || modelsInfo?.default_model_id || activeModelChoices[0])
    }
  }, [activeConnection, activeModelChoices, modelsInfo?.default_model_id, selectedModelId])

  const oaAiReady = Boolean(
    activeConnection
      ? activeConnection.credential_ready
      : modelsInfo?.legacy_env_ready,
  )

  const latestClarification = useMemo<FloorplanClarification | null>(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (e.envelope.mode === 'clarify' && e.envelope.clarification && !e.clarifyResolved) {
        return e.envelope.clarification
      }
      if (e.envelope.mode === 'execute') return null
    }
    return null
  }, [entries])

  const quickPrompts = useMemo(() => {
    const list: { label: string; prompt: string }[] = []
    if (hasRoutingPack) {
      list.push({ label: 'Routing 핫스팟 확대', prompt: 'routing congestion 제일 심한 곳 확대' })
    }
    list.push({ label: 'LVT 40%+ 히트맵', prompt: 'LVT 히트맵 켜고 40% 이상만 보여줘' })
    if (hasCtsPack) {
      list.push({ label: 'CTS 최악 Skew 줌인', prompt: 'CTS skew 제일 큰 sink 찾아서 줌인해줘' })
    }
    if (hasCompareScene) {
      list.push({ label: '이전 Step 밀도 Δ', prompt: '이전 스텝 밀도 비교 켜줘' })
    }
    list.push({ label: isSplit ? '분할 해제' : '좌우 분할 + 동기화', prompt: isSplit ? '분할 해제해줘' : '좌우 분할하고 카메라 동기화 켜줘' })
    list.push({ label: '모듈 전체 색칠', prompt: '모듈 전체 색칠해줘' })
    list.push({ label: '화면 맞춤', prompt: '화면 맞춤' })
    list.push({ label: '컨텍스트 JSON', prompt: '/context' })
    return list
  }, [hasCtsPack, hasRoutingPack, hasCompareScene, isSplit])

  const handleUndoLatest = useCallback(() => {
    const host = hostRef.current
    if (!host) return
    setUndoStack(prev => {
      if (!prev.length) return prev
      const last = prev[prev.length - 1]
      restoreUndoSnapshot(host, last.snapshot)
      host.setNotice(`AI 커맨드 되돌리기 완료 (${last.snapshot.label})`)
      return prev.slice(0, -1)
    })
  }, [hostRef])

  const handleAbort = useCallback(() => {
    abortCtrlRef.current?.abort()
    abortCtrlRef.current = null
    setBusy(false)
    setLiveThinking(null)
  }, [])

  const applyResolvedEnvelope = useCallback(async (
    rawInput: string,
    rawEnvelope: FloorplanAiPlanEnvelope,
    opts: {
      source: AiEngineSource
      modelLabel?: string
      hopCount?: number
      timingMs?: { auth_ms?: number; llm_ms?: number; total_ms?: number }
      usage?: Record<string, number>
      repaired?: boolean
      reasoningAdjusted?: string | null
      retries?: number
      preExecutedQueries?: QueryResultEntry[]
      computations?: AiComputationRecord[]
      extraWarnings?: string[]
    },
  ) => {
    const host = hostRef.current
    if (!host) return
    const envelope = guardPlanCapabilities(rawEnvelope, host)
    const queries: QueryResultEntry[] = [...(opts.preExecutedQueries || [])]
    if (envelope.mode === 'query' && envelope.queries?.length) {
      for (const q of envelope.queries) {
        queries.push(await runFloorplanQueryAsync(host, q))
      }
    }

    let applied: ActionTraceItem[] = []
    let skipped: ActionTraceItem[] = []
    let pendingConfirmations: AiCommandLogEntry['pendingConfirmations'] = []
    let undoSnapshotId: string | undefined
    let capturedSnapshotDataUrl: string | undefined

    if (envelope.mode === 'execute' && envelope.actions?.length) {
      const res = await executeFloorplanActions(host, envelope.actions, {
        label: rawInput.length > 36 ? `${rawInput.slice(0, 36)}…` : rawInput,
      })
      applied = res.applied
      skipped = res.skipped
      capturedSnapshotDataUrl = res.capturedSnapshotDataUrl
      pendingConfirmations = res.pendingConfirmations.map(a => ({
        action: a,
        status: 'pending' as const,
      }))
      if (res.undoSnapshot) {
        undoSnapshotId = `undo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
        const snap = res.undoSnapshot
        setUndoStack(prev => [...prev.slice(-(MAX_UNDO_STACK - 1)), { id: undoSnapshotId!, snapshot: snap }])
      }
    }

    const entry: AiCommandLogEntry = {
      id: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      timestamp: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
      input: rawInput,
      reply: envelope.reply,
      source: opts.source,
      modelLabel: opts.modelLabel,
      hopCount: opts.hopCount,
      timingMs: opts.timingMs,
      usage: opts.usage,
      repaired: opts.repaired,
      reasoningAdjusted: opts.reasoningAdjusted,
      retries: opts.retries,
      envelope,
      applied,
      skipped,
      queries,
      ...(opts.computations && opts.computations.length > 0 ? { computations: opts.computations } : {}),
      pendingConfirmations,
      warnings: [...(opts.extraWarnings || []), ...(envelope.warnings || [])],
      undoSnapshotId,
      capturedSnapshotDataUrl,
    }
    setEntries(prev => [
      ...prev.slice(-(MAX_LOG_ENTRIES - 1)).map(e => (
        e.envelope.mode === 'clarify' && !e.clarifyResolved ? { ...e, clarifyResolved: true } : e
      )),
      entry,
    ])
  }, [hostRef])

  const buildConversationHistory = useCallback(() => {
    const turns: { role: 'user' | 'assistant'; text: string; mode?: string }[] = []
    for (const e of entries.slice(-6)) {
      turns.push({ role: 'user', text: e.input.slice(0, 1200) })
      const assistantText = e.envelope.mode === 'clarify' && e.envelope.clarification
        ? `${e.reply} | 질문: ${e.envelope.clarification.question} | 선택지: ${e.envelope.clarification.options.map((o, i) => `${i + 1}.${o.label}`).join(', ')}`
        : e.reply
      turns.push({ role: 'assistant', text: assistantText.slice(0, 1600), mode: e.envelope.mode })
    }
    return turns.slice(-MAX_HISTORY_TURNS)
  }, [entries])

  const runViaOaAi = useCallback(async (text: string) => {
    const host = hostRef.current
    if (!host) return
    abortCtrlRef.current?.abort()
    const ctrl = new AbortController()
    abortCtrlRef.current = ctrl
    setBusy(true)

    const accumulatedQueries: QueryResultEntry[] = []
    const accumulatedComputations: AiComputationRecord[] = []
    const serializedQueryResults: Record<string, unknown>[] = []
    const history = buildConversationHistory()
    let modelLabel = selectedModelId || activeConnection?.model || 'OA AI'
    let totalAuthMs = 0
    let totalLlmMs = 0
    let lastUsage: Record<string, number> | undefined
    let anyRepaired = false
    let reasoningAdjusted: string | null = null
    let totalRetries = 0
    let timedOut = false
    const timeoutId = window.setTimeout(() => {
      timedOut = true
      ctrl.abort()
    }, CLIENT_REQUEST_TIMEOUT_MS)

    const startedAt = Date.now()
    let lastQuerySummary = ''

    try {
      for (let hop = 0; hop < MAX_AI_HOPS; hop++) {
        setLiveThinking({
          phase: 'preparing',
          label: hop === 0 ? '도면 컨텍스트와 명령을 분석 중…' : `조회 결과 반영 후 다음 계획 생각 중…`,
          thinkingText: '',
          draftReply: '',
          hints: [],
          querySummary: lastQuerySummary,
          hop,
          maxHops: MAX_AI_HOPS,
          modelLabel,
          startedAt,
        })
        const contextDigest = buildFloorplanContextDigest(host)
        const payload: Record<string, unknown> = {
          message: text,
          workspace_mode: 'review',
          context_digest: contextDigest,
          conversation_history: history,
          query_results: serializedQueryResults,
          hop,
          ...(selectedConnectionId ? { connection_id: selectedConnectionId } : {}),
          ...(selectedModelId ? { model_id: selectedModelId } : {}),
          ...(areaProjectId ? { project_id: areaProjectId } : {}),
        }

        const resp = await requestFloorplanAiPlanStream<OaFloorplanPlanResponse>(
          authRequest,
          payload,
          ctrl.signal,
          {
            onStatus: ev => {
              setLiveThinking(prev => (prev ? {
                ...prev,
                phase: ev.phase,
                label: ev.label,
                modelLabel: ev.model || prev.modelLabel,
                ...(ev.phase === 'retrying' ? { thinkingText: '', draftReply: '', hints: [] } : {}),
              } : prev))
            },
            onThinkingDelta: delta => {
              setLiveThinking(prev => (prev ? {
                ...prev,
                phase: 'thinking',
                thinkingText: appendThinkingText(prev.thinkingText, delta),
              } : prev))
            },
            onDraft: ev => {
              setLiveThinking(prev => (prev ? {
                ...prev,
                phase: 'drafting',
                draftReply: ev.reply !== undefined ? ev.reply : prev.draftReply,
                hints: ev.hints && ev.hints.length > 0 ? ev.hints : prev.hints,
              } : prev))
            },
          },
        )
        if (resp.model_meta?.model) {
          modelLabel = resp.model_meta.model
        }
        if (resp.model_meta?.timing_ms) {
          totalAuthMs += resp.model_meta.timing_ms.auth_ms ?? 0
          totalLlmMs += resp.model_meta.timing_ms.llm_ms ?? 0
        }
        if (resp.model_meta?.usage) lastUsage = resp.model_meta.usage
        if (resp.model_meta?.repaired) anyRepaired = true
        if (resp.model_meta?.reasoning_adjusted) reasoningAdjusted = resp.model_meta.reasoning_adjusted
        if (typeof resp.model_meta?.retries === 'number') totalRetries += resp.model_meta.retries
        const hopComputations = normalizeAiComputations(resp.computations)
        for (const comp of hopComputations) {
          accumulatedComputations.push(comp)
          serializedQueryResults.push(serializeAiComputation(comp))
        }
        const validated = validatePlanEnvelope(resp.plan)
        if (!validated.value) {
          throw new Error(`AI 응답 형식 오류: ${validated.errors.join('; ')}`)
        }
        const plan = validated.value

        if (plan.mode === 'query' && plan.queries?.length && hop < MAX_AI_HOPS - 1) {
          setLiveThinking(prev => (prev ? {
            ...prev,
            phase: 'querying',
            label: `브라우저 로컬 도면 데이터 조회 중… (${plan.queries!.length}건)`,
            draftReply: plan.reply || prev.draftReply,
            hints: plan.queries!.map(q => q.type),
          } : prev))
          const qSummaries: string[] = []
          for (const q of plan.queries) {
            const qRes = await runFloorplanQueryAsync(host, q, ctrl.signal)
            accumulatedQueries.push(qRes)
            qSummaries.push(`${qRes.title}: ${qRes.summary}`)
            serializedQueryResults.push({
              queryType: qRes.queryType,
              title: qRes.title,
              summary: qRes.summary,
              rows: qRes.rows.slice(0, 50),
            })
          }
          lastQuerySummary = qSummaries.join(' · ').slice(0, 220)
          continue
        }

        if (plan.mode === 'execute' && plan.actions?.length) {
          setLiveThinking(prev => (prev ? {
            ...prev,
            phase: 'applying',
            label: `도면에 액션 적용 중… (${plan.actions!.length}건)`,
            draftReply: plan.reply || prev.draftReply,
          } : prev))
        }

        await applyResolvedEnvelope(text, plan, {
          source: 'oa_ai',
          modelLabel,
          hopCount: hop + 1,
          timingMs: {
            auth_ms: totalAuthMs,
            llm_ms: totalLlmMs,
            total_ms: totalAuthMs + totalLlmMs,
          },
          usage: lastUsage,
          repaired: anyRepaired,
          reasoningAdjusted,
          retries: totalRetries,
          preExecutedQueries: accumulatedQueries,
          computations: accumulatedComputations,
        })
        return
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError' && !timedOut) {
        const entry: AiCommandLogEntry = {
          id: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          timestamp: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
          input: text,
          reply: 'OA AI 요청을 취소했습니다.',
          source: 'oa_ai',
          modelLabel,
          envelope: { mode: 'reply', reply: 'OA AI 요청을 취소했습니다.' },
          applied: [],
          skipped: [],
          queries: accumulatedQueries,
          pendingConfirmations: [],
        }
        setEntries(prev => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), entry])
        return
      }
      const errMsg = timedOut
        ? `OA AI 서버 응답 대기 시간(${Math.round(CLIENT_REQUEST_TIMEOUT_MS / 1000)}초)을 초과했습니다.`
        : (err instanceof Error ? err.message : 'OA AI 호출에 실패했습니다.')

      // Unstable AI server resilience: auto-fallback to local Review engine when executable locally
      if (timedOut || isTransientOaAiError(err)) {
        const localFallback = interpretLocalCommand(text, host, latestClarification)
        if (
          !localFallback.isUndoRequest
          && (localFallback.envelope.mode === 'execute'
            || localFallback.envelope.mode === 'query'
            || localFallback.envelope.mode === 'unsupported')
        ) {
          await applyResolvedEnvelope(text, localFallback.envelope, {
            source: 'local',
            preExecutedQueries: [...accumulatedQueries, ...(localFallback.preExecutedQueries || [])],
            extraWarnings: [`OA AI 서버 불안정(${errMsg})으로 로컬 엔진으로 자동 전환해 실행했습니다.`],
          })
          return
        }
      }

      const fallbackEntry: AiCommandLogEntry = {
        id: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        timestamp: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
        input: text,
        reply: `OA AI 호출 오류: ${errMsg}`,
        source: 'oa_ai',
        modelLabel,
        envelope: {
          mode: 'unsupported',
          reply: `OA AI 호출 오류: ${errMsg}`,
          unsupported: {
            reasonCode: 'capability_not_supported',
            missingRequirement: errMsg,
            alternatives: [
              { label: 'OA AI 다시 시도', prompt: text },
              { label: '로컬 엔진 도움말 (/help)', prompt: '/help' },
            ],
          },
        },
        applied: [],
        skipped: [],
        queries: accumulatedQueries,
        pendingConfirmations: [],
      }
      setEntries(prev => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), fallbackEntry])
    } finally {
      window.clearTimeout(timeoutId)
      if (abortCtrlRef.current === ctrl) abortCtrlRef.current = null
      setBusy(false)
      setLiveThinking(null)
    }
  }, [
    activeConnection?.model,
    applyResolvedEnvelope,
    areaProjectId,
    authRequest,
    buildConversationHistory,
    hostRef,
    latestClarification,
    selectedConnectionId,
    selectedModelId,
  ])

  const handleSubmit = useCallback(async (overrideText?: string, opts?: { forceLocal?: boolean }) => {
    const text = (overrideText ?? input).trim()
    if (!text || busy) return
    const host = hostRef.current
    if (!host) return
    onFocus()
    if (overrideText === undefined) setInput('')
    setHistoryIdx(-1)
    if (promptHistoryRef.current[0] !== text) {
      promptHistoryRef.current = [text, ...promptHistoryRef.current.slice(0, 39)]
    }

    const useLocal = Boolean(opts?.forceLocal) || engineSource === 'local' || !oaAiReady || isDeterministicLocalInput(text)
    if (!useLocal) {
      if (localFirstFastPath) {
        const fast = interpretLocalCommand(text, host, latestClarification)
        if (
          fast.isUndoRequest
          || fast.envelope.mode === 'execute'
          || fast.envelope.mode === 'query'
          || fast.envelope.mode === 'unsupported'
        ) {
          setBusy(true)
          try {
            if (fast.isUndoRequest) {
              handleUndoLatest()
            } else {
              await applyResolvedEnvelope(text, fast.envelope, {
                source: 'local',
                preExecutedQueries: fast.preExecutedQueries,
              })
            }
          } finally {
            setBusy(false)
          }
          return
        }
      }
      await runViaOaAi(text)
      return
    }

    setBusy(true)
    try {
      const interpreted = interpretLocalCommand(text, host, latestClarification)
      if (interpreted.isUndoRequest) {
        handleUndoLatest()
        const entry: AiCommandLogEntry = {
          id: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          timestamp: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
          input: text,
          reply: undoStack.length ? '직전 AI 커맨드 배치를 되돌렸습니다.' : '되돌릴 실행 이력이 없습니다.',
          source: 'local',
          envelope: interpreted.envelope,
          applied: [],
          skipped: [],
          queries: [],
          pendingConfirmations: [],
        }
        setEntries(prev => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), entry])
        return
      }

      await applyResolvedEnvelope(text, interpreted.envelope, {
        source: 'local',
        preExecutedQueries: interpreted.preExecutedQueries,
      })
    } finally {
      setBusy(false)
    }
  }, [
    applyResolvedEnvelope,
    busy,
    engineSource,
    handleUndoLatest,
    hostRef,
    input,
    latestClarification,
    localFirstFastPath,
    oaAiReady,
    onFocus,
    runViaOaAi,
    undoStack.length,
  ])

  const handleSelectClarifyOption = useCallback(async (entryId: string, opt: FloorplanClarificationOption) => {
    if (busy) return
    setEntries(prev => prev.map(e => (e.id === entryId ? { ...e, clarifyResolved: true } : e)))
    if (opt.action) {
      setBusy(true)
      try {
        await applyResolvedEnvelope(
          opt.label,
          {
            mode: 'execute',
            reply: `'${opt.label}' 선택지를 실행합니다.`,
            actions: [opt.action],
          },
          { source: engineSource === 'oa_ai' && oaAiReady ? 'oa_ai' : 'local' },
        )
      } finally {
        setBusy(false)
      }
      return
    }
    await handleSubmit(opt.value)
  }, [applyResolvedEnvelope, busy, engineSource, handleSubmit, oaAiReady])

  const handleConfirmTier2 = useCallback(async (entryId: string, actionIdx: number, approve: boolean) => {
    const host = hostRef.current
    if (!host) return
    const targetEntry = entries.find(e => e.id === entryId)
    const item = targetEntry?.pendingConfirmations[actionIdx]
    if (!item || item.status !== 'pending') return

    if (!approve) {
      setEntries(prev => prev.map(e => (
        e.id !== entryId
          ? e
          : {
              ...e,
              pendingConfirmations: e.pendingConfirmations.map((c, idx) =>
                idx === actionIdx ? { ...c, status: 'cancelled', detail: '사용자가 취소했습니다.' } : c,
              ),
            }
      )))
      return
    }

    setBusy(true)
    try {
      const res = await executeConfirmedTier2Action(host, item.action)
      setEntries(prev => prev.map(e => (
        e.id !== entryId
          ? e
          : {
              ...e,
              pendingConfirmations: e.pendingConfirmations.map((c, idx) =>
                idx === actionIdx
                  ? { ...c, status: res.ok ? 'confirmed' : 'error', detail: res.detail }
                  : c,
              ),
            }
      )))
    } catch (err) {
      const msg = err instanceof Error ? err.message : '실행 중 오류 발생'
      setEntries(prev => prev.map(e => (
        e.id !== entryId
          ? e
          : {
              ...e,
              pendingConfirmations: e.pendingConfirmations.map((c, idx) =>
                idx === actionIdx ? { ...c, status: 'error', detail: msg } : c,
              ),
            }
      )))
    } finally {
      setBusy(false)
    }
  }, [entries, hostRef])

  const handleFocusQueryTarget = useCallback((target: NonNullable<QueryResultEntry['focusTargets']>[number]) => {
    const host = hostRef.current
    if (!host) return
    const pane = (target.paneId ? host.panes.find(p => p.paneId === target.paneId) : null)
      || host.panes.find(p => p.paneId === host.focusedPaneId)
      || host.panes[0]
    if (!pane?.canvasHandle) return
    if (target.cell) {
      pane.setHighlightedCell?.(target.cell)
      pane.canvasHandle.focusPoint(target.cell.x, target.cell.y, 6.0)
      return
    }
    if (target.bbox) pane.canvasHandle.focusBbox(target.bbox, 0.3)
    else if (target.point) pane.canvasHandle.focusPoint(target.point[0], target.point[1], 3.0)
  }, [hostRef])

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      textareaRef.current?.blur()
      if (!collapsed) onToggleCollapse()
      return
    }
    if (e.key === 'ArrowUp' && !input.includes('\n')) {
      const hist = promptHistoryRef.current
      if (!hist.length) return
      const nextIdx = Math.min(hist.length - 1, historyIdx + 1)
      setHistoryIdx(nextIdx)
      setInput(hist[nextIdx])
      e.preventDefault()
      return
    }
    if (e.key === 'ArrowDown' && historyIdx >= 0 && !input.includes('\n')) {
      const hist = promptHistoryRef.current
      const nextIdx = historyIdx - 1
      setHistoryIdx(nextIdx)
      setInput(nextIdx < 0 ? '' : hist[nextIdx])
      e.preventDefault()
    }
  }

  // Expose deterministic Phase 1/2 browser bridge without secrets
  useEffect(() => {
    const w = window as unknown as {
      __DESIGN_ATLAS_FP_AGENT__?: {
        runCommand: (text: string) => Promise<void>
        executePlan: (plan: FloorplanAiPlanEnvelope) => Promise<void>
        undo: () => void
        getContextDigest: () => Record<string, unknown> | null
        runQuery: (query: Parameters<typeof runFloorplanQuery>[1]) => QueryResultEntry | null
        runQueryAsync: (query: Parameters<typeof runFloorplanQuery>[1]) => Promise<QueryResultEntry | null>
        refreshOaModels: () => Promise<void>
      }
    }
    w.__DESIGN_ATLAS_FP_AGENT__ = {
      runCommand: text => handleSubmit(text),
      executePlan: plan => applyResolvedEnvelope('[programmatic]', plan, { source: 'local' }),
      undo: handleUndoLatest,
      getContextDigest: () => (hostRef.current ? runFloorplanQuery(hostRef.current, { type: 'query.context' }).rawData as Record<string, unknown> : null),
      runQuery: q => (hostRef.current ? runFloorplanQuery(hostRef.current, q) : null),
      runQueryAsync: q => (hostRef.current ? runFloorplanQueryAsync(hostRef.current, q) : Promise.resolve(null)),
      refreshOaModels: () => loadOaModels({ force: true }),
    }
    return () => {
      delete w.__DESIGN_ATLAS_FP_AGENT__
    }
  }, [applyResolvedEnvelope, handleSubmit, handleUndoLatest, hostRef, loadOaModels])

  const stageW = Math.max(360, stageBounds.w)
  const stageH = Math.max(320, stageBounds.h)
  const usableH = Math.max(180, stageH - stageBounds.topInset - stageBounds.bottomInset - 16)
  const defaultW = Math.min(600, Math.max(390, Math.round(stageW * (stageW >= 2400 ? 0.24 : 0.48))))
  const defaultH = Math.min(460, Math.max(290, Math.round(usableH * 0.58)))
  // Anchor in the bottom-right corner of the canvas just left of the 32px zoom stack (right: 12px)
  const defaultRight = Math.min(52, Math.max(12, stageW - (collapsed ? 240 : defaultW) - 12))
  const defaultTop = collapsed
    ? Math.max(10, usableH - 28)
    : Math.max(10, usableH - defaultH + 4)

  const toggleJson = (id: string) => {
    setExpandedJsonIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const headerModeLabel = engineSource === 'oa_ai' && oaAiReady
    ? `OA AI · ${selectedModelId || activeConnection?.model || '준비'}`
    : modelsInfo?.connections.length && !oaAiReady
      ? formatAiNoticeLabel(activeConnection?.credential_error || modelsInfo.notice)
      : '로컬 엔진'

  return (
    <FloatingLegendPanel
      floating
      storageKey={STORAGE_KEY}
      className="fp-ai-cmd-panel"
      ariaLabel="Floorplan AI 자연어 커맨드 바"
      title={(
        <span className="fp-ai-cmd-title">
          <Sparkles size={13} aria-hidden="true" />
          <span>AI 커맨드</span>
        </span>
      )}
      collapsedTitle={(
        <span className="fp-ai-cmd-title">
          <Sparkles size={13} aria-hidden="true" />
          <span>AI 커맨드</span>
          <kbd className="fp-ai-kbd">Ctrl+K</kbd>
        </span>
      )}
      headerExtra={(
        <span
          className={`fp-ai-mode-pill${engineSource === 'oa_ai' && oaAiReady ? ' is-oa' : ''}`}
          title={oaAiReady ? '사내 OA OpenAI 호환 AI 모델 연결됨' : 'OA AI 미연결 시 로컬 규칙·JSON·Tcl 엔진으로 동작합니다'}
        >
          {headerModeLabel}
        </span>
      )}
      stageSize={{ w: stageW, h: stageH }}
      stageRef={stageRef}
      topInset={stageBounds.topInset}
      bottomInset={stageBounds.bottomInset}
      defaultTop={defaultTop}
      defaultRight={defaultRight}
      defaultWidth={defaultW}
      defaultHeight={defaultH}
      defaultMaxWidth={780}
      defaultMaxHeightRatio={0.8}
      collapsedMaxWidth={290}
      minWidth={350}
      minHeight={220}
      zIndex={zIndex}
      onFocus={onFocus}
      collapsed={collapsed}
      onToggleCollapse={onToggleCollapse}
      hideLabel="AI 커맨드 바 숨기기 (한 줄로 접기)"
      hideTitle="접기 (한 줄로 변환 · Ctrl+K로 다시 열기)"
      expandLabel="AI 커맨드 바 펼치기"
      expandTitle="펼치기 (Ctrl+K · 드래그로 이동)"
      resetLabel="AI 커맨드 바 위치·크기 초기화"
      onInteractingChange={onInteractingChange}
    >
      <div className="fp-ai-cmd-inner">
        <div className="fp-ai-cmd-subbar">
          <div className="fp-ai-engine-row">
            <div className="fp-ai-source-switch" role="group" aria-label="AI 실행 모드">
              <button
                type="button"
                className={`fp-ai-source-btn${engineSource === 'oa_ai' && oaAiReady ? ' is-active' : ''}`}
                disabled={!oaAiReady || busy}
                title={oaAiReady ? '사내 OA AI 모델로 자연어 계획 수립' : formatAiNoticeLabel(modelsInfo?.notice)}
                onClick={() => setEngineSource('oa_ai')}
              >
                <Bot size={11} aria-hidden="true" />
                <span>OA AI</span>
              </button>
              <button
                type="button"
                className={`fp-ai-source-btn${engineSource === 'local' || !oaAiReady ? ' is-active' : ''}`}
                disabled={busy}
                title="로컬 규칙·JSON·Tcl 엔진 (모델 호출 없이 즉시 실행)"
                onClick={() => setEngineSource('local')}
              >
                <Cpu size={11} aria-hidden="true" />
                <span>로컬</span>
              </button>
            </div>

            {engineSource === 'oa_ai' && oaAiReady && (
              <>
                {modelsInfo && modelsInfo.connections.length > 1 && (
                  <select
                    className="fp-ai-model-select"
                    aria-label="OA AI 연결 선택"
                    value={selectedConnectionId}
                    disabled={busy}
                    onChange={e => setSelectedConnectionId(e.target.value)}
                  >
                    {modelsInfo.connections.map(conn => (
                      <option key={conn.id} value={conn.id} disabled={!conn.credential_ready}>
                        {conn.label}{!conn.credential_ready ? ' (토큰 필요)' : ''}
                      </option>
                    ))}
                  </select>
                )}
                {activeModelChoices.length > 0 && (
                  <select
                    className="fp-ai-model-select"
                    aria-label="OA AI 모델 선택"
                    value={selectedModelId}
                    disabled={busy}
                    onChange={e => setSelectedModelId(e.target.value)}
                  >
                    {activeModelChoices.map(m => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className={`fp-ai-mini-btn${localFirstFastPath ? ' is-active' : ''}`}
                  disabled={busy}
                  title="단순 뷰어 명령은 로컬에서 0ms 즉시 실행하고, 복합/애매한 요청만 OA AI로 보냅니다"
                  aria-pressed={localFirstFastPath}
                  onClick={() => setLocalFirstFastPath(v => !v)}
                >
                  <Zap size={11} aria-hidden="true" />
                  <span>로컬 우선</span>
                </button>
              </>
            )}

            {!demo && (
              <button
                type="button"
                className="fp-ai-mini-btn"
                disabled={modelsLoading || busy}
                title="사용 가능한 OA AI 연결/모델 다시 확인"
                aria-label="OA AI 모델 목록 새로고침"
                onClick={() => void loadOaModels({ force: true })}
              >
                <RefreshCw size={11} className={modelsLoading ? 'spin' : undefined} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="fp-ai-subbar-actions">
            <span className="fp-ai-target-pill">
              {isSplit ? `창 ${focusedPaneNumber}` : '기준 도면'}
            </span>
            <button
              type="button"
              className="fp-ai-mini-btn"
              disabled={!undoStack.length || busy}
              title={undoStack.length ? `직전 실행 되돌리기 (${undoStack[undoStack.length - 1].snapshot.label})` : '되돌릴 항목 없음'}
              onClick={handleUndoLatest}
            >
              <Undo2 size={12} aria-hidden="true" />
              <span>되돌리기{undoStack.length ? ` (${undoStack.length})` : ''}</span>
            </button>
            {entries.length > 0 && (
              <button
                type="button"
                className="fp-ai-mini-btn"
                title="대화 기록 비우기"
                disabled={busy}
                onClick={() => setEntries([])}
              >
                <Trash2 size={12} aria-hidden="true" />
                <span>지우기</span>
              </button>
            )}
          </div>
        </div>

        <div className="fp-ai-quick-chips" role="group" aria-label="빠른 예시 명령">
          {quickPrompts.map(item => (
            <button
              key={item.label}
              type="button"
              className="fp-ai-chip"
              disabled={busy}
              title={item.prompt}
              onClick={() => void handleSubmit(item.prompt)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div ref={feedRef} className="fp-ai-feed" role="log" aria-live="polite" aria-label="AI 커맨드 실행 로그">
          {entries.length === 0 ? (
            <div className="fp-ai-empty">
              <p>자연어 명령, JSON 액션 플랜(<code>{`{"actions":[...]}`}</code>), 또는 Bound Tcl을 입력하세요.</p>
              <p className="fp-ai-empty-sub">
                모호한 요청은 선택지로 역질문하고, 뷰어에서 불가능한 작업은 사유와 대안을 안내합니다. (<code>/help</code>)
              </p>
            </div>
          ) : (
            entries.map(entry => {
              const jsonOpen = expandedJsonIds.has(entry.id)
              const clar = entry.envelope.mode === 'clarify' ? entry.envelope.clarification : undefined
              const unsup = entry.envelope.mode === 'unsupported' ? entry.envelope.unsupported : undefined

              return (
                <article key={entry.id} className="fp-ai-entry">
                  <div className="fp-ai-entry-user">
                    <span className="fp-ai-entry-time">{entry.timestamp}</span>
                    <span className="fp-ai-entry-prompt">{entry.input}</span>
                    <span
                      className={`fp-ai-src-tag is-${entry.source}`}
                      title={[
                        entry.reasoningAdjusted ? `속도 최적화: ${entry.reasoningAdjusted}` : null,
                        entry.repaired ? '저성능 모델 출력 JSON 자동 보정됨' : null,
                      ].filter(Boolean).join(' · ') || undefined}
                    >
                      {entry.source === 'oa_ai'
                        ? (() => {
                            const tel = formatTelemetryBadge(entry.timingMs, entry.usage, entry.retries)
                            return `${entry.modelLabel || 'OA AI'}${entry.hopCount && entry.hopCount > 1 ? ` · ${entry.hopCount}hop` : ''}${tel ? ` · ${tel}` : ''}`
                          })()
                        : '로컬'}
                    </span>
                  </div>

                  {entry.reply && <div className="fp-ai-entry-reply">{entry.reply}</div>}

                  {clar && (
                    <div className={`fp-ai-clarify-card${entry.clarifyResolved ? ' is-resolved' : ''}`}>
                      <div className="fp-ai-clarify-head">
                        <HelpCircle size={13} aria-hidden="true" />
                        <strong>추가 확인 필요 (역질문)</strong>
                      </div>
                      <p className="fp-ai-clarify-q">{clar.question}</p>
                      {clar.options.length > 0 && (
                        <div className="fp-ai-clarify-options">
                          {clar.options.map((opt, idx) => (
                            <button
                              key={`opt-${idx}`}
                              type="button"
                              className="fp-ai-clarify-opt-btn"
                              disabled={busy}
                              onClick={() => void handleSelectClarifyOption(entry.id, opt)}
                            >
                              <span className="fp-ai-opt-num">{idx + 1}</span>
                              <span>{opt.label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {clar.allowFreeText && !entry.clarifyResolved && (
                        <span className="fp-ai-clarify-hint">
                          번호(예: 1번) 또는 아래 입력창에 직접 답변할 수 있습니다.
                        </span>
                      )}
                    </div>
                  )}

                  {unsup && (
                    <div className="fp-ai-unsupported-card" role="note">
                      <div className="fp-ai-unsupported-head">
                        <Ban size={13} aria-hidden="true" />
                        <strong>수행 불가</strong>
                        <span className="fp-ai-unsupported-badge">
                          {UNSUPPORTED_REASON_LABELS[unsup.reasonCode] || '미지원'}
                        </span>
                      </div>
                      <p className="fp-ai-unsupported-reason">{unsup.missingRequirement}</p>
                      {unsup.alternatives.length > 0 && (
                        <div className="fp-ai-alt-list">
                          <span className="fp-ai-alt-label">대신 가능한 작업:</span>
                          <div className="fp-ai-alt-btns">
                            {unsup.alternatives.map((alt, idx) => (
                              <button
                                key={`alt-${idx}`}
                                type="button"
                                className="fp-ai-alt-btn"
                                disabled={busy}
                                title={alt.prompt}
                                onClick={() => void handleSubmit(alt.prompt)}
                              >
                                {alt.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {(entry.applied.length > 0 || entry.skipped.length > 0) && (
                    <div className="fp-ai-trace-list">
                      {entry.applied.map((item, idx) => (
                        <span
                          key={`a-${idx}`}
                          className={`fp-ai-trace-chip ${item.status === 'confirm' ? 'is-confirm' : 'is-ok'}`}
                          title={item.detail}
                        >
                          {item.status === 'confirm'
                            ? <ShieldAlert size={11} aria-hidden="true" />
                            : <Check size={11} aria-hidden="true" />}
                          <span>
                            {item.actionType === 'sandbox.pack_grid'
                              || item.actionType === 'sandbox.swap'
                              || item.actionType === 'split.compare'
                              || item.actionType.startsWith('checklist.')
                              || item.actionType === 'review.select_step'
                              ? item.detail
                              : item.label}
                          </span>
                        </span>
                      ))}
                      {entry.skipped.map((item, idx) => (
                        <span
                          key={`s-${idx}`}
                          className="fp-ai-trace-chip is-skip"
                          title={item.detail}
                        >
                          <AlertTriangle size={11} aria-hidden="true" />
                          <span>{item.label}: {item.detail}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {entry.warnings && entry.warnings.length > 0 && (
                    <div className="fp-ai-warn-line">
                      <AlertTriangle size={11} aria-hidden="true" />
                      <span>{entry.warnings.join(' · ')}</span>
                    </div>
                  )}

                  <AiComputationCards items={entry.computations} />

                  {entry.queries.map((q, qIdx) => (
                    <div key={`q-${qIdx}`} className="fp-ai-query-card">
                      <div className="fp-ai-query-head">
                        <strong>{q.title}</strong>
                        <span>{q.summary}</span>
                      </div>
                      {q.focusTargets && q.focusTargets.length > 0 && (
                        <div className="fp-ai-focus-chips">
                          {q.focusTargets.map((ft, fIdx) => (
                            <button
                              key={`ft-${fIdx}`}
                              type="button"
                              className="fp-ai-focus-btn"
                              onClick={() => handleFocusQueryTarget(ft)}
                              title="클릭하여 도면 해당 위치로 확대"
                            >
                              <Crosshair size={11} aria-hidden="true" />
                              <span>{ft.label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {q.rows.length > 0 && q.queryType !== 'query.context' && (
                        <div className="fp-ai-query-rows">
                          {q.rows.slice(0, 6).map((row, rIdx) => (
                            <div key={`r-${rIdx}`} className="fp-ai-query-row">
                              {Object.entries(row)
                                .slice(0, 5)
                                .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : String(v ?? '-')}`)
                                .join(' · ')}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}

                  {entry.pendingConfirmations.map((conf, cIdx) => (
                    <div key={`c-${cIdx}`} className={`fp-ai-confirm-card is-${conf.status}`}>
                      <div className="fp-ai-confirm-head">
                        <ShieldAlert size={13} aria-hidden="true" />
                        <strong>확인 필요 (DB 반영 작업)</strong>
                      </div>
                      <p className="fp-ai-confirm-desc">
                        {describeActionShort(conf.action)}
                        {!canWrite && ' — 현재 읽기 전용 권한입니다.'}
                      </p>
                      {conf.status === 'pending' ? (
                        <div className="fp-ai-confirm-btns">
                          <button
                            type="button"
                            className="fp-ai-confirm-ok"
                            disabled={busy || !canWrite}
                            onClick={() => void handleConfirmTier2(entry.id, cIdx, true)}
                          >
                            <Check size={12} aria-hidden="true" />
                            <span>확인 후 실행</span>
                          </button>
                          <button
                            type="button"
                            className="fp-ai-confirm-cancel"
                            disabled={busy}
                            onClick={() => void handleConfirmTier2(entry.id, cIdx, false)}
                          >
                            <X size={12} aria-hidden="true" />
                            <span>취소</span>
                          </button>
                        </div>
                      ) : (
                        <div className="fp-ai-confirm-status">{conf.detail}</div>
                      )}
                    </div>
                  ))}

                  {entry.capturedSnapshotDataUrl && (
                    <div className="fp-ai-shot-preview">
                      <img src={entry.capturedSnapshotDataUrl} alt="캡처된 Floorplan 스냅샷" />
                    </div>
                  )}

                  <div className="fp-ai-entry-foot">
                    <button
                      type="button"
                      className="fp-ai-json-toggle"
                      onClick={() => toggleJson(entry.id)}
                      aria-expanded={jsonOpen}
                    >
                      {jsonOpen ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
                      <Code2 size={11} aria-hidden="true" />
                      <span>플랜 JSON</span>
                    </button>
                  </div>

                  {jsonOpen && (
                    <pre className="fp-ai-json-box">
                      <code>
                        {JSON.stringify(
                          entry.queries[0]?.queryType === 'query.context' && entry.queries[0].rawData
                            ? entry.queries[0].rawData
                            : entry.envelope,
                          null,
                          2,
                        )}
                      </code>
                    </pre>
                  )}
                </article>
              )
            })
          )}
          {busy && liveThinking && (
            <AiLiveThinkingCard state={liveThinking} />
          )}
        </div>

        <form
          className="fp-ai-composer"
          onSubmit={e => {
            e.preventDefault()
            void handleSubmit()
          }}
        >
          <textarea
            ref={textareaRef}
            className="fp-ai-input"
            rows={1}
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            onFocus={onFocus}
            placeholder={
              latestClarification
                ? '역질문 답변 입력 (번호 또는 자유 텍스트) · Enter'
                : '자연어 명령 입력 (예: M4 혼잡 핫스팟 확대 / 좌우 분할 / /help) · Enter 실행'
            }
            aria-label="Floorplan AI 자연어 명령 입력"
            disabled={busy}
          />
          {busy && abortCtrlRef.current ? (
            <button
              type="button"
              className="fp-ai-send-btn is-stop"
              title="진행 중인 OA AI 요청 중단"
              aria-label="요청 중단"
              onClick={handleAbort}
            >
              <Square size={12} aria-hidden="true" />
              <span>중단</span>
            </button>
          ) : (
            <button
              type="submit"
              className="fp-ai-send-btn"
              disabled={busy || !input.trim()}
              title="실행 (Enter)"
              aria-label="명령 실행"
            >
              <CornerDownLeft size={14} aria-hidden="true" />
              <span>실행</span>
            </button>
          )}
        </form>
      </div>
    </FloatingLegendPanel>
  )
}
