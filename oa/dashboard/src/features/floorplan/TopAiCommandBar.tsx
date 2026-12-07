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
  HelpCircle,
  LoaderCircle,
  Redo2,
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
import type {
  AiEngineSource,
  FloorplanAuthRequestFn,
  OaFloorplanModelsResponse,
} from './FloorplanAiCommandBar'
import type { FloorplanUnsupportedReasonCode } from './floorplanCommandSchema'
import {
  describeTopActionShort,
  validateTopPlanEnvelope,
  type TopAiPlanEnvelope,
  type TopClarificationOption,
  type TopFloorplanAction,
} from './topCommandSchema'
import {
  buildTopContextDigest,
  executeConfirmedTopTier2Action,
  executeTopActions,
  guardTopCapabilities,
  interpretLocalTopCommand,
  runTopQuery,
  type TopActionTraceItem,
  type TopCommandHost,
  type TopQueryResultEntry,
} from './topCommandEngine'

interface OaPlanTimingMeta {
  auth_ms?: number
  llm_ms?: number
  total_ms?: number
}

interface OaTopPlanResponse {
  plan: unknown
  model_meta?: {
    model?: string | null
    requested_model?: string | null
    connection_label?: string | null
    prompt_version?: string | null
    usage?: Record<string, number>
    timing_ms?: OaPlanTimingMeta
    prompt_bytes?: number
    reasoning_adjusted?: string | null
    repaired?: boolean
    attempts?: number
    retries?: number
  }
  computations?: unknown
}

export interface TopAiCommandLogEntry {
  id: string
  timestamp: string
  input: string
  reply: string
  source: AiEngineSource
  modelLabel?: string
  hopCount?: number
  timingMs?: OaPlanTimingMeta
  usage?: Record<string, number>
  repaired?: boolean
  reasoningAdjusted?: string | null
  retries?: number
  envelope: TopAiPlanEnvelope
  applied: TopActionTraceItem[]
  skipped: TopActionTraceItem[]
  queries: TopQueryResultEntry[]
  computations?: AiComputationRecord[]
  pendingConfirmations: {
    action: TopFloorplanAction
    status: 'pending' | 'confirmed' | 'cancelled' | 'error'
    detail?: string
  }[]
  warnings?: string[]
  clarifyResolved?: boolean
}

export interface TopAiCommandBarProps {
  hostRef: RefObject<TopCommandHost | null>
  workspaceRef: RefObject<HTMLDivElement | null>
  workspaceSize: { w: number; h: number }
  authRequest: FloorplanAuthRequestFn
  demo: boolean
  areaProjectId?: string
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  selectedInst: string
  subblockCount: number
}

const STORAGE_KEY = 'design_atlas.top.ai_cmd_bar.v1'
const MAX_LOG_ENTRIES = 30
const MAX_AI_HOPS = 3
const MAX_HISTORY_TURNS = 8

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
  return t.startsWith('/') || t.startsWith('{') || t.startsWith('[')
}

function formatAiNoticeLabel(notice?: string | null): string {
  if (!notice) return 'OA AI 미연결'
  if (notice === 'AI_USER_TOKEN_REQUIRED') return '개인 AI 토큰 필요'
  if (notice === 'AI_USER_TOKEN_EXPIRED') return '개인 AI 토큰 만료'
  if (notice === 'AI_CREDENTIAL_SCOPE_CHANGED') return 'AI 토큰 재등록 필요'
  if (notice === 'AI_OA_CONNECTION_REQUIRED') return 'OA 직접 연결 필요'
  return 'OA AI 미설정'
}

const NON_TRANSIENT_AI_CODES = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'AI_USER_TOKEN_REQUIRED',
  'AI_USER_TOKEN_EXPIRED',
  'AI_AUTH_FAILED',
  'AI_CREDENTIAL_SCOPE_CHANGED',
  'AI_OA_CONNECTION_REQUIRED',
  'AI_NOT_CONFIGURED',
  'AI_AUTHENTICATED_REQUEST_REQUIRED',
])

export function isTransientOaAiError(err: unknown): boolean {
  const code = typeof (err as { code?: unknown })?.code === 'string'
    ? ((err as { code: string }).code).toUpperCase()
    : ''
  if (code && NON_TRANSIENT_AI_CODES.has(code)) return false
  return true
}

// Covers every hop plus server-side sandboxed Python compute turns (nginx /api/floorplan allows 120s).
const CLIENT_REQUEST_TIMEOUT_MS = 100_000

