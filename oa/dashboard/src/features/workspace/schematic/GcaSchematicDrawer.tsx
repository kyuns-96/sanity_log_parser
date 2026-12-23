import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CircuitBoard,
  Copy,
  Expand,
  GitBranch,
  Layers,
  LoaderCircle,
  Minimize2,
  Search,
  Sparkles,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { workspaceRequest as request } from '../workspaceApi'
import { SchematicCanvas } from './SchematicCanvas'
import type {
  CircuitSearchItem,
  CircuitStatus,
  SchematicAiAnalysis,
  SchematicCone,
  SchematicNode,
} from './schematicTypes'
import './schematic.css'

export type GcaSchematicDrawerProps = {
  base: string
  /** Decoupled version-scoped circuit API prefix (`/blocks/{blockId}/versions/{versionId}`). */
  circuitBase?: string
  csrf: string
  groupId?: string
  groupLabel?: string
  gcaRule?: string
  initialTarget: string
  groupTargets: string[]
  connectionId?: string
  modelId?: string
  onClose: () => void
}

const ACTION_LABELS: Record<SchematicAiAnalysis['action_type'], string> = {
  SDC_FIX: 'SDC 수정 권장',
  WAIVE: 'Waive 검토 가능',
  RTL_OR_NETLIST_FIX: 'RTL/넷리스트 확인',
  NEEDS_MORE_CONE: '추가 콘 탐색 필요',
}

const VERDICT_LABELS: Record<SchematicAiAnalysis['verdict'], string> = {
  PASS: 'PASS 제안',
  FAIL: 'FAIL 제안',
  DEFER: '보류/추가확인',
}

