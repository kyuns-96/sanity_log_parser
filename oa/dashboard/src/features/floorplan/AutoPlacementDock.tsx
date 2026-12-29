import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  History,
  Lock,
  Play,
  RefreshCw,
  Save,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  DEF_TO_ICC2,
  OPENROAD_TO_DEF,
  type EditableBlockage,
  type FloorplanScene,
  type MacroOverride,
  type Orient,
} from './floorplanApi'
import { resolveEffectiveBlockages } from './canvas/blockageModel'
import {
  fetchAutoPlacementDecisions,
  fetchAutoPlacementInputStatus,
  fetchAutoPlacementJob,
  fetchAutoPlacementJobs,
  recordAutoPlacementPnrFeedback,
  saveAutoPlacementDecision,
  submitAutoPlacementJob,
  type AutoPlacementCandidate,
  type AutoPlacementDecisionRecord,
  type AutoPlacementInputStatus,
  type AutoPlacementJobRecord,
  type AutoPlacementMode,
} from './autoPlacementApi'
import type { MiniDrcConfig, MiniDrcReport, MiniDrcRuleId } from './drc/miniDrcEngine'
import './styles/auto-placement.css'

export type AutoPlacementDockTab = 'candidates' | 'drc' | 'corpus'

interface AutoPlacementDockProps {
  open: boolean
  onClose: () => void
  fpVersionId: string
  scene: FloorplanScene
  overrides: Map<string, MacroOverride>
  userBlockages: readonly EditableBlockage[]
  canWrite: boolean
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  activeTab: AutoPlacementDockTab
  onActiveTabChange: (tab: AutoPlacementDockTab) => void
  drcReport: MiniDrcReport | null
  drcRunning: boolean
  drcConfig: MiniDrcConfig
  onDrcConfigChange: (next: MiniDrcConfig) => void
  showDrcOverlay: boolean
  onShowDrcOverlayChange: (v: boolean) => void
  activeJob: AutoPlacementJobRecord | null
  onActiveJobChange: (job: AutoPlacementJobRecord | null) => void
  selectedCandidateId: string | null
  onSelectCandidateId: (candId: string | null) => void
  onApplyCandidate: (cand: AutoPlacementCandidate) => void
  onFocusBbox?: (bbox: [number, number, number, number]) => void
  onDownloadCleanSlateTcl: (format: 'innovus' | 'icc2', cleanSlate: boolean) => void
  onProposalSaved?: () => void
}

const RULE_LABELS: Record<MiniDrcRuleId, string> = {
  legality_containment: '경계 이탈 (Containment)',
  legality_overlap: '매크로/Halo 겹침',
  legality_blockage: 'Hard Blockage 침범',
  channel_width: '좁은 채널 폭',
  pocket_notch: '포켓 / 노치',
  halo_io_keepout: 'Halo / I/O 여유 공간',
  pdn_grid_snap: 'PDN 전력 격자 정렬',
}

