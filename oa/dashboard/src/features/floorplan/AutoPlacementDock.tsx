import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  History,
  Image as ImageIcon,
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
import type { OaFloorplanModelsResponse } from './AiCommandBarShell'
import { resolveEffectiveBlockages } from './canvas/blockageModel'
import {
  buildGoldenPlaybookAndLoo,
  fetchAutoPlacementDecisions,
  fetchAutoPlacementInputStatus,
  fetchAutoPlacementJob,
  fetchAutoPlacementJobs,
  fetchGoldenPoolSummary,
  recordAutoPlacementPnrFeedback,
  registerGoldenFpVersion,
  saveAutoPlacementDecision,
  submitAutoPlacementJob,
  type AutoPlacementCandidate,
  type AutoPlacementDecisionRecord,
  type AutoPlacementInputStatus,
  type AutoPlacementJobRecord,
  type AutoPlacementMode,
  type GoldenPoolSummaryResponse,
} from './autoPlacementApi'
import type { MiniDrcConfig, MiniDrcReport, MiniDrcRuleId } from './drc/miniDrcEngine'
import './styles/auto-placement.css'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'
import { drcMessage } from './drc/drcMessage'

export type AutoPlacementDockTab = 'candidates' | 'golden' | 'drc' | 'corpus'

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
  goldenPoolSummary?: GoldenPoolSummaryResponse | null
  onGoldenPoolSummaryChange?: (summary: GoldenPoolSummaryResponse | null) => void
  onApplyCandidate: (cand: AutoPlacementCandidate) => void
  onFocusBbox?: (bbox: [number, number, number, number]) => void
  onDownloadCleanSlateTcl: (format: 'innovus' | 'icc2', cleanSlate: boolean) => void
  onProposalSaved?: () => void
}

