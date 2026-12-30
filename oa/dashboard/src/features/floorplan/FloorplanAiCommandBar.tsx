import { useCallback, useMemo, type RefObject } from 'react'
import {
  AiCommandBarShell,
  formatTelemetryBadge,
  isTransientOaAiError,
  useAiCommandPersistence,
  type AiEngineSource,
  type AiShellClarification,
  type AiShellFocusTarget,
  type AiShellLogEntry,
  type AiShellWindowBridge,
  type FloorplanAuthRequestFn,
  type OaFloorplanConnectionChoice,
  type OaFloorplanModelsResponse,
} from './AiCommandBarShell'
import { computeCellFocusMinZoom } from './cellNamePack'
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
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export {
  formatTelemetryBadge,
  isTransientOaAiError,
  type AiEngineSource,
  type FloorplanAuthRequestFn,
  type OaFloorplanConnectionChoice,
  type OaFloorplanModelsResponse,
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
  areaProjectId,
  hasCtsPack,
  hasRoutingPack,
  hasCompareScene,
  isSplit,
  focusedPaneNumber,
  canWrite,
}: FloorplanAiCommandBarProps) {
  const { t } = useTranslation()
  const session = useAiCommandPersistence<
    FloorplanCommandHost,
    FloorplanAction,
    FloorplanAiPlanEnvelope,
    FloorplanQuery,
    QueryResultEntry,
    ActionTraceItem,
    FloorplanUndoSnapshot
  >({
    storageKey: STORAGE_KEY,
    hostRef,
    maxUndoStack: MAX_UNDO_STACK,
    onRestoreUndoSnapshot: (host, snapshot) => {
      restoreUndoSnapshot(host, snapshot)
      host.setNotice(t('AI 커맨드 되돌리기 완료 ({{label}})', { label: snapshot.label }))
    },
    buildDigest: buildFloorplanContextDigest,
    guardCapabilities: (host, env) => guardPlanCapabilities(env, host),
    runQuery: runFloorplanQueryAsync,
    serializeQuery: qRes => ({
      summary: `${qRes.title}: ${qRes.summary}`,
      payload: {
        queryType: qRes.queryType,
        title: qRes.title,
        summary: qRes.summary,
        rows: qRes.rows.slice(0, 50),
      },
    }),
    toQueryCard: q => ({
      title: q.title,
      summary: q.summary,
      rows: q.rows,
      hideRows: q.queryType === 'query.context',
      focusTargets: q.focusTargets?.map(ft => ({ label: ft.label, payload: ft })),
      rawData: q.rawData,
      preferRawJson: q.queryType === 'query.context',
    }),
    runActions: (host, actions, rawInput) =>
      executeFloorplanActions(host, actions, {
        label: rawInput.length > 36 ? `${rawInput.slice(0, 36)}…` : rawInput,
      }),
    toAppliedTrace: item => ({
      label: item.label,
      detail: item.detail,
      status: item.status === 'confirm' ? 'confirm' : 'ok',
      preferDetail:
        item.actionType === 'sandbox.pack_grid'
        || item.actionType === 'sandbox.swap'
        || item.actionType === 'split.compare'
        || item.actionType.startsWith('checklist.')
        || item.actionType === 'review.select_step',
    }),
    toSkippedTrace: item => ({
      label: item.label,
      detail: item.detail,
      status: 'skip',
    }),
    confirmTier2Action: executeConfirmedTier2Action,
  })

  const quickPrompts = useMemo(() => {
    const list: { label: string; prompt: string }[] = []
    if (hasRoutingPack) {
      list.push({ label: t('Routing 핫스팟 확대'), prompt: 'routing congestion 제일 심한 곳 확대' })
    }
    list.push({ label: t('LVT 40%+ 히트맵'), prompt: 'LVT 히트맵 켜고 40% 이상만 보여줘' })
    if (hasCtsPack) {
      list.push({ label: t('CTS 최악 Skew 줌인'), prompt: 'CTS skew 제일 큰 sink 찾아서 줌인해줘' })
    }
    if (hasCompareScene) {
      list.push({ label: t('이전 Step 밀도 Δ'), prompt: '이전 스텝 밀도 비교 켜줘' })
    }
    list.push({ label: isSplit ? t('분할 해제') : t('좌우 분할 + 동기화'), prompt: isSplit ? '분할 해제해줘' : '좌우 분할하고 카메라 동기화 켜줘' })
    list.push({ label: t('모듈 전체 색칠'), prompt: '모듈 전체 색칠해줘' })
    list.push({ label: t('화면 맞춤'), prompt: '화면 맞춤' })
    list.push({ label: t('컨텍스트 JSON'), prompt: '/context' })
    return list
  }, [hasCtsPack, hasRoutingPack, hasCompareScene, isSplit, t])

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
      const targetZoom = computeCellFocusMinZoom(pane.scene?.die_bbox, pane.cellPackStore?.avgCellHeightUm)
      pane.canvasHandle.focusPoint(ft.cell.x, ft.cell.y, targetZoom)
      return
    }
    if (ft.bbox) pane.canvasHandle.focusBbox(ft.bbox, 0.3)
    else if (ft.point) pane.canvasHandle.focusPoint(ft.point[0], ft.point[1], 3.0)
  }, [hostRef])

  const handleLocalUndo = useCallback(() => {
    session.undoLatest()
    return session.undoStack.length ? i18n.t('직전 AI 커맨드 배치를 되돌렸습니다.') : i18n.t('되돌릴 실행 이력이 없습니다.')
  }, [session.undoLatest, session.undoStack.length])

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
      undo: session.undoLatest,
      getContextDigest: () => (
        hostRef.current
          ? runFloorplanQuery(hostRef.current, { type: 'query.context' }).rawData as Record<string, unknown>
          : null
      ),
      runQuery: q => (hostRef.current ? runFloorplanQuery(hostRef.current, q) : null),
      runQueryAsync: q => (hostRef.current ? runFloorplanQueryAsync(hostRef.current, q) : Promise.resolve(null)),
      refreshOaModels: bridge.refreshOaModels,
    }
  }, [hostRef, session.undoLatest])

  const stageW = Math.max(360, stageBounds.w)
  const stageH = Math.max(320, stageBounds.h)
  const usableH = Math.max(180, stageH - stageBounds.topInset - stageBounds.bottomInset - 16)
  const defaultW = Math.min(600, Math.max(390, Math.round(stageW * (stageW >= 2400 ? 0.24 : 0.48))))
  const defaultH = Math.min(460, Math.max(290, Math.round(usableH * 0.58)))
  const defaultRight = Math.min(52, Math.max(12, stageW - (collapsed ? 240 : defaultW) - 12))
  const defaultTop = collapsed
    ? Math.max(10, usableH - 28)
    : Math.max(10, usableH - defaultH + 4)

  const undoCount = session.undoStack.length
  const latestUndoLabel = undoCount ? session.undoStack[undoCount - 1].snapshot.label : ''

  return (
    <AiCommandBarShell<FloorplanAction, FloorplanAiPlanEnvelope, FloorplanQuery, QueryResultEntry>
      storageKey={session.storageKey}
      workspaceMode="review"
      ariaLabel={t('Floorplan AI 자연어 커맨드 바')}
      titleText={t('AI 커맨드')}
      oaTooltip={t('사내 OA OpenAI 호환 AI 모델 연결됨')}
      localTooltip={t('OA AI 미연결 시 로컬 규칙·JSON·Tcl 엔진으로 동작합니다')}
      sourceGroupAriaLabel={t('AI 실행 모드')}
      localFastPathTitle={t('단순 뷰어 명령은 로컬에서 0ms 즉시 실행하고, 복합/애매한 요청만 OA AI로 보냅니다')}
      quickChipsAriaLabel={t('빠른 예시 명령')}
      feedAriaLabel={t('AI 커맨드 실행 로그')}
      inputAriaLabel={t('Floorplan AI 자연어 명령 입력')}
      placeholder={t('자연어 명령 입력 (예: M4 혼잡 핫스팟 확대 / 좌우 분할 / /help) · Enter 실행')}
      clarifyPlaceholder={t('역질문 답변 입력 (번호 또는 자유 텍스트) · Enter')}
      emptyHint={<><Trans t={t} i18nKey="자연어 명령, JSON 액션 플랜(<code>{{value}}</code>), 또는 Bound Tcl을 입력하세요." values={{ value: `{"actions":[...]}` }} components={{ code: <code /> }} /></>}
      emptySubHint={<>{t('모호한 요청은 선택지로 역질문하고, 뷰어에서 불가능한 작업은 사유와 대안을 안내합니다. (')}<code>/help</code>)</>}
      hideLabel={t('AI 커맨드 바 숨기기 (한 줄로 접기)')}
      hideTitle={t('접기 (한 줄로 변환 · Ctrl+K로 다시 열기)')}
      expandLabel={t('AI 커맨드 바 펼치기')}
      expandTitle={t('펼치기 (Ctrl+K · 드래그로 이동)')}
      resetLabel={t('AI 커맨드 바 위치·크기 초기화')}
      preparingLabel0={t('도면 컨텍스트와 명령을 분석 중…')}
      preparingLabelNext={t('조회 결과 반영 후 다음 계획 생각 중…')}
      queryingLabel={n => t('브라우저 로컬 도면 데이터 조회 중… ({{count}}건)', { count: n })}
      applyingLabel={n => t('도면에 액션 적용 중… ({{count}}건)', { count: n })}
      fallbackAltLabel={t('로컬 엔진 도움말 (/help)')}
      fallbackAltPrompt="/help"
      localFallbackNotice={errMsg => t('OA AI 서버 불안정({{errMsg}})으로 로컬 엔진으로 자동 전환해 실행했습니다.', { errMsg })}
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
      areaProjectId={areaProjectId}
      canWrite={canWrite}
      targetBadge={
        <span className="fp-ai-target-pill">
          {isSplit ? t('창 {{focusedPaneNumber}}', { focusedPaneNumber }) : t('기준 도면')}
        </span>
      }
      quickPrompts={quickPrompts}
      canUndo={undoCount > 0}
      undoTitle={undoCount ? t('직전 실행 되돌리기 ({{latestUndoLabel}})', { latestUndoLabel }) : t('되돌릴 항목 없음')}
      undoLabel={t('되돌리기{{undoCount}}', { undoCount: undoCount ? ` (${undoCount})` : '' })}
      onUndo={session.undoLatest}
      isDeterministicLocalInput={isDeterministicLocalInput}
      hasHost={session.hasHost}
      buildContextDigest={session.buildContextDigest}
      interpretLocal={interpretLocal}
      validateEnvelope={validateEnvelope}
      executeQueries={session.executeQueries}
      applyEnvelope={session.applyEnvelope}
      confirmTier2={session.confirmTier2}
      describeActionShort={describeActionShort}
      onFocusQueryTarget={handleFocusQueryTarget}
      onHandleLocalUndo={handleLocalUndo}
      onBindWindowAgent={bindWindowAgent}
    />
  )
}
