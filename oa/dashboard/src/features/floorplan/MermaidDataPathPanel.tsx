/**
 * Inline Mermaid Data-path editor, review list for nodes whose block is not certain,
 * and placement geometry diagnostics embedded inside Step 1 DataChainStepWorkbench.
 */

import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, GitFork, Sparkles, Trash2, X } from 'lucide-react'
import type { EffectiveMacroBox, FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'
import type { CellNamePackStore } from './cellNamePack'
import type { ModuleLayer } from './moduleContours'
import { computeCellLegendItems, groupAnchorsOf } from './canvas/bistAndLegendHelpers'
import {
  analyzeDataFlowPlacement,
  buildStarterMermaidFromScene,
  confirmGuesses,
  DEFAULT_FLOW_STEP_MODE,
  detourPlaces,
  replaceNodeLayers,
  resolveMermaidToFloorplan,
  withMermaidDirective,
  worstDetourEdgeIds,
  type DataFlowEdge,
  type FlowStepMode,
  type ResolvedMermaidNode,
} from './mermaidDataPath'
import { useTranslation } from 'react-i18next'

export interface MermaidDataPathPanelProps {
  scene: FloorplanScene | null
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  macros: EffectiveMacroBox[]
  moduleLayers: ModuleLayer[]
  mermaidSource: string
  flowEdges: DataFlowEdge[]
  onApplyMermaidDataPath: (payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowStepMode?: FlowStepMode
    flowStep?: number
    enableDatapathsLayer?: boolean
  }) => void
  onClearMermaidDataPath: (opts?: { clearLayers?: boolean }) => void
  onFocusModule: (key: string) => void
  canWrite: boolean
  editorOpen: boolean
  onEditorOpenChange: (open: boolean) => void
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
  const { t } = useTranslation()
  const { node, layers, takenBy } = item
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState('')
  const [problem, setProblem] = useState(takenBy ? t('블록이 이미 \'{{takenBy}}\'에 연결됨', { takenBy }) : null)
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
      <button type="button" className="fp-dc-mmd-rv-name" disabled={!isGuess} title={isGuess ? t('도면에서 보기') : node.label} onClick={onFocus}>
        {node.label}
      </button>
      {isGuess && !editing ? (
        <>
          <code className="fp-dc-mmd-rv-path" title={paths.join('\n')}>
            <bdi>{paths[0]}</bdi>
          </code>
          {paths.length > 1 && <small>{t('외 {{excludedNameCount}}', { excludedNameCount: paths.length - 1 })}</small>}
          {canWrite && (
            <span className="fp-dc-actions">
              <button type="button" className="fp-dc-btn" onClick={onAccept}>{t('맞음')}</button>
              <button type="button" className="fp-dc-btn is-ghost" onClick={() => setEditing(true)}>{t('변경')}</button>
            </span>
          )}
        </>
      ) : canWrite ? (
        <>
          <input
            type="text"
            autoFocus={editing}
            aria-label={t('{{label}} 블록 이름', { label: node.label })}
            value={name}
            placeholder={NAME_HINT[node.kind]}
            title={node.patterns.join(', ')}
            onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') submit()
              if (e.key === 'Escape') setEditing(false)
            }}
          />
          <button type="button" className="fp-dc-btn" disabled={!name.trim()} onClick={submit}>{t('연결')}</button>
          {problem && <small className="fp-dc-mmd-rv-problem">{problem}</small>}
        </>
      ) : (
        <small>{t('연결된 블록 없음')}</small>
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
  onApplyMermaidDataPath,
  onClearMermaidDataPath,
  onFocusModule,
  canWrite,
  editorOpen,
  onEditorOpenChange,
}: MermaidDataPathPanelProps) {
  const { t } = useTranslation()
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
    [editorOpen, previewText, resolveCtx, t],
  )
  const active = useMemo(
    () => (mermaidSource.trim() ? resolveMermaidToFloorplan(mermaidSource, resolveCtx) : null),
    [mermaidSource, resolveCtx, t],
  )

  const { analysis, detours, markedEdgeIds } = useMemo(() => {
    if (!flowEdges.length) return { analysis: null, detours: [], markedEdgeIds: new Set<string>() }
    const analysis = analyzeDataFlowPlacement(flowEdges, groupAnchorsOf(computeCellLegendItems({
      cellPackStore,
      cellNamePackStore,
      moduleLayers,
      effectiveMacros: macros,
      pins: scene?.pins,
      regionByPath: new Map((scene?.module_regions || []).map(r => [r.hier_path, r])),
    })))
    return { analysis, detours: detourPlaces(analysis.detours), markedEdgeIds: worstDetourEdgeIds(analysis.detours) }
  }, [flowEdges, moduleLayers, macros, scene, cellPackStore, cellNamePackStore, t])

  const { guesses, toReview } = useMemo(() => {
    const placed = new Set(moduleLayers.map(l => l.groupId))
    const guesses = active?.guessedNodes.filter(n => placed.has(n.node.groupId)) || []
    // A block the user removed from the view, or never had, is offered again.
    const missing = active?.nodes.filter(n => !placed.has(n.node.groupId) && !n.node.virtual).map(n => ({ ...n, layers: [] })) || []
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
      flowStepMode: DEFAULT_FLOW_STEP_MODE,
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
    if (failed) return failed.takenBy ? t('블록이 이미 \'{{takenBy}}\'에 연결됨', { takenBy: failed.takenBy }) : t('도면에 이 이름의 블록이 없음')
    onApplyMermaidDataPath({
      mermaidSource: source,
      moduleLayers: replaceNodeLayers(moduleLayers, chosen, res.parsed),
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
              {t('Mermaid Data-path 입력')}
            </span>
            <div className="fp-dc-actions">
              <button
                type="button"
                className="fp-dc-btn is-ghost"
                title={t('현재 도면의 실제 모듈·SRAM·핀 기준 샘플 채우기')}
                onClick={() => setDraft(buildStarterMermaidFromScene(resolveCtx))}
              >
                <Sparkles size={11} aria-hidden="true" />{t('예시 넣기')}
              </button>
              <button
                type="button"
                className="fp-dc-icon"
                aria-label={t('Mermaid 편집기 닫기')}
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
              t('설계팀 Mermaid를 그대로 붙여 넣으세요.\n\nflowchart LR\n  IN(("axi_rdata[127:0]"))\n  DMA["u_top.u_dma_rd<br/>(DMA read)"]\n  BUF[("Input SRAM<br/>u_top.u_ibuf")]\n  IN ==>|256b| DMA ==>|256b| BUF')
            }
          />

          {preview && (
            <div className="fp-dc-mmd-preview">
              <span className="fp-dc-mmd-stat">
                {t('노드')} <b>{preview.nodes.length}</b> {t('· 연결')} <b>{preview.flowEdges.length}</b>
                {t('{{value}}확정', { value: ' · ' })} <b className="is-ok">{preview.mappedCount - preview.guessedNodes.length}</b>
                {preview.guessedNodes.length > 0 && <> {t('· 추정')} <b className="is-warn">{preview.guessedNodes.length}</b></>}
                {preview.unmappedNodes.length > 0 && <> {t('· 미매핑')} <b className="is-warn">{preview.unmappedNodes.length}</b></>}
                {preview.virtualNodes.length > 0 && <> {t('· 그림 전용')} <b title={t('class·점선으로 표시한, 도면에 없는 블록입니다.')}>{preview.virtualNodes.length}</b></>}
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
              <span>{t('기존 그룹 교체')}</span>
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
                  <Trash2 size={11} aria-hidden="true" />{t('DAG 해제')}
                </button>
              )}
              <button
                type="button"
                className="fp-dc-btn is-primary"
                disabled={!canWrite || !preview || preview.nodes.length === 0}
                onClick={handleApplyDraft}
              >
                {t('도면에 적용')}
              </button>
            </div>
          </div>
        </div>
      )}

      {hasActiveDag && !editorOpen && active?.parsed.warnings.map(w => <div key={w} className="fp-dc-mmd-warn-line">{w}</div>)}

      {hasActiveDag && !editorOpen && toReview.length > 0 && (
        <div className="fp-dc-mmd-review">
          <div className="fp-dc-mmd-subhead">
            <span>{t('확인할 노드 {{toReviewCount}}', { toReviewCount: toReview.length })}</span>
            {canWrite && guesses.length > 1 && (
              <button type="button" className="fp-link-btn" onClick={() => acceptGuesses(guesses)}>
                {t('추정 {{count}}개 모두 맞음', { count: guesses.length })}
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

      {hasActiveDag && analysis && (
        <div className="fp-dc-mmd-summary">
          <div className="fp-dc-mmd-bar-tools">
            <span>{t('흐름도 · 연결 {{flowEdgeCount}}', { flowEdgeCount: flowEdges.length })}</span>
            <div className="fp-dc-actions">
              {!editorOpen && (
                <button type="button" className="fp-link-btn" onClick={() => onEditorOpenChange(true)}>
                  {t('편집')}
                </button>
              )}
              {canWrite && (
                <button
                  type="button"
                  className="fp-dc-icon is-danger"
                  title={t('Mermaid DAG 연결 해제 (그룹은 유지)')}
                  aria-label={t('Mermaid DAG 연결 해제')}
                  onClick={() => onClearMermaidDataPath({ clearLayers: false })}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          </div>

          {detours.length > 0 && (
            <div className="fp-dc-mmd-detours">
              <div className="fp-dc-mmd-subhead">
                <span title={t('앞뒤 블록 사이에서 배선이 되돌아가는 블록입니다. 누르면 도면과 흐름도에 표시합니다.')}>
                  <AlertTriangle size={11} aria-hidden="true" /> {t('역행 지점 {{detourCount}}', { detourCount: detours.length })}
                </span>
                {detours.length > MAX_DETOUR_ROWS && (
                  <button type="button" className="fp-link-btn" onClick={() => setDetoursExpanded(v => !v)}>
                    {detoursExpanded ? t('접기') : t('모두 보기')}
                  </button>
                )}
              </div>
              {detours.slice(0, detoursExpanded ? undefined : MAX_DETOUR_ROWS).map(({ viaGroupId, viaName, paths }) => (
                <button
                  key={viaGroupId}
                  type="button"
                  className="fp-dc-mmd-detour-row"
                  title={paths.map(d => t('{{fromName}} → {{viaName}} → {{toName}}: 직선의 {{detourRatio}}배, +{{extraUm}} µm', { fromName: d.fromName, viaName, toName: d.toName, detourRatio: d.detourRatio.toFixed(1), extraUm: d.extraUm.toLocaleString() })).join('\n')}
                  onClick={() => onFocusModule(`grp:${viaGroupId}`)}
                >
                  <b>{viaName}</b>
                  <span>{paths.length > 1 ? t('경로 {{count}}개', { count: paths.length }) : `${paths[0].fromName} → ${paths[0].toName}`}</span>
                  <small>{paths.length > 1 && `${t('최대')} `}+{paths[0].extraUm.toLocaleString()} µm</small>
                </button>
              ))}
            </div>
          )}

          <button type="button" className="fp-dc-mmd-total" aria-expanded={edgesExpanded} onClick={() => setEdgesExpanded(v => !v)}>
            {edgesExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>{t('전체 연결 {{count}}개', { count: analysis.totalEdges })}</span>
            <small>
              {t('총 {{totalManhattanUm}} µm{{criticalManhattanUm}}', { totalManhattanUm: analysis.totalManhattanUm.toLocaleString(), criticalManhattanUm: analysis.criticalManhattanUm < analysis.totalManhattanUm ? ` ${t('· 핵심 {{criticalManhattanUm}} µm', { criticalManhattanUm: analysis.criticalManhattanUm.toLocaleString() })}` : '' })}
            </small>
          </button>

          {edgesExpanded && (
            <div className="fp-dc-mmd-edge-list">
              {analysis.edges.map(ea => {
                const arrow = ea.edge.bidirectional ? '↔' : ea.edge.style === 'thick' ? '⇒' : ea.edge.style === 'dashed' ? '⇢' : '→'
                const isDetour = markedEdgeIds.has(ea.edge.id)
                return (
                  <button
                    key={ea.edge.id}
                    type="button"
                    className={`fp-dc-mmd-edge-row${isDetour ? ' is-detour' : ''}${!ea.resolved ? ' is-unresolved' : ''}`}
                    onClick={() => onFocusModule(`grp:${ea.edge.fromGroupId}`)}
                  >
                    <span className="fp-dc-mmd-edge-path">
                      {ea.fromName} <em>{arrow}</em> {ea.toName}
                      {ea.edge.label && <code className="fp-dc-mmd-edge-lbl">{ea.edge.label}</code>}
                    </span>
                    <small>
                      {ea.manhattanUm !== null ? `${ea.manhattanUm.toLocaleString()} µm` : t('미배치')}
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
