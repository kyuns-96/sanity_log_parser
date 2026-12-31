import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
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
import type { ResponseFormat } from '@/lib/fetchJson'
import { extractErrorMessage } from '@/lib/apiErrors'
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
  FloorplanUnsupportedAlternative,
  FloorplanUnsupportedReasonCode,
} from './floorplanCommandSchema'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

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

export interface OaPlanTimingMeta {
  auth_ms?: number
  llm_ms?: number
  total_ms?: number
}

interface OaPlanResponse {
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

export type AiEngineSource = 'oa_ai' | 'local'

export type FloorplanAuthRequestFn = <T>(
  path: string,
  body?: Record<string, unknown> | string,
  plain?: ResponseFormat,
  signal?: AbortSignal,
) => Promise<T>

export interface AiShellClarifyOption<TAction = unknown> {
  label: string
  value: string
  action?: TAction
}

export interface AiShellClarification<TAction = unknown> {
  question: string
  options: AiShellClarifyOption<TAction>[]
  allowFreeText?: boolean
}

export interface AiShellUnsupported {
  reasonCode: FloorplanUnsupportedReasonCode
  missingRequirement: string
  alternatives: FloorplanUnsupportedAlternative[]
}

export interface AiShellTraceItem {
  actionType?: string
  label: string
  detail?: string
  status?: 'ok' | 'confirm' | 'skip'
  preferDetail?: boolean
}

export interface AiShellFocusTarget {
  label: string
  payload: unknown
}

export interface AiShellQueryCard {
  title: string
  summary: string
  rows?: Record<string, unknown>[]
  hideRows?: boolean
  focusTargets?: AiShellFocusTarget[]
  rawData?: unknown
  preferRawJson?: boolean
}

export interface AiShellPendingConfirmation<TAction = unknown> {
  action: TAction
  status: 'pending' | 'confirmed' | 'cancelled' | 'error'
  detail?: string
}

export interface AiShellLogEntry<TAction = unknown, TEnvelope = unknown, TQueryRaw = unknown> {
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
  mode: 'execute' | 'query' | 'clarify' | 'unsupported' | 'reply'
  envelope: TEnvelope
  clarification?: AiShellClarification<TAction>
  unsupported?: AiShellUnsupported
  applied: AiShellTraceItem[]
  skipped: AiShellTraceItem[]
  queryCards: AiShellQueryCard[]
  rawQueries: TQueryRaw[]
  computations?: AiComputationRecord[]
  pendingConfirmations: AiShellPendingConfirmation<TAction>[]
  warnings?: string[]
  undoSnapshotId?: string
  capturedSnapshotDataUrl?: string
  clarifyResolved?: boolean
}

export interface AiShellApplyMeta<TQueryRaw> {
  source: AiEngineSource
  modelLabel?: string
  hopCount?: number
  timingMs?: OaPlanTimingMeta
  usage?: Record<string, number>
  repaired?: boolean
  reasoningAdjusted?: string | null
  retries?: number
  preExecutedQueries?: TQueryRaw[]
  computations?: AiComputationRecord[]
  extraWarnings?: string[]
}

export interface AiShellLocalResult<TEnvelope, TQueryRaw> {
  envelope: TEnvelope
  mode: 'execute' | 'query' | 'clarify' | 'unsupported' | 'reply'
  isUndoRequest?: boolean
  preExecutedQueries?: TQueryRaw[]
}

export interface AiShellWindowBridge<TEntry, TEnvelope> {
  runCommand: (text: string, opts?: { forceLocal?: boolean }) => Promise<void>
  executeEnvelope: (raw: unknown) => Promise<void>
  applyDirectEnvelope: (rawInput: string, envelope: TEnvelope) => Promise<void>
  getEntries: () => TEntry[]
  open: () => void
  refreshOaModels: () => Promise<void>
}

export interface EnvelopeWithStandardFields<TAction = unknown> {
  mode: 'execute' | 'query' | 'clarify' | 'unsupported' | 'reply'
  reply: string
  warnings?: string[]
  clarification?: {
    question: string
    options: AiShellClarifyOption<TAction>[]
    allowFreeText?: boolean
    allow_free_text?: boolean
  }
  unsupported?: {
    reasonCode?: FloorplanUnsupportedReasonCode
    reason_code?: FloorplanUnsupportedReasonCode
    missingRequirement?: string
    missing_requirement?: string
    alternatives?: FloorplanUnsupportedAlternative[]
  }
}

export function buildAiShellLogEntry<
  TAction,
  TEnvelope extends EnvelopeWithStandardFields<TAction>,
  TQueryRaw,
>(params: {
  idPrefix?: string
  input: string
  envelope: TEnvelope
  replyOverride?: string
  meta: AiShellApplyMeta<TQueryRaw>
  applied?: AiShellTraceItem[]
  skipped?: AiShellTraceItem[]
  queryCards?: AiShellQueryCard[]
  rawQueries?: TQueryRaw[]
  pendingConfirmations?: AiShellPendingConfirmation<TAction>[]
  undoSnapshotId?: string
  capturedSnapshotDataUrl?: string
}): AiShellLogEntry<TAction, TEnvelope, TQueryRaw> {
  const {
    idPrefix = 'cmd',
    input,
    envelope,
    replyOverride,
    meta,
    applied = [],
    skipped = [],
    queryCards = [],
    rawQueries = [],
    pendingConfirmations = [],
    undoSnapshotId,
    capturedSnapshotDataUrl,
  } = params
  const clar = envelope.clarification
  const unsup = envelope.unsupported
  return {
    id: `${idPrefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    timestamp: new Date().toLocaleTimeString(i18n.language, { hour12: false }),
    input,
    reply: replyOverride ?? envelope.reply,
    source: meta.source,
    modelLabel: meta.modelLabel,
    hopCount: meta.hopCount,
    timingMs: meta.timingMs,
    usage: meta.usage,
    repaired: meta.repaired,
    reasoningAdjusted: meta.reasoningAdjusted,
    retries: meta.retries,
    mode: envelope.mode,
    envelope,
    clarification: clar
      ? {
          question: clar.question,
          options: clar.options,
          allowFreeText: clar.allowFreeText ?? clar.allow_free_text,
        }
      : undefined,
    unsupported: unsup
      ? {
          reasonCode: (unsup.reasonCode ?? unsup.reason_code) || 'capability_not_supported',
          missingRequirement: (unsup.missingRequirement ?? unsup.missing_requirement) || '',
          alternatives: unsup.alternatives || [],
        }
      : undefined,
    applied,
    skipped,
    queryCards,
    rawQueries,
    ...(meta.computations && meta.computations.length > 0 ? { computations: meta.computations } : {}),
    pendingConfirmations,
    warnings: [...(meta.extraWarnings || []), ...(envelope.warnings || [])],
    ...(undoSnapshotId !== undefined ? { undoSnapshotId } : {}),
    ...(capturedSnapshotDataUrl !== undefined ? { capturedSnapshotDataUrl } : {}),
  }
}

export interface AiCommandPersistenceActionOutcome<TAction, TTraceItem, TUndoSnap = never> {
  applied: TTraceItem[]
  skipped: TTraceItem[]
  pendingConfirmations: TAction[]
  undoSnapshot?: TUndoSnap | null
  capturedSnapshotDataUrl?: string
}

export interface UseAiCommandPersistenceOptions<
  THost,
  TAction,
  TEnvelope extends EnvelopeWithStandardFields<TAction> & { queries?: TQuery[]; actions?: TAction[] },
  TQuery,
  TQueryRaw,
  TTraceItem = unknown,
  TUndoSnap = never,
> {
  storageKey: string
  idPrefix?: string
  hostRef: RefObject<THost | null>
  initialCollapsed?: boolean
  enableShortcut?: boolean
  maxUndoStack?: number
  onRestoreUndoSnapshot?: (host: THost, snapshot: TUndoSnap) => void
  buildDigest: (host: THost) => Record<string, unknown>
  guardCapabilities: (host: THost, envelope: TEnvelope) => TEnvelope
  runQuery: (host: THost, query: TQuery, signal?: AbortSignal) => Promise<TQueryRaw> | TQueryRaw
  serializeQuery: (result: TQueryRaw) => { summary: string; payload: Record<string, unknown> }
  toQueryCard: (result: TQueryRaw) => AiShellQueryCard
  runActions: (
    host: THost,
    actions: TAction[],
    rawInput: string,
  ) => Promise<AiCommandPersistenceActionOutcome<TAction, TTraceItem, TUndoSnap>>
  toAppliedTrace: (item: TTraceItem) => AiShellTraceItem
  toSkippedTrace: (item: TTraceItem) => AiShellTraceItem
  confirmTier2Action: (host: THost, action: TAction) => Promise<{ ok: boolean; detail: string }>
}

export function useAiCommandPersistence<
  THost,
  TAction,
  TEnvelope extends EnvelopeWithStandardFields<TAction> & { queries?: TQuery[]; actions?: TAction[] },
  TQuery,
  TQueryRaw,
  TTraceItem = unknown,
  TUndoSnap = never,
>(
  options: UseAiCommandPersistenceOptions<THost, TAction, TEnvelope, TQuery, TQueryRaw, TTraceItem, TUndoSnap>,
) {
  const { storageKey, hostRef, initialCollapsed = true, enableShortcut = false, maxUndoStack = 20 } = options
  const cfgRef = useRef(options)
  cfgRef.current = options

  const [collapsed, setCollapsed] = useState(initialCollapsed)
  const [focusSignal, setFocusSignal] = useState(0)
  const [undoStack, setUndoStack] = useState<{ id: string; snapshot: TUndoSnap }[]>([])

  useEffect(() => {
    if (!enableShortcut) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCollapsed(false)
        setFocusSignal(s => s + 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enableShortcut])

  const toggleCollapsed = useCallback(() => {
    setCollapsed(v => !v)
  }, [])

  const undoLatest = useCallback(() => {
    const host = hostRef.current
    if (!host) return
    setUndoStack(prev => {
      if (!prev.length) return prev
      const last = prev[prev.length - 1]
      cfgRef.current.onRestoreUndoSnapshot?.(host, last.snapshot)
      return prev.slice(0, -1)
    })
  }, [hostRef])

  const hasHost = useCallback(() => Boolean(hostRef.current), [hostRef])

  const buildContextDigest = useCallback(
    () => (hostRef.current ? cfgRef.current.buildDigest(hostRef.current) : {}),
    [hostRef],
  )

  const executeQueries = useCallback(async (queries: TQuery[], signal?: AbortSignal) => {
    const host = hostRef.current!
    const raw: TQueryRaw[] = []
    const serialized: Record<string, unknown>[] = []
    const summaries: string[] = []
    for (const q of queries) {
      const qRes = await cfgRef.current.runQuery(host, q, signal)
      const item = cfgRef.current.serializeQuery(qRes)
      raw.push(qRes)
      summaries.push(item.summary)
      serialized.push(item.payload)
    }
    return { raw, serialized, summaries }
  }, [hostRef])

  const applyEnvelope = useCallback(async (
    rawInput: string,
    rawEnvelope: TEnvelope,
    opts: AiShellApplyMeta<TQueryRaw>,
  ): Promise<AiShellLogEntry<TAction, TEnvelope, TQueryRaw> | null> => {
    const host = hostRef.current
    if (!host) return null
    const cfg = cfgRef.current
    const envelope = cfg.guardCapabilities(host, rawEnvelope)
    const queries: TQueryRaw[] = [...(opts.preExecutedQueries || [])]
    if (envelope.mode === 'query' && envelope.queries?.length) {
      for (const q of envelope.queries) {
        queries.push(await cfg.runQuery(host, q))
      }
    }

    let applied: TTraceItem[] = []
    let skipped: TTraceItem[] = []
    let pendingConfirmations: AiShellLogEntry<TAction, TEnvelope, TQueryRaw>['pendingConfirmations'] = []
    let undoSnapshotId: string | undefined
    let capturedSnapshotDataUrl: string | undefined

    if (envelope.mode === 'execute' && envelope.actions?.length) {
      const res = await cfg.runActions(host, envelope.actions, rawInput)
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
        setUndoStack(prev => [...prev.slice(-(maxUndoStack - 1)), { id: undoSnapshotId!, snapshot: snap }])
      }
    }

    return buildAiShellLogEntry({
      idPrefix: cfg.idPrefix,
      input: rawInput,
      envelope,
      meta: opts,
      applied: applied.map(cfg.toAppliedTrace),
      skipped: skipped.map(cfg.toSkippedTrace),
      queryCards: queries.map(cfg.toQueryCard),
      rawQueries: queries,
      pendingConfirmations,
      undoSnapshotId,
      capturedSnapshotDataUrl,
    })
  }, [hostRef, maxUndoStack])

  const confirmTier2 = useCallback(async (action: TAction) => {
    const host = hostRef.current!
    return cfgRef.current.confirmTier2Action(host, action)
  }, [hostRef])

  return {
    storageKey,
    collapsed,
    toggleCollapsed,
    focusSignal,
    undoStack,
    undoLatest,
    hasHost,
    buildContextDigest,
    executeQueries,
    applyEnvelope,
    confirmTier2,
  }
}

export interface AiCommandBarShellProps<
  TAction,
  TEnvelope,
  TQuery,
  TQueryRaw,
> {
  storageKey: string
  workspaceMode: 'review' | 'top_planner'
  ariaLabel: string
  titleText: string
  collapsedKbd?: string
  oaTooltip: string
  localTooltip: string
  sourceGroupAriaLabel: string
  localFastPathTitle: string
  quickChipsAriaLabel: string
  feedAriaLabel: string
  inputAriaLabel: string
  placeholder: string
  clarifyPlaceholder?: string
  emptyHint: ReactNode
  emptySubHint: ReactNode
  hideLabel: string
  hideTitle: string
  expandLabel: string
  expandTitle: string
  resetLabel: string
  preparingLabel0: string
  preparingLabelNext: string
  queryingLabel: (count: number) => string
  applyingLabel: (count: number) => string
  fallbackAltLabel: string
  fallbackAltPrompt: string
  localFallbackNotice: (errMsg: string) => string
  maxHistoryTurns: number
  stageRef: RefObject<HTMLDivElement | null>
  stageSize: { w: number; h: number }
  topInset: number
  bottomInset: number
  defaultTop: number
  defaultRight: number
  defaultWidth: number
  defaultHeight: number
  zIndex: number
  collapsed: boolean
  onToggleCollapse: () => void
  focusSignal?: number
  onFocus?: () => void
  onInteractingChange?: (interacting: boolean) => void
  authRequest: FloorplanAuthRequestFn
  areaProjectId?: string
  canWrite: boolean
  targetBadge: ReactNode
  quickPrompts: { label: string; prompt: string }[]
  canUndo: boolean
  undoTitle: string
  undoLabel?: string
  onUndo: () => void
  canRedo?: boolean
  redoTitle?: string
  onRedo?: () => void
  isDeterministicLocalInput: (raw: string) => boolean
  hasHost: () => boolean
  buildContextDigest: () => Record<string, unknown>
  interpretLocal: (
    text: string,
    latestClarification: AiShellClarification<TAction> | null,
  ) => AiShellLocalResult<TEnvelope, TQueryRaw>
  validateEnvelope: (raw: unknown) => { ok: true; envelope: TEnvelope } | { ok: false; error: string }
  getEnvelopeMeta?: (envelope: TEnvelope) => {
    mode: 'execute' | 'query' | 'clarify' | 'unsupported' | 'reply'
    reply: string
    queries?: TQuery[]
    actionsCount?: number
  }
  executeQueries: (queries: TQuery[], signal?: AbortSignal) => Promise<{
    raw: TQueryRaw[]
    serialized: Record<string, unknown>[]
    summaries: string[]
  }>
  applyEnvelope: (
    rawInput: string,
    envelope: TEnvelope,
    meta: AiShellApplyMeta<TQueryRaw>,
  ) => Promise<AiShellLogEntry<TAction, TEnvelope, TQueryRaw> | null>
  makeActionEnvelope?: (label: string, action: TAction) => TEnvelope
  makeReplyEnvelope?: (reply: string) => TEnvelope
  makeErrorEnvelope?: (errMsg: string, originalPrompt: string) => TEnvelope
  confirmTier2: (action: TAction) => Promise<{ ok: boolean; detail: string }>
  describeActionShort: (action: TAction) => string
  onFocusQueryTarget?: (target: AiShellFocusTarget) => void
  onHandleLocalUndo?: (text: string, interpreted: AiShellLocalResult<TEnvelope, TQueryRaw>) => string
  onBindWindowAgent?: (bridge: AiShellWindowBridge<AiShellLogEntry<TAction, TEnvelope, TQueryRaw>, TEnvelope> | null) => void
}

const MAX_LOG_ENTRIES = 30
const MAX_AI_HOPS = 3
// Covers every hop plus server-side sandboxed Python compute turns (nginx /api/floorplan allows 120s).
const CLIENT_REQUEST_TIMEOUT_MS = 100_000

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
    parts.push(i18n.t('재시도 {{count}}회', { count: retries }))
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

export const UNSUPPORTED_REASON_LABELS: Record<FloorplanUnsupportedReasonCode, string> = {
  get capability_not_supported() { return i18n.t('뷰어 기능 미지원') },
  get data_not_loaded() { return i18n.t('데이터 미로드') },
  get permission_denied() { return i18n.t('권한 부족') },
  get external_tool_required() { return i18n.t('외부 EDA 도구 필요') },
  get out_of_scope() { return i18n.t('보안·범위 제한') },
}

export function formatAiNoticeLabel(notice?: string | null): string {
  if (!notice) return i18n.t('OA AI 미연결')
  if (notice === 'AI_USER_TOKEN_REQUIRED') return i18n.t('개인 AI 토큰 필요')
  if (notice === 'AI_USER_TOKEN_EXPIRED') return i18n.t('개인 AI 토큰 만료')
  if (notice === 'AI_CREDENTIAL_SCOPE_CHANGED') return i18n.t('AI 토큰 재등록 필요')
  if (notice === 'AI_OA_CONNECTION_REQUIRED') return i18n.t('OA 직접 연결 필요')
  return i18n.t('OA AI 미설정')
}

export function AiCommandBarShell<
  TAction,
  TEnvelope extends EnvelopeWithStandardFields<TAction>,
  TQuery,
  TQueryRaw,
>({
  storageKey,
  workspaceMode,
  ariaLabel,
  titleText,
  collapsedKbd = 'Ctrl+K',
  oaTooltip,
  localTooltip,
  sourceGroupAriaLabel,
  localFastPathTitle,
  quickChipsAriaLabel,
  feedAriaLabel,
  inputAriaLabel,
  placeholder,
  clarifyPlaceholder,
  emptyHint,
  emptySubHint,
  hideLabel,
  hideTitle,
  expandLabel,
  expandTitle,
  resetLabel,
  preparingLabel0,
  preparingLabelNext,
  queryingLabel,
  applyingLabel,
  fallbackAltLabel,
  fallbackAltPrompt,
  localFallbackNotice,
  maxHistoryTurns,
  stageRef,
  stageSize,
  topInset,
  bottomInset,
  defaultTop,
  defaultRight,
  defaultWidth,
  defaultHeight,
  zIndex,
  collapsed,
  onToggleCollapse,
  focusSignal = 0,
  onFocus,
  onInteractingChange,
  authRequest,
  areaProjectId,
  canWrite,
  targetBadge,
  quickPrompts,
  canUndo,
  undoTitle,
  undoLabel,
  onUndo,
  canRedo,
  redoTitle,
  onRedo,
  isDeterministicLocalInput,
  hasHost,
  buildContextDigest,
  interpretLocal,
  validateEnvelope,
  getEnvelopeMeta: getEnvelopeMetaProp,
  executeQueries,
  applyEnvelope,
  makeActionEnvelope: makeActionEnvelopeProp,
  makeReplyEnvelope: makeReplyEnvelopeProp,
  makeErrorEnvelope: makeErrorEnvelopeProp,
  confirmTier2,
  describeActionShort,
  onFocusQueryTarget,
  onHandleLocalUndo,
  onBindWindowAgent,
}: AiCommandBarShellProps<TAction, TEnvelope, TQuery, TQueryRaw>) {
  const { t } = useTranslation()
  const getEnvelopeMeta = useCallback(
    (envelope: TEnvelope) => {
      if (getEnvelopeMetaProp) return getEnvelopeMetaProp(envelope)
      const std = envelope as unknown as {
        mode: 'execute' | 'query' | 'clarify' | 'unsupported' | 'reply'
        reply: string
        queries?: TQuery[]
        actions?: TAction[]
      }
      return {
        mode: std.mode,
        reply: std.reply,
        queries: std.queries,
        actionsCount: std.actions?.length ?? 0,
      }
    },
    [getEnvelopeMetaProp],
  )
  const makeActionEnvelope = useCallback(
    (label: string, action: TAction): TEnvelope => (
      makeActionEnvelopeProp
        ? makeActionEnvelopeProp(label, action)
        : ({ mode: 'execute', reply: i18n.t('\'{{label}}\' 선택지를 실행합니다.', { label }), actions: [action] } as unknown as TEnvelope)
    ),
    [makeActionEnvelopeProp],
  )
  const makeReplyEnvelope = useCallback(
    (reply: string): TEnvelope => (
      makeReplyEnvelopeProp
        ? makeReplyEnvelopeProp(reply)
        : ({ mode: 'reply', reply } as unknown as TEnvelope)
    ),
    [makeReplyEnvelopeProp],
  )
  const makeErrorEnvelope = useCallback(
    (errMsg: string, originalPrompt: string): TEnvelope => {
      if (makeErrorEnvelopeProp) return makeErrorEnvelopeProp(errMsg, originalPrompt)
      const alternatives = [
        { label: i18n.t('OA AI 다시 시도'), prompt: originalPrompt },
        { label: fallbackAltLabel, prompt: fallbackAltPrompt },
      ]
      const unsupported = workspaceMode === 'top_planner'
        ? { reason_code: 'capability_not_supported', missing_requirement: errMsg, alternatives }
        : { reasonCode: 'capability_not_supported', missingRequirement: errMsg, alternatives }
      return {
        mode: 'unsupported',
        reply: i18n.t('OA AI 호출 오류: {{errMsg}}', { errMsg }),
        unsupported,
      } as unknown as TEnvelope
    },
    [makeErrorEnvelopeProp, fallbackAltLabel, fallbackAltPrompt, workspaceMode],
  )
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [liveThinking, setLiveThinking] = useState<AiLiveThinkingState | null>(null)
  const [entries, setEntries] = useState<AiShellLogEntry<TAction, TEnvelope, TQueryRaw>[]>([])
  const [expandedJsonIds, setExpandedJsonIds] = useState<Set<string>>(() => new Set())
  const [historyIdx, setHistoryIdx] = useState(-1)
  const [localFirstFastPath, setLocalFirstFastPath] = useState(false)

  const [modelsInfo, setModelsInfo] = useState<OaFloorplanModelsResponse | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [engineSource, setEngineSource] = useState<AiEngineSource>('local')
  const [selectedConnectionId, setSelectedConnectionId] = useState('')
  const [selectedModelId, setSelectedModelId] = useState('')

  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const promptHistoryRef = useRef<string[]>([])
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const feedRef = useRef<HTMLDivElement | null>(null)
  const abortCtrlRef = useRef<AbortController | null>(null)

  const loadOaModels = useCallback(async () => {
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
  }, [authRequest])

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

  const latestClarification = useMemo<AiShellClarification<TAction> | null>(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (e.mode === 'clarify' && e.clarification && !e.clarifyResolved) {
        return e.clarification
      }
      if (e.mode === 'execute') return null
    }
    return null
  }, [entries])

  const appendEntry = useCallback((entry: AiShellLogEntry<TAction, TEnvelope, TQueryRaw>) => {
    setEntries(prev => [
      ...prev.slice(-(MAX_LOG_ENTRIES - 1)).map(e => (
        e.mode === 'clarify' && !e.clarifyResolved ? { ...e, clarifyResolved: true } : e
      )),
      entry,
    ])
  }, [])

  const applyAndRecord = useCallback(async (
    rawInput: string,
    envelope: TEnvelope,
    meta: AiShellApplyMeta<TQueryRaw>,
  ) => {
    const entry = await applyEnvelope(rawInput, envelope, meta)
    if (entry) appendEntry(entry)
  }, [appendEntry, applyEnvelope])

  const handleAbort = useCallback(() => {
    abortCtrlRef.current?.abort()
    abortCtrlRef.current = null
    setBusy(false)
    setLiveThinking(null)
  }, [])

  const buildConversationHistory = useCallback(() => {
    const turns: { role: 'user' | 'assistant'; text: string; mode?: string }[] = []
    for (const e of entriesRef.current.slice(-6)) {
      turns.push({ role: 'user', text: e.input.slice(0, 1200) })
      const assistantText = e.mode === 'clarify' && e.clarification
        ? i18n.t('{{reply}} | 질문: {{question}}{{options}}', { reply: e.reply, question: e.clarification.question, options: e.clarification.options.length ? ` ${i18n.t('| 선택지: {{options}}', { options: e.clarification.options.map((o, i) => `${i + 1}.${o.label}`).join(', ') })}` : '' })
        : e.reply
      turns.push({ role: 'assistant', text: assistantText.slice(0, 1600), mode: e.mode })
    }
    return turns.slice(-maxHistoryTurns)
  }, [maxHistoryTurns])

  const runViaOaAi = useCallback(async (text: string) => {
    if (!hasHost()) return
    abortCtrlRef.current?.abort()
    const ctrl = new AbortController()
    abortCtrlRef.current = ctrl
    setBusy(true)

    const accumulatedQueries: TQueryRaw[] = []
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
          label: hop === 0 ? preparingLabel0 : preparingLabelNext,
          thinkingText: '',
          draftReply: '',
          hints: [],
          querySummary: lastQuerySummary,
          hop,
          maxHops: MAX_AI_HOPS,
          modelLabel,
          startedAt,
        })
        const contextDigest = buildContextDigest()
        const payload: Record<string, unknown> = {
          message: i18n.language === 'en' ? `${text}\n\n(Write every user-facing text in English.)` : text,
          workspace_mode: workspaceMode,
          context_digest: contextDigest,
          conversation_history: history,
          query_results: serializedQueryResults,
          hop,
          ...(selectedConnectionId ? { connection_id: selectedConnectionId } : {}),
          ...(selectedModelId ? { model_id: selectedModelId } : {}),
          ...(areaProjectId ? { project_id: areaProjectId } : {}),
        }

        const resp = await requestFloorplanAiPlanStream<OaPlanResponse>(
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

        const validated = validateEnvelope(resp.plan)
        if (!validated.ok) {
          throw new Error(i18n.t('AI 응답 형식 오류: {{error}}', { error: validated.error }))
        }
        const planEnv = validated.envelope
        const meta = getEnvelopeMeta(planEnv)

        if (meta.mode === 'query' && meta.queries && meta.queries.length > 0 && hop < MAX_AI_HOPS - 1) {
          setLiveThinking(prev => (prev ? {
            ...prev,
            phase: 'querying',
            label: queryingLabel(meta.queries!.length),
            draftReply: meta.reply || prev.draftReply,
            hints: meta.queries!.map(q => String((q as { type?: string }).type || 'query')),
          } : prev))
          const qOut = await executeQueries(meta.queries, ctrl.signal)
          accumulatedQueries.push(...qOut.raw)
          serializedQueryResults.push(...qOut.serialized)
          lastQuerySummary = qOut.summaries.join(' · ').slice(0, 220)
          continue
        }

        if (meta.mode === 'execute' && meta.actionsCount && meta.actionsCount > 0) {
          setLiveThinking(prev => (prev ? {
            ...prev,
            phase: 'applying',
            label: applyingLabel(meta.actionsCount!),
            draftReply: meta.reply || prev.draftReply,
          } : prev))
        }

        await applyAndRecord(text, planEnv, {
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
        appendEntry(buildAiShellLogEntry({
          input: text,
          envelope: makeReplyEnvelope(i18n.t('OA AI 요청을 취소했습니다.')),
          meta: { source: 'oa_ai', modelLabel },
          rawQueries: accumulatedQueries,
        }))
        return
      }
      const errMsg = timedOut
        ? i18n.t('OA AI 서버 응답 대기 시간({{count}}초)을 초과했습니다.', { count: Math.round(CLIENT_REQUEST_TIMEOUT_MS / 1000) })
        : extractErrorMessage(err, i18n.t('OA AI 호출에 실패했습니다.'))

      if (timedOut || isTransientOaAiError(err)) {
        const localFallback = interpretLocal(text, latestClarification)
        if (
          !localFallback.isUndoRequest
          && (localFallback.mode === 'execute'
            || localFallback.mode === 'query'
            || localFallback.mode === 'unsupported')
        ) {
          await applyAndRecord(text, localFallback.envelope, {
            source: 'local',
            preExecutedQueries: [...accumulatedQueries, ...(localFallback.preExecutedQueries || [])],
            extraWarnings: [localFallbackNotice(errMsg)],
          })
          return
        }
      }

      appendEntry(buildAiShellLogEntry({
        input: text,
        envelope: makeErrorEnvelope(errMsg, text),
        meta: { source: 'oa_ai', modelLabel },
        rawQueries: accumulatedQueries,
      }))
    } finally {
      window.clearTimeout(timeoutId)
      if (abortCtrlRef.current === ctrl) abortCtrlRef.current = null
      setBusy(false)
      setLiveThinking(null)
    }
  }, [
    activeConnection?.model,
    appendEntry,
    applyAndRecord,
    applyingLabel,
    areaProjectId,
    authRequest,
    buildContextDigest,
    buildConversationHistory,
    executeQueries,
    fallbackAltLabel,
    fallbackAltPrompt,
    getEnvelopeMeta,
    hasHost,
    interpretLocal,
    latestClarification,
    localFallbackNotice,
    makeErrorEnvelope,
    makeReplyEnvelope,
    preparingLabel0,
    preparingLabelNext,
    queryingLabel,
    selectedConnectionId,
    selectedModelId,
    validateEnvelope,
    workspaceMode,
  ])

  const handleSubmit = useCallback(async (overrideText?: string, opts?: { forceLocal?: boolean }) => {
    const text = (overrideText ?? input).trim()
    if (!text || busy) return
    if (!hasHost()) return
    onFocus?.()
    if (overrideText === undefined) setInput('')
    setHistoryIdx(-1)
    if (promptHistoryRef.current[0] !== text) {
      promptHistoryRef.current = [text, ...promptHistoryRef.current.slice(0, 39)]
    }

    const useLocal = Boolean(opts?.forceLocal) || engineSource === 'local' || !oaAiReady || isDeterministicLocalInput(text)
    if (!useLocal) {
      if (localFirstFastPath) {
        const fast = interpretLocal(text, latestClarification)
        if (
          fast.isUndoRequest
          || fast.mode === 'execute'
          || fast.mode === 'query'
          || fast.mode === 'unsupported'
        ) {
          setBusy(true)
          try {
            if (fast.isUndoRequest && onHandleLocalUndo) {
              const undoReply = onHandleLocalUndo(text, fast)
              appendEntry(buildAiShellLogEntry({
                input: text,
                envelope: fast.envelope,
                replyOverride: undoReply,
                meta: { source: 'local' },
              }))
            } else {
              await applyAndRecord(text, fast.envelope, {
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
      const interpreted = interpretLocal(text, latestClarification)
      if (interpreted.isUndoRequest && onHandleLocalUndo) {
        const undoReply = onHandleLocalUndo(text, interpreted)
        appendEntry(buildAiShellLogEntry({
          input: text,
          envelope: interpreted.envelope,
          replyOverride: undoReply,
          meta: { source: 'local' },
        }))
        return
      }
      await applyAndRecord(text, interpreted.envelope, {
        source: 'local',
        preExecutedQueries: interpreted.preExecutedQueries,
      })
    } finally {
      setBusy(false)
    }
  }, [
    appendEntry,
    applyAndRecord,
    busy,
    engineSource,
    hasHost,
    input,
    interpretLocal,
    isDeterministicLocalInput,
    latestClarification,
    localFirstFastPath,
    oaAiReady,
    onFocus,
    onHandleLocalUndo,
    runViaOaAi,
  ])

  const handleSelectClarifyOption = useCallback(async (entryId: string, opt: AiShellClarifyOption<TAction>) => {
    if (busy) return
    setEntries(prev => prev.map(e => (e.id === entryId ? { ...e, clarifyResolved: true } : e)))
    if (opt.action) {
      setBusy(true)
      try {
        await applyAndRecord(
          opt.label,
          makeActionEnvelope(opt.label, opt.action),
          { source: engineSource === 'oa_ai' && oaAiReady ? 'oa_ai' : 'local' },
        )
      } finally {
        setBusy(false)
      }
      return
    }
    await handleSubmit(opt.value)
  }, [applyAndRecord, busy, engineSource, handleSubmit, makeActionEnvelope, oaAiReady])

  const handleConfirmTier2 = useCallback(async (entryId: string, actionIdx: number, approve: boolean) => {
    if (!hasHost()) return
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
                idx === actionIdx ? { ...c, status: 'cancelled', detail: i18n.t('사용자가 취소했습니다.') } : c,
              ),
            }
      )))
      return
    }

    setBusy(true)
    try {
      const res = await confirmTier2(item.action)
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
      const msg = extractErrorMessage(err, i18n.t('실행 중 오류 발생'))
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
  }, [confirmTier2, hasHost])

  useEffect(() => {
    if (!onBindWindowAgent) return
    onBindWindowAgent({
      runCommand: async (text: string, opts?: { forceLocal?: boolean }) => {
        if (collapsed) onToggleCollapse()
        await handleSubmit(text, opts)
      },
      executeEnvelope: async (raw: unknown) => {
        if (collapsed) onToggleCollapse()
        const v = validateEnvelope(raw)
        if (!v.ok) throw new Error(v.error)
        await applyAndRecord('[envelope]', v.envelope, { source: 'local' })
      },
      applyDirectEnvelope: async (rawInput: string, envelope: TEnvelope) => {
        await applyAndRecord(rawInput, envelope, { source: 'local' })
      },
      getEntries: () => entriesRef.current,
      open: () => {
        if (collapsed) onToggleCollapse()
        requestAnimationFrame(() => textareaRef.current?.focus())
      },
      refreshOaModels: () => loadOaModels(),
    })
    return () => {
      onBindWindowAgent(null)
    }
  }, [applyAndRecord, collapsed, handleSubmit, loadOaModels, onBindWindowAgent, onToggleCollapse, validateEnvelope])

  const handleTextareaKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onToggleCollapse()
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

  const toggleJson = (id: string) => {
    setExpandedJsonIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const headerModeLabel = engineSource === 'oa_ai' && oaAiReady
    ? `OA AI · ${selectedModelId || activeConnection?.model || t('준비')}`
    : modelsInfo?.connections.length && !oaAiReady
      ? formatAiNoticeLabel(activeConnection?.credential_error || modelsInfo.notice)
      : t('로컬 엔진')

  return (
    <FloatingLegendPanel
      floating
      storageKey={storageKey}
      className="fp-ai-cmd-panel"
      ariaLabel={ariaLabel}
      title={(
        <span className="fp-ai-cmd-title">
          <Sparkles size={13} aria-hidden="true" />
          <span>{titleText}</span>
        </span>
      )}
      collapsedTitle={(
        <span className="fp-ai-cmd-title">
          <Sparkles size={13} aria-hidden="true" />
          <span>{titleText}</span>
          <kbd className="fp-ai-kbd">{collapsedKbd}</kbd>
        </span>
      )}
      headerExtra={(
        <span
          className={`fp-ai-mode-pill${engineSource === 'oa_ai' && oaAiReady ? ' is-oa' : ''}`}
          title={oaAiReady ? oaTooltip : localTooltip}
        >
          {headerModeLabel}
        </span>
      )}
      stageSize={stageSize}
      stageRef={stageRef}
      topInset={topInset}
      bottomInset={bottomInset}
      defaultTop={defaultTop}
      defaultRight={defaultRight}
      defaultWidth={defaultWidth}
      defaultHeight={defaultHeight}
      defaultMaxWidth={720}
      defaultMaxHeightRatio={0.82}
      collapsedMaxWidth={320}
      minWidth={350}
      minHeight={220}
      zIndex={zIndex}
      onFocus={onFocus ?? (() => undefined)}
      onInteractingChange={onInteractingChange}
      collapsed={collapsed}
      onToggleCollapse={onToggleCollapse}
      hideLabel={hideLabel}
      hideTitle={hideTitle}
      expandLabel={expandLabel}
      expandTitle={expandTitle}
      resetLabel={resetLabel}
    >
      <div className="fp-ai-cmd-inner">
        <div className="fp-ai-cmd-subbar">
          <div className="fp-ai-engine-row">
            <div className="fp-ai-source-switch" role="group" aria-label={sourceGroupAriaLabel}>
              <button
                type="button"
                className={`fp-ai-source-btn${engineSource === 'oa_ai' && oaAiReady ? ' is-active' : ''}`}
                disabled={!oaAiReady || busy}
                title={oaAiReady ? oaTooltip : formatAiNoticeLabel(modelsInfo?.notice)}
                onClick={() => setEngineSource('oa_ai')}
              >
                <Bot size={11} aria-hidden="true" />
                <span>OA AI</span>
              </button>
              <button
                type="button"
                className={`fp-ai-source-btn${engineSource === 'local' || !oaAiReady ? ' is-active' : ''}`}
                disabled={busy}
                title={localTooltip}
                onClick={() => setEngineSource('local')}
              >
                <Cpu size={11} aria-hidden="true" />
                <span>{t('로컬')}</span>
              </button>
            </div>

            {engineSource === 'oa_ai' && oaAiReady && (
              <>
                {modelsInfo && modelsInfo.connections.length > 1 && (
                  <select
                    className="fp-ai-model-select"
                    aria-label={t('OA AI 연결 선택')}
                    value={selectedConnectionId}
                    disabled={busy}
                    onChange={e => setSelectedConnectionId(e.target.value)}
                  >
                    {modelsInfo.connections.map(conn => (
                      <option key={conn.id} value={conn.id} disabled={!conn.credential_ready}>
                        {conn.label}{!conn.credential_ready ? ` ${t('(토큰 필요)')}` : ''}
                      </option>
                    ))}
                  </select>
                )}
                {activeModelChoices.length > 0 && (
                  <select
                    className="fp-ai-model-select"
                    aria-label={t('OA AI 모델 선택')}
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
                  title={localFastPathTitle}
                  aria-pressed={localFirstFastPath}
                  onClick={() => setLocalFirstFastPath(v => !v)}
                >
                  <Zap size={11} aria-hidden="true" />
                  <span>{t('로컬 우선')}</span>
                </button>
              </>
            )}

            <button
              type="button"
              className="fp-ai-mini-btn"
              disabled={modelsLoading || busy}
              title={t('OA AI 모델 목록 새로고침')}
              aria-label={t('OA AI 모델 목록 새로고침')}
              onClick={() => void loadOaModels()}
            >
              <RefreshCw size={11} className={modelsLoading ? 'spin' : undefined} aria-hidden="true" />
            </button>
          </div>

          <div className="fp-ai-subbar-actions">
            {targetBadge}
            <button
              type="button"
              className="fp-ai-mini-btn"
              disabled={!canUndo || busy}
              title={undoTitle}
              onClick={onUndo}
            >
              <Undo2 size={12} aria-hidden="true" />
              {undoLabel && <span>{undoLabel}</span>}
            </button>
            {onRedo && (
              <button
                type="button"
                className="fp-ai-mini-btn"
                disabled={!canRedo || busy}
                title={redoTitle || t('다시 실행 (Redo)')}
                onClick={onRedo}
              >
                <Redo2 size={12} aria-hidden="true" />
              </button>
            )}
            {entries.length > 0 && (
              <button
                type="button"
                className="fp-ai-mini-btn"
                title={t('대화 기록 비우기')}
                disabled={busy}
                onClick={() => setEntries([])}
              >
                <Trash2 size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        <div className="fp-ai-quick-chips" role="group" aria-label={quickChipsAriaLabel}>
          {quickPrompts.map(item => (
            <button
              key={item.label}
              type="button"
              className="fp-ai-chip"
              disabled={busy}
              title={dataText(item.prompt)}
              onClick={() => void handleSubmit(item.prompt)}
            >
              {dataText(item.label)}
            </button>
          ))}
        </div>

        <div ref={feedRef} className="fp-ai-feed" role="log" aria-live="polite" aria-label={feedAriaLabel}>
          {entries.length === 0 ? (
            <div className="fp-ai-empty">
              <p>{emptyHint}</p>
              <p className="fp-ai-empty-sub">{emptySubHint}</p>
            </div>
          ) : (
            entries.map(entry => {
              const jsonOpen = expandedJsonIds.has(entry.id)
              const clar = entry.mode === 'clarify' ? entry.clarification : undefined
              const unsup = entry.mode === 'unsupported' ? entry.unsupported : undefined
              const telemetry = entry.source === 'oa_ai'
                ? formatTelemetryBadge(entry.timingMs, entry.usage, entry.retries)
                : null

              return (
                <article key={entry.id} className="fp-ai-entry">
                  <div className="fp-ai-entry-user">
                    <span className="fp-ai-entry-time">{entry.timestamp}</span>
                    <span className="fp-ai-entry-prompt">{dataText(entry.input)}</span>
                    <span
                      className={`fp-ai-src-tag is-${entry.source}`}
                      title={[
                        entry.reasoningAdjusted ? t('속도 최적화: {{reasoningAdjusted}}', { reasoningAdjusted: entry.reasoningAdjusted }) : null,
                        entry.repaired ? t('저성능 모델 출력 JSON 자동 보정됨') : null,
                      ].filter(Boolean).join(' · ') || undefined}
                    >
                      {entry.source === 'oa_ai'
                        ? `${entry.modelLabel || 'OA AI'}${entry.hopCount && entry.hopCount > 1 ? ` · ${entry.hopCount}hop` : ''}${telemetry ? ` · ${telemetry}` : ''}`
                        : t('로컬')}
                    </span>
                  </div>

                  {entry.reply && <div className="fp-ai-entry-reply">{dataText(entry.reply)}</div>}

                  {clar && (
                    <div className={`fp-ai-clarify-card${entry.clarifyResolved ? ' is-resolved' : ''}`}>
                      <div className="fp-ai-clarify-head">
                        <HelpCircle size={13} aria-hidden="true" />
                        <strong>{t('추가 확인 필요 (역질문)')}</strong>
                      </div>
                      <p className="fp-ai-clarify-q">{dataText(clar.question)}</p>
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
                              <span>{dataText(opt.label)}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {clar.allowFreeText && !entry.clarifyResolved && (
                        <span className="fp-ai-clarify-hint">
                          {t('번호(예: 1번) 또는 아래 입력창에 직접 답변할 수 있습니다.')}
                        </span>
                      )}
                    </div>
                  )}

                  {unsup && (
                    <div className="fp-ai-unsupported-card" role="note">
                      <div className="fp-ai-unsupported-head">
                        <Ban size={13} aria-hidden="true" />
                        <strong>{t('수행 불가')}</strong>
                        <span className="fp-ai-unsupported-badge">
                          {UNSUPPORTED_REASON_LABELS[unsup.reasonCode] || t('미지원')}
                        </span>
                      </div>
                      <p className="fp-ai-unsupported-reason">{dataText(unsup.missingRequirement)}</p>
                      {unsup.alternatives.length > 0 && (
                        <div className="fp-ai-alt-list">
                          <span className="fp-ai-alt-label">{t('대신 가능한 작업:')}</span>
                          <div className="fp-ai-alt-btns">
                            {unsup.alternatives.map((alt, idx) => (
                              <button
                                key={`alt-${idx}`}
                                type="button"
                                className="fp-ai-alt-btn"
                                disabled={busy}
                                title={dataText(alt.prompt)}
                                onClick={() => void handleSubmit(alt.prompt)}
                              >
                                {dataText(alt.label)}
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
                          title={dataText(item.detail) || dataText(item.label)}
                        >
                          {item.status === 'confirm'
                            ? <ShieldAlert size={11} aria-hidden="true" />
                            : <Check size={11} aria-hidden="true" />}
                          <span>
                            {item.preferDetail && item.detail
                              ? dataText(item.detail)
                              : item.detail
                                ? `${dataText(item.label)}: ${dataText(item.detail)}`
                                : dataText(item.label)}
                          </span>
                        </span>
                      ))}
                      {entry.skipped.map((item, idx) => (
                        <span
                          key={`s-${idx}`}
                          className="fp-ai-trace-chip is-skip"
                          title={dataText(item.detail) || dataText(item.label)}
                        >
                          <AlertTriangle size={11} aria-hidden="true" />
                          <span>{item.detail ? `${dataText(item.label)}: ${dataText(item.detail)}` : dataText(item.label)}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {entry.warnings && entry.warnings.length > 0 && (
                    <div className="fp-ai-warn-line">
                      <AlertTriangle size={11} aria-hidden="true" />
                      <span>{entry.warnings.map(w => dataText(w)).join(' · ')}</span>
                    </div>
                  )}

                  <AiComputationCards items={entry.computations} />

                  {entry.queryCards.map((q, qIdx) => (
                    <div key={`q-${qIdx}`} className="fp-ai-query-card">
                      <div className="fp-ai-query-head">
                        <strong>{dataText(q.title)}</strong>
                        <span>{dataText(q.summary)}</span>
                      </div>
                      {q.focusTargets && q.focusTargets.length > 0 && onFocusQueryTarget && (
                        <div className="fp-ai-focus-chips">
                          {q.focusTargets.map((ft, fIdx) => (
                            <button
                              key={`ft-${fIdx}`}
                              type="button"
                              className="fp-ai-focus-btn"
                              onClick={() => onFocusQueryTarget(ft)}
                              title={t('클릭하여 도면 해당 위치로 확대')}
                            >
                              <Crosshair size={11} aria-hidden="true" />
                              <span>{ft.label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {!q.hideRows && q.rows && q.rows.length > 0 && (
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
                        <strong>{t('확인 필요 (DB 반영 작업)')}</strong>
                      </div>
                      <p className="fp-ai-confirm-desc">
                        {describeActionShort(conf.action)}
                        {!canWrite && ` ${t('— 현재 읽기 전용 권한입니다.')}`}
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
                            <span>{t('확인 후 실행')}</span>
                          </button>
                          <button
                            type="button"
                            className="fp-ai-confirm-cancel"
                            disabled={busy}
                            onClick={() => void handleConfirmTier2(entry.id, cIdx, false)}
                          >
                            <X size={12} aria-hidden="true" />
                            <span>{t('취소')}</span>
                          </button>
                        </div>
                      ) : (
                        <div className="fp-ai-confirm-status">{dataText(conf.detail)}</div>
                      )}
                    </div>
                  ))}

                  {entry.capturedSnapshotDataUrl && (
                    <div className="fp-ai-shot-preview">
                      <img src={entry.capturedSnapshotDataUrl} alt={t('캡처된 Floorplan 스냅샷')} />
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
                      <span>{t('플랜 JSON')}</span>
                    </button>
                  </div>

                  {jsonOpen && (
                    <pre className="fp-ai-json-box">
                      <code>
                        {JSON.stringify(
                          entry.queryCards[0]?.preferRawJson && entry.queryCards[0].rawData
                            ? entry.queryCards[0].rawData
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
            onKeyDown={handleTextareaKeyDown}
            onFocus={onFocus}
            placeholder={latestClarification && clarifyPlaceholder ? clarifyPlaceholder : placeholder}
            aria-label={inputAriaLabel}
            disabled={busy}
          />
          {busy && abortCtrlRef.current ? (
            <button
              type="button"
              className="fp-ai-send-btn is-stop"
              title={t('진행 중인 OA AI 요청 중단')}
              aria-label={t('요청 중단')}
              onClick={handleAbort}
            >
              <Square size={12} aria-hidden="true" />
              <span>{t('중단')}</span>
            </button>
          ) : (
            <button
              type="submit"
              className="fp-ai-send-btn"
              disabled={busy || !input.trim()}
              title={t('실행 (Enter)')}
              aria-label={t('명령 실행')}
            >
              {busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <CornerDownLeft size={14} aria-hidden="true" />}
              <span>{t('실행')}</span>
            </button>
          )}
        </form>
      </div>
    </FloatingLegendPanel>
  )
}
