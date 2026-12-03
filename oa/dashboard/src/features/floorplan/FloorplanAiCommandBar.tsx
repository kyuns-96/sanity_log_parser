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
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  CornerDownLeft,
  Crosshair,
  ShieldAlert,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import { FloatingLegendPanel } from './FloatingLegendPanel'
import {
  describeActionShort,
  type FloorplanAction,
  type FloorplanAiPlanEnvelope,
} from './floorplanCommandSchema'
import {
  executeConfirmedTier2Action,
  executeFloorplanActions,
  interpretLocalCommand,
  restoreUndoSnapshot,
  runFloorplanQuery,
  type ActionTraceItem,
  type FloorplanCommandHost,
  type FloorplanUndoSnapshot,
  type QueryResultEntry,
} from './floorplanCommandEngine'

export interface AiCommandLogEntry {
  id: string
  timestamp: string
  input: string
  reply: string
  envelope: FloorplanAiPlanEnvelope
  applied: ActionTraceItem[]
  skipped: ActionTraceItem[]
  queries: QueryResultEntry[]
  pendingConfirmations: {
    action: FloorplanAction
    status: 'pending' | 'confirmed' | 'cancelled' | 'error'
    detail?: string
  }[]
  warnings?: string[]
  undoSnapshotId?: string
  capturedSnapshotDataUrl?: string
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
  hasCtsPack,
  hasRoutingPack,
  hasCompareScene,
  isSplit,
  focusedPaneNumber,
  canWrite,
}: FloorplanAiCommandBarProps) {
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [entries, setEntries] = useState<AiCommandLogEntry[]>([])
  const [undoStack, setUndoStack] = useState<{ id: string; snapshot: FloorplanUndoSnapshot }[]>([])
  const [expandedJsonIds, setExpandedJsonIds] = useState<Set<string>>(() => new Set())
  const [historyIdx, setHistoryIdx] = useState(-1)
  const promptHistoryRef = useRef<string[]>([])
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const feedRef = useRef<HTMLDivElement | null>(null)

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
  }, [entries.length])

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

  const executeEnvelope = useCallback(async (
    rawInput: string,
    envelope: FloorplanAiPlanEnvelope,
    preExecutedQueries?: QueryResultEntry[],
  ) => {
    const host = hostRef.current
    if (!host) return
    setBusy(true)
    try {
      const queries: QueryResultEntry[] = [...(preExecutedQueries || [])]
      if (envelope.queries?.length) {
        for (const q of envelope.queries) {
          queries.push(runFloorplanQuery(host, q))
        }
      }

      let applied: ActionTraceItem[] = []
      let skipped: ActionTraceItem[] = []
      let pendingConfirmations: AiCommandLogEntry['pendingConfirmations'] = []
      let undoSnapshotId: string | undefined
      let capturedSnapshotDataUrl: string | undefined

      if (envelope.actions?.length) {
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
        envelope,
        applied,
        skipped,
        queries,
        pendingConfirmations,
        warnings: envelope.warnings,
        undoSnapshotId,
        capturedSnapshotDataUrl,
      }
      setEntries(prev => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), entry])
    } finally {
      setBusy(false)
    }
  }, [hostRef])

  const handleSubmit = useCallback(async (overrideText?: string) => {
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

    const interpreted = interpretLocalCommand(text, host)
    if (interpreted.isUndoRequest) {
      handleUndoLatest()
      const entry: AiCommandLogEntry = {
        id: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        timestamp: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
        input: text,
        reply: undoStack.length ? '직전 AI 커맨드 배치를 되돌렸습니다.' : '되돌릴 실행 이력이 없습니다.',
        envelope: interpreted.envelope,
        applied: [],
        skipped: [],
        queries: [],
        pendingConfirmations: [],
      }
      setEntries(prev => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), entry])
      return
    }

    await executeEnvelope(text, interpreted.envelope, interpreted.preExecutedQueries)
  }, [busy, executeEnvelope, handleUndoLatest, hostRef, input, onFocus, undoStack.length])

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

  const handleFocusQueryTarget = useCallback((target: { bbox?: [number, number, number, number]; point?: [number, number]; paneId?: string }) => {
    const host = hostRef.current
    if (!host) return
    const pane = (target.paneId ? host.panes.find(p => p.paneId === target.paneId) : null)
      || host.panes.find(p => p.paneId === host.focusedPaneId)
      || host.panes[0]
    if (!pane?.canvasHandle) return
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

  // Expose deterministic Phase 1/2 automation & test hook on window without secrets
  useEffect(() => {
    const w = window as unknown as {
      __DESIGN_ATLAS_FP_AGENT__?: {
        runCommand: (text: string) => Promise<void>
        executePlan: (plan: FloorplanAiPlanEnvelope) => Promise<void>
        undo: () => void
        getContextDigest: () => Record<string, unknown> | null
        runQuery: (query: Parameters<typeof runFloorplanQuery>[1]) => QueryResultEntry | null
      }
    }
    w.__DESIGN_ATLAS_FP_AGENT__ = {
      runCommand: text => handleSubmit(text),
      executePlan: plan => executeEnvelope('[programmatic]', plan),
      undo: handleUndoLatest,
      getContextDigest: () => (hostRef.current ? runFloorplanQuery(hostRef.current, { type: 'query.context' }).rawData as Record<string, unknown> : null),
      runQuery: q => (hostRef.current ? runFloorplanQuery(hostRef.current, q) : null),
    }
    return () => {
      delete w.__DESIGN_ATLAS_FP_AGENT__
    }
  }, [executeEnvelope, handleSubmit, handleUndoLatest, hostRef])

  const stageW = Math.max(360, stageBounds.w)
  const stageH = Math.max(320, stageBounds.h)
  const usableH = Math.max(180, stageH - stageBounds.topInset - stageBounds.bottomInset - 16)
  const defaultW = Math.min(580, Math.max(380, Math.round(stageW * (stageW >= 2400 ? 0.24 : 0.46))))
  const defaultH = Math.min(430, Math.max(270, Math.round(usableH * 0.56)))
  const collapsedW = 248
  const defaultTop = collapsed
    ? Math.max(10, usableH - 42)
    : Math.max(10, usableH - defaultH - 8)
  const defaultRight = collapsed
    ? Math.max(12, Math.round((stageW - collapsedW) / 2))
    : Math.max(12, Math.round((stageW - defaultW) / 2))

  const toggleJson = (id: string) => {
    setExpandedJsonIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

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
        <span className="fp-ai-mode-pill" title="Phase 1 로컬 커맨드 엔진 · Phase 2에서 사내 OA AI 모델과 직결됩니다">
          Phase 1 · 로컬/JSON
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
      defaultMaxWidth={760}
      defaultMaxHeightRatio={0.78}
      collapsedMaxWidth={280}
      minWidth={340}
      minHeight={210}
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
          <span className="fp-ai-target-pill">
            {isSplit ? `대상: 포커스 창 ${focusedPaneNumber}` : '대상: 기준 도면'}
          </span>
          <div className="fp-ai-subbar-actions">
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
                예: <em>&ldquo;LVT 히트맵 켜고 40% 이상만 보여줘&rdquo;</em> · <em>&ldquo;좌우 분할하고 카메라 동기화 켜줘&rdquo;</em> · <code>/help</code>
              </p>
            </div>
          ) : (
            entries.map(entry => {
              const jsonOpen = expandedJsonIds.has(entry.id)
              return (
                <article key={entry.id} className="fp-ai-entry">
                  <div className="fp-ai-entry-user">
                    <span className="fp-ai-entry-time">{entry.timestamp}</span>
                    <span className="fp-ai-entry-prompt">{entry.input}</span>
                  </div>

                  {entry.reply && <div className="fp-ai-entry-reply">{entry.reply}</div>}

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
                          <span>{item.label}</span>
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
            placeholder="명령 입력 (예: M4 혼잡 핫스팟 확대 / 좌우 분할 / JSON 플랜 / /help) · Enter 실행"
            aria-label="Floorplan AI 자연어 명령 입력"
            disabled={busy}
          />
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
        </form>
      </div>
    </FloatingLegendPanel>
  )
}