function ScoreBar({ label, value }: { label: string; value: number }) {
  const pct = Math.max(0, Math.min(100, Math.round(value * 100)))
  const tone = pct >= 85 ? 'is-good' : pct >= 65 ? 'is-warn' : 'is-bad'
  return (
    <div className="fp-ap-score-row">
      <span className="fp-ap-score-lbl">{label}</span>
      <div className="fp-ap-score-track">
        <div className={`fp-ap-score-fill ${tone}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="fp-ap-score-val">{value.toFixed(2)}</span>
    </div>
  )
}

export function AutoPlacementDock({
  open,
  onClose,
  fpVersionId,
  scene,
  overrides,
  userBlockages,
  canWrite,
  authRequest,
  activeTab,
  onActiveTabChange,
  drcReport,
  drcRunning,
  drcConfig,
  onDrcConfigChange,
  showDrcOverlay,
  onShowDrcOverlayChange,
  activeJob,
  onActiveJobChange,
  selectedCandidateId,
  onSelectCandidateId,
  onApplyCandidate,
  onFocusBbox,
  onDownloadCleanSlateTcl,
  onProposalSaved,
}: AutoPlacementDockProps) {
  const [inputStatus, setInputStatus] = useState<AutoPlacementInputStatus | null>(null)
  const [recentJobs, setRecentJobs] = useState<AutoPlacementJobRecord[]>([])
  const [decisions, setDecisions] = useState<AutoPlacementDecisionRecord[]>([])
  const [mode, setMode] = useState<AutoPlacementMode>('clean_slate_re_floorplan')
  const [ignoreExistingCells, setIgnoreExistingCells] = useState(true)
  const [targetUtil, setTargetUtil] = useState(0.65)
  const [haloUm, setHaloUm] = useState(3.0)
  const [channelUm, setChannelUm] = useState(20.0)
  const [pdnSnap, setPdnSnap] = useState(true)
  const [respectBlockages, setRespectBlockages] = useState(false)
  const [enableLlm, setEnableLlm] = useState(true)
  const [enableGwtw, setEnableGwtw] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // Confirmation & Corpus state
  const [decisionTitle, setDecisionTitle] = useState('')
  const [approvalReason, setApprovalReason] = useState('')
  const [applicability, setApplicability] = useState('')
  const [corpusEnabled, setCorpusEnabled] = useState(true)
  const [savingDecision, setSavingDecision] = useState(false)
  const [decisionSuccess, setDecisionSuccess] = useState<string | null>(null)

  // P&R Feedback inline form per decision
  const [pnrTargetId, setPnrTargetId] = useState<string | null>(null)
  const [pnrTool, setPnrTool] = useState('innovus')
  const [pnrWl, setPnrWl] = useState('')
  const [pnrWns, setPnrWns] = useState('')
  const [pnrTns, setPnrTns] = useState('')
  const [pnrDrc, setPnrDrc] = useState('')
  const [pnrNotes, setPnrNotes] = useState('')
  const [savingPnr, setSavingPnr] = useState(false)

  const lockedMacros = useMemo(() => {
    const out: Array<{ inst_name: string; llx: number; lly: number; orient: Orient; halo_um: [number, number, number, number] }> = []
    for (const m of scene.macros) {
      const ov = overrides.get(m.inst_name)
      if (ov?.locked && !ov.unplaced) {
        out.push({
          inst_name: m.inst_name,
          llx: ov.llx,
          lly: ov.lly,
          orient: ov.orient,
          halo_um: ov.halo_um ?? m.halo_um,
        })
      }
    }
    return out
  }, [scene, overrides])

  // Load input status, recent jobs, and decisions when dock opens
  useEffect(() => {
    if (!open || !fpVersionId) return
    let cancelled = false
    Promise.allSettled([
      fetchAutoPlacementInputStatus(authRequest, fpVersionId),
      fetchAutoPlacementJobs(authRequest, fpVersionId),
      fetchAutoPlacementDecisions(authRequest, fpVersionId),
    ]).then(([stRes, jobsRes, decRes]) => {
      if (cancelled) return
      if (stRes.status === 'fulfilled') {
        setInputStatus(stRes.value)
        const px = stRes.value.summary?.pdn_snap_pitch_x_um
        const py = stRes.value.summary?.pdn_snap_pitch_y_um
        if ((px || py) && !drcConfig.pdn) {
          onDrcConfigChange({ ...drcConfig, pdn: { pitchXUm: px ?? null, pitchYUm: py ?? null, offsetXUm: 0, offsetYUm: 0 } })
        }
      }
      if (jobsRes.status === 'fulfilled') {
        setRecentJobs(jobsRes.value.jobs || [])
        if (!activeJob && jobsRes.value.jobs?.length) {
          const latest = jobsRes.value.jobs[0]
          fetchAutoPlacementJob(authRequest, latest.job_id)
            .then(full => { if (!cancelled) onActiveJobChange(full) })
            .catch(() => {})
        }
      }
      if (decRes.status === 'fulfilled') {
        setDecisions(decRes.value.decisions || [])
      }
    })
    return () => { cancelled = true }
  }, [open, fpVersionId])

  // Poll active job while queued/running/reviewing
  useEffect(() => {
    if (!open || !activeJob) return
    if (!['queued', 'running', 'reviewing'].includes(activeJob.status)) return
    const timer = window.setInterval(() => {
      fetchAutoPlacementJob(authRequest, activeJob.job_id)
        .then(updated => {
          onActiveJobChange(updated)
          if (updated.status === 'completed' && updated.result?.candidates?.length) {
            const recId = updated.result.llm_review_summary?.recommended_candidate_id || updated.result.candidates[0].candidate_id
            onSelectCandidateId(recId)
          }
        })
        .catch(() => {})
    }, 1500)
    return () => window.clearInterval(timer)
  }, [open, activeJob?.job_id, activeJob?.status])

  if (!open) return null

  const candidates = activeJob?.result?.candidates ?? []
  const selectedCand = candidates.find(c => c.candidate_id === selectedCandidateId) ?? candidates[0] ?? null

  async function handleRunJob() {
    setErrorMsg(null)
    setSubmitting(true)
    try {
      const resolvedBlockages = respectBlockages
        ? resolveEffectiveBlockages(scene.regions, userBlockages).active
            .filter(b => b.kind === 'blockage' && b.points.length >= 3)
            .map(b => {
              let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
              for (const [px, py] of b.points) {
                if (px < x0) x0 = px
                if (py < y0) y0 = py
                if (px > x1) x1 = px
                if (py > y1) y1 = py
              }
              return {
                name: b.name,
                kind: 'hard' as const,
                bbox: [x0, y0, x1, y1],
                max_density_pct: b.max_density_pct ?? null,
              }
            })
        : []
      const job = await submitAutoPlacementJob(authRequest, fpVersionId, {
        mode,
        ignore_existing_cells: ignoreExistingCells,
        locked_macros: lockedMacros,
        blockages: resolvedBlockages,
        respect_blockages: respectBlockages,
        override_canvas_blockages: true,
        target_util: targetUtil,
        halo_um: haloUm,
        channel_um: channelUm,
        pdn_snap: pdnSnap,
        candidate_count: 3,
        enable_llm_review: enableLlm,
        enable_gwtw: enableGwtw,
        llm_rounds: enableGwtw ? 2 : 1,
      })
      onActiveJobChange(job)
      setRecentJobs(prev => [job, ...prev.filter(j => j.job_id !== job.job_id)])
      onActiveTabChange('candidates')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '자동 배치 작업 제출에 실패했습니다.')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleSaveDecision() {
    setErrorMsg(null)
    setDecisionSuccess(null)
    setSavingDecision(true)
    try {
      const ovList: MacroOverride[] = scene.macros.map(m => {
        const ov = overrides.get(m.inst_name)
        return ov ?? {
          inst_name: m.inst_name,
          llx: m.llx,
          lly: m.lly,
          orient: m.orient,
          halo_um: m.halo_um,
          locked: false,
          unplaced: false,
        }
      })
      const saved = await saveAutoPlacementDecision(authRequest, fpVersionId, {
        job_id: activeJob?.job_id ?? null,
        selected_candidate_id: selectedCand?.candidate_id ?? '',
        title: decisionTitle.trim() || `${selectedCand?.label || 'Macro Placement'} 확정안`,
        overrides: ovList,
        human_edits: [],
        approval_reason: approvalReason.trim(),
        applicability_conditions: applicability.trim(),
        is_corpus_enabled: corpusEnabled,
        create_proposal: true,
      })
      setDecisions(prev => [saved, ...prev])
      setDecisionTitle('')
      setApprovalReason('')
      setApplicability('')
      setDecisionSuccess(corpusEnabled ? '확정안 저장 + 사례 코퍼스에 등록되었습니다.' : '확정안이 저장되었습니다.')
      onProposalSaved?.()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '확정안 저장에 실패했습니다.')
    } finally {
      setSavingDecision(false)
    }
  }

  async function handleSavePnrFeedback(decisionId: string) {
    setSavingPnr(true)
    setErrorMsg(null)
    try {
      const updated = await recordAutoPlacementPnrFeedback(authRequest, decisionId, {
        eda_tool: pnrTool,
        stage: 'route',
        routed_wl_um: pnrWl ? Number(pnrWl) : null,
        wns_ns: pnrWns ? Number(pnrWns) : null,
        tns_ns: pnrTns ? Number(pnrTns) : null,
        post_route_drc: pnrDrc ? Number(pnrDrc) : null,
        notes: pnrNotes.trim(),
      })
      setDecisions(prev => prev.map(d => d.decision_id === decisionId ? { ...d, ...updated } : d))
      setPnrTargetId(null)
      setPnrWl('')
      setPnrWns('')
      setPnrTns('')
      setPnrDrc('')
      setPnrNotes('')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'P&R 피드백 기록에 실패했습니다.')
    } finally {
      setSavingPnr(false)
    }
  }

  return (
    <aside className="fp-ap-dock" aria-label="자동 배치 · 브라우저 간이 DRC · 확정 코퍼스">
      <header className="fp-ap-header">
        <div className="fp-ap-title">
          <Cpu size={15} />
          <span>자동 배치 & 간이 DRC</span>
          {drcReport && (
            <Badge variant={drcReport.errorCount > 0 ? 'destructive' : drcReport.warningCount > 0 ? 'secondary' : 'default'}>
              {drcReport.errorCount > 0 ? `DRC 오류 ${drcReport.errorCount}` : drcReport.warningCount > 0 ? `경고 ${drcReport.warningCount}` : 'DRC PASS'}
            </Badge>
          )}
        </div>
        <div className="fp-ap-header-actions">
          <button
            type="button"
            className={`fp-ap-icon-btn${showDrcOverlay ? ' is-active' : ''}`}
            title="캔버스에 브라우저 간이 DRC 위반 하이라이트 표시"
            onClick={() => onShowDrcOverlayChange(!showDrcOverlay)}
          >
            {showDrcOverlay ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
          <button type="button" className="fp-ap-icon-btn" title="닫기" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </header>

      <nav className="fp-ap-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={activeTab === 'candidates'} className={activeTab === 'candidates' ? 'is-active' : ''} onClick={() => onActiveTabChange('candidates')}>
          <Sparkles size={13} />다중 후보안 ({candidates.length})
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'drc'} className={activeTab === 'drc' ? 'is-active' : ''} onClick={() => onActiveTabChange('drc')}>
          <ShieldAlert size={13} />간이 DRC {drcReport ? `(${drcReport.errorCount}/${drcReport.warningCount})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'corpus'} className={activeTab === 'corpus' ? 'is-active' : ''} onClick={() => onActiveTabChange('corpus')}>
          <History size={13} />확정 · P&R ({decisions.length})
        </button>
      </nav>

      {errorMsg && <div className="fp-ap-alert is-error">{errorMsg}</div>}
      {decisionSuccess && <div className="fp-ap-alert is-ok">{decisionSuccess}</div>}

      <div className="fp-ap-body">
        {activeTab === 'candidates' && (
          <div className="fp-ap-section">
            <div className="fp-ap-meta-strip">
              <span>
                입력 팩: <b>{inputStatus?.available ? 'DAFPOPT1 적재됨' : 'Scene 합성 폴백'}</b>
              </span>
              <span><Lock size={11} /> 잠금 매크로 <b>{lockedMacros.length}</b>개 유지</span>
            </div>

            <div className="fp-ap-form-grid">
              <label>
                <span>실행 모드</span>
                <select value={mode} onChange={e => setMode(e.target.value as AutoPlacementMode)}>
                  <option value="clean_slate_re_floorplan">Clean-Slate (기존 셀 무시)</option>
                  <option value="macro_place">Macro Place (F/F 미배치 통합)</option>
                  <option value="top_partition">Top Sub-block Partitioning</option>
                </select>
              </label>
              <label>
                <span>목표 Util</span>
                <input type="number" step={0.05} min={0.25} max={0.95} value={targetUtil} onChange={e => setTargetUtil(Number(e.target.value))} />
              </label>
              <label>
                <span>Halo (µm)</span>
                <input type="number" step={0.5} min={0} max={20} value={haloUm} onChange={e => setHaloUm(Number(e.target.value))} />
              </label>
              <label>
                <span>최소 채널 (µm)</span>
                <input type="number" step={2} min={4} max={100} value={channelUm} onChange={e => setChannelUm(Number(e.target.value))} />
              </label>
            </div>

            <div className="fp-ap-checks">
              <label><input type="checkbox" checked={ignoreExistingCells} onChange={e => setIgnoreExistingCells(e.target.checked)} /> 기존 셀 좌표 무시 (`Unplace`)</label>
              <label><input type="checkbox" checked={pdnSnap} onChange={e => setPdnSnap(e.target.checked)} /> PDN 격자 스냅</label>
              <label title="기본 해제: 기존 Hard Blockage는 표준셀 배치 금지용이므로 매크로 자동 배치 시 무시합니다. 체크하면 Hard Blockage를 회피합니다.">
                <input
                  type="checkbox"
                  checked={respectBlockages}
                  onChange={e => {
                    const nextVal = e.target.checked
                    setRespectBlockages(nextVal)
                    onDrcConfigChange({ ...drcConfig, respectBlockages: nextVal })
                  }}
                /> Hard Blockage 회피
              </label>
              <label><input type="checkbox" checked={enableLlm} onChange={e => setEnableLlm(e.target.checked)} /> 텍스트 LLM 검수</label>
              <label><input type="checkbox" checked={enableGwtw} disabled={!enableLlm} onChange={e => setEnableGwtw(e.target.checked)} /> GWTW 토너먼트</label>
            </div>

            <div className="fp-ap-run-row">
              <Button size="sm" disabled={!canWrite || submitting} onClick={handleRunJob}>
                {submitting ? <RefreshCw size={13} className="animate-spin" /> : <Play size={13} />}
                {lockedMacros.length > 0 ? '잠금 유지 재탐색 실행' : '다중 후보안 자동 배치 실행'}
              </Button>
              {activeJob && ['queued', 'running', 'reviewing'].includes(activeJob.status) && (
                <span className="fp-ap-progress">
                  {activeJob.progress_stage || activeJob.status} ({activeJob.progress_pct ?? 0}%)
                  {activeJob.eta_seconds ? ` · ETA ${activeJob.eta_seconds}s` : ''}
                </span>
              )}
            </div>

            {recentJobs.length > 1 && (
              <div className="fp-ap-job-picker">
                <span>최근 실행:</span>
                <select
                  value={activeJob?.job_id || ''}
                  onChange={e => {
                    const id = e.target.value
                    if (!id) return
                    fetchAutoPlacementJob(authRequest, id).then(onActiveJobChange).catch(() => {})
                  }}
                >
                  {recentJobs.map(j => (
                    <option key={j.job_id} value={j.job_id}>
                      {j.mode} · {j.status} ({j.candidate_count ?? 0}안)
                    </option>
                  ))}
                </select>
              </div>
            )}

            {candidates.length === 0 ? (
              activeJob?.status === 'completed' && activeJob.result?.llm_review_summary?.critique_summary ? (
                <div className="fp-ap-alert is-error">
                  {activeJob.result.llm_review_summary.critique_summary}
                </div>
              ) : (
                <div className="fp-ap-empty">
                  아직 생성된 다중 후보안이 없습니다. 위 버튼으로 Hier-RTLMP + Rayon SA 기반 2~3개 후보안을 생성해 비교하세요.
                </div>
              )
            ) : (
              <div className="fp-ap-cand-list">
                {candidates.map(cand => {
                  const isSel = cand.candidate_id === (selectedCand?.candidate_id)
                  const sc = cand.human_likeness_scores
                  const pm = cand.proxy_metrics
                  return (
                    <div key={cand.candidate_id} className={`fp-ap-cand-card${isSel ? ' is-selected' : ''}`} onClick={() => onSelectCandidateId(cand.candidate_id)}>
                      <div className="fp-ap-cand-head">
                        <div>
                          <b>{cand.label}</b>
                          <div className="fp-ap-cand-sub">
                            {cand.legality_check.passed ? (
                              <span className="is-pass"><CheckCircle2 size={12} /> Legality 100%</span>
                            ) : (
                              <span className="is-fail"><AlertTriangle size={12} /> 불법 {cand.legality_check.out_of_bounds.length + cand.legality_check.overlaps.length}건</span>
                            )}
                            {cand.llm_review?.recommended && <Badge variant="default">AI 추천</Badge>}
                          </div>
                        </div>
                        <span className="fp-ap-comp-badge">{(sc.composite_score * 100).toFixed(0)}점</span>
                      </div>

                      <div className="fp-ap-scores">
                        <ScoreBar label="Notch" value={sc.notch_score} />
                        <ScoreBar label="Whitespace" value={sc.whitespace_score} />
                        <ScoreBar label="Pocket" value={sc.pocket_score} />
                        <ScoreBar label="Alignment" value={sc.alignment_score} />
                      </div>

                      <div className="fp-ap-proxy-row">
                        <span>HPWL <b>{Math.round(pm.weighted_hpwl_um).toLocaleString()}µm</b></span>
                        <span>코어 여백 <b>{pm.core_open_pct.toFixed(1)}%</b></span>
                        <span>Pin Facing <b>{pm.pin_facing_pct.toFixed(0)}%</b></span>
                      </div>

                      <p className="fp-ap-rationale">{cand.llm_review?.critique_summary || cand.rationale_summary}</p>

                      <div className="fp-ap-cand-actions">
                        <Button
                          size="sm"
                          variant={isSel ? 'default' : 'outline'}
                          disabled={!cand.legality_check.passed}
                          title={cand.legality_check.passed ? undefined : 'Die 경계 내 전체 합법 배치를 만족하는 후보안만 적용 가능합니다'}
                          onClick={e => {
                            e.stopPropagation()
                            onSelectCandidateId(cand.candidate_id)
                            onApplyCandidate(cand)
                          }}
                        >
                          샌드박스 미리보기 적용
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!cand.legality_check.passed}
                          title={cand.legality_check.passed ? undefined : '합법 배치를 만족하는 후보안만 확정 저장할 수 있습니다'}
                          onClick={e => {
                            e.stopPropagation()
                            onSelectCandidateId(cand.candidate_id)
                            onApplyCandidate(cand)
                            onActiveTabChange('corpus')
                          }}
                        >
                          <Save size={12} />확정 저장
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            <div className="fp-ap-tcl-bar">
              <span>Clean-Slate Tcl (`unplace → place_design`):</span>
              <div className="fp-ap-tcl-btns">
                <Button size="sm" variant="outline" onClick={() => onDownloadCleanSlateTcl('innovus', true)}>
                  <Download size={12} />Innovus Clean-Slate
                </Button>
                <Button size="sm" variant="outline" onClick={() => onDownloadCleanSlateTcl('icc2', true)}>
                  <Download size={12} />ICC2 Clean-Slate
                </Button>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'drc' && (
          <div className="fp-ap-section">
            <div className="fp-ap-drc-notice">
              브라우저 Web Worker 실시간 기하 간이 DRC (사용자 CPU/RAM 실행 · OpenROAD 글로벌 라우팅 불필요).
              {drcRunning ? ' 계산 중…' : drcReport ? ` (${drcReport.elapsedMs}ms)` : ''}
            </div>

            <div className="fp-ap-form-grid">
              <label>
                <span>최소 채널 (µm)</span>
                <input
                  type="number"
                  min={4}
                  max={100}
                  value={drcConfig.minChannelUm}
                  onChange={e => onDrcConfigChange({ ...drcConfig, minChannelUm: Number(e.target.value) || 15 })}
                />
              </label>
              <label>
                <span>최소 Halo (µm)</span>
                <input
                  type="number"
                  step={0.5}
                  min={0}
                  max={20}
                  value={drcConfig.minHaloUm}
                  onChange={e => onDrcConfigChange({ ...drcConfig, minHaloUm: Number(e.target.value) || 0 })}
                />
              </label>
              <label>
                <span>PDN Pitch X (µm)</span>
                <input
                  type="number"
                  step={1}
                  min={0}
                  placeholder="없음"
                  value={drcConfig.pdn?.pitchXUm ?? ''}
                  onChange={e => {
                    const v = e.target.value ? Number(e.target.value) : null
                    onDrcConfigChange({ ...drcConfig, pdn: { ...(drcConfig.pdn || {}), pitchXUm: v } })
                  }}
                />
              </label>
              <label>
                <span>PDN Pitch Y (µm)</span>
                <input
                  type="number"
                  step={1}
                  min={0}
                  placeholder="없음"
                  value={drcConfig.pdn?.pitchYUm ?? ''}
                  onChange={e => {
                    const v = e.target.value ? Number(e.target.value) : null
                    onDrcConfigChange({ ...drcConfig, pdn: { ...(drcConfig.pdn || {}), pitchYUm: v } })
                  }}
                />
              </label>
            </div>
            <div className="fp-ap-checks">
              <label title="기본 해제: 기존 DEF Hard Blockage는 표준셀 배치 금지용이므로 매크로 간이 DRC 오류로 보지 않습니다.">
                <input
                  type="checkbox"
                  checked={Boolean(drcConfig.respectBlockages)}
                  onChange={e => {
                    const nextVal = e.target.checked
                    setRespectBlockages(nextVal)
                    onDrcConfigChange({ ...drcConfig, respectBlockages: nextVal })
                  }}
                /> Hard Blockage 침범 검사 포함
              </label>
            </div>

            {drcReport && (
              <>
                <div className="fp-ap-scores">
                  <ScoreBar label="Notch" value={drcReport.scores.notchScore} />
                  <ScoreBar label="Whitespace" value={drcReport.scores.whitespaceScore} />
                  <ScoreBar label="Pocket" value={drcReport.scores.pocketScore} />
                  <ScoreBar label="Alignment" value={drcReport.scores.alignmentScore} />
                </div>

                <div className="fp-ap-rule-grid">
                  {(Object.keys(RULE_LABELS) as MiniDrcRuleId[]).map(rule => (
                    <div key={rule} className={`fp-ap-rule-pill${drcReport.countsByRule[rule] > 0 ? ' is-hit' : ''}`}>
                      <span>{RULE_LABELS[rule]}</span>
                      <b>{drcReport.countsByRule[rule]}</b>
                    </div>
                  ))}
                </div>

                <div className="fp-ap-viol-list">
                  {drcReport.violations.length === 0 ? (
                    <div className="fp-ap-empty">기하학적 간이 DRC 위반이 0건입니다.</div>
                  ) : (
                    drcReport.violations.slice(0, 60).map(v => (
                      <button
                        key={v.id}
                        type="button"
                        className={`fp-ap-viol-item is-${v.severity}`}
                        onClick={() => onFocusBbox?.(v.bbox)}
                      >
                        <span className="fp-ap-viol-tag">{RULE_LABELS[v.rule]}</span>
                        <span className="fp-ap-viol-msg">{v.message}</span>
                      </button>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === 'corpus' && (
          <div className="fp-ap-section">
            {canWrite && (
              <div className="fp-ap-confirm-box">
                <h4>현재 배치 확정 & 사례 코퍼스 등록</h4>
                <input
                  type="text"
                  placeholder="확정 제안안 제목 (예: rev3 Clean-Slate SRAM 정렬안)"
                  value={decisionTitle}
                  onChange={e => setDecisionTitle(e.target.value)}
                />
                <textarea
                  rows={2}
                  placeholder="채택 및 수동 수정 사유 (다음 블록/ECO AI 판단 근거로 활용)"
                  value={approvalReason}
                  onChange={e => setApprovalReason(e.target.value)}
                />
                <input
                  type="text"
                  placeholder="적용 조건 (예: 고밀도 SRAM 블록, 좌측 AXI 버스 집중 시)"
                  value={applicability}
                  onChange={e => setApplicability(e.target.value)}
                />
                <label className="fp-ap-corpus-toggle">
                  <input type="checkbox" checked={corpusEnabled} onChange={e => setCorpusEnabled(e.target.checked)} />
                  <span>지식 코퍼스 재사용 스위치 활성화 (`is_corpus_enabled`)</span>
                </label>
                <Button size="sm" disabled={savingDecision} onClick={handleSaveDecision}>
                  <Save size={13} /><StableLabel reserve="제안안 확정 저장">{savingDecision ? '저장 중…' : '제안안 확정 저장'}</StableLabel>
                </Button>
              </div>
            )}

            <div className="fp-ap-dec-list">
              <h4>확정 이력 & 사내 EDA P&R 피드백</h4>
              {decisions.length === 0 ? (
                <div className="fp-ap-empty">저장된 확정안/P&R 피드백 이력이 아직 없습니다.</div>
              ) : (
                decisions.map(d => (
                  <div key={d.decision_id} className="fp-ap-dec-card">
                    <div className="fp-ap-dec-head">
                      <b>{d.title || `결정 ${d.decision_id.slice(0, 8)}`}</b>
                      <div className="fp-ap-dec-badges">
                        {d.is_corpus_enabled && <Badge variant="default">코퍼스 활성</Badge>}
                        <Badge variant={d.pnr_feedback ? 'secondary' : 'outline'}>
                          {d.pnr_feedback ? 'P&R 기록됨' : 'P&R 대기'}
                        </Badge>
                      </div>
                    </div>
                    {d.approval_reason && <p className="fp-ap-rationale">{d.approval_reason}</p>}
                    {d.pnr_feedback && (
                      <div className="fp-ap-pnr-metrics">
                        <span>WL: <b>{d.pnr_feedback.routed_wl_um ?? '-'}</b></span>
                        <span>WNS: <b>{d.pnr_feedback.wns_ns ?? '-'}ns</b></span>
                        <span>TNS: <b>{d.pnr_feedback.tns_ns ?? '-'}ns</b></span>
                        <span>DRC: <b>{d.pnr_feedback.post_route_drc ?? '-'}</b></span>
                      </div>
                    )}
                    {canWrite && pnrTargetId !== d.decision_id && (
                      <Button size="sm" variant="outline" onClick={() => setPnrTargetId(d.decision_id)}>
                        P&R 결과 역기록
                      </Button>
                    )}
                    {pnrTargetId === d.decision_id && (
                      <div className="fp-ap-pnr-form">
                        <div className="fp-ap-form-grid">
                          <label><span>EDA 툴</span><input value={pnrTool} onChange={e => setPnrTool(e.target.value)} /></label>
                          <label><span>Routed WL (µm)</span><input type="number" value={pnrWl} onChange={e => setPnrWl(e.target.value)} /></label>
                          <label><span>WNS (ns)</span><input type="number" step={0.01} value={pnrWns} onChange={e => setPnrWns(e.target.value)} /></label>
                          <label><span>TNS (ns)</span><input type="number" step={0.1} value={pnrTns} onChange={e => setPnrTns(e.target.value)} /></label>
                          <label><span>Post-Route DRC</span><input type="number" value={pnrDrc} onChange={e => setPnrDrc(e.target.value)} /></label>
                        </div>
                        <input placeholder="P&R 메모" value={pnrNotes} onChange={e => setPnrNotes(e.target.value)} />
                        <div className="fp-ap-cand-actions">
                          <Button size="sm" disabled={savingPnr} onClick={() => handleSavePnrFeedback(d.decision_id)}>기록 저장</Button>
                          <Button size="sm" variant="outline" onClick={() => setPnrTargetId(null)}>취소</Button>
                        </div>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      <footer className="fp-ap-footer">
        <span>8방향 매핑 동기화: {Object.entries(DEF_TO_ICC2).map(([k, v]) => `${k}=${v}`).slice(0, 4).join(' · ')} ({Object.keys(OPENROAD_TO_DEF).length / 2}종)</span>
      </footer>
    </aside>
  )
}