export function GcaSchematicDrawer({
  base,
  circuitBase,
  csrf,
  groupId,
  groupLabel,
  gcaRule,
  initialTarget,
  groupTargets,
  connectionId,
  modelId,
  onClose,
}: GcaSchematicDrawerProps) {
  const apiPrefix = circuitBase || base
  const [status, setStatus] = useState<CircuitStatus | null>(null)
  const [cone, setCone] = useState<SchematicCone | null>(null)
  const [analysis, setAnalysis] = useState<SchematicAiAnalysis | null>(null)
  const [loadingCone, setLoadingCone] = useState(true)
  const [loadingAi, setLoadingAi] = useState(false)
  const [error, setError] = useState('')
  const [targetInput, setTargetInput] = useState(initialTarget)
  const [direction, setDirection] = useState<'auto' | 'fanin' | 'fanout' | 'both'>('auto')
  const [collapseBuffers, setCollapseBuffers] = useState(true)
  const [foldModules, setFoldModules] = useState(true)
  const [modeName, setModeName] = useState('')
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; tick: number } | null>(null)
  const requestFocusNode = (nodeId: string) => setFocusRequest(prev => ({ nodeId, tick: (prev?.tick || 0) + 1 }))
  const [expanded, setExpanded] = useState(false)
  const [aiQuestion, setAiQuestion] = useState('')
  const [searchHits, setSearchHits] = useState<CircuitSearchItem[]>([])
  const [showSearchHits, setShowSearchHits] = useState(false)
  const [copiedFix, setCopiedFix] = useState(false)

  useEffect(() => {
    setTargetInput(initialTarget)
  }, [initialTarget])

  async function fetchCone(opts?: {
    target?: string
    dir?: 'auto' | 'fanin' | 'fanout' | 'both'
    collapse?: boolean
    mode?: string
    includeStatus?: boolean
    expandNodeId?: string
    expandDirection?: 'fanin' | 'fanout' | 'both'
    keepExisting?: boolean
  }) {
    setLoadingCone(true)
    setError('')
    const effTarget = (opts?.target ?? targetInput).trim()
    const effDir = opts?.dir ?? direction
    const effCollapse = opts?.collapse ?? collapseBuffers
    const effMode = opts?.mode ?? modeName
    const wantStatus = opts?.includeStatus ?? status === null
    try {
      const existing = opts?.keepExisting && cone ? cone.nodes.filter(n => !n.id.startsWith('C:')).map(n => n.id) : []
      const res = await request<SchematicCone>(`${apiPrefix}/circuit/cone`, {
        csrf,
        body: {
          target: effTarget || undefined,
          targets: groupTargets.slice(0, 48),
          group_id: groupId || undefined,
          gca_rule: gcaRule || undefined,
          mode_name: effMode || '',
          direction: effDir,
          collapse_buffers: effCollapse,
          expand_node_id: opts?.expandNodeId,
          expand_direction: opts?.expandDirection || 'fanin',
          existing_node_ids: existing,
          include_status: wantStatus,
        },
      })
      setCone(res)
      if (res.status) {
        setStatus(res.status)
        if (!effMode && res.status.available_modes.length > 0) {
          setModeName(res.status.available_modes[0])
        }
      }
      if (!opts?.keepExisting) setAnalysis(null)
      const firstSelect =
        opts?.expandNodeId ||
        res.common_root_cause?.node_id ||
        res.nodes.find(n => n.is_focus)?.id ||
        res.nodes[0]?.id ||
        null
      setSelectedNodeId(firstSelect)
    } catch (err) {
      setError(err instanceof Error ? err.message : '회로도 콘을 불러오지 못했습니다.')
    } finally {
      setLoadingCone(false)
    }
  }

  useEffect(() => {
    void fetchCone({ target: initialTarget, dir: 'auto', collapse: true, includeStatus: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiPrefix, initialTarget, groupId, gcaRule])

  // Debounced circuit search autocomplete
  useEffect(() => {
    const q = targetInput.trim()
    if (!showSearchHits || q.length < 2) {
      setSearchHits([])
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q, kind: 'all', limit: '12' })
      if (modeName) params.set('mode_name', modeName)
      request<{ items: CircuitSearchItem[] }>(`${apiPrefix}/circuit/search?${params}`, { signal: controller.signal })
        .then(res => {
          if (!controller.signal.aborted) setSearchHits(res.items || [])
        })
        .catch(() => {
          if (!controller.signal.aborted) setSearchHits([])
        })
    }, 180)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [apiPrefix, modeName, targetInput, showSearchHits])

  async function runAiAnalysis() {
    setLoadingAi(true)
    setError('')
    try {
      const res = await request<{ cone: SchematicCone; analysis: SchematicAiAnalysis }>(`${apiPrefix}/circuit/ai-analyze`, {
        csrf,
        body: {
          target: targetInput.trim() || undefined,
          targets: groupTargets.slice(0, 48),
          group_id: groupId || undefined,
          gca_rule: gcaRule || undefined,
          mode_name: modeName || '',
          collapse_buffers: collapseBuffers,
          connection_id: connectionId || undefined,
          model_id: modelId || undefined,
          question: aiQuestion.trim() || undefined,
        },
      })
      if (res.cone?.found) setCone(res.cone)
      setAnalysis(res.analysis)
      if (res.analysis.root_cause_node_id) {
        setSelectedNodeId(res.analysis.root_cause_node_id)
        requestFocusNode(res.analysis.root_cause_node_id)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI 회로도 분석을 완료하지 못했습니다.')
    } finally {
      setLoadingAi(false)
    }
  }

  const selectedNode: SchematicNode | null = useMemo(
    () => cone?.nodes.find(n => n.id === selectedNodeId) || null,
    [cone, selectedNodeId],
  )

  const highlightedNodes = useMemo(
    () => new Set(analysis?.highlight_nodes || []),
    [analysis],
  )
  const highlightedEdges = useMemo(
    () => new Set(analysis?.highlight_edges || []),
    [analysis],
  )

  async function copySuggestedFix() {
    if (!analysis?.suggested_fix_or_waiver) return
    try {
      await navigator.clipboard.writeText(analysis.suggested_fix_or_waiver)
      setCopiedFix(true)
      setTimeout(() => setCopiedFix(false), 1800)
    } catch {
      // ignore clipboard denial
    }
  }

  return (
    <section
      className={`sch-drawer${expanded ? ' sch-drawer-expanded' : ''}`}
      aria-label="GCA 인터랙티브 회로도 및 AI 분석"
    >
      <header className="sch-header">
        <div className="sch-header-title">
          <CircuitBoard size={18} aria-hidden="true" />
          <div>
            <div className="sch-header-row">
              <h3>GCA 회로도 · Netlist/SDC 분석</h3>
              {gcaRule && <Badge variant="outline" className="sch-rule-badge">{gcaRule}</Badge>}
              {status?.available && (
                <Badge variant="secondary" className="sch-status-badge">
                  {status.netlist_summary ? `게이트 ${status.netlist_summary.instance_count.toLocaleString()} · 넷 ${status.netlist_summary.net_count.toLocaleString()}` : 'Netlist 연동됨'}
                  {status.has_sdc && status.sdc_summary ? ` · SDC 클럭 ${status.sdc_summary.clock_count + status.sdc_summary.generated_clock_count}개` : ''}
                </Badge>
              )}
            </div>
            {groupLabel && <p className="sch-subtitle">대상 그룹: {groupLabel}</p>}
          </div>
        </div>

        <div className="sch-header-actions">
          <Button
            size="sm"
            disabled={loadingAi || loadingCone || !cone?.found}
            onClick={() => void runAiAnalysis()}
          >
            {loadingAi ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
            {loadingAi ? 'AI 분석 중…' : 'AI 회로도 분석'}
          </Button>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={expanded ? '회로도 축소' : '회로도 전체화면 확대'}
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? <Minimize2 size={14} /> : <Expand size={14} />}
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="회로도 닫기" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>
      </header>

      <div className="sch-toolbar">
        <div className="sch-search-box">
          <Search size={14} className="sch-search-icon" aria-hidden="true" />
          <Input
            aria-label="핀, 인스턴스, 넷 또는 포트 검색"
            value={targetInput}
            placeholder="핀/인스턴스/넷 이름 (예: u_pipe_reg0/CK)"
            onFocus={() => setShowSearchHits(true)}
            onBlur={() => setTimeout(() => setShowSearchHits(false), 180)}
            onChange={e => setTargetInput(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                setShowSearchHits(false)
                void fetchCone({ target: targetInput })
              }
            }}
          />
          {showSearchHits && searchHits.length > 0 && (
            <ul className="sch-search-dropdown" role="listbox" aria-label="넷리스트/SDC 검색 결과">
              {searchHits.map((hit, idx) => (
                <li key={`${hit.kind}-${hit.name}-${idx}`}>
                  <button
                    type="button"
                    onMouseDown={e => {
                      e.preventDefault()
                      setTargetInput(hit.name)
                      setShowSearchHits(false)
                      void fetchCone({ target: hit.name })
                    }}
                  >
                    <span className="sch-hit-kind">{hit.logic_kind || hit.kind}</span>
                    <strong>{hit.name}</strong>
                    {hit.master && <small>{hit.master}</small>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <Button variant="outline" size="sm" disabled={loadingCone} onClick={() => void fetchCone({ target: targetInput })}>
          추적
        </Button>

        <select
          className="sch-select"
          aria-label="회로도 추적 방향"
          value={direction}
          onChange={e => {
            const d = e.target.value as 'auto' | 'fanin' | 'fanout' | 'both'
            setDirection(d)
            void fetchCone({ dir: d })
          }}
        >
          <option value="auto">방향: 룰 자동</option>
          <option value="fanin">Fanin (상류)</option>
          <option value="fanout">Fanout (하류)</option>
          <option value="both">양방향</option>
        </select>

        {status && status.available_modes.length > 1 && (
          <select
            className="sch-select"
            aria-label="SDC 모드 선택"
            value={modeName}
            onChange={e => {
              const nextMode = e.target.value
              setModeName(nextMode)
              void fetchCone({ mode: nextMode, includeStatus: true })
            }}
          >
            {status.available_modes.map(m => (
              <option key={m} value={m}>SDC: {m}</option>
            ))}
          </select>
        )}

        <label className="sch-toggle">
          <input
            type="checkbox"
            checked={collapseBuffers}
            onChange={e => {
              const next = e.target.checked
              setCollapseBuffers(next)
              void fetchCone({ collapse: next })
            }}
          />
          버퍼 체인 축약
          {cone && (cone.collapsed_buffer_count || 0) > 0 && (
            <span className="sch-collapsed-pill">-{cone.collapsed_buffer_count}단</span>
          )}
        </label>

        <label className="sch-toggle" title="추적 대상 모듈 밖의 셀을 모듈 블록 하나로 묶어 표시">
          <input type="checkbox" checked={foldModules} onChange={e => setFoldModules(e.target.checked)} />
          외부 모듈 접기
        </label>
      </div>

      {cone?.found && (cone.common_root_cause || cone.blocking_findings.length > 0) && (
        <div className="sch-findings-strip" role="status">
          {cone.common_root_cause && (
            <button
              type="button"
              className="sch-chip sch-chip-root"
              onClick={() => {
                setSelectedNodeId(cone.common_root_cause!.node_id)
                requestFocusNode(cone.common_root_cause!.node_id)
              }}
            >
              <GitBranch size={13} />
              공통 상류 원인: <strong>{cone.common_root_cause.name}</strong>
              <span>({cone.common_root_cause.covered_count}/{cone.common_root_cause.sample_count}건 · {cone.common_root_cause.coverage_pct}%)</span>
            </button>
          )}
          {cone.blocking_findings.slice(0, 2).map((bf, idx) => (
            <button
              key={`${bf.node_id}-${bf.pin}-${idx}`}
              type="button"
              className="sch-chip sch-chip-blocked"
              onClick={() => {
                setSelectedNodeId(bf.node_id)
                requestFocusNode(bf.node_id)
              }}
            >
              <AlertTriangle size={13} />
              차단 감지: <strong>{bf.node_name}/{bf.pin}</strong> · {bf.reason}
            </button>
          ))}
        </div>
      )}

      {error && <p className="ws-error sch-alert" role="alert">{error}</p>}

      <div className="sch-body">
        <div className="sch-canvas-col">
          {loadingCone ? (
            <div className="sch-empty-state" role="status">
              <LoaderCircle size={20} className="spin" />
              <span>넷리스트 연결 그래프와 SDC 제약을 슬라이싱하고 있습니다…</span>
            </div>
          ) : cone?.found ? (
            <>
              <SchematicCanvas
                nodes={cone.nodes}
                edges={cone.edges}
                selectedNodeId={selectedNodeId}
                highlightedNodes={highlightedNodes}
                highlightedEdges={highlightedEdges}
                aiRootNodeId={analysis?.root_cause_node_id || null}
                focusRequest={focusRequest}
                foldModules={foldModules}
                onSelectNode={nid => setSelectedNodeId(nid)}
                onDoubleClickNode={node => {
                  if (node.logic_kind === 'BUF_CHAIN') {
                    setCollapseBuffers(false)
                    void fetchCone({ collapse: false })
                  } else if (node.can_expand_fanin) {
                    void fetchCone({ expandNodeId: node.id, expandDirection: 'fanin', keepExisting: true })
                  }
                }}
              />
              {selectedNode && (
                <div className="sch-inspector" aria-label="선택 노드 상세">
                  <div className="sch-inspector-head">
                    <div>
                      <Badge variant="outline">{selectedNode.logic_kind}</Badge>
                      <strong className="sch-mono" title={selectedNode.name}>{selectedNode.short_name}</strong>
                      <span className="sch-muted">({selectedNode.master})</span>
                      {selectedNode.hierarchy && !selectedNode.logic_kind.startsWith('PORT_') && (
                        <div className="sch-muted sch-mono sch-inspector-path" title={selectedNode.hierarchy}>{selectedNode.hierarchy}</div>
                      )}
                    </div>
                    <div className="sch-inspector-actions">
                      {selectedNode.logic_kind === 'BUF_CHAIN' ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setCollapseBuffers(false)
                            void fetchCone({ collapse: false })
                          }}
                        >
                          <Layers size={13} />버퍼 {selectedNode.collapsed_count}단 펼치기
                        </Button>
                      ) : (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={loadingCone}
                            onClick={() => void fetchCone({ expandNodeId: selectedNode.id, expandDirection: 'fanin', keepExisting: true })}
                          >
                            <ArrowLeft size={13} />Fanin 확장
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={loadingCone}
                            onClick={() => void fetchCone({ expandNodeId: selectedNode.id, expandDirection: 'fanout', keepExisting: true })}
                          >
                            Fanout 확장<ArrowRight size={13} />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={loadingCone}
                            onClick={() => {
                              setTargetInput(selectedNode.name)
                              void fetchCone({ target: selectedNode.name, keepExisting: false })
                            }}
                          >
                            이 노드로 재중심
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="sch-inspector-pins">
                    {selectedNode.collapsed_members?.length ? (
                      <div className="sch-chain-members">
                        <span>축약된 체인 ({selectedNode.inversion_parity === 'odd' ? '반전 홀수' : '동상 짝수'}): </span>
                        {selectedNode.collapsed_members.map(m => (
                          <code key={m.id}>{m.name} ({m.master})</code>
                        ))}
                      </div>
                    ) : (
                      selectedNode.pins.map(pin => (
                        <span
                          key={pin.name}
                          className={`sch-pin-pill${pin.blocked_reason ? ' sch-pin-blocked' : ''}${pin.role === 'CLOCK' ? ' sch-pin-clock' : ''}`}
                          title={pin.blocked_reason || `net: ${pin.net}`}
                        >
                          <b>{pin.name}</b>
                          <small>{pin.net.split('/').slice(-1)[0]}</small>
                          {pin.const_val !== null && <em>={pin.const_val}</em>}
                        </span>
                      ))
                    )}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="sch-empty-state">
              <CircuitBoard size={26} />
              <strong>{cone?.message || '표시할 회로도가 없습니다.'}</strong>
              <p>VWP에서 <code>python -m vwp.circuit --netlist ... --sdc ...</code>으로 압축 팩을 업로드하면 즉시 회로도가 표시됩니다.</p>
            </div>
          )}
        </div>

        <aside className="sch-ai-col" aria-label="AI 회로도 분석 및 SDC 근거">
          <div className="sch-ai-prompt-row">
            <Input
              aria-label="AI 추가 질문 (선택)"
              value={aiQuestion}
              placeholder="AI에게 추가 질문 (예: Func 모드 버그인가요?)"
              onChange={e => setAiQuestion(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && cone?.found && !loadingAi) void runAiAnalysis()
              }}
            />
          </div>

          {analysis ? (
            <div className="sch-ai-card">
              <div className="sch-ai-badges">
                <Badge variant={analysis.verdict === 'FAIL' ? 'destructive' : analysis.verdict === 'PASS' ? 'secondary' : 'outline'}>
                  {VERDICT_LABELS[analysis.verdict]}
                </Badge>
                <Badge variant="outline">{ACTION_LABELS[analysis.action_type]}</Badge>
                <Badge variant="secondary">신뢰도 {analysis.confidence}</Badge>
                <span className="sch-ai-mode">
                  {analysis.analysis_mode === 'oa_llm'
                    ? `OA AI · ${analysis.model || 'LLM'}`
                    : analysis.analysis_mode === 'demo_synthetic'
                      ? '합성 데모 분석'
                      : '규칙 기반 회로 검증'}
                </span>
              </div>

              <h4 className="sch-ai-summary">{analysis.summary}</h4>
              <p className="sch-ai-explanation">{analysis.explanation}</p>

              {analysis.root_cause_pin && (
                <div className="sch-ai-meta-row">
                  <span>핵심 원인 핀</span>
                  <button
                    type="button"
                    className="sch-jump-link"
                    onClick={() => {
                      if (analysis.root_cause_node_id) {
                        setSelectedNodeId(analysis.root_cause_node_id)
                        requestFocusNode(analysis.root_cause_node_id)
                      }
                    }}
                  >
                    <code>{analysis.root_cause_pin}</code>
                  </button>
                </div>
              )}

              {analysis.sdc_citations.length > 0 && (
                <div className="sch-ai-meta-row">
                  <span>SDC 인용</span>
                  <div className="sch-citations">
                    {analysis.sdc_citations.map(cit => (
                      <code key={cit}>{cit}</code>
                    ))}
                  </div>
                </div>
              )}

              {analysis.suggested_fix_or_waiver && (
                <div className="sch-ai-fix-box">
                  <div className="sch-ai-fix-head">
                    <strong>권장 조치 / 근거 초안</strong>
                    <Button variant="ghost" size="icon-sm" aria-label="권장 조치 복사" onClick={() => void copySuggestedFix()}>
                      {copiedFix ? <Check size={13} /> : <Copy size={13} />}
                    </Button>
                  </div>
                  <p>{analysis.suggested_fix_or_waiver}</p>
                </div>
              )}
            </div>
          ) : (
            <div className="sch-ai-placeholder">
              <Sparkles size={20} />
              <strong>AI 회로도 기반 원인 분석</strong>
              <p>상단의 <b>AI 회로도 분석</b>을 누르면 현재 회로도의 게이트 연결·버퍼 축약 경로·SDC <code>set_case_analysis</code> 차단 지점·공통 상류 원인을 종합해 원인과 권장 조치를 제안하고 문제 노드를 강조 표시합니다.</p>
            </div>
          )}

          {cone?.found && (
            <div className="sch-sdc-panel">
              <h4>SDC · 차단 요약</h4>
              {cone.blocking_findings.length > 0 ? (
                <ul className="sch-sdc-list">
                  {cone.blocking_findings.map((bf, i) => (
                    <li key={`${bf.node_id}-${bf.pin}-${i}`}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedNodeId(bf.node_id)
                          requestFocusNode(bf.node_id)
                        }}
                      >
                        <strong className="sch-text-danger">{bf.node_name}/{bf.pin}</strong>
                        <span>{bf.reason}</span>
                        {bf.const_source && <small>{bf.const_source}</small>}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="sch-muted">현재 콘 내 상수/Disable 차단 지점이 없습니다.</p>
              )}

              {cone.exceptions.length > 0 && (
                <div className="sch-sdc-sub">
                  <h5>관련 Timing Exception ({cone.exceptions.length})</h5>
                  <ul>
                    {cone.exceptions.slice(0, 6).map((ex, i) => (
                      <li key={i}>
                        <code>{ex.kind}{ex.value != null ? ` ${ex.value}` : ''}</code>
                        <span>
                          {ex.from_targets.length ? ` -from ${ex.from_targets.map(t => t.pattern).join(',')}` : ''}
                          {ex.to_targets.length ? ` -to ${ex.to_targets.map(t => t.pattern).join(',')}` : ''}
                        </span>
                        <small>{ex.source_file}:{ex.line_no}</small>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {cone.clock_groups.length > 0 && (
                <div className="sch-sdc-sub">
                  <h5>관련 Clock Groups ({cone.clock_groups.length})</h5>
                  <ul>
                    {cone.clock_groups.slice(0, 4).map((cg, i) => (
                      <li key={i}>
                        <code>{cg.relation}</code>
                        <span>{cg.groups.map(g => `{${g.join(' ')}}`).join(' ↔ ')}</span>
                        <small>{cg.source_file}:{cg.line_no}</small>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </aside>
      </div>
    </section>
  )
}