export function formatTelemetryBadge(
  timingMs?: OaPlanTimingMeta,
  usage?: Record<string, number>,
  retries?: number,
): string | null {
  const parts: string[] = []
  const total = timingMs?.total_ms ?? timingMs?.llm_ms
  if (typeof total === 'number' && Number.isFinite(total)) {
    parts.push(total >= 1000 ? `${(total / 1000).toFixed(1)}s` : `${Math.round(total)}ms`)
  }
  const inTok = usage?.prompt_tokens ?? usage?.input_tokens
  const outTok = usage?.completion_tokens ?? usage?.output_tokens
  if (typeof inTok === 'number' && typeof outTok === 'number') {
    parts.push(`${inTok}→${outTok} tok`)
  }
  if (typeof retries === 'number' && retries > 0) {
    parts.push(`재시도 ${retries}회`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

declare global {
  interface Window {
    __DESIGN_ATLAS_TOP_AGENT__?: {
      getContext: () => Record<string, unknown>
      runCommand: (text: string, opts?: { forceLocal?: boolean }) => Promise<void>
      executeEnvelope: (raw: unknown) => Promise<void>
      getEntries: () => TopAiCommandLogEntry[]
      open: () => void
    }
  }
}

export function TopAiCommandBar({
  hostRef,
  workspaceRef,
  workspaceSize,
  authRequest,
  demo,
  areaProjectId,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  selectedInst,
  subblockCount,
}: TopAiCommandBarProps) {
  const [collapsed, setCollapsed] = useState(true)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [liveThinking, setLiveThinking] = useState<AiLiveThinkingState | null>(null)
  const [entries, setEntries] = useState<TopAiCommandLogEntry[]>([])
  const [expandedJsonIds, setExpandedJsonIds] = useState<Set<string>>(() => new Set())
  const [historyIdx, setHistoryIdx] = useState(-1)
  const [localFirstFastPath, setLocalFirstFastPath] = useState(false)

  const [modelsInfo, setModelsInfo] = useState<OaFloorplanModelsResponse | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [engineSource, setEngineSource] = useState<AiEngineSource>('local')
  const [selectedConnectionId, setSelectedConnectionId] = useState('')
  const [selectedModelId, setSelectedModelId] = useState('')

  const promptHistoryRef = useRef<string[]>([])
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const feedRef = useRef<HTMLDivElement | null>(null)
  const abortCtrlRef = useRef<AbortController | null>(null)
  const entriesRef = useRef(entries)
  entriesRef.current = entries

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

  // Ctrl+K / Cmd+K opens & focuses TOP AI command bar
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCollapsed(false)
        requestAnimationFrame(() => textareaRef.current?.focus())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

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

  const quickPrompts = useMemo(() => {
    const focusName = selectedInst || 'u_gpu'
    return [
      { label: '전체 진단', prompt: '전체 진단해줘' },
      { label: `${focusName} L자 깎기`, prompt: `${focusName} 우상단 L자 깎아줘` },
      { label: `${focusName} 65% 자동 맞춤`, prompt: `${focusName} target util 65%로 자동 맞춤해줘` },
      { label: `${focusName} 연결 버스`, prompt: `${focusName}에 연결된 버스만 보여줘` },
      { label: 'AXI 버스만', prompt: 'AXI 버스만 보여줘' },
      { label: '계획 저장', prompt: '현재 계획 저장해줘' },
    ]
  }, [selectedInst])

  const handleAbort = useCallback(() => {
    abortCtrlRef.current?.abort()
    abortCtrlRef.current = null
    setBusy(false)
    setLiveThinking(null)
  }, [])

  const applyResolvedEnvelope = useCallback(async (
    rawInput: string,
    rawEnvelope: TopAiPlanEnvelope,
    opts: {
      source: AiEngineSource
      modelLabel?: string
      hopCount?: number
      timingMs?: OaPlanTimingMeta
      usage?: Record<string, number>
      repaired?: boolean
      reasoningAdjusted?: string | null
      retries?: number
      preExecutedQueries?: TopQueryResultEntry[]
      computations?: AiComputationRecord[]
      extraWarnings?: string[]
    },
  ) => {
    const host = hostRef.current
    if (!host) return
    const envelope = guardTopCapabilities(host, rawEnvelope)
    const queries: TopQueryResultEntry[] = [...(opts.preExecutedQueries || [])]
    if (envelope.mode === 'query' && envelope.queries?.length) {
      for (const q of envelope.queries) {
        queries.push(runTopQuery(host, q))
      }
    }

    let applied: TopActionTraceItem[] = []
    let skipped: TopActionTraceItem[] = []
    let pendingConfirmations: TopAiCommandLogEntry['pendingConfirmations'] = []

    if (envelope.mode === 'execute' && envelope.actions?.length) {
      const res = await executeTopActions(host, envelope.actions)
      applied = res.applied
      skipped = res.skipped
      pendingConfirmations = res.pendingConfirmations.map(a => ({
        action: a,
        status: 'pending' as const,
      }))
    }

    const entry: TopAiCommandLogEntry = {
      id: `topcmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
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
    for (const e of entriesRef.current.slice(-5)) {
      turns.push({ role: 'user', text: e.input.slice(0, 1200) })
      const assistantText = e.envelope.mode === 'clarify' && e.envelope.clarification
        ? `${e.reply} | 질문: ${e.envelope.clarification.question}`
        : e.reply
      turns.push({ role: 'assistant', text: assistantText.slice(0, 1400), mode: e.envelope.mode })
    }
    return turns.slice(-MAX_HISTORY_TURNS)
  }, [])

  const runViaOaAi = useCallback(async (text: string) => {
    const host = hostRef.current
    if (!host) return
    abortCtrlRef.current?.abort()
    const ctrl = new AbortController()
    abortCtrlRef.current = ctrl
    setBusy(true)

    const accumulatedQueries: TopQueryResultEntry[] = []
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
          label: hop === 0 ? 'TOP 계획 상태와 명령을 분석 중…' : 'TOP 조회 결과 반영 후 다음 계획 생각 중…',
          thinkingText: '',
          draftReply: '',
          hints: [],
          querySummary: lastQuerySummary,
          hop,
          maxHops: MAX_AI_HOPS,
          modelLabel,
          startedAt,
        })
        const contextDigest = buildTopContextDigest(host)
        const payload: Record<string, unknown> = {
          message: text,
          workspace_mode: 'top_planner',
          context_digest: contextDigest,
          conversation_history: history,
          query_results: serializedQueryResults,
          hop,
          ...(selectedConnectionId ? { connection_id: selectedConnectionId } : {}),
          ...(selectedModelId ? { model_id: selectedModelId } : {}),
          ...(areaProjectId ? { project_id: areaProjectId } : {}),
        }

        const resp = await requestFloorplanAiPlanStream<OaTopPlanResponse>(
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
        if (resp.model_meta?.model) modelLabel = resp.model_meta.model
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

        const validated = validateTopPlanEnvelope(resp.plan)
        if (!validated.ok) {
          throw new Error(`TOP AI 응답 형식 오류: ${validated.error}`)
        }
        const planEnv = validated.envelope

        if (planEnv.mode === 'query' && planEnv.queries?.length && hop < MAX_AI_HOPS - 1) {
          setLiveThinking(prev => (prev ? {
            ...prev,
            phase: 'querying',
            label: `TOP 로컬 진단 조회 중… (${planEnv.queries!.length}건)`,
            draftReply: planEnv.reply || prev.draftReply,
            hints: planEnv.queries!.map(q => q.type),
          } : prev))
          const qSummaries: string[] = []
          for (const q of planEnv.queries) {
            const qRes = runTopQuery(host, q)
            accumulatedQueries.push(qRes)
            qSummaries.push(qRes.summary)
            serializedQueryResults.push({
              type: qRes.type,
              summary: qRes.summary,
              data: qRes.data,
            })
          }
          lastQuerySummary = qSummaries.join(' · ').slice(0, 220)
          continue
        }

        if (planEnv.mode === 'execute' && planEnv.actions?.length) {
          setLiveThinking(prev => (prev ? {
            ...prev,
            phase: 'applying',
            label: `TOP 계획에 액션 적용 중… (${planEnv.actions!.length}건)`,
            draftReply: planEnv.reply || prev.draftReply,
          } : prev))
        }

        await applyResolvedEnvelope(text, planEnv, {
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
        setEntries(prev => [
          ...prev.slice(-(MAX_LOG_ENTRIES - 1)),
          {
            id: `topcmd_${Date.now().toString(36)}`,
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
          },
        ])
        return
      }
      const errMsg = timedOut
        ? `OA AI 서버 응답 대기 시간(${Math.round(CLIENT_REQUEST_TIMEOUT_MS / 1000)}초)을 초과했습니다.`
        : (err instanceof Error ? err.message : 'OA AI 호출 실패')

      // Unstable AI server resilience: auto-fallback to local TOP engine when the request can be confidently executed locally
      if (timedOut || isTransientOaAiError(err)) {
        const localFallback = interpretLocalTopCommand(host, text)
        if (localFallback.mode === 'execute' || localFallback.mode === 'query' || localFallback.mode === 'unsupported') {
          await applyResolvedEnvelope(text, localFallback, {
            source: 'local',
            preExecutedQueries: accumulatedQueries,
            extraWarnings: [`OA AI 서버 불안정(${errMsg})으로 로컬 TOP 엔진으로 자동 전환해 실행했습니다.`],
          })
          return
        }
      }

      setEntries(prev => [
        ...prev.slice(-(MAX_LOG_ENTRIES - 1)),
        {
          id: `topcmd_${Date.now().toString(36)}`,
          timestamp: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
          input: text,
          reply: `OA AI 호출 오류: ${errMsg}`,
          source: 'oa_ai',
          modelLabel,
          envelope: {
            mode: 'unsupported',
            reply: `OA AI 호출 오류: ${errMsg}`,
            unsupported: {
              reason_code: 'capability_not_supported',
              missing_requirement: errMsg,
              alternatives: [
                { label: 'OA AI 다시 시도', prompt: text },
                { label: '로컬 엔진으로 진단 (/diagnose)', prompt: '/diagnose' },
              ],
            },
          },
          applied: [],
          skipped: [],
          queries: accumulatedQueries,
          pendingConfirmations: [],
        },
      ])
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
    selectedConnectionId,
    selectedModelId,
  ])

  const handleSubmit = useCallback(async (overrideText?: string, opts?: { forceLocal?: boolean }) => {
    const text = (overrideText ?? input).trim()
    if (!text || busy) return
    const host = hostRef.current
    if (!host) return
    if (overrideText === undefined) setInput('')
    setHistoryIdx(-1)
    if (promptHistoryRef.current[0] !== text) {
      promptHistoryRef.current = [text, ...promptHistoryRef.current.slice(0, 39)]
    }

    const forceLocal = Boolean(opts?.forceLocal) || engineSource === 'local' || !oaAiReady || isDeterministicLocalInput(text)
    if (forceLocal) {
      setBusy(true)
      try {
        const env = interpretLocalTopCommand(host, text)
        await applyResolvedEnvelope(text, env, { source: 'local' })
      } finally {
        setBusy(false)
      }
      return
    }

    // Optional ⚡ 로컬 우선 fast-path: if local interpreter has a confident execute/query/unsupported match, run in 0ms
    if (localFirstFastPath) {
      const localEnv = interpretLocalTopCommand(host, text)
      if (localEnv.mode === 'execute' || localEnv.mode === 'query' || localEnv.mode === 'unsupported') {
        setBusy(true)
        try {
          await applyResolvedEnvelope(text, localEnv, { source: 'local' })
        } finally {
          setBusy(false)
        }
        return
      }
    }

    await runViaOaAi(text)
  }, [applyResolvedEnvelope, busy, engineSource, hostRef, input, localFirstFastPath, oaAiReady, runViaOaAi])

  const handleSelectClarifyOption = useCallback(async (entryId: string, opt: TopClarificationOption) => {
    if (busy) return
    setEntries(prev => prev.map(e => (e.id === entryId ? { ...e, clarifyResolved: true } : e)))
    if (opt.action) {
      setBusy(true)
      try {
        await applyResolvedEnvelope(
          opt.label,
          { mode: 'execute', reply: `'${opt.label}' 선택지를 실행합니다.`, actions: [opt.action] },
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
    const target = entriesRef.current.find(e => e.id === entryId)
    const item = target?.pendingConfirmations[actionIdx]
    if (!item || item.status !== 'pending') return

    if (!approve) {
      setEntries(prev => prev.map(e => (
        e.id !== entryId
          ? e
          : {
              ...e,
              pendingConfirmations: e.pendingConfirmations.map((c, idx) =>
                idx === actionIdx ? { ...c, status: 'cancelled', detail: '사용자 취소' } : c,
              ),
            }
      )))
      return
    }

    setBusy(true)
    try {
      const res = await executeConfirmedTopTier2Action(host, item.action)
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
    } finally {
      setBusy(false)
    }
  }, [hostRef])

  // Expose automation/inspection handle on window
  useEffect(() => {
    window.__DESIGN_ATLAS_TOP_AGENT__ = {
      getContext: () => (hostRef.current ? buildTopContextDigest(hostRef.current) : {}),
      runCommand: async (text: string, opts?: { forceLocal?: boolean }) => {
        setCollapsed(false)
        await handleSubmit(text, opts)
      },
      executeEnvelope: async (raw: unknown) => {
        setCollapsed(false)
        const v = validateTopPlanEnvelope(raw)
        if (!v.ok) throw new Error(v.error)
        await applyResolvedEnvelope('[envelope]', v.envelope, { source: 'local' })
      },
      getEntries: () => entriesRef.current,
      open: () => {
        setCollapsed(false)
        requestAnimationFrame(() => textareaRef.current?.focus())
      },
    }
    return () => {
      delete window.__DESIGN_ATLAS_TOP_AGENT__
    }
  }, [applyResolvedEnvelope, handleSubmit, hostRef])

  const handleTextareaKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit()
      return
    }
    if (e.key === 'ArrowUp' && !input && promptHistoryRef.current.length > 0) {
      e.preventDefault()
      const next = Math.min(promptHistoryRef.current.length - 1, historyIdx + 1)
      setHistoryIdx(next)
      setInput(promptHistoryRef.current[next])
    } else if (e.key === 'ArrowDown' && historyIdx >= 0) {
      e.preventDefault()
      const next = historyIdx - 1
      setHistoryIdx(next)
      setInput(next >= 0 ? promptHistoryRef.current[next] : '')
    }
  }

  const stageW = Math.max(640, workspaceSize.w || 1200)
  const stageH = Math.max(480, workspaceSize.h || 720)
  const defaultW = Math.min(540, Math.max(400, Math.round(stageW * 0.36)))
  const defaultH = Math.min(390, Math.max(260, Math.round(stageH * 0.48)))
  const collapsedH = 34
  const inspectorReserve = typeof window !== 'undefined' && window.innerWidth >= 2400 ? 544 : 464
  const defaultTop = collapsed
    ? Math.max(12, stageH - collapsedH - 10)
    : Math.max(12, stageH - defaultH - 12)
  const defaultRight = Math.min(inspectorReserve, Math.max(16, stageW - (collapsed ? 260 : defaultW) - 16))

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
      ariaLabel="TOP Floorplan AI 자연어 커맨드 바"
      title={(
        <span className="fp-ai-cmd-title">
          <Sparkles size={13} aria-hidden="true" />
          <span>TOP AI</span>
        </span>
      )}
      collapsedTitle={(
        <span className="fp-ai-cmd-title">
          <Sparkles size={13} aria-hidden="true" />
          <span>TOP AI</span>
          <kbd className="fp-ai-kbd">Ctrl+K</kbd>
        </span>
      )}
      headerExtra={(
        <span
          className={`fp-ai-mode-pill${engineSource === 'oa_ai' && oaAiReady ? ' is-oa' : ''}`}
          title={oaAiReady ? '사내 OA AI 모델 연결됨 (TOP Planning 전용 컴팩트 프롬프트)' : '로컬 TOP 규칙·진단 엔진 동작 중'}
        >
          {headerModeLabel}
        </span>
      )}
      stageSize={{ w: stageW, h: stageH }}
      stageRef={workspaceRef}
      topInset={8}
      bottomInset={2}
      defaultTop={defaultTop}
      defaultRight={Math.max(12, defaultRight)}
      defaultWidth={defaultW}
      defaultHeight={defaultH}
      defaultMaxWidth={720}
      defaultMaxHeightRatio={0.82}
      collapsedMaxWidth={280}
      minWidth={350}
      minHeight={220}
      zIndex={40}
      onFocus={() => undefined}
      collapsed={collapsed}
      onToggleCollapse={() => setCollapsed(v => !v)}
      hideLabel="TOP AI 커맨드 바 접기"
      hideTitle="접기 (Ctrl+K로 다시 열기)"
      expandLabel="TOP AI 커맨드 바 펼치기"
      expandTitle="펼치기 (Ctrl+K · 드래그로 이동)"
      resetLabel="TOP AI 커맨드 바 위치·크기 초기화"
    >
      <div className="fp-ai-cmd-inner">
        <div className="fp-ai-cmd-subbar">
          <div className="fp-ai-engine-row">
            <div className="fp-ai-source-switch" role="group" aria-label="TOP AI 실행 모드">
              <button
                type="button"
                className={`fp-ai-source-btn${engineSource === 'oa_ai' && oaAiReady ? ' is-active' : ''}`}
                disabled={!oaAiReady || busy}
                title={oaAiReady ? '사내 OA AI 모델로 TOP 계획 수립' : formatAiNoticeLabel(modelsInfo?.notice)}
                onClick={() => setEngineSource('oa_ai')}
              >
                <Bot size={11} aria-hidden="true" />
                <span>OA AI</span>
              </button>
              <button
                type="button"
                className={`fp-ai-source-btn${engineSource === 'local' || !oaAiReady ? ' is-active' : ''}`}
                disabled={busy}
                title="로컬 TOP 규칙·진단 엔진 (0ms 즉시 실행)"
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
                  title="단순 TOP 명령은 로컬에서 0ms 즉시 실행하고, 복합/애매한 명령만 OA AI로 보냅니다"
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
                title="OA AI 모델 목록 새로고침"
                aria-label="OA AI 모델 목록 새로고침"
                onClick={() => void loadOaModels({ force: true })}
              >
                <RefreshCw size={11} className={modelsLoading ? 'spin' : undefined} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="fp-ai-subbar-actions">
            <span className="fp-ai-target-pill">
              TOP · {subblockCount}blk{selectedInst ? ` (${selectedInst})` : ''}
            </span>
            <button
              type="button"
              className="fp-ai-mini-btn"
              disabled={!canUndo || busy}
              title="TOP 편집 실행 취소 (Undo)"
              onClick={onUndo}
            >
              <Undo2 size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fp-ai-mini-btn"
              disabled={!canRedo || busy}
              title="TOP 편집 다시 실행 (Redo)"
              onClick={onRedo}
            >
              <Redo2 size={12} aria-hidden="true" />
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
              </button>
            )}
          </div>
        </div>

        <div className="fp-ai-quick-chips" role="group" aria-label="TOP 빠른 예시 명령">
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

        <div ref={feedRef} className="fp-ai-feed" role="log" aria-live="polite" aria-label="TOP AI 커맨드 실행 로그">
          {entries.length === 0 ? (
            <div className="fp-ai-empty">
              <p>TOP Planning 자연어 명령을 입력하세요. (예: <code>전체 진단해줘</code>, <code>GPU 우상단 L자 깎아줘</code>)</p>
              <p className="fp-ai-empty-sub">
                내부 고정 매크로는 리사이즈·L자 깎기 시 자동 보호되며 모든 편집은 Undo 가능합니다. (<code>/help</code>)
              </p>
            </div>
          ) : (
            entries.map(entry => {
              const jsonOpen = expandedJsonIds.has(entry.id)
              const clar = entry.envelope.mode === 'clarify' ? entry.envelope.clarification : undefined
              const unsup = entry.envelope.mode === 'unsupported' ? entry.envelope.unsupported : undefined
              const telemetry = entry.source === 'oa_ai'
                ? formatTelemetryBadge(entry.timingMs, entry.usage, entry.retries)
                : null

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
                        ? `${entry.modelLabel || 'OA AI'}${entry.hopCount && entry.hopCount > 1 ? ` · ${entry.hopCount}hop` : ''}${telemetry ? ` · ${telemetry}` : ''}`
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
                    </div>
                  )}

                  {unsup && (
                    <div className="fp-ai-unsupported-card" role="note">
                      <div className="fp-ai-unsupported-head">
                        <Ban size={13} aria-hidden="true" />
                        <strong>수행 불가</strong>
                        <span className="fp-ai-unsupported-badge">
                          {UNSUPPORTED_REASON_LABELS[unsup.reason_code] || '미지원'}
                        </span>
                      </div>
                      <p className="fp-ai-unsupported-reason">{unsup.missing_requirement}</p>
                      {unsup.alternatives && unsup.alternatives.length > 0 && (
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

                  <AiComputationCards items={entry.computations} />

                  {entry.queries.length > 0 && (
                    <div className="fp-ai-query-list">
                      {entry.queries.map((q, idx) => (
                        <div key={`q-${idx}`} className="fp-ai-query-card">
                          <div className="fp-ai-query-head">
                            <strong>{q.type}</strong>
                          </div>
                          <div className="fp-ai-query-summary">{q.summary}</div>
                        </div>
                      ))}
                    </div>
                  )}

                  {(entry.applied.length > 0 || entry.skipped.length > 0) && (
                    <div className="fp-ai-trace-list">
                      {entry.applied.map((item, idx) => (
                        <span key={`a-${idx}`} className="fp-ai-trace-chip is-ok" title={item.detail || item.label}>
                          <Check size={11} aria-hidden="true" />
                          <span>{item.detail ? `${item.label}: ${item.detail}` : item.label}</span>
                        </span>
                      ))}
                      {entry.skipped.map((item, idx) => (
                        <span key={`s-${idx}`} className="fp-ai-trace-chip is-skip" title={item.detail || item.label}>
                          <AlertTriangle size={11} aria-hidden="true" />
                          <span>{item.label}{item.detail ? ` (${item.detail})` : ''}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {entry.pendingConfirmations.length > 0 && (
                    <div className="fp-ai-confirm-list">
                      {entry.pendingConfirmations.map((c, idx) => (
                        <div key={`c-${idx}`} className={`fp-ai-confirm-card is-${c.status}`}>
                          <div className="fp-ai-confirm-head">
                            <ShieldAlert size={13} aria-hidden="true" />
                            <span>{describeTopActionShort(c.action)}</span>
                          </div>
                          {c.status === 'pending' ? (
                            <div className="fp-ai-confirm-actions">
                              <button
                                type="button"
                                className="fp-ai-confirm-btn is-approve"
                                disabled={busy}
                                onClick={() => void handleConfirmTier2(entry.id, idx, true)}
                              >
                                <Check size={11} aria-hidden="true" />
                                <span>실행 승인</span>
                              </button>
                              <button
                                type="button"
                                className="fp-ai-confirm-btn is-cancel"
                                disabled={busy}
                                onClick={() => void handleConfirmTier2(entry.id, idx, false)}
                              >
                                <X size={11} aria-hidden="true" />
                                <span>취소</span>
                              </button>
                            </div>
                          ) : (
                            <div className="fp-ai-confirm-status">{c.detail || c.status}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {entry.warnings && entry.warnings.length > 0 && (
                    <div className="fp-ai-warnings">
                      {entry.warnings.map((w, idx) => (
                        <div key={`w-${idx}`} className="fp-ai-warn-line">
                          <AlertTriangle size={11} aria-hidden="true" />
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="fp-ai-entry-footer">
                    <button
                      type="button"
                      className="fp-ai-json-toggle"
                      onClick={() => setExpandedJsonIds(prev => {
                        const next = new Set(prev)
                        if (next.has(entry.id)) next.delete(entry.id)
                        else next.add(entry.id)
                        return next
                      })}
                    >
                      {jsonOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      <Code2 size={11} />
                      <span>JSON</span>
                    </button>
                  </div>

                  {jsonOpen && (
                    <pre className="fp-ai-json-pre">{JSON.stringify(entry.envelope, null, 2)}</pre>
                  )}
                </article>
              )
            })
          )}
          {busy && liveThinking && (
            <AiLiveThinkingCard state={liveThinking} />
          )}
        </div>

        {busy && abortCtrlRef.current && (
          <div className="fp-ai-busy-bar">
            <span className="fp-ai-busy-bar-hint">실시간 진행 중 (완료 후 생각 내용은 기록에 남지 않습니다)</span>
            <button type="button" className="fp-ai-abort-btn" onClick={handleAbort}>
              <Square size={10} aria-hidden="true" />
              <span>중지</span>
            </button>
          </div>
        )}

        <form
          className="fp-ai-form"
          onSubmit={e => {
            e.preventDefault()
            void handleSubmit()
          }}
        >
          <textarea
            ref={textareaRef}
            className="fp-ai-input"
            rows={2}
            value={input}
            disabled={busy}
            placeholder="TOP 명령 입력 (예: 전체 진단해줘 · GPU 우상단 L자 깎아줘 · Enter 실행)"
            aria-label="TOP Floorplan AI 명령 입력"
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleTextareaKeyDown}
          />
          <button
            type="submit"
            className="fp-ai-send-btn"
            disabled={busy || !input.trim()}
            title="실행 (Enter)"
          >
            {busy ? <LoaderCircle size={14} className="spin" /> : <CornerDownLeft size={14} />}
          </button>
        </form>
      </div>
    </FloatingLegendPanel>
  )
}
