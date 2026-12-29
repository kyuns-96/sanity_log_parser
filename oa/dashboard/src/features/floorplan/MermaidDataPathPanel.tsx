/**
 * Inline Mermaid Data-path editor, review list for nodes whose block is not certain,
 * and placement geometry diagnostics embedded inside Step 1 DataChainStepWorkbench.
 */

import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, GitFork, Sparkles, Trash2, X } from 'lucide-react'
import type { EffectiveMacroBox, FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'
import type { CellNamePackStore } from './cellNamePack'
import type { ModuleLayer } from './moduleContours'
import { computeCellLegendItems, groupAnchorsOf } from './canvas/bistAndLegendHelpers'
import {
  analyzeDataFlowPlacement,
  buildDataFlowStepPlan,
  buildStarterMermaidFromScene,
  clampFlowStep,
  confirmGuesses,
  currentFlowView,
  detourPlaces,
  FLOW_STEP_MODE_LABEL,
  FLOW_STEP_UNIT_LABEL,
  FLOW_VIEW_LABEL,
  flowViewsOf,
  replaceNodeLayers,
  resolveMermaidToFloorplan,
  withMermaidDirective,
  worstDetourEdgeIds,
  type DataFlowEdge,
  type FlowStepMode,
  type FlowStepUnit,
  type FlowView,
  type ResolvedMermaidNode,
} from './mermaidDataPath'

export interface MermaidDataPathPanelProps {
  scene: FloorplanScene | null
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  macros: EffectiveMacroBox[]
  moduleLayers: ModuleLayer[]
  mermaidSource: string
  flowEdges: DataFlowEdge[]
  flowView: FlowView | null
  flowStepMode: FlowStepMode
  flowStepUnit: FlowStepUnit
  flowStep: number
  onApplyMermaidDataPath: (payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowView?: FlowView | null
    flowStepMode?: FlowStepMode
    flowStepUnit?: FlowStepUnit
    flowStep?: number
    enableDatapathsLayer?: boolean
  }) => void
  onClearMermaidDataPath: (opts?: { clearLayers?: boolean }) => void
  onFlowViewChange: (view: FlowView | null) => void
  onFlowStepModeChange: (mode: FlowStepMode) => void
  onFlowStepUnitChange: (unit: FlowStepUnit) => void
  onFlowStepChange: (step: number) => void
  onFocusModule: (key: string) => void
  canWrite: boolean
  editorOpen: boolean
  onEditorOpenChange: (open: boolean) => void
}

const FLOW_STEP_MODES: readonly FlowStepMode[] = ['step', 'trail', 'all']
const FLOW_STEP_MODE_HINT: Record<FlowStepMode, string> = {
  step: '현재 Step의 블록·화살표·라벨만 표시 (Floorplan 가림 방지)',
  trail: 'Step 1부터 현재 Step까지 누적 표시 (이전 단계는 옅은 궤적·번호만)',
  all: '전체 흐름 보기 (노드가 많으면 번호 배지로 축약)',
}
const FLOW_VIEW_HINT: Record<FlowView, string> = {
  key: '굵은 화살표(==>)만 표시. 없으면 폭이 넓은 연결',
  data: '제어(-.->)를 뺀 데이터 화살표 표시',
  all: '제어(-.->)까지 모든 화살표 표시',
}
const MAX_DETOUR_ROWS = 4

const NAME_HINT = { pin: 'axi_rdata*', sram: 'u_buf/mem_*', module: 'u_top/u_dma', mux: 'u_top/u_mux' } as const

