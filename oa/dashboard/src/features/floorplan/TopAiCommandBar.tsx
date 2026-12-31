import { useCallback, useMemo, type RefObject } from 'react'
import {
  AiCommandBarShell,
  formatTelemetryBadge,
  isTransientOaAiError,
  useAiCommandPersistence,
  type AiEngineSource,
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
import { useTranslation } from 'react-i18next'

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
  areaProjectId?: string
  canWrite?: boolean
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  selectedInst: string
  selectedCount?: number
  subblockCount: number
  /** The Visio sorting screen is open. */
  sortingDrawing?: boolean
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
  areaProjectId,
  canWrite = true,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  selectedInst,
  selectedCount = 0,
  subblockCount,
  sortingDrawing = false,
}: TopAiCommandBarProps) {
  const { t } = useTranslation()
  const session = useAiCommandPersistence<
    TopCommandHost,
    TopFloorplanAction,
    TopAiPlanEnvelope,
    TopFloorplanQuery,
    TopQueryResultEntry,
    TopActionTraceItem
  >({
    storageKey: STORAGE_KEY,
    idPrefix: 'topcmd',
    hostRef,
    initialCollapsed: true,
    enableShortcut: true,
    buildDigest: buildTopContextDigest,
    guardCapabilities: guardTopCapabilities,
    runQuery: (host, q) => runTopQuery(host, q),
    serializeQuery: qRes => ({
      summary: qRes.summary,
      payload: {
        type: qRes.type,
        summary: qRes.summary,
        data: qRes.data,
      },
    }),
    toQueryCard: q => ({
      title: q.type,
      summary: q.summary,
    }),
    runActions: (host, actions) => executeTopActions(host, actions),
    toAppliedTrace: item => ({
      actionType: item.type,
      label: item.label,
      detail: item.detail,
      status: 'ok',
    }),
    toSkippedTrace: item => ({
      actionType: item.type,
      label: item.label,
      detail: item.detail,
      status: 'skip',
    }),
    confirmTier2Action: executeConfirmedTopTier2Action,
  })

  const quickPrompts = useMemo(() => {
    if (sortingDrawing) {
      return ['추정 모두 확정', '꺼 둔 레이어 보이기', '되돌려', '계획에 적용'].map(prompt => ({ label: prompt, prompt }))
    }
    const focusName = selectedInst || 'u_gpu'
    return [
      { label: t('전체 진단'), prompt: '전체 진단해줘' },
      { label: t('{{focusName}} L자 깎기', { focusName }), prompt: `${focusName} 우상단 L자 깎아줘` },
      { label: t('{{focusName}} 65% 자동 맞춤', { focusName }), prompt: `${focusName} target util 65%로 자동 맞춤해줘` },
      { label: t('{{focusName}} 연결 버스', { focusName }), prompt: `${focusName}에 연결된 버스만 보여줘` },
      { label: t('AXI 버스만'), prompt: 'AXI 버스만 보여줘' },
      { label: t('계획 저장'), prompt: '현재 계획 저장해줘' },
    ]
  }, [selectedInst, sortingDrawing, t])

  const interpretLocal = useCallback((text: string) => {
    const host = hostRef.current!
    const env = interpretLocalTopCommand(host, text)
    return {
      envelope: env,
      mode: env.mode,
    }
  }, [hostRef])

  const validateEnvelope = useCallback((raw: unknown) => validateTopPlanEnvelope(raw), [])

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
  const defaultTop = session.collapsed
    ? Math.max(12, stageH - collapsedH - 36)
    : Math.max(12, stageH - defaultH - 36)
  const defaultRight = Math.min(inspectorReserve, Math.max(16, stageW - (session.collapsed ? 260 : defaultW) - 16))

  const targetText = selectedCount > 1
    ? t('TOP · {{subblockCount}}blk ({{count}}개 선택)', { subblockCount, count: selectedCount })
    : `TOP · ${subblockCount}blk${selectedInst ? ` (${selectedInst})` : ''}`

  return (
    <AiCommandBarShell<TopFloorplanAction, TopAiPlanEnvelope, TopFloorplanQuery, TopQueryResultEntry>
      storageKey={session.storageKey}
      workspaceMode="top_planner"
      ariaLabel={t('TOP Floorplan AI 자연어 커맨드 바')}
      titleText="TOP AI"
      oaTooltip={t('사내 OA AI 모델 연결됨 (TOP Planning 전용 컴팩트 프롬프트)')}
      localTooltip={t('로컬 TOP 규칙·진단 엔진 동작 중')}
      sourceGroupAriaLabel={t('TOP AI 실행 모드')}
      localFastPathTitle={t('단순 TOP 명령은 로컬에서 0ms 즉시 실행하고, 복합/애매한 명령만 OA AI로 보냅니다')}
      quickChipsAriaLabel={t('TOP 빠른 예시 명령')}
      feedAriaLabel={t('TOP AI 커맨드 실행 로그')}
      inputAriaLabel={t('TOP Floorplan AI 명령 입력')}
      placeholder={t('TOP 명령 입력 (예: 전체 진단해줘 · GPU 우상단 L자 깎아줘 · Enter 실행)')}
      clarifyPlaceholder={t('역질문 답변 입력 (번호 또는 자유 텍스트) · Enter')}
      emptyHint={<>{t('TOP Planning 자연어 명령을 입력하세요. (예:')} <code>{t('전체 진단해줘')}</code>, <code>{t('GPU 우상단 L자 깎아줘')}</code>)</>}
      emptySubHint={<>{t('내부 고정 매크로는 리사이즈·L자 깎기 시 자동 보호되며 모든 편집은 Undo 가능합니다. (')}<code>/help</code>)</>}
      hideLabel={t('TOP AI 커맨드 바 접기')}
      hideTitle={t('접기 (Ctrl+K로 다시 열기)')}
      expandLabel={t('TOP AI 커맨드 바 펼치기')}
      expandTitle={t('펼치기 (Ctrl+K · 드래그로 이동)')}
      resetLabel={t('TOP AI 커맨드 바 위치·크기 초기화')}
      preparingLabel0={t('TOP 계획 상태와 명령을 분석 중…')}
      preparingLabelNext={t('TOP 조회 결과 반영 후 다음 계획 생각 중…')}
      queryingLabel={n => t('TOP 로컬 진단 조회 중… ({{count}}건)', { count: n })}
      applyingLabel={n => t('TOP 계획에 액션 적용 중… ({{count}}건)', { count: n })}
      fallbackAltLabel={t('로컬 엔진으로 진단 (/diagnose)')}
      fallbackAltPrompt="/diagnose"
      localFallbackNotice={errMsg => t('OA AI 서버 불안정({{errMsg}})으로 로컬 TOP 엔진으로 자동 전환해 실행했습니다.', { errMsg })}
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
      collapsed={session.collapsed}
      onToggleCollapse={session.toggleCollapsed}
      focusSignal={session.focusSignal}
      authRequest={authRequest}
      areaProjectId={areaProjectId}
      canWrite={canWrite}
      targetBadge={<span className="fp-ai-target-pill">{targetText}</span>}
      quickPrompts={quickPrompts}
      canUndo={canUndo}
      undoTitle={t('TOP 편집 실행 취소 (Undo)')}
      onUndo={onUndo}
      canRedo={canRedo}
      redoTitle={t('TOP 편집 다시 실행 (Redo)')}
      onRedo={onRedo}
      isDeterministicLocalInput={isDeterministicLocalInput}
      hasHost={session.hasHost}
      buildContextDigest={session.buildContextDigest}
      interpretLocal={interpretLocal}
      validateEnvelope={validateEnvelope}
      executeQueries={session.executeQueries}
      applyEnvelope={session.applyEnvelope}
      confirmTier2={session.confirmTier2}
      describeActionShort={describeTopActionShort}
      onBindWindowAgent={bindWindowAgent}
    />
  )
}