const RULE_LABELS: Record<MiniDrcRuleId, string> = {
  get legality_containment() { return i18n.t('경계 이탈 (Containment)') },
  get legality_overlap() { return i18n.t('매크로/Halo 겹침') },
  get legality_blockage() { return i18n.t('Hard Blockage 침범') },
  get channel_width() { return i18n.t('좁은 채널 폭') },
  get pocket_notch() { return i18n.t('포켓 / 노치') },
  get halo_io_keepout() { return i18n.t('Halo / I/O 여유 공간') },
  get pdn_grid_snap() { return i18n.t('PDN 전력 격자 정렬') },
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
  goldenPoolSummary,
  onGoldenPoolSummaryChange,
  onApplyCandidate,
  onFocusBbox,
  onDownloadCleanSlateTcl,
  onProposalSaved,
}: AutoPlacementDockProps) {
  const { t } = useTranslation()
  const [inputStatus, setInputStatus] = useState<AutoPlacementInputStatus | null>(null)
  const [recentJobs, setRecentJobs] = useState<AutoPlacementJobRecord[]>([])
  const [decisions, setDecisions] = useState<AutoPlacementDecisionRecord[]>([])
  const [modelsInfo, setModelsInfo] = useState<OaFloorplanModelsResponse | null>(null)
  const [localGoldenPool, setLocalGoldenPool] = useState<GoldenPoolSummaryResponse | null>(null)

  const [mode, setMode] = useState<AutoPlacementMode>('clean_slate_re_floorplan')
  const [ignoreExistingCells, setIgnoreExistingCells] = useState(true)
  const [targetUtil, setTargetUtil] = useState(0.65)
  const [haloUm, setHaloUm] = useState(3.0)
  const [channelUm, setChannelUm] = useState(20.0)
  const [pdnSnap, setPdnSnap] = useState(true)
  const [respectBlockages, setRespectBlockages] = useState(false)
  const [forbidSramRot90, setForbidSramRot90] = useState(true)
  const [forbidAnalogOrientChange, setForbidAnalogOrientChange] = useState(true)
  const [useGoldenPool, setUseGoldenPool] = useState(true)
  const [enableLlm, setEnableLlm] = useState(true)
  const [enableGwtw, setEnableGwtw] = useState(false)
  const [llmRounds, setLlmRounds] = useState(3)
  const [imagePackingMode, setImagePackingMode] = useState<'auto' | 'multi' | 'composite'>('auto')
  const [vlmConnectionId, setVlmConnectionId] = useState('')
  const [vlmModelId, setVlmModelId] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // Golden · Playbook · LOO state
  const [goldenNote, setGoldenNote] = useState('')
  const [goldenProjectFilter, setGoldenProjectFilter] = useState('')
  const [savingGolden, setSavingGolden] = useState(false)
  const [runningLoo, setRunningLoo] = useState(false)
  const [goldenSuccess, setGoldenSuccess] = useState<string | null>(null)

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

  const goldenPool = goldenPoolSummary ?? localGoldenPool
  const setGoldenPool = (next: GoldenPoolSummaryResponse | null) => {
    setLocalGoldenPool(next)
    onGoldenPoolSummaryChange?.(next)
  }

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

  const selectedConn = useMemo(
    () => (modelsInfo?.connections || []).find(c => c.id === vlmConnectionId) || null,
    [modelsInfo, vlmConnectionId],
  )

  const modelOptions = useMemo(() => {
    if (selectedConn) {
      const list = selectedConn.models?.length ? selectedConn.models : (selectedConn.model ? [selectedConn.model] : [])
      return Array.from(new Set(list.filter(Boolean)))
    }
    if (modelsInfo?.legacy_models?.length) {
      return modelsInfo.legacy_models
    }
    return []
  }, [selectedConn, modelsInfo])

  const currentGoldenItem = useMemo(
    () => (goldenPool?.golden_fps || []).find(it => it.fp_version_id === fpVersionId) || null,
    [goldenPool, fpVersionId],
  )

  const availableProjects = useMemo(() => {
    const set = new Set<string>()
    for (const it of goldenPool?.golden_fps || []) {
      if (it.project_id) set.add(it.project_id)
    }
    return Array.from(set).sort()
  }, [goldenPool])

  // Load input status, recent jobs, decisions, AI models, and Golden pool when dock opens
  useEffect(() => {
    if (!open || !fpVersionId) return
    let cancelled = false
    Promise.allSettled([
      fetchAutoPlacementInputStatus(authRequest, fpVersionId),
      fetchAutoPlacementJobs(authRequest, fpVersionId),
      fetchAutoPlacementDecisions(authRequest, fpVersionId),
      authRequest<OaFloorplanModelsResponse>('/api/floorplan/ai/models'),
      fetchGoldenPoolSummary(authRequest, { projectFilter: goldenProjectFilter || null }),
    ]).then(([stRes, jobsRes, decRes, modRes, goldRes]) => {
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
      if (modRes.status === 'fulfilled') {
        setModelsInfo(modRes.value)
      }
      if (goldRes.status === 'fulfilled') {
        setGoldenPool(goldRes.value)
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
  const reviewSum = activeJob?.result?.llm_review_summary

  async function refreshGoldenPool(projFilter: string) {
    try {
      const next = await fetchGoldenPoolSummary(authRequest, { projectFilter: projFilter || null })
      setGoldenPool(next)
    } catch {
      // ignore transient error
    }
  }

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
        llm_rounds: llmRounds,
        forbid_sram_rot90: forbidSramRot90,
        forbid_analog_orient_change: forbidAnalogOrientChange,
        use_golden_pool: useGoldenPool,
        golden_project_filter: goldenProjectFilter,
        image_packing_mode: imagePackingMode,
        ...(vlmConnectionId ? { vlm_connection_id: vlmConnectionId } : {}),
        ...(vlmModelId ? { vlm_model_id: vlmModelId } : {}),
      })
      onActiveJobChange(job)
      setRecentJobs(prev => [job, ...prev.filter(j => j.job_id !== job.job_id)])
      onActiveTabChange('candidates')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('자동 배치 작업 제출에 실패했습니다.'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleToggleGolden(enabled: boolean) {
    setErrorMsg(null)
    setGoldenSuccess(null)
    setSavingGolden(true)
    try {
      await registerGoldenFpVersion(authRequest, fpVersionId, {
        enabled,
        note: goldenNote.trim(),
      })
      await refreshGoldenPool(goldenProjectFilter)
      setGoldenNote('')
      setGoldenSuccess(enabled ? t('현재 FP를 Golden 풀에 등록하고 B2B/Pin/Congestion 프로파일을 즉시 추출했습니다.') : t('현재 FP를 Golden 풀에서 해제했습니다.'))
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('Golden FP 등록 처리에 실패했습니다.'))
    } finally {
      setSavingGolden(false)
    }
  }

  async function handleBuildPlaybookAndLoo() {
    setErrorMsg(null)
    setGoldenSuccess(null)
    setRunningLoo(true)
    try {
      const res = await buildGoldenPlaybookAndLoo(authRequest, {
        project_filter: goldenProjectFilter || null,
        vlm_connection_id: vlmConnectionId || null,
        vlm_model_id: vlmModelId || null,
        image_packing_mode: imagePackingMode,
        enable_vlm: enableLlm,
      })
      await refreshGoldenPool(goldenProjectFilter)
      setGoldenSuccess(
        t('팀 Playbook 귀납(규칙 {{count}}개) + LOO 검증 완료: Legality {{legalPassCount}}/{{totalCases}} ({{legalPassRatePct}}%) · B2B {{avgB2bRegularity}}% · Open-Pin {{avgPinOpenPct}}%', { count: res.playbook.rules.length, legalPassCount: res.loo_report.legal_pass_count, totalCases: res.loo_report.total_cases, legalPassRatePct: res.loo_report.legal_pass_rate_pct.toFixed(0), avgB2bRegularity: (res.loo_report.avg_b2b_regularity * 100).toFixed(0), avgPinOpenPct: res.loo_report.avg_pin_open_pct.toFixed(0) }),
      )
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('팀 Playbook 귀납 / LOO 검증 실행에 실패했습니다.'))
    } finally {
      setRunningLoo(false)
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
        title: decisionTitle.trim() || t('{{label}} 확정안', { label: selectedCand?.label || 'Macro Placement' }),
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
      setDecisionSuccess(corpusEnabled ? t('확정안 저장 + 사례 코퍼스에 등록되었습니다.') : t('확정안이 저장되었습니다.'))
      onProposalSaved?.()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('확정안 저장에 실패했습니다.'))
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
      setErrorMsg(err instanceof Error ? err.message : t('P&R 피드백 기록에 실패했습니다.'))
    } finally {
      setSavingPnr(false)
    }
  }

  return (
    <aside className="fp-ap-dock" aria-label={t('Golden-10 VLM 자동 배치 · 간이 DRC · 확정 코퍼스')}>
      <header className="fp-ap-header">
        <div className="fp-ap-title">
          <Cpu size={15} />
          <span>{t('VLM B2B 자동 배치 & DRC')}</span>
          {drcReport && (
            <Badge variant={drcReport.errorCount > 0 ? 'destructive' : drcReport.warningCount > 0 ? 'secondary' : 'default'}>
              {drcReport.errorCount > 0 ? t('DRC 오류 {{errorCount}}', { errorCount: drcReport.errorCount }) : drcReport.warningCount > 0 ? t('경고 {{warningCount}}', { warningCount: drcReport.warningCount }) : 'DRC PASS'}
            </Badge>
          )}
        </div>
        <div className="fp-ap-header-actions">
          <button
            type="button"
            className={`fp-ap-icon-btn${showDrcOverlay ? ' is-active' : ''}`}
            title={t('캔버스에 브라우저 간이 DRC 위반 하이라이트 표시')}
            onClick={() => onShowDrcOverlayChange(!showDrcOverlay)}
          >
            {showDrcOverlay ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
          <button type="button" className="fp-ap-icon-btn" title={t('닫기')} onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </header>

      <nav className="fp-ap-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={activeTab === 'candidates'} className={activeTab === 'candidates' ? 'is-active' : ''} onClick={() => onActiveTabChange('candidates')}>
          <Sparkles size={13} />{t('후보안 ({{candidateCount}})', { candidateCount: candidates.length })}
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'golden'} className={activeTab === 'golden' ? 'is-active' : ''} onClick={() => onActiveTabChange('golden')}>
          <Award size={13} />Golden ({goldenPool?.golden_fps?.length ?? 0})
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'drc'} className={activeTab === 'drc' ? 'is-active' : ''} onClick={() => onActiveTabChange('drc')}>
          <ShieldAlert size={13} />DRC {drcReport ? `(${drcReport.errorCount}/${drcReport.warningCount})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'corpus'} className={activeTab === 'corpus' ? 'is-active' : ''} onClick={() => onActiveTabChange('corpus')}>
          <History size={13} />{t('확정 ({{decisionCount}})', { decisionCount: decisions.length })}
        </button>
      </nav>

      {errorMsg && <div className="fp-ap-alert is-error">{errorMsg}</div>}
      {goldenSuccess && <div className="fp-ap-alert is-ok">{goldenSuccess}</div>}
      {decisionSuccess && <div className="fp-ap-alert is-ok">{decisionSuccess}</div>}

      <div className="fp-ap-body">
        {activeTab === 'candidates' && (
          <div className="fp-ap-section">
            <div className="fp-ap-meta-strip">
              <span>
                {t('입력 팩:')} <b>{inputStatus?.available ? 'DAFPOPT1 + Netlist/Pin' : t('Scene + Netlist/Pin 합성')}</b>
              </span>
              <span><Lock size={11} /> <Trans t={t} i18nKey="잠금 <b>{{lockedMacroCount}}</b>개 · Golden <b2>{{goldenFpCount}}</b2>개" values={{ lockedMacroCount: lockedMacros.length, goldenFpCount: goldenPool?.golden_fps?.length ?? 0 }} components={{ b: <b />, b2: <b /> }} /></span>
            </div>

            <div className="fp-ap-vlm-box">
              <div className="fp-ap-vlm-head">
                <span><ImageIcon size={12} style={{ display: 'inline', marginRight: 4 }} />{t('자동 배치 전용 VLM · 이미지 패킹')}</span>
                <Badge variant={modelsInfo?.available ? 'default' : 'outline'}>
                  {modelsInfo?.available ? t('OA AI 연결 가능') : t('미연결 · 결정론 폴백')}
                </Badge>
              </div>
              <div className="fp-ap-form-grid">
                <label>
                  <span>{t('VLM 연결')}</span>
                  <select
                    value={vlmConnectionId}
                    onChange={e => {
                      setVlmConnectionId(e.target.value)
                      setVlmModelId('')
                    }}
                  >
                    <option value="">{t('기본 Floorplan AI 연결 사용')}</option>
                    {(modelsInfo?.connections || []).map(c => (
                      <option key={c.id} value={c.id}>
                        {c.label} {!c.credential_ready ? t('(키 미설정)') : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{t('VLM 모델')}</span>
                  {modelOptions.length > 0 ? (
                    <select value={vlmModelId} onChange={e => setVlmModelId(e.target.value)}>
                      <option value="">{t('연결 기본 모델')}</option>
                      {modelOptions.map(m => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      placeholder={t('기본 모델 (예: gpt-4o)')}
                      value={vlmModelId}
                      onChange={e => setVlmModelId(e.target.value)}
                    />
                  )}
                </label>
                <label>
                  <span>{t('이미지 패킹 모드')}</span>
                  <select value={imagePackingMode} onChange={e => setImagePackingMode(e.target.value as 'auto' | 'multi' | 'composite')}>
                    <option value="auto">{t('자동 (Multi → 2×2 → Text)')}</option>
                    <option value="multi">{t('Multi-Image (최대 4장)')}</option>
                    <option value="composite">{t('2×2 단일 합성 PNG')}</option>
                  </select>
                </label>
                <label>
                  <span>{t('VLM 교정 라운드 (1~3)')}</span>
                  <select value={llmRounds} onChange={e => setLlmRounds(Number(e.target.value))}>
                    <option value={1}>{t('1 Round (초안 배치)')}</option>
                    <option value={2}>{t('2 Rounds (초안 + 1차 교정)')}</option>
                    <option value={3}>{t('3 Rounds (권장 · 시각 결함 교정)')}</option>
                  </select>
                </label>
              </div>
            </div>

            <div className="fp-ap-form-grid">
              <label>
                <span>{t('실행 모드')}</span>
                <select value={mode} onChange={e => setMode(e.target.value as AutoPlacementMode)}>
                  <option value="clean_slate_re_floorplan">{t('Clean-Slate B2B (기존 셀 무시)')}</option>
                  <option value="macro_place">{t('Macro Place (B2B + F/F 통합)')}</option>
                  <option value="top_partition">Top Sub-block Partitioning</option>
                </select>
              </label>
              <label>
                <span>{t('목표 Util')}</span>
                <input type="number" step={0.05} min={0.25} max={0.95} value={targetUtil} onChange={e => setTargetUtil(Number(e.target.value))} />
              </label>
              <label>
                <span>Halo (µm)</span>
                <input type="number" step={0.5} min={0} max={20} value={haloUm} onChange={e => setHaloUm(Number(e.target.value))} />
              </label>
              <label>
                <span>{t('핀 채널 (µm)')}</span>
                <input type="number" step={2} min={4} max={100} value={channelUm} onChange={e => setChannelUm(Number(e.target.value))} />
              </label>
            </div>

            <div className="fp-ap-checks">
              <label><input type="checkbox" checked={forbidSramRot90} onChange={e => setForbidSramRot90(e.target.checked)} /> {t('SRAM 90° 회전 금지 (권장)')}</label>
              <label><input type="checkbox" checked={forbidAnalogOrientChange} onChange={e => setForbidAnalogOrientChange(e.target.checked)} /> {t('Analog IP 방향 보존')}</label>
              <label><input type="checkbox" checked={useGoldenPool} onChange={e => setUseGoldenPool(e.target.checked)} /> {t('Golden-10 + Playbook 활용')}</label>
              <label><input type="checkbox" checked={enableLlm} onChange={e => setEnableLlm(e.target.checked)} /> {t('멀티모달 VLM 추론')}</label>
              <label><input type="checkbox" checked={ignoreExistingCells} onChange={e => setIgnoreExistingCells(e.target.checked)} /> {t('기존 셀 좌표 무시')}</label>
              <label><input type="checkbox" checked={pdnSnap} onChange={e => setPdnSnap(e.target.checked)} /> {t('PDN 격자 스냅')}</label>
              <label title={t('기본 해제: 기존 Hard Blockage는 표준셀 배치 금지용이므로 매크로 자동 배치 시 무시합니다.')}>
                <input
                  type="checkbox"
                  checked={respectBlockages}
                  onChange={e => {
                    const nextVal = e.target.checked
                    setRespectBlockages(nextVal)
                    onDrcConfigChange({ ...drcConfig, respectBlockages: nextVal })
                  }}
                /> {t('Hard Blockage 회피')}
              </label>
              <label><input type="checkbox" checked={enableGwtw} disabled={!enableLlm} onChange={e => setEnableGwtw(e.target.checked)} /> {t('GWTW 토너먼트')}</label>
            </div>

            <div className="fp-ap-run-row">
              <Button size="sm" disabled={!canWrite || submitting} onClick={handleRunJob}>
                {submitting ? <RefreshCw size={13} className="animate-spin" /> : <Play size={13} />}
                {lockedMacros.length > 0 ? t('잠금 유지 VLM B2B 재탐색') : t('VLM B2B 자동 배치 실행')}
              </Button>
              {activeJob && ['queued', 'running', 'reviewing'].includes(activeJob.status) && (
                <span className="fp-ap-progress">
                  {dataText(activeJob.progress_stage) || activeJob.status} ({activeJob.progress_pct ?? 0}%)
                  {activeJob.eta_seconds ? ` · ETA ${activeJob.eta_seconds}s` : ''}
                </span>
              )}
            </div>

            {activeJob?.status === 'completed' && reviewSum && (
              <div className={`fp-ap-status-banner ${reviewSum.vlm_applied ? 'is-vlm-on' : 'is-vlm-off'}`}>
                <span>
                  {reviewSum.vlm_applied
                    ? t('VLM 적용됨 ({{effectiveImageMode}} · {{roundsCompleted}}R · 호출 {{count}}회)', { effectiveImageMode: reviewSum.effective_image_mode || 'auto', roundsCompleted: reviewSum.rounds_completed ?? 1, count: reviewSum.llm_calls_completed ?? 0 })
                    : t('VLM 미적용 · 결정론 Golden-Guided B2B 폴백')}
                </span>
                <span>
                  {t('참조 Golden {{count}}건{{playbookUsed}}', { count: activeJob.result?.golden_references_used?.length ?? 0, playbookUsed: reviewSum.playbook_used ? ` ${t('· Playbook 활성')}` : '' })}
                </span>
              </div>
            )}

            {reviewSum?.round_logs && reviewSum.round_logs.length > 0 && (
              <div className="fp-ap-round-logs">
                <b>{t('라운드별 VLM 시각 교정 로그')}</b>
                {reviewSum.round_logs.map((rl, idx) => (
                  <div key={idx}>
                    R{rl.round} [{rl.mode}]
                    {rl.plans_proposed ? ` ${t('· 제안 {{plansProposed}}안', { plansProposed: rl.plans_proposed })}` : ''}
                    {rl.repaired_plans ? ` ${t('· 교정 {{repairedPlans}}안', { repairedPlans: rl.repaired_plans })}` : ''}
                    {rl.critique_preview ? ` — ${dataText(rl.critique_preview)}` : ''}
                  </div>
                ))}
              </div>
            )}

            {recentJobs.length > 1 && (
              <div className="fp-ap-job-picker">
                <span>{t('최근 실행:')}</span>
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
                      {t('{{mode}} · {{status}} ({{candidateCount}}안)', { mode: j.mode, status: j.status, candidateCount: j.candidate_count ?? 0 })}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {candidates.length === 0 ? (
              activeJob?.status === 'completed' && reviewSum?.critique_summary ? (
                <div className="fp-ap-alert is-error">
                  {dataText(reviewSum.critique_summary)}
                </div>
              ) : (
                <div className="fp-ap-empty">
                  {t('아직 생성된 후보안이 없습니다. 위 버튼으로 Golden-10 + VLM B2B Bank-in-Bay 다중 후보안을 생성하세요.')}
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
                          <b>{dataText(cand.label)}</b>
                          <div className="fp-ap-cand-sub">
                            {cand.legality_check.passed ? (
                              <span className="is-pass"><CheckCircle2 size={12} /> Legality 100%</span>
                            ) : (
                              <span className="is-fail"><AlertTriangle size={12} /> {t('불법 {{count}}건', { count: cand.legality_check.out_of_bounds.length + cand.legality_check.overlaps.length })}</span>
                            )}
                            {cand.llm_review?.recommended && <Badge variant="default">{t('AI 추천')}</Badge>}
                            {cand.llm_review?.vlm_applied ? (
                              <Badge variant="secondary">VLM {cand.llm_review.effective_image_mode || ''}</Badge>
                            ) : (
                              <Badge variant="outline">{t('결정론 B2B')}</Badge>
                            )}
                          </div>
                        </div>
                        <span className="fp-ap-comp-badge">{t('{{compositeScore}}점', { compositeScore: (sc.composite_score * 100).toFixed(0) })}</span>
                      </div>

                      {cand.diagnostic_png_data_uri && (
                        <img
                          src={cand.diagnostic_png_data_uri}
                          alt={t('{{label}} 진단 PNG', { label: cand.label })}
                          className="fp-ap-diag-preview"
                        />
                      )}

                      <div className="fp-ap-scores">
                        <ScoreBar label="Notch" value={sc.notch_score} />
                        <ScoreBar label="Whitespace" value={sc.whitespace_score} />
                        <ScoreBar label="Pocket" value={sc.pocket_score} />
                        <ScoreBar label="Alignment" value={sc.alignment_score} />
                        {typeof cand.b2b_regularity_score === 'number' && (
                          <ScoreBar label={t('B2B 정렬')} value={cand.b2b_regularity_score} />
                        )}
                      </div>

                      <div className="fp-ap-proxy-row">
                        <span>HPWL <b>{Math.round(pm.weighted_hpwl_um).toLocaleString()}µm</b></span>
                        <span>{t('코어 여백')} <b>{pm.core_open_pct.toFixed(1)}%</b></span>
                        <span>Open Pin <b>{(cand.pin_facing_open_pct ?? pm.pin_facing_pct).toFixed(0)}%</b></span>
                      </div>

                      {cand.bank_bay_summary && cand.bank_bay_summary.length > 0 && (
                        <div className="fp-ap-chip-row">
                          {cand.bank_bay_summary.slice(0, 6).map((bb, i) => (
                            <span key={i} className="fp-ap-chip">
                              {t('{{bankId}}→{{bayId}} ({{wallEdge}}·{{stackTiers}}단·{{count}}개)', { bankId: bb.bank_id, bayId: bb.bay_id, wallEdge: bb.wall_edge, stackTiers: bb.stack_tiers, count: bb.count })}
                            </span>
                          ))}
                        </div>
                      )}

                      <p className="fp-ap-rationale">{dataText(cand.llm_review?.critique_summary) || dataText(cand.rationale_summary)}</p>

                      <div className="fp-ap-cand-actions">
                        <Button
                          size="sm"
                          variant={isSel ? 'default' : 'outline'}
                          disabled={!cand.legality_check.passed}
                          title={cand.legality_check.passed ? undefined : t('Die 경계 내 전체 합법 배치를 만족하는 후보안만 적용 가능합니다')}
                          onClick={e => {
                            e.stopPropagation()
                            onSelectCandidateId(cand.candidate_id)
                            onApplyCandidate(cand)
                          }}
                        >
                          {t('샌드박스 미리보기 적용')}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!cand.legality_check.passed}
                          title={cand.legality_check.passed ? undefined : t('합법 배치를 만족하는 후보안만 확정 저장할 수 있습니다')}
                          onClick={e => {
                            e.stopPropagation()
                            onSelectCandidateId(cand.candidate_id)
                            onApplyCandidate(cand)
                            onActiveTabChange('corpus')
                          }}
                        >
                          <Save size={12} />{t('확정 저장')}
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

        {activeTab === 'golden' && (
          <div className="fp-ap-section">
            <div className="fp-ap-confirm-box">
              <div className="fp-ap-dec-head">
                <h4>{t('현재 버전 Golden FP 등록')}</h4>
                <Badge variant={currentGoldenItem ? 'default' : 'outline'}>
                  {currentGoldenItem ? t('Golden 등록됨') : t('미등록')}
                </Badge>
              </div>
              <p className="fp-ap-rationale">
                {t('잘 배치된 완료 Floorplan(10개 내외)을 Golden으로 등록하면 Rust가 B2B 갭·핀 방향·혼잡도 프로파일과 진단 PNG를 즉시 추출해 팀 Playbook과 새 블록 배치에 활용합니다.')}
              </p>
              {canWrite && (
                <>
                  <input
                    type="text"
                    placeholder={t('등록 메모 (예: 38꼭짓점 Analog IP 노치 블록, 좌우 2단 B2B SRAM)')}
                    value={goldenNote}
                    onChange={e => setGoldenNote(e.target.value)}
                  />
                  <div className="fp-ap-cand-actions">
                    <Button size="sm" disabled={savingGolden} onClick={() => handleToggleGolden(true)}>
                      <Award size={13} />
                      <StableLabel reserve={[t('Golden 등록·갱신'), t('현재 FP Golden 등록')]}>{savingGolden ? t('추출 중…') : currentGoldenItem ? t('Golden 프로파일 갱신') : t('현재 FP Golden 등록')}</StableLabel>
                    </Button>
                    {currentGoldenItem && (
                      <Button size="sm" variant="outline" disabled={savingGolden} onClick={() => handleToggleGolden(false)}>
                        {t('등록 해제')}
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="fp-ap-vlm-box">
              <div className="fp-ap-vlm-head">
                <span>{t('팀 Playbook 귀납 & Leave-One-Out 검증')}</span>
                <select
                  value={goldenProjectFilter}
                  onChange={e => {
                    const next = e.target.value
                    setGoldenProjectFilter(next)
                    void refreshGoldenPool(next)
                  }}
                >
                  <option value="">{t('전체 프로젝트 공유 풀')}</option>
                  {availableProjects.map(p => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>
              <p className="fp-ap-rationale">
                {t('등록된 Golden FP에서 팀 공통 규칙(Playbook)을 귀납하고, 매크로를 전부 비운 상태에서 1개씩 빼고 나머지 Golden을 참고해 재현하는 Leave-One-Out 검증을 원클릭 실행합니다.')}
              </p>
              <Button
                size="sm"
                disabled={!canWrite || runningLoo || (goldenPool?.golden_fps?.length ?? 0) === 0}
                onClick={handleBuildPlaybookAndLoo}
              >
                {runningLoo ? <RefreshCw size={13} className="animate-spin" /> : <Sparkles size={13} />}
                <StableLabel reserve={t('팀 Playbook 생성 & LOO 검증')}>
                  {runningLoo ? t('Playbook·LOO 실행 중…') : t('팀 Playbook 생성 & LOO 검증')}
                </StableLabel>
              </Button>
            </div>

            {goldenPool?.playbook && (
              <div className="fp-ap-playbook-box">
                <div className="fp-ap-dec-head">
                  <b>{t('팀 Floorplan Playbook ({{count}}개 Golden 기반)', { count: goldenPool.playbook.golden_count })}</b>
                  <Badge variant={goldenPool.playbook.vlm_induced ? 'default' : 'secondary'}>
                    {goldenPool.playbook.vlm_induced ? t('VLM 귀납 ({{effectiveImageMode}})', { effectiveImageMode: goldenPool.playbook.effective_image_mode || 'auto' }) : t('통계 기반')}
                  </Badge>
                </div>
                <p className="fp-ap-rationale">{dataText(goldenPool.playbook.summary_ko)}</p>
                <ol className="fp-ap-playbook-rules">
                  {goldenPool.playbook.rules.map((r, i) => (
                    <li key={i}>{dataText(r)}</li>
                  ))}
                </ol>
              </div>
            )}

            {goldenPool?.loo_report && (
              <div className="fp-ap-dec-list">
                <div className="fp-ap-dec-head">
                  <h4>{t('Leave-One-Out 재현 벤치마크 ({{count}}건)', { count: goldenPool.loo_report.total_cases })}</h4>
                  <Badge variant={goldenPool.loo_report.legal_pass_rate_pct >= 100 ? 'default' : 'destructive'}>
                    Legality {goldenPool.loo_report.legal_pass_rate_pct.toFixed(0)}%
                  </Badge>
                </div>
                <div className="fp-ap-pnr-metrics">
                  <span>B2B <b>{(goldenPool.loo_report.avg_b2b_regularity * 100).toFixed(0)}%</b></span>
                  <span>Open Pin <b>{goldenPool.loo_report.avg_pin_open_pct.toFixed(0)}%</b></span>
                  <span>{t('구역 일치')} <b>{goldenPool.loo_report.avg_zone_match_pct.toFixed(0)}%</b></span>
                  <span>{t('종합')} <b>{t('{{compositeScore}}점', { compositeScore: (goldenPool.loo_report.avg_composite_score * 100).toFixed(0) })}</b></span>
                </div>
                {goldenPool.loo_report.cases.map(cs => (
                  <div key={cs.golden_id} className="fp-ap-loo-card">
                    <div className="fp-ap-dec-head">
                      <b>{cs.design_name}</b>
                      <div className="fp-ap-dec-badges">
                        <Badge variant={cs.legality_passed ? 'default' : 'destructive'}>
                          {cs.legality_passed ? 'Legality PASS' : 'FAIL'}
                        </Badge>
                        <Badge variant={cs.vlm_applied ? 'secondary' : 'outline'}>
                          {cs.vlm_applied ? 'VLM' : t('결정론')}
                        </Badge>
                      </div>
                    </div>
                    <div className="fp-ap-proxy-row">
                      <span>B2B <b>{(cs.b2b_regularity_score * 100).toFixed(0)}%</b></span>
                      <span>Pin <b>{cs.pin_facing_open_pct.toFixed(0)}%</b></span>
                      <span>{t('구역')} <b>{cs.zone_match_pct.toFixed(0)}%</b></span>
                      <span>{t('코어')} <b>{cs.core_open_pct.toFixed(1)}%</b></span>
                    </div>
                    {(cs.original_png_data_uri || cs.reproduced_png_data_uri) && (
                      <div className="fp-ap-loo-pair">
                        <div className="fp-ap-loo-fig">
                          <span>{t('원본 Golden')}</span>
                          {cs.original_png_data_uri && (
                            <img src={cs.original_png_data_uri} alt={t('{{designName}} 원본', { designName: cs.design_name })} className="fp-ap-diag-preview" />
                          )}
                        </div>
                        <div className="fp-ap-loo-fig">
                          <span>{t('LOO 자동 재현')}</span>
                          {cs.reproduced_png_data_uri && (
                            <img src={cs.reproduced_png_data_uri} alt={t('{{designName}} 재현', { designName: cs.design_name })} className="fp-ap-diag-preview" />
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="fp-ap-dec-list">
              <h4>{t('등록된 Golden FP 풀 ({{count}}개)', { count: goldenPool?.golden_fps?.length ?? 0 })}</h4>
              {!goldenPool?.golden_fps?.length ? (
                <div className="fp-ap-empty">
                  {t('아직 등록된 Golden FP가 없습니다. 완성도 높은 블록 버전에서 위 버튼으로 Golden을 등록하세요.')}
                </div>
              ) : (
                <div className="fp-ap-golden-grid">
                  {goldenPool.golden_fps.map(item => (
                    <div key={item.golden_id} className={`fp-ap-golden-card${item.fp_version_id === fpVersionId ? ' is-current' : ''}`}>
                      <b>{item.design_name}</b>
                      <div className="fp-ap-proxy-row">
                        <span>IP {item.analog_ip_count} · SRAM {item.sram_count}</span>
                        <span>Bank {item.bank_count}</span>
                      </div>
                      {item.diagnostic_png_data_uri && (
                        <img src={item.diagnostic_png_data_uri} alt={item.design_name} className="fp-ap-diag-preview" />
                      )}
                      <div className="fp-ap-proxy-row">
                        <span>{t('품질 {{qualityScore}}', { qualityScore: (item.quality_score * 100).toFixed(0) })}</span>
                        <span>{t('혼잡 {{congestionPeakPct}}%', { congestionPeakPct: item.congestion_peak_pct.toFixed(0) })}</span>
                      </div>
                      {item.note && <p className="fp-ap-rationale">{dataText(item.note)}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'drc' && (
          <div className="fp-ap-section">
            <div className="fp-ap-drc-notice">
              {t('브라우저 Web Worker 실시간 기하 간이 DRC (사용자 CPU/RAM 실행 · OpenROAD 글로벌 라우팅 불필요).{{elapsedMs}}', { elapsedMs: drcRunning ? ` ${t('계산 중…')}` : drcReport ? ` (${drcReport.elapsedMs}ms)` : '' })}
            </div>

            <div className="fp-ap-form-grid">
              <label>
                <span>{t('최소 채널 (µm)')}</span>
                <input
                  type="number"
                  min={4}
                  max={100}
                  value={drcConfig.minChannelUm}
                  onChange={e => onDrcConfigChange({ ...drcConfig, minChannelUm: Number(e.target.value) || 15 })}
                />
              </label>
              <label>
                <span>{t('최소 Halo (µm)')}</span>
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
                  placeholder={t('없음')}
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
                  placeholder={t('없음')}
                  value={drcConfig.pdn?.pitchYUm ?? ''}
                  onChange={e => {
                    const v = e.target.value ? Number(e.target.value) : null
                    onDrcConfigChange({ ...drcConfig, pdn: { ...(drcConfig.pdn || {}), pitchYUm: v } })
                  }}
                />
              </label>
            </div>
            <div className="fp-ap-checks">
              <label title={t('기본 해제: 기존 DEF Hard Blockage는 표준셀 배치 금지용이므로 매크로 간이 DRC 오류로 보지 않습니다.')}>
                <input
                  type="checkbox"
                  checked={Boolean(drcConfig.respectBlockages)}
                  onChange={e => {
                    const nextVal = e.target.checked
                    setRespectBlockages(nextVal)
                    onDrcConfigChange({ ...drcConfig, respectBlockages: nextVal })
                  }}
                /> {t('Hard Blockage 침범 검사 포함')}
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
                    <div className="fp-ap-empty">{t('기하학적 간이 DRC 위반이 0건입니다.')}</div>
                  ) : (
                    drcReport.violations.slice(0, 60).map(v => (
                      <button
                        key={v.id}
                        type="button"
                        className={`fp-ap-viol-item is-${v.severity}`}
                        onClick={() => onFocusBbox?.(v.bbox)}
                      >
                        <span className="fp-ap-viol-tag">{RULE_LABELS[v.rule]}</span>
                        <span className="fp-ap-viol-msg">{drcMessage(v.message)}</span>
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
                <h4>{t('현재 배치 확정 & 사례 코퍼스 등록')}</h4>
                <input
                  type="text"
                  placeholder={t('확정 제안안 제목 (예: rev3 Clean-Slate SRAM 정렬안)')}
                  value={decisionTitle}
                  onChange={e => setDecisionTitle(e.target.value)}
                />
                <textarea
                  rows={2}
                  placeholder={t('채택 및 수동 수정 사유 (다음 블록/ECO AI 판단 근거로 활용)')}
                  value={approvalReason}
                  onChange={e => setApprovalReason(e.target.value)}
                />
                <input
                  type="text"
                  placeholder={t('적용 조건 (예: 고밀도 SRAM 블록, 좌측 AXI 버스 집중 시)')}
                  value={applicability}
                  onChange={e => setApplicability(e.target.value)}
                />
                <label className="fp-ap-corpus-toggle">
                  <input type="checkbox" checked={corpusEnabled} onChange={e => setCorpusEnabled(e.target.checked)} />
                  <span>{t('지식 코퍼스 재사용 스위치 활성화 (`is_corpus_enabled`)')}</span>
                </label>
                <Button size="sm" disabled={savingDecision} onClick={handleSaveDecision}>
                  <Save size={13} /><StableLabel reserve={t('제안안 확정 저장')}>{savingDecision ? t('저장 중…') : t('제안안 확정 저장')}</StableLabel>
                </Button>
              </div>
            )}

            <div className="fp-ap-dec-list">
              <h4>{t('확정 이력 & 사내 EDA P&R 피드백')}</h4>
              {decisions.length === 0 ? (
                <div className="fp-ap-empty">{t('저장된 확정안/P&R 피드백 이력이 아직 없습니다.')}</div>
              ) : (
                decisions.map(d => (
                  <div key={d.decision_id} className="fp-ap-dec-card">
                    <div className="fp-ap-dec-head">
                      <b>{d.title || t('결정 {{decisionId}}', { decisionId: d.decision_id.slice(0, 8) })}</b>
                      <div className="fp-ap-dec-badges">
                        {d.is_corpus_enabled && <Badge variant="default">{t('코퍼스 활성')}</Badge>}
                        <Badge variant={d.pnr_feedback ? 'secondary' : 'outline'}>
                          {d.pnr_feedback ? t('P&R 기록됨') : t('P&R 대기')}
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
                        {t('P&R 결과 역기록')}
                      </Button>
                    )}
                    {pnrTargetId === d.decision_id && (
                      <div className="fp-ap-pnr-form">
                        <div className="fp-ap-form-grid">
                          <label><span>{t('EDA 툴')}</span><input value={pnrTool} onChange={e => setPnrTool(e.target.value)} /></label>
                          <label><span>Routed WL (µm)</span><input type="number" value={pnrWl} onChange={e => setPnrWl(e.target.value)} /></label>
                          <label><span>WNS (ns)</span><input type="number" step={0.01} value={pnrWns} onChange={e => setPnrWns(e.target.value)} /></label>
                          <label><span>TNS (ns)</span><input type="number" step={0.1} value={pnrTns} onChange={e => setPnrTns(e.target.value)} /></label>
                          <label><span>Post-Route DRC</span><input type="number" value={pnrDrc} onChange={e => setPnrDrc(e.target.value)} /></label>
                        </div>
                        <input placeholder={t('P&R 메모')} value={pnrNotes} onChange={e => setPnrNotes(e.target.value)} />
                        <div className="fp-ap-cand-actions">
                          <Button size="sm" disabled={savingPnr} onClick={() => handleSavePnrFeedback(d.decision_id)}>{t('기록 저장')}</Button>
                          <Button size="sm" variant="outline" onClick={() => setPnrTargetId(null)}>{t('취소')}</Button>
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
        <span>{t('8방향 매핑 동기화: {{entries}} ({{count}}종)', { entries: Object.entries(DEF_TO_ICC2).map(([k, v]) => `${k}=${v}`).slice(0, 4).join(' · '), count: Object.keys(OPENROAD_TO_DEF).length / 2 })}</span>
      </footer>
    </aside>
  )
}