/** One node to check: accept the guessed block, or write the name of the right one. */
function ReviewRow({ item, canWrite, onFocus, onAccept, onMap }: {
  item: ResolvedMermaidNode
  canWrite: boolean
  onFocus: () => void
  onAccept: () => void
  /** Returns why the name cannot be used, or null once it is. */
  onMap: (name: string) => string | null
}) {
  const { node, layers, takenBy } = item
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState('')
  const [problem, setProblem] = useState(takenBy ? `블록이 이미 '${takenBy}'에 연결됨` : null)
  const isGuess = layers.length > 0
  const paths = layers.map(l => l.path)
  const submit = () => {
    if (!name.trim()) return
    const why = onMap(name.trim())
    setProblem(why)
    if (!why) setEditing(false)
  }
  return (
    <div className="fp-dc-mmd-rv-row">
      <button type="button" className="fp-dc-mmd-rv-name" disabled={!isGuess} title={isGuess ? '도면에서 보기' : node.label} onClick={onFocus}>
        {node.label}
      </button>
      {isGuess && !editing ? (
        <>
          <code className="fp-dc-mmd-rv-path" title={paths.join('\n')}>
            <bdi>{paths[0]}</bdi>
          </code>
          {paths.length > 1 && <small>외 {paths.length - 1}</small>}
          {canWrite && (
            <span className="fp-dc-actions">
              <button type="button" className="fp-dc-btn" onClick={onAccept}>맞음</button>
              <button type="button" className="fp-dc-btn is-ghost" onClick={() => setEditing(true)}>변경</button>
            </span>
          )}
        </>
      ) : canWrite ? (
        <>
          <input
            type="text"
            autoFocus={editing}
            aria-label={`${node.label} 블록 이름`}
            value={name}
            placeholder={NAME_HINT[node.kind]}
            title={node.patterns.join(', ')}
            onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') submit()
              if (e.key === 'Escape') setEditing(false)
            }}
          />
          <button type="button" className="fp-dc-btn" disabled={!name.trim()} onClick={submit}>연결</button>
          {problem && <small className="fp-dc-mmd-rv-problem">{problem}</small>}
        </>
      ) : (
        <small>연결된 블록 없음</small>
      )}
    </div>
  )
}

