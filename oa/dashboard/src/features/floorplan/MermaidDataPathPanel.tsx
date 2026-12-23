/**
 * Inline Mermaid Data-path importer, live auto-mapper, unmapped node quick-fixer,
 * and placement geometry diagnostics card embedded inside Step 1 DataChainStepWorkbench.
 */

import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitFork,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import type { EffectiveMacroBox, FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'
import type { CellNamePackStore } from './cellNamePack'
import type { ModuleLayer } from './moduleContours'
import {
  analyzeDataFlowPlacement,
  buildStarterMermaidFromScene,
  resolveMermaidToFloorplan,
  resolvePinPattern,
  type DataFlowEdge,
  type MermaidResolveResult,
} from './mermaidDataPath'
import { orientedSize } from './floorplanApi'

export interface MermaidDataPathPanelProps {
  scene: FloorplanScene | null
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  macros: EffectiveMacroBox[]
  moduleLayers: ModuleLayer[]
  mermaidSource: string
  flowEdges: DataFlowEdge[]
  showControlFlowEdges: boolean
  onApplyMermaidDataPath: (payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    showControlFlowEdges?: boolean
    enableDatapathsLayer?: boolean
  }) => void
  onClearMermaidDataPath: (opts?: { clearLayers?: boolean }) => void
  onShowControlFlowEdgesChange: (show: boolean) => void
  onFocusModule: (key: string) => void
  canWrite: boolean
  editorOpen: boolean
  onEditorOpenChange: (open: boolean) => void
}

