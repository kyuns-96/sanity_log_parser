import { useCallback, useMemo, useState, type RefObject } from 'react'
import {
  AiCommandBarShell,
  formatTelemetryBadge,
  isTransientOaAiError,
  type AiEngineSource,
  type AiShellApplyMeta,
  type AiShellClarification,
  type AiShellFocusTarget,
  type AiShellLogEntry,
  type AiShellWindowBridge,
  type FloorplanAuthRequestFn,
  type OaFloorplanConnectionChoice,
  type OaFloorplanModelsResponse,
} from './AiCommandBarShell'
import type { AiComputationRecord } from './aiCommandStream'
import {
  describeActionShort,
  validatePlanEnvelope,
  type FloorplanAction,
  type FloorplanAiPlanEnvelope,
  type FloorplanClarification,
  type FloorplanQuery,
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

export {
  formatTelemetryBadge,
  isTransientOaAiError,
  type AiEngineSource,
  type FloorplanAuthRequestFn,
  type OaFloorplanConnectionChoice,
  type OaFloorplanModelsResponse,
}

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
const MAX_UNDO_STACK = 20

function isDeterministicLocalInput(raw: string): boolean {
  const t = raw.trim()
  if (!t) return true
  if (t.startsWith('/') || t.startsWith('{') || t.startsWith('[')) return true
  if (/^(?:get_cells|get_nets|get_pins)\b/i.test(t)) return true
  return /\b(?:create_bound|createFence|createGuide|createInstGroup|addInstToInstGroup|setObjFPlanBox)\b/i.test(t)
}

function toReviewClarification(c: AiShellClarification<FloorplanAction> | null): FloorplanClarification | null {
  if (!c) return null
  return {
    question: c.question,
    reason: 'ambiguous_target',
    options: c.options,
    allowFreeText: Boolean(c.allowFreeText),
  }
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
  const [undoStack, setUndoStack] = useState<{ id: string; snapshot: FloorplanUndoSnapshot }[]>([])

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

  const hasHost = useCallback(() => Boolean(hostRef.current), [hostRef])

  const buildContextDigest = useCallback(
    () => (hostRef.current ? buildFloorplanContextDigest(hostRef.current) : {}),
    [hostRef],
  )

  const interpretLocal = useCallback(
    (text: string, latestClar: AiShellClarification<FloorplanAction> | null) => {
      const host = hostRef.current!
      const res = interpretLocalCommand(text, host, toReviewClarification(latestClar))
      return {
        envelope: res.envelope,
        mode: res.envelope.mode,
        isUndoRequest: res.isUndoRequest,
        preExecutedQueries: res.preExecutedQueries,
      }
    },
    [hostRef],
  )

  const validateEnvelope = useCallback((raw: unknown) => {
    const res = validatePlanEnvelope(raw)
    if (!res.value) return { ok: false as const, error: res.errors.join('; ') }
    return { ok: true as const, envelope: res.value }
  }, [])

  const getEnvelopeMeta = useCallback((env: FloorplanAiPlanEnvelope) => ({
    mode: env.mode,
    reply: env.reply,
    queries: env.queries,
    actionsCount: env.actions?.length ?? 0,
  }), [])

  const executeQueries = useCallback(async (queries: FloorplanQuery[], signal?: AbortSignal) => {
    const host = hostRef.current!
    const raw: QueryResultEntry[] = []
    const serialized: Record<string, unknown>[] = []
    const summaries: string[] = []
    for (const q of queries) {
      const qRes = await runFloorplanQueryAsync(host, q, signal)
      raw.push(qRes)
      summaries.push(`${qRes.title}: ${qRes.summary}`)
      serialized.push({
        queryType: qRes.queryType,
        title: qRes.title,
        summary: qRes.summary,
        rows: qRes.rows.slice(0, 50),
      })
    }
    return { raw, serialized, summaries }
  }, [hostRef])

  const applyEnvelope = useCallback(async (
    rawInput: string,
    rawEnvelope: FloorplanAiPlanEnvelope,
    opts: AiShellApplyMeta<QueryResultEntry>,
  ): Promise<AiShellLogEntry<FloorplanAction, FloorplanAiPlanEnvelope, QueryResultEntry> | null> => {
    const host = hostRef.current
    if (!host) return null
    const envelope = guardPlanCapabilities(rawEnvelope, host)
    const queries: QueryResultEntry[] = [...(opts.preExecutedQueries || [])]
    if (envelope.mode === 'query' && envelope.queries?.length) {
      for (const q of envelope.queries) {
        queries.push(await runFloorplanQueryAsync(host, q))
      }
    }

    let applied: ActionTraceItem[] = []
    let skipped: ActionTraceItem[] = []
    let pendingConfirmations: AiShellLogEntry<FloorplanAction, FloorplanAiPlanEnvelope, QueryResultEntry>['pendingConfirmations'] = []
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

    return {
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
      mode: envelope.mode,
      envelope,
      clarification: envelope.clarification
        ? {
            question: envelope.clarification.question,
            options: envelope.clarification.options,
            allowFreeText: envelope.clarification.allowFreeText,
          }
        : undefined,
      unsupported: envelope.unsupported
        ? {
            reasonCode: envelope.unsupported.reasonCode,
            missingRequirement: envelope.unsupported.missingRequirement,
            alternatives: envelope.unsupported.alternatives,
          }
        : undefined,
      applied: applied.map(item => ({
        label: item.label,
        detail: item.detail,
        status: item.status === 'confirm' ? 'confirm' : 'ok',
        preferDetail:
          item.actionType === 'sandbox.pack_grid'
          || item.actionType === 'sandbox.swap'
          || item.actionType === 'split.compare'
          || item.actionType.startsWith('checklist.')
          || item.actionType === 'review.select_step',
      })),
      skipped: skipped.map(item => ({
        label: item.label,
        detail: item.detail,
        status: 'skip',
      })),
      queryCards: queries.map(q => ({
        title: q.title,
        summary: q.summary,
        rows: q.rows,
        hideRows: q.queryType === 'query.context',
        focusTargets: q.focusTargets?.map(ft => ({ label: ft.label, payload: ft })),
        rawData: q.rawData,
        preferRawJson: q.queryType === 'query.context',
      })),
      rawQueries: queries,
      ...(opts.computations && opts.computations.length > 0 ? { computations: opts.computations } : {}),
      pendingConfirmations,
      warnings: [...(opts.extraWarnings || []), ...(envelope.warnings || [])],
      undoSnapshotId,
      capturedSnapshotDataUrl,
    }
  }, [hostRef])

  const makeActionEnvelope = useCallback(
    (label: string, action: FloorplanAction): FloorplanAiPlanEnvelope => ({
      mode: 'execute',
      reply: `'${label}' 선택지를 실행합니다.`,
      actions: [action],
    }),
    [],
  )

  const makeReplyEnvelope = useCallback(
    (reply: string): FloorplanAiPlanEnvelope => ({ mode: 'reply', reply }),
    [],
  )

  const makeErrorEnvelope = useCallback(
    (errMsg: string, originalPrompt: string): FloorplanAiPlanEnvelope => ({
      mode: 'unsupported',
      reply: `OA AI 호출 오류: ${errMsg}`,
      unsupported: {
        reasonCode: 'capability_not_supported',
        missingRequirement: errMsg,
        alternatives: [
          { label: 'OA AI 다시 시도', prompt: originalPrompt },
          { label: '로컬 엔진 도움말 (/help)', prompt: '/help' },
        ],
      },
    }),
    [],
  )

  const confirmTier2 = useCallback(async (action: FloorplanAction) => {
    const host = hostRef.current!
    return executeConfirmedTier2Action(host, action)
  }, [hostRef])

  const handleFocusQueryTarget = useCallback((target: AiShellFocusTarget) => {
    const host = hostRef.current
    if (!host) return
    const ft = target.payload as NonNullable<QueryResultEntry['focusTargets']>[number]
    const pane = (ft.paneId ? host.panes.find(p => p.paneId === ft.paneId) : null)
      || host.panes.find(p => p.paneId === host.focusedPaneId)
      || host.panes[0]
    if (!pane?.canvasHandle) return
    if (ft.cell) {
      pane.setHighlightedCell?.(ft.cell)
      pane.canvasHandle.focusPoint(ft.cell.x, ft.cell.y, 6.0)
      return
    }
    if (ft.bbox) pane.canvasHandle.focusBbox(ft.bbox, 0.3)
    else if (ft.point) pane.canvasHandle.focusPoint(ft.point[0], ft.point[1], 3.0)
  }, [hostRef])

  const handleLocalUndo = useCallback(() => {
    handleUndoLatest()
    return undoStack.length ? '직전 AI 커맨드 배치를 되돌렸습니다.' : '되돌릴 실행 이력이 없습니다.'
  }, [handleUndoLatest, undoStack.length])

  const bindWindowAgent = useCallback((
    bridge: AiShellWindowBridge<
      AiShellLogEntry<FloorplanAction, FloorplanAiPlanEnvelope, QueryResultEntry>,
      FloorplanAiPlanEnvelope
    > | null,
  ) => {
    const w = window as unknown as {
      __DESIGN_ATLAS_FP_AGENT__?: {
        runCommand: (text: string) => Promise<void>
        executePlan: (plan: FloorplanAiPlanEnvelope) => Promise<void>
        undo: () => void
        getContextDigest: () => Record<string, unknown> | null
        runQuery: (query: FloorplanQuery) => QueryResultEntry | null
        runQueryAsync: (query: FloorplanQuery) => Promise<QueryResultEntry | null>
        refreshOaModels: () => Promise<void>
      }
    }
    if (!bridge) {
      delete w.__DESIGN_ATLAS_FP_AGENT__
      return
    }
    w.__DESIGN_ATLAS_FP_AGENT__ = {
      runCommand: text => bridge.runCommand(text),
      executePlan: plan => bridge.applyDirectEnvelope('[programmatic]', plan),
      undo: handleUndoLatest,
      getContextDigest: () => (
        hostRef.current
          ? runFloorplanQuery(hostRef.current, { type: 'query.context' }).rawData as Record<string, unknown>
          : null
      ),
      runQuery: q => (hostRef.current ? runFloorplanQuery(hostRef.current, q) : null),
      runQueryAsync: q => (hostRef.current ? runFloorplanQueryAsync(hostRef.current, q) : Promise.resolve(null)),
      refreshOaModels: bridge.refreshOaModels,
    }
  }, [handleUndoLatest, hostRef])

  const stageW = Math.max(360, stageBounds.w)
  const stageH = Math.max(320, stageBounds.h)
  const usableH = Math.max(180, stageH - stageBounds.topInset - stageBounds.bottomInset - 16)
  const defaultW = Math.min(600, Math.max(390, Math.round(stageW * (stageW >= 2400 ? 0.24 : 0.48))))
  const defaultH = Math.min(460, Math.max(290, Math.round(usableH * 0.58)))
  const defaultRight = Math.min(52, Math.max(12, stageW - (collapsed ? 240 : defaultW) - 12))
  const defaultTop = collapsed
    ? Math.max(10, usableH - 28)
    : Math.max(10, usableH - defaultH + 4)

  return (
    <AiCommandBarShell<FloorplanAction, FloorplanAiPlanEnvelope, FloorplanQuery, QueryResultEntry>
      storageKey={STORAGE_KEY}
      workspaceMode="review"
      ariaLabel="Floorplan AI 자연어 커맨드 바"
      titleText="AI 커맨드"
      oaTooltip="사내 OA OpenAI 호환 AI 모델 연결됨"
      localTooltip="OA AI 미연결 시 로컬 규칙·JSON·Tcl 엔진으로 동작합니다"
      sourceGroupAriaLabel="AI 실행 모드"
      localFastPathTitle="단순 뷰어 명령은 로컬에서 0ms 즉시 실행하고, 복합/애매한 요청만 OA AI로 보냅니다"
      quickChipsAriaLabel="빠른 예시 명령"
      feedAriaLabel="AI 커맨드 실행 로그"
      inputAriaLabel="Floorplan AI 자연어 명령 입력"
      placeholder="자연어 명령 입력 (예: M4 혼잡 핫스팟 확대 / 좌우 분할 / /help) · Enter 실행"
      clarifyPlaceholder="역질문 답변 입력 (번호 또는 자유 텍스트) · Enter"
      emptyHint={<>자연어 명령, JSON 액션 플랜(<code>{`{"actions":[...]}`}</code>), 또는 Bound Tcl을 입력하세요.</>}
      emptySubHint={<>모호한 요청은 선택지로 역질문하고, 뷰어에서 불가능한 작업은 사유와 대안을 안내합니다. (<code>/help</code>)</>}
      hideLabel="AI 커맨드 바 숨기기 (한 줄로 접기)"
      hideTitle="접기 (한 줄로 변환 · Ctrl+K로 다시 열기)"
      expandLabel="AI 커맨드 바 펼치기"
      expandTitle="펼치기 (Ctrl+K · 드래그로 이동)"
      resetLabel="AI 커맨드 바 위치·크기 초기화"
      preparingLabel0="도면 컨텍스트와 명령을 분석 중…"
      preparingLabelNext="조회 결과 반영 후 다음 계획 생각 중…"
      queryingLabel={n => `브라우저 로컬 도면 데이터 조회 중… (${n}건)`}
      applyingLabel={n => `도면에 액션 적용 중… (${n}건)`}
      fallbackAltLabel="로컬 엔진 도움말 (/help)"
      fallbackAltPrompt="/help"
      localFallbackNotice={errMsg => `OA AI 서버 불안정(${errMsg})으로 로컬 엔진으로 자동 전환해 실행했습니다.`}
      maxHistoryTurns={10}
      stageRef={stageRef}
      stageSize={{ w: stageW, h: stageH }}
      topInset={stageBounds.topInset}
      bottomInset={stageBounds.bottomInset}
      defaultTop={defaultTop}
      defaultRight={defaultRight}
      defaultWidth={defaultW}
      defaultHeight={defaultH}
      zIndex={zIndex}
      collapsed={collapsed}
      onToggleCollapse={onToggleCollapse}
      focusSignal={focusSignal}
      onFocus={onFocus}
      onInteractingChange={onInteractingChange}
      authRequest={authRequest}
      demo={demo}
      areaProjectId={areaProjectId}
      canWrite={canWrite}
      targetBadge={
        <span className="fp-ai-target-pill">
          {isSplit ? `창 ${focusedPaneNumber}` : '기준 도면'}
        </span>
      }
      quickPrompts={quickPrompts}
      canUndo={undoStack.length > 0}
      undoTitle={undoStack.length ? `직전 실행 되돌리기 (${undoStack[undoStack.length - 1].snapshot.label})` : '되돌릴 항목 없음'}
      undoLabel={`되돌리기${undoStack.length ? ` (${undoStack.length})` : ''}`}
      onUndo={handleUndoLatest}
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
      describeActionShort={describeActionShort}
      onFocusQueryTarget={handleFocusQueryTarget}
      onHandleLocalUndo={handleLocalUndo}
      onBindWindowAgent={bindWindowAgent}
    />
  )
}
