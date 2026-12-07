import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react'
import {
  AiCommandBarShell,
  formatTelemetryBadge,
  isTransientOaAiError,
  type AiEngineSource,
  type AiShellApplyMeta,
  type AiShellLogEntry,
  type AiShellWindowBridge,
  type FloorplanAuthRequestFn,
  type OaPlanTimingMeta,
} from './AiCommandBarShell'
import type { AiComputationRecord } from './aiCommandStream'
import {
  describeTopActionShort,
  validateTopPlanEnvelope,
  type TopAiPlanEnvelope,
  type TopFloorplanAction,
  type TopFloorplanQuery,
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

export { formatTelemetryBadge, isTransientOaAiError }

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
  inspectorWidth?: number
  authRequest: FloorplanAuthRequestFn
  demo: boolean
  areaProjectId?: string
  canWrite?: boolean
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  selectedInst: string
  selectedCount?: number
  subblockCount: number
}

const STORAGE_KEY = 'design_atlas.top.ai_cmd_bar.v1'

function isDeterministicLocalInput(raw: string): boolean {
  const t = raw.trim()
  if (!t) return true
  return t.startsWith('/') || t.startsWith('{') || t.startsWith('[')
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
  inspectorWidth,
  authRequest,
  demo,
  areaProjectId,
  canWrite = true,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  selectedInst,
  selectedCount = 0,
  subblockCount,
}: TopAiCommandBarProps) {
  const [collapsed, setCollapsed] = useState(true)
  const [focusSignal, setFocusSignal] = useState(0)

  // Ctrl+K / Cmd+K opens & focuses TOP AI command bar (same shortcut as Macro Place)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCollapsed(false)
        setFocusSignal(s => s + 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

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

  const hasHost = useCallback(() => Boolean(hostRef.current), [hostRef])

  const buildContextDigest = useCallback(
    () => (hostRef.current ? buildTopContextDigest(hostRef.current) : {}),
    [hostRef],
  )

  const interpretLocal = useCallback((text: string) => {
    const host = hostRef.current!
    const env = interpretLocalTopCommand(host, text)
    return {
      envelope: env,
      mode: env.mode,
    }
  }, [hostRef])

  const validateEnvelope = useCallback((raw: unknown) => validateTopPlanEnvelope(raw), [])

  const getEnvelopeMeta = useCallback((env: TopAiPlanEnvelope) => ({
    mode: env.mode,
    reply: env.reply,
    queries: env.queries,
    actionsCount: env.actions?.length ?? 0,
  }), [])

  const executeQueries = useCallback(async (queries: TopFloorplanQuery[]) => {
    const host = hostRef.current!
    const raw: TopQueryResultEntry[] = []
    const serialized: Record<string, unknown>[] = []
    const summaries: string[] = []
    for (const q of queries) {
      const qRes = runTopQuery(host, q)
      raw.push(qRes)
      summaries.push(qRes.summary)
      serialized.push({
        type: qRes.type,
        summary: qRes.summary,
        data: qRes.data,
      })
    }
    return { raw, serialized, summaries }
  }, [hostRef])

  const applyEnvelope = useCallback(async (
    rawInput: string,
    rawEnvelope: TopAiPlanEnvelope,
    opts: AiShellApplyMeta<TopQueryResultEntry>,
  ): Promise<AiShellLogEntry<TopFloorplanAction, TopAiPlanEnvelope, TopQueryResultEntry> | null> => {
    const host = hostRef.current
    if (!host) return null
    const envelope = guardTopCapabilities(host, rawEnvelope)
    const queries: TopQueryResultEntry[] = [...(opts.preExecutedQueries || [])]
    if (envelope.mode === 'query' && envelope.queries?.length) {
      for (const q of envelope.queries) {
        queries.push(runTopQuery(host, q))
      }
    }

    let applied: TopActionTraceItem[] = []
    let skipped: TopActionTraceItem[] = []
    let pendingConfirmations: AiShellLogEntry<TopFloorplanAction, TopAiPlanEnvelope, TopQueryResultEntry>['pendingConfirmations'] = []

    if (envelope.mode === 'execute' && envelope.actions?.length) {
      const res = await executeTopActions(host, envelope.actions)
      applied = res.applied
      skipped = res.skipped
      pendingConfirmations = res.pendingConfirmations.map(a => ({
        action: a,
        status: 'pending' as const,
      }))
    }

    return {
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
      mode: envelope.mode,
      envelope,
      clarification: envelope.clarification
        ? {
            question: envelope.clarification.question,
            options: envelope.clarification.options,
            allowFreeText: envelope.clarification.allow_free_text,
          }
        : undefined,
      unsupported: envelope.unsupported
        ? {
            reasonCode: envelope.unsupported.reason_code,
            missingRequirement: envelope.unsupported.missing_requirement,
            alternatives: envelope.unsupported.alternatives || [],
          }
        : undefined,
      applied: applied.map(item => ({
        actionType: item.type,
        label: item.label,
        detail: item.detail,
        status: 'ok',
      })),
      skipped: skipped.map(item => ({
        actionType: item.type,
        label: item.label,
        detail: item.detail,
        status: 'skip',
      })),
      queryCards: queries.map(q => ({
        title: q.type,
        summary: q.summary,
      })),
      rawQueries: queries,
      ...(opts.computations && opts.computations.length > 0 ? { computations: opts.computations } : {}),
      pendingConfirmations,
      warnings: [...(opts.extraWarnings || []), ...(envelope.warnings || [])],
    }
  }, [hostRef])

  const makeActionEnvelope = useCallback(
    (label: string, action: TopFloorplanAction): TopAiPlanEnvelope => ({
      mode: 'execute',
      reply: `'${label}' 선택지를 실행합니다.`,
      actions: [action],
    }),
    [],
  )

  const makeReplyEnvelope = useCallback(
    (reply: string): TopAiPlanEnvelope => ({ mode: 'reply', reply }),
    [],
  )

  const makeErrorEnvelope = useCallback(
    (errMsg: string, originalPrompt: string): TopAiPlanEnvelope => ({
      mode: 'unsupported',
      reply: `OA AI 호출 오류: ${errMsg}`,
      unsupported: {
        reason_code: 'capability_not_supported',
        missing_requirement: errMsg,
        alternatives: [
          { label: 'OA AI 다시 시도', prompt: originalPrompt },
          { label: '로컬 엔진으로 진단 (/diagnose)', prompt: '/diagnose' },
        ],
      },
    }),
    [],
  )

  const confirmTier2 = useCallback(async (action: TopFloorplanAction) => {
    const host = hostRef.current!
    return executeConfirmedTopTier2Action(host, action)
  }, [hostRef])

  const bindWindowAgent = useCallback((
    bridge: AiShellWindowBridge<
      AiShellLogEntry<TopFloorplanAction, TopAiPlanEnvelope, TopQueryResultEntry>,
      TopAiPlanEnvelope
    > | null,
  ) => {
    if (!bridge) {
      delete window.__DESIGN_ATLAS_TOP_AGENT__
      return
    }
    window.__DESIGN_ATLAS_TOP_AGENT__ = {
      getContext: () => (hostRef.current ? buildTopContextDigest(hostRef.current) : {}),
      runCommand: bridge.runCommand,
      executeEnvelope: bridge.executeEnvelope,
      getEntries: () => bridge.getEntries().map(e => ({
        id: e.id,
        timestamp: e.timestamp,
        input: e.input,
        reply: e.reply,
        source: e.source,
        modelLabel: e.modelLabel,
        hopCount: e.hopCount,
        timingMs: e.timingMs,
        usage: e.usage,
        repaired: e.repaired,
        reasoningAdjusted: e.reasoningAdjusted,
        retries: e.retries,
        envelope: e.envelope,
        applied: e.applied.map(a => ({
          type: (a.actionType || 'top.select_block') as TopFloorplanAction['type'],
          label: a.label,
          detail: a.detail,
        })),
        skipped: e.skipped.map(s => ({
          type: (s.actionType || 'top.select_block') as TopFloorplanAction['type'],
          label: s.label,
          detail: s.detail,
        })),
        queries: e.rawQueries,
        computations: e.computations,
        pendingConfirmations: e.pendingConfirmations,
        warnings: e.warnings,
        clarifyResolved: e.clarifyResolved,
      })),
      open: bridge.open,
    }
  }, [hostRef])

  const stageW = Math.max(640, workspaceSize.w || 1200)
  const stageH = Math.max(480, workspaceSize.h || 720)
  const defaultW = Math.min(540, Math.max(400, Math.round(stageW * 0.36)))
  const defaultH = Math.min(390, Math.max(260, Math.round(stageH * 0.48)))
  const collapsedH = 34
  const inspectorReserve = (inspectorWidth ?? (typeof window !== 'undefined' && window.innerWidth >= 2400 ? 520 : 440)) + 24
  const defaultTop = collapsed
    ? Math.max(12, stageH - collapsedH - 36)
    : Math.max(12, stageH - defaultH - 36)
  const defaultRight = Math.min(inspectorReserve, Math.max(16, stageW - (collapsed ? 260 : defaultW) - 16))

  const targetText = selectedCount > 1
    ? `TOP · ${subblockCount}blk (${selectedCount}개 선택)`
    : `TOP · ${subblockCount}blk${selectedInst ? ` (${selectedInst})` : ''}`

  return (
    <AiCommandBarShell<TopFloorplanAction, TopAiPlanEnvelope, TopFloorplanQuery, TopQueryResultEntry>
      storageKey={STORAGE_KEY}
      workspaceMode="top_planner"
      ariaLabel="TOP Floorplan AI 자연어 커맨드 바"
      titleText="TOP AI"
      oaTooltip="사내 OA AI 모델 연결됨 (TOP Planning 전용 컴팩트 프롬프트)"
      localTooltip="로컬 TOP 규칙·진단 엔진 동작 중"
      sourceGroupAriaLabel="TOP AI 실행 모드"
      localFastPathTitle="단순 TOP 명령은 로컬에서 0ms 즉시 실행하고, 복합/애매한 명령만 OA AI로 보냅니다"
      quickChipsAriaLabel="TOP 빠른 예시 명령"
      feedAriaLabel="TOP AI 커맨드 실행 로그"
      inputAriaLabel="TOP Floorplan AI 명령 입력"
      placeholder="TOP 명령 입력 (예: 전체 진단해줘 · GPU 우상단 L자 깎아줘 · Enter 실행)"
      clarifyPlaceholder="역질문 답변 입력 (번호 또는 자유 텍스트) · Enter"
      emptyHint={<>TOP Planning 자연어 명령을 입력하세요. (예: <code>전체 진단해줘</code>, <code>GPU 우상단 L자 깎아줘</code>)</>}
      emptySubHint={<>내부 고정 매크로는 리사이즈·L자 깎기 시 자동 보호되며 모든 편집은 Undo 가능합니다. (<code>/help</code>)</>}
      hideLabel="TOP AI 커맨드 바 접기"
      hideTitle="접기 (Ctrl+K로 다시 열기)"
      expandLabel="TOP AI 커맨드 바 펼치기"
      expandTitle="펼치기 (Ctrl+K · 드래그로 이동)"
      resetLabel="TOP AI 커맨드 바 위치·크기 초기화"
      preparingLabel0="TOP 계획 상태와 명령을 분석 중…"
      preparingLabelNext="TOP 조회 결과 반영 후 다음 계획 생각 중…"
      queryingLabel={n => `TOP 로컬 진단 조회 중… (${n}건)`}
      applyingLabel={n => `TOP 계획에 액션 적용 중… (${n}건)`}
      fallbackAltLabel="로컬 엔진으로 진단 (/diagnose)"
      fallbackAltPrompt="/diagnose"
      localFallbackNotice={errMsg => `OA AI 서버 불안정(${errMsg})으로 로컬 TOP 엔진으로 자동 전환해 실행했습니다.`}
      maxHistoryTurns={8}
      stageRef={workspaceRef}
      stageSize={{ w: stageW, h: stageH }}
      topInset={8}
      bottomInset={2}
      defaultTop={defaultTop}
      defaultRight={Math.max(12, defaultRight)}
      defaultWidth={defaultW}
      defaultHeight={defaultH}
      zIndex={40}
      collapsed={collapsed}
      onToggleCollapse={() => setCollapsed(v => !v)}
      focusSignal={focusSignal}
      authRequest={authRequest}
      demo={demo}
      areaProjectId={areaProjectId}
      canWrite={canWrite}
      targetBadge={<span className="fp-ai-target-pill">{targetText}</span>}
      quickPrompts={quickPrompts}
      canUndo={canUndo}
      undoTitle="TOP 편집 실행 취소 (Undo)"
      onUndo={onUndo}
      canRedo={canRedo}
      redoTitle="TOP 편집 다시 실행 (Redo)"
      onRedo={onRedo}
      isDeterministicLocalInput={isDeterministicLocalInput}
      hasHost={hasHost}
      buildContextDigest={buildContextDigest}
      interpretLocal={interpretLocal}
      validateEnvelope={validateEnvelope}
      getEnvelopeMeta={getEnvelopeMeta}
      executeQueries={executeQueries}
      applyEnvelope={applyEnvelope}
      makeActionEnvelope={makeActionEnvelope}
      makeReplyEnvelope={makeReplyEnvelope}
      makeErrorEnvelope={makeErrorEnvelope}
      confirmTier2={confirmTier2}
      describeActionShort={describeTopActionShort}
      onBindWindowAgent={bindWindowAgent}
    />
  )
}