export function MermaidDataPathPanel({
  scene,
  cellPackStore,
  cellNamePackStore = null,
  macros,
  moduleLayers,
  mermaidSource,
  flowEdges,
  showControlFlowEdges,
  onApplyMermaidDataPath,
  onClearMermaidDataPath,
  onShowControlFlowEdgesChange,
  onFocusModule,
  canWrite,
  editorOpen,
  onEditorOpenChange,
}: MermaidDataPathPanelProps) {
  const [draft, setDraft] = useState(mermaidSource)
  const [replaceExisting, setReplaceExisting] = useState(true)
  const [nodeOverrides, setNodeOverrides] = useState<Record<string, string>>({})
  const [inlinePatternDrafts, setInlinePatternDrafts] = useState<Record<string, string>>({})
  const [edgesExpanded, setEdgesExpanded] = useState(false)

  // Keep draft synced when switching checklist views or AI applies a new Mermaid graph
  useEffect(() => {
    setDraft(mermaidSource)
    setNodeOverrides({})
    setInlinePatternDrafts({})
  }, [mermaidSource])

  const resolveCtx = useMemo(
    () => ({ scene, cellPackStore, cellNamePackStore, macros }),
    [scene, cellPackStore, cellNamePackStore, macros],
  )

  const preview: MermaidResolveResult | null = useMemo(() => {
    if (!editorOpen || !draft.trim()) return null
    return resolveMermaidToFloorplan(draft, resolveCtx, nodeOverrides)
  }, [editorOpen, draft, resolveCtx, nodeOverrides])

  const activeResolved: MermaidResolveResult | null = useMemo(() => {
    if (!mermaidSource.trim()) return null
    return resolveMermaidToFloorplan(mermaidSource, resolveCtx, nodeOverrides)
  }, [mermaidSource, resolveCtx, nodeOverrides])

  // Compute physical anchor map directly from current moduleLayers for live distance/detour KPIs
  const anchorByGroupId = useMemo(() => {
    const out = new Map<string, { x: number; y: number; name: string }>()
    if (!flowEdges.length || !moduleLayers.length) return out
    const macroByInst = new Map(macros.map(m => [m.inst_name, m]))
    const regionByPath = new Map((scene?.module_regions || []).map(mr => [mr.hier_path, mr]))
    const pins = scene?.pins || []
    type Acc = { name: string; swx: number; swy: number; sw: number }
    const accMap = new Map<string, Acc>()

    for (const layer of moduleLayers) {
      if (!layer.groupId) continue
      let acc = accMap.get(layer.groupId)
      if (!acc) {
        acc = { name: layer.groupName || layer.groupId, swx: 0, swy: 0, sw: 0 }
        accMap.set(layer.groupId, acc)
      }
      if (layer.isPin || layer.path.toLowerCase().startsWith('pin:')) {
        const matched = resolvePinPattern(layer.path, pins)
        for (const p of matched) {
          acc.swx += p.x
          acc.swy += p.y
          acc.sw += 1
        }
        continue
      }
      const mac = macroByInst.get(layer.path)
      if (mac) {
        const [ow, oh] = orientedSize(mac.width, mac.height, mac.orient)
        const w = Math.max(1, ow * oh)
        acc.swx += (mac.llx + ow * 0.5) * w
        acc.swy += (mac.lly + oh * 0.5) * w
        acc.sw += w
        continue
      }
      if (cellPackStore) {
        const anc = cellPackStore.anchorForPath(layer.path)
        if (anc) {
          const entry = cellPackStore.treeByPath.get(layer.path)
          const w = Math.max(1, entry?.subtreeAreaUm2 || entry?.subtreeCellCount || 1)
          acc.swx += anc.x * w
          acc.swy += anc.y * w
          acc.sw += w
          continue
        }
        const ht = cellNamePackStore?.hierTree
        const hid = ht ? ht.findIdByPath(layer.path) : -1
        if (ht && hid >= 0) {
          const hAnc = ht.getAnchor(hid)
          const w = Math.max(1, ht.cellCounts[hid])
          acc.swx += hAnc.x * w
          acc.swy += hAnc.y * w
          acc.sw += w
          continue
        }
      }
      const mr = regionByPath.get(layer.path)
      if (mr) {
        const w = Math.max(1, mr.area_um2 || mr.cell_count || 1)
        acc.swx += mr.cx * w
        acc.swy += mr.cy * w
        acc.sw += w
      }
    }
    for (const [gid, acc] of accMap.entries()) {
      if (acc.sw > 0) {
        out.set(gid, { x: acc.swx / acc.sw, y: acc.swy / acc.sw, name: acc.name })
      }
    }
    return out
  }, [flowEdges.length, moduleLayers, macros, scene?.module_regions, scene?.pins, cellPackStore, cellNamePackStore])

  const analysis = useMemo(() => {
    if (!flowEdges.length) return null
    return analyzeDataFlowPlacement(flowEdges, anchorByGroupId, { includeControlEdges: showControlFlowEdges })
  }, [flowEdges, anchorByGroupId, showControlFlowEdges])

  const hasControlEdges = useMemo(
    () => flowEdges.some(e => e.style === 'dashed'),
    [flowEdges],
  )

  const activeUnmappedNodes = useMemo(() => {
    if (!activeResolved) return []
    const placedGroupIds = new Set(moduleLayers.map(l => l.groupId).filter((x): x is string => Boolean(x)))
    return activeResolved.nodes.filter(rn => !placedGroupIds.has(rn.node.groupId))
  }, [activeResolved, moduleLayers])

  function applyResolved(srcText: string, overrides: Record<string, string>, clearPrev: boolean) {
    const res = resolveMermaidToFloorplan(srcText, resolveCtx, overrides)
    if (res.parsed.nodes.length === 0) return
    const nextLayers = clearPrev
      ? res.moduleLayers
      : [
          ...moduleLayers.filter(l => !res.moduleLayers.some(nl => nl.path === l.path || (nl.groupId && nl.groupId === l.groupId))),
          ...res.moduleLayers,
        ]
    onApplyMermaidDataPath({
      mermaidSource: srcText,
      moduleLayers: nextLayers,
      flowEdges: res.flowEdges,
      showControlFlowEdges,
      enableDatapathsLayer: true,
    })
  }

  function handleApplyDraft() {
    if (!canWrite || !draft.trim()) return
    applyResolved(draft, nodeOverrides, replaceExisting)
    onEditorOpenChange(false)
  }

  function handleInsertSample() {
    const sample = buildStarterMermaidFromScene(resolveCtx)
    setDraft(sample)
    setNodeOverrides({})
  }

  function handleQuickMapUnmapped(nodeId: string) {
    const pat = (inlinePatternDrafts[nodeId] || '').trim()
    if (!pat || !canWrite || !mermaidSource.trim()) return
    const nextOverrides = { ...nodeOverrides, [nodeId]: pat }
    setNodeOverrides(nextOverrides)
    // Append or replace `%% @map NODE_ID = pat` inside mermaidSource so mapping persists on DB save!
    const mapLineRe = new RegExp(`^%%\\s*@?map\\s+${nodeId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:=].*$`, 'im')
    const directive = `  %% @map ${nodeId} = ${pat}`
    const updatedSrc = mapLineRe.test(mermaidSource)
      ? mermaidSource.replace(mapLineRe, directive)
      : `${mermaidSource.trimEnd()}\n${directive}`
    const res = resolveMermaidToFloorplan(updatedSrc, resolveCtx)
    const targetNode = res.nodes.find(rn => rn.node.id === nodeId)
    if (!targetNode || targetNode.layers.length === 0) return
    const filteredExisting = moduleLayers.filter(l => l.groupId !== targetNode.node.groupId)
    onApplyMermaidDataPath({
      mermaidSource: updatedSrc,
      moduleLayers: [...filteredExisting, ...targetNode.layers],
      flowEdges: res.flowEdges.length > 0 ? res.flowEdges : flowEdges,
      showControlFlowEdges,
      enableDatapathsLayer: true,
    })
    setInlinePatternDrafts(prev => {
      const next = { ...prev }
      delete next[nodeId]
      return next
    })
  }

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
                onClick={handleInsertSample}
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
              'flowchart LR\n' +
              '  IN(("AXI In<br/>pin:axi_r*"))\n' +
              '  DMA["DMA Read<br/>*u_dma_rd*"]\n' +
              '  BUF[("SRAM<br/>*u_sram_*")]\n' +
              '  IN ==>|256b| DMA ==>|256b| BUF'
            }
          />

          {preview && (
            <div className="fp-dc-mmd-preview">
              <span className="fp-dc-mmd-stat">
                노드 <b>{preview.parsed.nodes.length}</b>
                {' · '}자동 매핑 <b className="is-ok">{preview.mappedCount}</b>
                {preview.unmappedNodes.length > 0 && (
                  <span className="is-warn"> · 미매핑 <b>{preview.unmappedNodes.length}</b></span>
                )}
                {' · '}연결 <b>{preview.flowEdges.length}</b>
              </span>
              {preview.parsed.warnings.length > 0 && (
                <div className="fp-dc-mmd-warn-line">{preview.parsed.warnings[0]}</div>
              )}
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
                disabled={!canWrite || !preview || preview.parsed.nodes.length === 0}
                onClick={handleApplyDraft}
              >
                도면에 적용
              </button>
            </div>
          </div>
        </div>
      )}

      {hasActiveDag && analysis && (
        <div className="fp-dc-mmd-summary">
          <div className="fp-dc-mmd-kpi-row">
            <span className="fp-dc-mmd-kpi">
              <CheckCircle2 size={11} aria-hidden="true" />
              경로 <b>{analysis.resolvedEdges}/{analysis.totalEdges}</b>
            </span>
            <span className="fp-dc-mmd-kpi">
              총 <b>{analysis.totalManhattanUm.toLocaleString()} µm</b>
            </span>
            {analysis.criticalManhattanUm > 0 && (
              <span className="fp-dc-mmd-kpi is-crit" title="==> 핵심 경로 합계">
                핵심 <b>{analysis.criticalManhattanUm.toLocaleString()} µm</b>
              </span>
            )}
            {analysis.detours.length > 0 && (
              <span className="fp-dc-mmd-kpi is-warn" title="2-hop 역행·우회 의심 구간">
                <AlertTriangle size={11} aria-hidden="true" />
                역행 <b>{analysis.detours.length}</b>
              </span>
            )}
          </div>

          <div className="fp-dc-mmd-bar-tools">
            {hasControlEdges && (
              <label className="fp-dc-mmd-chk">
                <input
                  type="checkbox"
                  checked={showControlFlowEdges}
                  onChange={e => onShowControlFlowEdgesChange(e.target.checked)}
                />
                <span>제어 경로(-.→) 표시</span>
              </label>
            )}
            <div className="fp-dc-actions">
              <button
                type="button"
                className="fp-link-btn"
                onClick={() => setEdgesExpanded(v => !v)}
              >
                {edgesExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                경로 상세 ({analysis.edges.length})
              </button>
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

          {activeUnmappedNodes.length > 0 && (
            <div className="fp-dc-mmd-unmapped">
              <div className="fp-dc-mmd-subhead">
                <AlertTriangle size={11} aria-hidden="true" />
                미매핑 노드 {activeUnmappedNodes.length}개 — 패턴 입력으로 즉시 연결
              </div>
              {activeUnmappedNodes.slice(0, 6).map(rn => {
                const val = inlinePatternDrafts[rn.node.id] ?? (rn.node.patterns.join(', ') || '')
                const kindTag = rn.node.kind === 'sram' ? 'SRAM' : rn.node.kind === 'pin' ? 'PIN' : 'MOD'
                return (
                  <div key={rn.node.id} className="fp-dc-mmd-unmap-row">
                    <span className="fp-dc-mmd-unmap-lbl" title={`${rn.node.id}: ${rn.node.label}`}>
                      <em className="fp-dc-mtag">{kindTag}</em>
                      {rn.node.label}
                    </span>
                    {canWrite && (
                      <div className="fp-dc-mmd-unmap-in">
                        <input
                          type="text"
                          value={val}
                          placeholder={rn.node.kind === 'pin' ? 'pin:axi_*' : rn.node.kind === 'sram' ? 'sram:*mem*' : '*inst*'}
                          onChange={e => setInlinePatternDrafts(prev => ({ ...prev, [rn.node.id]: e.target.value }))}
                          onKeyDown={e => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              handleQuickMapUnmapped(rn.node.id)
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="fp-dc-btn"
                          disabled={!val.trim()}
                          onClick={() => handleQuickMapUnmapped(rn.node.id)}
                        >
                          연결
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {analysis.detours.length > 0 && (
            <div className="fp-dc-mmd-detours">
              {analysis.detours.slice(0, 4).map(dt => (
                <button
                  key={dt.id}
                  type="button"
                  className="fp-dc-mmd-detour-row"
                  title="클릭하여 중간 경유 블록 도면 강조"
                  onClick={() => onFocusModule(`grp:${dt.viaGroupId}`)}
                >
                  <AlertTriangle size={10} aria-hidden="true" />
                  <span className="fp-dc-mmd-detour-chain">
                    {dt.fromName} → <b>{dt.viaName}</b> → {dt.toName}
                  </span>
                  <small>
                    {dt.detourRatio.toFixed(1)}× · +{dt.extraUm.toLocaleString()}µm ({dt.turnAngleDeg}°)
                  </small>
                </button>
              ))}
            </div>
          )}

          {edgesExpanded && (
            <div className="fp-dc-mmd-edge-list">
              {analysis.edges.map(ea => {
                const arrow = ea.edge.bidirectional ? '↔' : ea.edge.style === 'thick' ? '⇒' : ea.edge.style === 'dashed' ? '⇢' : '→'
                const isDetour = analysis.detourEdgeIds.has(ea.edge.id)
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