export function MermaidDataPathPanel({
  scene,
  cellPackStore,
  cellNamePackStore = null,
  macros,
  moduleLayers,
  mermaidSource,
  flowEdges,
  flowView,
  flowStepMode,
  flowStepUnit,
  flowStep,
  onApplyMermaidDataPath,
  onClearMermaidDataPath,
  onFlowViewChange,
  onFlowStepModeChange,
  onFlowStepUnitChange,
  onFlowStepChange,
  onFocusModule,
  canWrite,
  editorOpen,
  onEditorOpenChange,
}: MermaidDataPathPanelProps) {
  const [draft, setDraft] = useState(mermaidSource)
  const [replaceExisting, setReplaceExisting] = useState(true)
  const [edgesExpanded, setEdgesExpanded] = useState(false)
  const [detoursExpanded, setDetoursExpanded] = useState(false)

  // Keep draft synced when switching checklist views or AI applies a new Mermaid graph
  useEffect(() => setDraft(mermaidSource), [mermaidSource])

  const resolveCtx = useMemo(
    () => ({ scene, cellPackStore, cellNamePackStore, macros }),
    [scene, cellPackStore, cellNamePackStore, macros],
  )

  const previewText = useDeferredValue(draft)
  const preview = useMemo(
    () => (editorOpen && previewText.trim() ? resolveMermaidToFloorplan(previewText, resolveCtx) : null),
    [editorOpen, previewText, resolveCtx],
  )
  const active = useMemo(
    () => (mermaidSource.trim() ? resolveMermaidToFloorplan(mermaidSource, resolveCtx) : null),
    [mermaidSource, resolveCtx],
  )

  const { analysis, stepPlan, activeStepIndex, views, shownView, detours, markedEdgeIds } = useMemo(() => {
    if (!flowEdges.length) {
      return {
        analysis: null,
        stepPlan: null,
        activeStepIndex: 0,
        views: [] as ReturnType<typeof flowViewsOf>,
        shownView: undefined as FlowView | undefined,
        detours: [] as ReturnType<typeof detourPlaces>,
        markedEdgeIds: new Set<string>(),
      }
    }
    const items = computeCellLegendItems({
      cellPackStore,
      cellNamePackStore,
      moduleLayers,
      effectiveMacros: macros,
      pins: scene?.pins,
      regionByPath: new Map((scene?.module_regions || []).map(r => [r.hier_path, r])),
    })
    const anchors = groupAnchorsOf(items)
    const an = analyzeDataFlowPlacement(flowEdges, anchors)
    const marked = worstDetourEdgeIds(an.detours)
    const vwList = flowViewsOf(flowEdges)
    const curVw = currentFlowView(flowEdges, flowView, flowStepMode)
    const allGroupIds: string[] = []
    const nameByGroupId = new Map<string, string>()
    for (const it of items) {
      const gid = it.layer.groupId
      if (!gid || nameByGroupId.has(gid)) continue
      allGroupIds.push(gid)
      nameByGroupId.set(gid, it.groupName || it.layer.groupName || it.layer.path)
    }
    const plan = buildDataFlowStepPlan(curVw?.edges || [], {
      unit: flowStepUnit,
      allEdges: flowEdges,
      allGroupIds,
      nameByGroupId,
      anchorByGroupId: anchors,
      detourEdgeIds: marked,
    })
    return {
      analysis: an,
      stepPlan: plan,
      activeStepIndex: clampFlowStep(flowStep, plan.steps.length),
      views: vwList,
      shownView: curVw?.view,
      detours: detourPlaces(an.detours),
      markedEdgeIds: marked,
    }
  }, [flowEdges, flowView, flowStepMode, flowStepUnit, flowStep, moduleLayers, macros, scene, cellPackStore, cellNamePackStore])

  const { guesses, toReview } = useMemo(() => {
    const placed = new Set(moduleLayers.map(l => l.groupId))
    const guesses = active?.guessedNodes.filter(n => placed.has(n.node.groupId)) || []
    // A block the user removed from the view, or never had, is offered again.
    const missing = active?.nodes.filter(n => !placed.has(n.node.groupId)).map(n => ({ ...n, layers: [] })) || []
    return { guesses, toReview: [...guesses, ...missing] }
  }, [active, moduleLayers])

  function handleApplyDraft() {
    if (!canWrite || !draft.trim()) return
    const res = resolveMermaidToFloorplan(draft, resolveCtx)
    if (!res.parsed.nodes.length) return
    const kept = replaceExisting
      ? []
      : moduleLayers.filter(l => !res.moduleLayers.some(nl => nl.path === l.path || nl.groupId === l.groupId))
    onApplyMermaidDataPath({
      mermaidSource: draft,
      moduleLayers: [...kept, ...res.moduleLayers],
      flowEdges: res.flowEdges,
      flowStepMode: 'step',
      flowStep: 1,
      enableDatapathsLayer: true,
    })
    onEditorOpenChange(false)
  }

  /** Stores the choice in the diagram text, so that it survives saving, and repaints only these nodes. */
  function applyChoice(source: string, nodeIds: readonly string[]): string | null {
    const res = resolveMermaidToFloorplan(source, resolveCtx)
    const chosen = res.nodes.filter(n => nodeIds.includes(n.node.id))
    const failed = chosen.find(n => !n.layers.length)
    if (failed) return failed.takenBy ? `블록이 이미 '${failed.takenBy}'에 연결됨` : '도면에 이 이름의 블록이 없음'
    onApplyMermaidDataPath({
      mermaidSource: source,
      moduleLayers: replaceNodeLayers(moduleLayers, chosen),
      flowEdges: res.flowEdges,
      enableDatapathsLayer: true,
    })
    return null
  }

  const acceptGuesses = (nodes: readonly ResolvedMermaidNode[]) =>
    applyChoice(confirmGuesses(mermaidSource, nodes), nodes.map(n => n.node.id))

  const hasActiveDag = flowEdges.length > 0 || Boolean(mermaidSource.trim())
  if (!editorOpen && !hasActiveDag) return null

  return (
    <div className="fp-dc-mmd-box">
      {editorOpen && (
        <div className="fp-dc-mmd-editor">
          <div className="fp-dc-mmd-ed-head">
            <span className="fp-dc-mmd-ed-title">
              <GitFork size={12} aria-hidden="true" />
              Mermaid Data-path 입력
            </span>
            <div className="fp-dc-actions">
              <button
                type="button"
                className="fp-dc-btn is-ghost"
                title="현재 도면의 실제 모듈·SRAM·핀 기준 샘플 채우기"
                onClick={() => setDraft(buildStarterMermaidFromScene(resolveCtx))}
              >
                <Sparkles size={11} aria-hidden="true" />예시 넣기
              </button>
              <button
                type="button"
                className="fp-dc-icon"
                aria-label="Mermaid 편집기 닫기"
                onClick={() => onEditorOpenChange(false)}
              >
                <X size={12} />
              </button>
            </div>
          </div>

          <textarea
            className="fp-dc-mmd-textarea"
            rows={8}
            spellCheck={false}
            disabled={!canWrite}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            placeholder={
              '설계팀 Mermaid를 그대로 붙여 넣으세요.\n\n' +
              'flowchart LR\n' +
              '  IN(("axi_rdata[127:0]"))\n' +
              '  DMA["u_top.u_dma_rd<br/>(DMA read)"]\n' +
              '  BUF[("Input SRAM<br/>u_top.u_ibuf")]\n' +
              '  IN ==>|256b| DMA ==>|256b| BUF'
            }
          />

          {preview && (
            <div className="fp-dc-mmd-preview">
              <span className="fp-dc-mmd-stat">
                노드 <b>{preview.nodes.length}</b> · 연결 <b>{preview.flowEdges.length}</b>
                {' · '}확정 <b className="is-ok">{preview.mappedCount - preview.guessedNodes.length}</b>
                {preview.guessedNodes.length > 0 && <> · 추정 <b className="is-warn">{preview.guessedNodes.length}</b></>}
                {preview.unmappedNodes.length > 0 && <> · 미매핑 <b className="is-warn">{preview.unmappedNodes.length}</b></>}
              </span>
              {preview.parsed.warnings.map(w => <div key={w} className="fp-dc-mmd-warn-line">{w}</div>)}
            </div>
          )}

          <div className="fp-dc-mmd-ed-foot">
            <label className="fp-dc-mmd-chk">
              <input
                type="checkbox"
                checked={replaceExisting}
                onChange={e => setReplaceExisting(e.target.checked)}
              />
              <span>기존 그룹 교체</span>
            </label>
            <div className="fp-dc-actions">
              {hasActiveDag && canWrite && (
                <button
                  type="button"
                  className="fp-dc-btn is-ghost"
                  onClick={() => {
                    onClearMermaidDataPath({ clearLayers: false })
                    setDraft('')
                    onEditorOpenChange(false)
                  }}
                >
                  <Trash2 size={11} aria-hidden="true" />DAG 해제
                </button>
              )}
              <button
                type="button"
                className="fp-dc-btn is-primary"
                disabled={!canWrite || !preview || preview.nodes.length === 0}
                onClick={handleApplyDraft}
              >
                도면에 적용
              </button>
            </div>
          </div>
        </div>
      )}

      {hasActiveDag && !editorOpen && toReview.length > 0 && (
        <div className="fp-dc-mmd-review">
          <div className="fp-dc-mmd-subhead">
            <span>확인할 노드 {toReview.length}</span>
            {canWrite && guesses.length > 1 && (
              <button type="button" className="fp-link-btn" onClick={() => acceptGuesses(guesses)}>
                추정 {guesses.length}개 모두 맞음
              </button>
            )}
          </div>
          <div className="fp-dc-mmd-rv-list">
            {toReview.map(item => (
              <ReviewRow
                key={item.node.id}
                item={item}
                canWrite={canWrite}
                onFocus={() => onFocusModule(`grp:${item.node.groupId}`)}
                onAccept={() => acceptGuesses([item])}
                onMap={name => applyChoice(withMermaidDirective(mermaidSource, `map ${item.node.id}`, name), [item.node.id])}
              />
            ))}
          </div>
        </div>
      )}

      {hasActiveDag && analysis && stepPlan && (
        <div className="fp-dc-mmd-summary">
          <div className="fp-dc-mmd-bar-tools">
            <div className="fp-seg is-small" role="group" aria-label="단계 표시 방식">
              {FLOW_STEP_MODES.map(m => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={flowStepMode === m}
                  title={FLOW_STEP_MODE_HINT[m]}
                  onClick={() => onFlowStepModeChange(m)}
                >
                  {FLOW_STEP_MODE_LABEL[m]}
                </button>
              ))}
            </div>
            {flowStepMode !== 'all' && (flowEdges.length > stepPlan.steps.length || flowStepUnit === 'edge') && (
              <button
                type="button"
                className={`fp-dc-btn is-ghost${flowStepUnit === 'edge' ? ' is-mmd-on' : ''}`}
                title={flowStepUnit === 'stage' ? '연결 1개씩 넘겨보기' : '파이프라인 스테이지 묶음 보기'}
                onClick={() => onFlowStepUnitChange(flowStepUnit === 'stage' ? 'edge' : 'stage')}
              >
                {FLOW_STEP_UNIT_LABEL[flowStepUnit]}
              </button>
            )}
            <div className="fp-dc-actions">
              {!editorOpen && (
                <button type="button" className="fp-link-btn" onClick={() => onEditorOpenChange(true)}>
                  편집
                </button>
              )}
              {canWrite && (
                <button
                  type="button"
                  className="fp-dc-icon is-danger"
                  title="Mermaid DAG 연결 해제 (그룹은 유지)"
                  aria-label="Mermaid DAG 연결 해제"
                  onClick={() => onClearMermaidDataPath({ clearLayers: false })}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          </div>

          {views.length > 1 && (
            <div className="fp-dc-mmd-filter-row">
              <span className="fp-dc-mmd-filter-lbl">화살표</span>
              <div className="fp-seg is-small" role="group" aria-label="포함할 화살표 종류">
                {views.map(v => (
                  <button
                    key={v.view}
                    type="button"
                    aria-pressed={v.view === shownView}
                    title={FLOW_VIEW_HINT[v.view]}
                    onClick={() => onFlowViewChange(v.view)}
                  >
                    {FLOW_VIEW_LABEL[v.view]} <small>{v.edges.length}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          {stepPlan.steps.length > 0 && (
            <div className="fp-dc-mmd-steps">
              <div className="fp-dc-mmd-subhead">
                <span>
                  흐름 순서{' '}
                  <small>
                    {flowStepMode === 'all'
                      ? `${stepPlan.steps.length}단계`
                      : `Step ${activeStepIndex}/${stepPlan.steps.length}`}
                  </small>
                </span>
                {stepPlan.steps.length > 1 && (
                  <span className="fp-dc-actions">
                    <button
                      type="button"
                      className="fp-dc-icon"
                      aria-label="이전 단계"
                      title="이전 Step ([ 또는 Alt+←)"
                      onClick={() => {
                        if (flowStepMode === 'all') onFlowStepModeChange('step')
                        onFlowStepChange(activeStepIndex <= 1 ? stepPlan.steps.length : activeStepIndex - 1)
                      }}
                    >
                      <ChevronLeft size={12} />
                    </button>
                    <button
                      type="button"
                      className="fp-dc-icon"
                      aria-label="다음 단계"
                      title="다음 Step (] 또는 Alt+→)"
                      onClick={() => {
                        if (flowStepMode === 'all') onFlowStepModeChange('step')
                        onFlowStepChange(activeStepIndex >= stepPlan.steps.length ? 1 : activeStepIndex + 1)
                      }}
                    >
                      <ChevronRight size={12} />
                    </button>
                  </span>
                )}
              </div>
              <div className="fp-dc-mmd-step-list" role="listbox" aria-label="Data-path 단계 목록">
                {stepPlan.steps.map(st => {
                  const isActive = flowStepMode !== 'all' && st.index === activeStepIndex
                  const isPassed = flowStepMode === 'trail' && st.index < activeStepIndex
                  return (
                    <button
                      key={st.index}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`fp-dc-mmd-step-row${isActive ? ' is-active' : ''}${isPassed ? ' is-passed' : ''}${st.hasDetour ? ' is-detour' : ''}`}
                      title={`${st.title}${st.maxBitWidth ? ` · ${st.maxBitWidth}b` : ''}${st.totalManhattanUm !== null ? ` · ${st.totalManhattanUm.toLocaleString()} µm` : ''}`}
                      onClick={() => {
                        if (flowStepMode === 'all') onFlowStepModeChange('step')
                        onFlowStepChange(st.index)
                      }}
                    >
                      <em className="fp-dc-mmd-step-num">{st.index}</em>
                      <span className="fp-dc-mmd-step-title">{st.title}</span>
                      {st.edges.length > 1 && <code className="fp-dc-mmd-edge-lbl">{st.edges.length}선</code>}
                      {st.maxBitWidth && <code className="fp-dc-mmd-edge-lbl">{st.maxBitWidth}b</code>}
                      {st.totalManhattanUm !== null && <small>{st.totalManhattanUm.toLocaleString()}µm</small>}
                      {st.hasDetour && <AlertTriangle size={10} className="fp-dc-mmd-step-detour-ic" aria-label="역행 의심" />}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {detours.length > 0 && (
            <div className="fp-dc-mmd-detours">
              <div className="fp-dc-mmd-subhead">
                <span title="앞뒤 블록 사이에서 배선이 되돌아가는 블록입니다. 누르면 해당 Step과 블록을 표시합니다.">
                  <AlertTriangle size={11} aria-hidden="true" /> 역행 지점 {detours.length}
                </span>
                {detours.length > MAX_DETOUR_ROWS && (
                  <button type="button" className="fp-link-btn" onClick={() => setDetoursExpanded(v => !v)}>
                    {detoursExpanded ? '접기' : '모두 보기'}
                  </button>
                )}
              </div>
              {detours.slice(0, detoursExpanded ? undefined : MAX_DETOUR_ROWS).map(({ viaGroupId, viaName, paths }) => (
                <button
                  key={viaGroupId}
                  type="button"
                  className="fp-dc-mmd-detour-row"
                  title={paths.map(d => `${d.fromName} → ${viaName} → ${d.toName}: 직선의 ${d.detourRatio.toFixed(1)}배, +${d.extraUm.toLocaleString()} µm`).join('\n')}
                  onClick={() => {
                    const stepIdx = stepPlan.edgeStepIndex.get(paths[0].edgeIds[0])
                      ?? stepPlan.edgeStepIndex.get(paths[0].edgeIds[1])
                      ?? stepPlan.nodeFirstStepIndex.get(viaGroupId)
                    if (stepIdx) {
                      if (flowStepMode === 'all') onFlowStepModeChange('step')
                      onFlowStepChange(stepIdx)
                    }
                    onFocusModule(`grp:${viaGroupId}`)
                  }}
                >
                  <b>{viaName}</b>
                  <span>{paths.length > 1 ? `경로 ${paths.length}개` : `${paths[0].fromName} → ${paths[0].toName}`}</span>
                  <small>{paths.length > 1 && '최대 '}+{paths[0].extraUm.toLocaleString()} µm</small>
                </button>
              ))}
            </div>
          )}

          <button type="button" className="fp-dc-mmd-total" aria-expanded={edgesExpanded} onClick={() => setEdgesExpanded(v => !v)}>
            {edgesExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>전체 연결 {analysis.totalEdges}개</span>
            <small>
              총 {analysis.totalManhattanUm.toLocaleString()} µm
              {analysis.criticalManhattanUm < analysis.totalManhattanUm && ` · 핵심 ${analysis.criticalManhattanUm.toLocaleString()} µm`}
            </small>
          </button>

          {edgesExpanded && (
            <div className="fp-dc-mmd-edge-list">
              {analysis.edges.map(ea => {
                const arrow = ea.edge.bidirectional ? '↔' : ea.edge.style === 'thick' ? '⇒' : ea.edge.style === 'dashed' ? '⇢' : '→'
                const isDetour = markedEdgeIds.has(ea.edge.id)
                const eStep = stepPlan.edgeStepIndex.get(ea.edge.id)
                return (
                  <button
                    key={ea.edge.id}
                    type="button"
                    className={`fp-dc-mmd-edge-row${isDetour ? ' is-detour' : ''}${!ea.resolved ? ' is-unresolved' : ''}`}
                    onClick={() => {
                      if (eStep) {
                        if (flowStepMode === 'all') onFlowStepModeChange('step')
                        onFlowStepChange(eStep)
                      }
                      onFocusModule(`grp:${ea.edge.fromGroupId}`)
                    }}
                  >
                    <span className="fp-dc-mmd-edge-path">
                      {eStep && <code className="fp-dc-mmd-edge-step">S{eStep}</code>}
                      {ea.fromName} <em>{arrow}</em> {ea.toName}
                      {ea.edge.label && <code className="fp-dc-mmd-edge-lbl">{ea.edge.label}</code>}
                    </span>
                    <small>
                      {ea.manhattanUm !== null ? `${ea.manhattanUm.toLocaleString()} µm` : '미배치'}
                    </small>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
