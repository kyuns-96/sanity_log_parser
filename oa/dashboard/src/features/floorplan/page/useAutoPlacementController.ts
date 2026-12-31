import {
  useCallback,
  useMemo,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import { clamp } from '@/lib/math'
import type { CanvasHandle, CanvasTool } from '../FloorplanCanvas'
import type { FloorplanContextMacroInfo, FloorplanContextMenuState } from '../FloorplanContextMenu'
import type { SecondaryPaneController, SplitPaneViewMode } from '../FloorplanSplitPane'
import { PRIMARY_PANE_ID } from '../splitLayout'
import type { AutoPlacementDockTab } from '../AutoPlacementDock'
import {
  buildGoldenPlaybookAndLoo,
  fetchGoldenPoolSummary,
  registerGoldenFpVersion,
  saveAutoPlacementDecision,
  submitAutoPlacementJob,
  type AutoPlacementCandidate,
  type AutoPlacementJobRecord,
  type GoldenPoolSummaryResponse,
} from '../autoPlacementApi'
import { DEFAULT_MINI_DRC_CONFIG, useMiniDrcWorker } from '../drc/useMiniDrcWorker'
import type { MiniDrcConfig } from '../drc/miniDrcEngine'
import type { CtsPackStore } from '../ctsPack'
import {
  applyMacroOrientOp,
  evaluateSandboxState,
  orientBoxInPlace,
  type EditableBlockage,
  type FloorplanVersionDetail,
  type MacroOrientOp,
  type MacroOverride,
  type Orient,
} from '../floorplanApi'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'
import type { AuthRequestFn } from './useFloorplanPackLoaders'
import i18n from '@/lib/i18n'

export interface UseAutoPlacementControllerParams {
  authRequest: AuthRequestFn
  selectedFpId: string
  detail: FloorplanVersionDetail | null
  canWrite: boolean
  tool: CanvasTool
  setTool: Dispatch<SetStateAction<CanvasTool>>
  overrides: Map<string, MacroOverride>
  setOverrides: Dispatch<SetStateAction<Map<string, MacroOverride>>>
  userBlockages: EditableBlockage[]
  selectedSet: Set<string>
  setSelectedSet: Dispatch<SetStateAction<Set<string>>>
  setSelectedInst: Dispatch<SetStateAction<string>>
  canvasHandleRef: RefObject<CanvasHandle | null>
  loadDetail: (fpId: string, signal?: AbortSignal, opts?: { forceReviewReset?: boolean }) => Promise<void>
  contextMenu: FloorplanContextMenuState | null
  ctsPackStore: CtsPackStore | null
  primaryPaneMode: SplitPaneViewMode
  secondaryControllersRef: RefObject<Map<string, SecondaryPaneController>>
}

export function useAutoPlacementController({
  authRequest,
  selectedFpId,
  detail,
  canWrite,
  tool,
  setTool,
  overrides,
  setOverrides,
  userBlockages,
  selectedSet,
  setSelectedSet,
  setSelectedInst,
  canvasHandleRef,
  loadDetail,
  contextMenu,
  ctsPackStore,
  primaryPaneMode,
  secondaryControllersRef,
}: UseAutoPlacementControllerParams) {
  const [onlyChangedTcl, setOnlyChangedTcl] = useState(false)
  const [cleanSlateTcl, setCleanSlateTcl] = useState(false)
  const [autoPlaceDockOpen, setAutoPlaceDockOpen] = useState(false)
  const [autoPlaceDockTab, setAutoPlaceDockTab] = useState<AutoPlacementDockTab>('candidates')
  const [showMiniDrcOverlay, setShowMiniDrcOverlay] = useState(false)
  const [miniDrcConfig, setMiniDrcConfig] = useState<MiniDrcConfig>(DEFAULT_MINI_DRC_CONFIG)
  const [activeAutoPlaceJob, setActiveAutoPlaceJob] = useState<AutoPlacementJobRecord | null>(null)
  const [selectedAutoPlaceCandId, setSelectedAutoPlaceCandId] = useState<string | null>(null)
  const [goldenPoolSummary, setGoldenPoolSummary] = useState<GoldenPoolSummaryResponse | null>(null)

  const { report: miniDrcReport, running: miniDrcRunning } = useMiniDrcWorker(
    detail?.scene ?? null,
    overrides,
    userBlockages,
    miniDrcConfig,
    Boolean(detail?.scene && (autoPlaceDockOpen || showMiniDrcOverlay || tool === 'sandbox')),
  )

  const miniDrcBadge = useMemo(
    () => (miniDrcReport ? { errors: miniDrcReport.errorCount, warnings: miniDrcReport.warningCount } : null),
    [miniDrcReport],
  )

  const handleApplyAutoPlaceCandidate = useCallback((cand: AutoPlacementCandidate): boolean => {
    const sc = detail?.scene
    if (!sc || !cand.macro_placements?.length) return false
    if (!cand.legality_check?.passed) return false
    const byName = new Map(cand.macro_placements.map(mp => [mp.inst_name, mp]))
    if (sc.macros.some(m => !byName.has(m.inst_name))) return false
    const next = new Map<string, MacroOverride>(overrides)
    for (const mp of cand.macro_placements) {
      const existing = next.get(mp.inst_name)
      if (existing?.locked) continue
      next.set(mp.inst_name, {
        inst_name: mp.inst_name,
        llx: mp.x,
        lly: mp.y,
        orient: mp.orient,
        halo_um: mp.halo_um,
        locked: mp.locked,
        unplaced: false,
      })
    }
    const verified = evaluateSandboxState(sc, next)
    if (verified.outOfBounds.size > 0 || verified.overlapping.size > 0) return false
    setOverrides(next)
    setTool('sandbox')
    return true
  }, [detail?.scene, overrides, setOverrides, setTool])

  const handleOpenAutoPlacementDock = useCallback((tab: AutoPlacementDockTab = 'candidates') => {
    setAutoPlaceDockTab(tab)
    setAutoPlaceDockOpen(true)
  }, [])

  const handleFocusMiniDrcBbox = useCallback((bbox: [number, number, number, number]) => {
    canvasHandleRef.current?.focusBbox(bbox, 0.25)
  }, [canvasHandleRef])

  const handleDownloadCleanSlateTcl = useCallback((format: 'innovus' | 'icc2', cs: boolean) => {
    canvasHandleRef.current?.exportSandboxTcl(format, false, cs)
  }, [canvasHandleRef])

  const handleSetShowMiniDrcOverlayCmd = useCallback((on: boolean, openDock?: boolean) => {
    setShowMiniDrcOverlay(on)
    if (openDock) {
      setAutoPlaceDockTab('drc')
      setAutoPlaceDockOpen(true)
    }
  }, [])

  const handleRunAutoPlacementCmd = useCallback(async (opts: {
    mode?: 'top_partition' | 'macro_place' | 'clean_slate_re_floorplan'
    ignoreExistingCells?: boolean
    targetUtil?: number
    haloUm?: number
    channelUm?: number
    pdnSnap?: boolean
    respectBlockages?: boolean
    enableGwtw?: boolean
    applyBest?: boolean
    vlmConnectionId?: string
    vlmModelId?: string
    imagePackingMode?: 'auto' | 'multi' | 'composite'
    llmRounds?: number
    forbidSramRot90?: boolean
    forbidAnalogOrientChange?: boolean
    useGoldenPool?: boolean
    goldenProjectFilter?: string
  }) => {
    if (!selectedFpId || !detail?.scene) return { ok: false, detail: i18n.t('활성 Floorplan 버전이 없습니다.') }
    const locked = detail.scene.macros
      .map(m => {
        const ov = overrides.get(m.inst_name)
        if (!ov?.locked || ov.unplaced) return null
        return { inst_name: m.inst_name, llx: ov.llx, lly: ov.lly, orient: ov.orient, halo_um: ov.halo_um ?? m.halo_um }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
    const respectBlockages = Boolean(opts.respectBlockages)
    const resolvedBlockages = respectBlockages
      ? resolveEffectiveBlockages(detail.scene.regions, userBlockages).active
          .filter(b => b.kind === 'blockage' && b.points.length >= 3)
          .map(b => {
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
            for (const [px, py] of b.points) {
              if (px < x0) x0 = px
              if (py < y0) y0 = py
              if (px > x1) x1 = px
              if (py > y1) y1 = py
            }
            return { name: b.name, kind: 'hard' as const, bbox: [x0, y0, x1, y1], max_density_pct: b.max_density_pct ?? null }
          })
      : []
    const job = await submitAutoPlacementJob(authRequest, selectedFpId, {
      mode: opts.mode || 'clean_slate_re_floorplan',
      ignore_existing_cells: opts.ignoreExistingCells ?? true,
      locked_macros: locked,
      blockages: resolvedBlockages,
      respect_blockages: respectBlockages,
      override_canvas_blockages: true,
      target_util: opts.targetUtil ?? 0.65,
      halo_um: opts.haloUm ?? 3.0,
      channel_um: opts.channelUm ?? 20.0,
      pdn_snap: opts.pdnSnap ?? true,
      enable_llm_review: true,
      enable_gwtw: Boolean(opts.enableGwtw),
      llm_rounds: opts.llmRounds ?? 3,
      forbid_sram_rot90: opts.forbidSramRot90 ?? true,
      forbid_analog_orient_change: opts.forbidAnalogOrientChange ?? true,
      use_golden_pool: opts.useGoldenPool ?? true,
      golden_project_filter: opts.goldenProjectFilter ?? '',
      image_packing_mode: opts.imagePackingMode ?? 'auto',
      ...(opts.vlmConnectionId ? { vlm_connection_id: opts.vlmConnectionId } : {}),
      ...(opts.vlmModelId ? { vlm_model_id: opts.vlmModelId } : {}),
      run_inline: true,
    })
    setActiveAutoPlaceJob(job)
    setAutoPlaceDockTab('candidates')
    setAutoPlaceDockOpen(true)
    const cands = job.result?.candidates ?? []
    const legalCands = cands.filter(c => c.legality_check?.passed)
    const vlmLabel = job.result?.llm_review_summary?.vlm_applied
      ? `VLM(${job.result.llm_review_summary.effective_image_mode || 'auto'})`
      : i18n.t('VLM 미적용·결정론 폴백')
    if (legalCands.length > 0) {
      const recId = job.result?.llm_review_summary?.recommended_candidate_id || legalCands[0].candidate_id
      const chosen = legalCands.find(c => c.candidate_id === recId) || legalCands[0]
      setSelectedAutoPlaceCandId(chosen.candidate_id)
      if (opts.applyBest !== false) {
        const applied = handleApplyAutoPlaceCandidate(chosen)
        if (!applied) {
          return { ok: false, detail: i18n.t('후보안의 Die 경계·비겹침 검증에 실패해 기존 배치를 유지했습니다.') }
        }
      }
      return { ok: true, detail: i18n.t('자동 배치 완료 [{{vlmLabel}}] ({{count}}개 합법 후보안 · 추천: {{label}})', { vlmLabel, count: legalCands.length, label: chosen.label }) }
    }
    if (job.status === 'completed') {
      return {
        ok: false,
        detail: job.result?.llm_review_summary?.critique_summary
          || i18n.t('모든 매크로를 Die 윤곽선 안에 겹침 없이 배치할 수 있는 합법 후보안이 없어 기존 배치를 유지했습니다.'),
      }
    }
    return { ok: true, detail: i18n.t('자동 배치 작업({{jobId}}) 제출됨', { jobId: job.job_id.slice(0, 8) }) }
  }, [authRequest, detail?.scene, handleApplyAutoPlaceCandidate, overrides, selectedFpId, userBlockages])

  const handleSelectAutoPlaceCandidateCmd = useCallback((opts: {
    candidateId?: string
    index?: number
    apply?: boolean
  }) => {
    const cands = activeAutoPlaceJob?.result?.candidates ?? []
    if (!cands.length) return { ok: false, detail: i18n.t('선택할 자동 배치 후보안이 없습니다.') }
    const target = opts.candidateId
      ? cands.find(c => c.candidate_id === opts.candidateId)
      : opts.index !== undefined
        ? cands[clamp(opts.index - 1, 0, cands.length - 1)]
        : cands[0]
    if (!target) return { ok: false, detail: i18n.t('후보안 \'{{candidateId}}\'을 찾지 못했습니다.', { candidateId: opts.candidateId || opts.index }) }
    setSelectedAutoPlaceCandId(target.candidate_id)
    if (opts.apply !== false) {
      if (!handleApplyAutoPlaceCandidate(target)) {
        return { ok: false, detail: i18n.t('후보안 \'{{label}}\'이 Die 윤곽선 내 전체 합법 배치 조건을 만족하지 않아 기존 배치를 유지했습니다.', { label: target.label }) }
      }
    }
    return { ok: true, detail: i18n.t('후보안 \'{{label}}\' 선택{{apply}}', { label: target.label, apply: opts.apply !== false ? ` ${i18n.t('및 샌드박스 적용')}` : '' }) }
  }, [activeAutoPlaceJob?.result?.candidates, handleApplyAutoPlaceCandidate])

  const handleSaveAutoPlaceDecisionCmd = useCallback(async (opts: {
    title?: string
    approvalReason?: string
    applicabilityConditions?: string
    isCorpusEnabled?: boolean
  }) => {
    if (!selectedFpId || !detail?.scene) return { ok: false, detail: i18n.t('활성 Floorplan 버전이 없습니다.') }
    const ovList = detail.scene.macros.map(m => overrides.get(m.inst_name) ?? {
      inst_name: m.inst_name,
      llx: m.llx,
      lly: m.lly,
      orient: m.orient,
      halo_um: m.halo_um,
      locked: false,
      unplaced: false,
    })
    const saved = await saveAutoPlacementDecision(authRequest, selectedFpId, {
      job_id: activeAutoPlaceJob?.job_id ?? null,
      selected_candidate_id: selectedAutoPlaceCandId ?? '',
      title: (opts.title || '').trim() || i18n.t('AI 확정 배치안'),
      overrides: ovList,
      approval_reason: (opts.approvalReason || '').trim(),
      applicability_conditions: (opts.applicabilityConditions || '').trim(),
      is_corpus_enabled: opts.isCorpusEnabled ?? true,
      create_proposal: true,
    })
    void loadDetail(selectedFpId)
    return { ok: true, detail: i18n.t('배치 확정안 저장 완료 ({{isCorpusEnabled}})', { isCorpusEnabled: saved.is_corpus_enabled ? i18n.t('코퍼스 등록됨') : i18n.t('이력 저장') }) }
  }, [activeAutoPlaceJob?.job_id, authRequest, detail?.scene, loadDetail, overrides, selectedAutoPlaceCandId, selectedFpId])

  const handleRegisterGoldenFpCmd = useCallback(async (opts: {
    registered?: boolean
    note?: string
  }) => {
    if (!selectedFpId) return { ok: false, detail: i18n.t('활성 Floorplan 버전이 없습니다.') }
    const enabled = opts.registered !== false
    await registerGoldenFpVersion(authRequest, selectedFpId, {
      enabled,
      note: (opts.note || '').trim(),
    })
    const refreshed = await fetchGoldenPoolSummary(authRequest).catch(() => null)
    if (refreshed) setGoldenPoolSummary(refreshed)
    setAutoPlaceDockTab('golden')
    setAutoPlaceDockOpen(true)
    return {
      ok: true,
      detail: enabled
        ? i18n.t('현재 버전을 Golden FP 풀에 등록하고 Rust B2B 패턴을 추출했습니다 (총 {{count}}개).', { count: refreshed?.golden_fps?.length ?? '?' })
        : i18n.t('현재 버전을 Golden FP 풀에서 해제했습니다.'),
    }
  }, [authRequest, selectedFpId])

  const handleBuildGoldenPlaybookLooCmd = useCallback(async (opts: {
    projectFilter?: string
    vlmConnectionId?: string
    vlmModelId?: string
    imagePackingMode?: 'auto' | 'multi' | 'composite'
    llmRounds?: number
    forbidSramRot90?: boolean
  }) => {
    const res = await buildGoldenPlaybookAndLoo(authRequest, {
      project_filter: opts.projectFilter || null,
      vlm_connection_id: opts.vlmConnectionId || null,
      vlm_model_id: opts.vlmModelId || null,
      image_packing_mode: opts.imagePackingMode || 'auto',
      enable_vlm: true,
    })
    const refreshed = await fetchGoldenPoolSummary(authRequest, { projectFilter: opts.projectFilter || null }).catch(() => null)
    if (refreshed) setGoldenPoolSummary(refreshed)
    setAutoPlaceDockTab('golden')
    setAutoPlaceDockOpen(true)
    const loo = res.loo_report
    return {
      ok: true,
      detail: i18n.t('팀 Playbook(규칙 {{count}}개) 귀납 및 LOO 검증 완료: {{legalPassCount}}/{{totalCases}} 합법 ({{legalPassRatePct}}%) · B2B {{avgB2bRegularity}}% · Open-Pin {{avgPinOpenPct}}%', { count: res.playbook.rules.length, legalPassCount: loo.legal_pass_count, totalCases: loo.total_cases, legalPassRatePct: loo.legal_pass_rate_pct.toFixed(0), avgB2bRegularity: (loo.avg_b2b_regularity * 100).toFixed(0), avgPinOpenPct: loo.avg_pin_open_pct.toFixed(0) }),
    }
  }, [authRequest])

  const contextMenuMeta = useMemo(() => {
    if (!contextMenu) {
      return {
        hasCtsPack: false,
        hasConnectivityPack: false,
        viewMode: 'layout' as SplitPaneViewMode,
        macroContext: null as FloorplanContextMacroInfo | null,
      }
    }
    const buildMacroContext = (
      scene: FloorplanVersionDetail['scene'] | null | undefined,
      ovMap: Map<string, MacroOverride>,
      selSet: Set<string>,
      writable: boolean,
    ): FloorplanContextMacroInfo | null => {
      if (!contextMenu.macroInst || !scene) return null
      const { effectiveMacros } = evaluateSandboxState(scene, ovMap)
      const byInst = new Map(effectiveMacros.map(m => [m.inst_name, m]))
      const lead = byInst.get(contextMenu.macroInst)
      if (!lead) return null
      const targetInsts = selSet.has(lead.inst_name) && selSet.size > 1
        ? [...selSet].filter(n => byInst.has(n))
        : [lead.inst_name]
      const targetMacros = targetInsts.map(n => byInst.get(n)!).filter(Boolean)
      const unlockedCount = targetMacros.filter(m => !m.locked).length
      const allLocked = targetMacros.length > 0 && targetMacros.every(m => m.locked)
      const anyChanged = targetMacros.some(m => m.changed)
      const firstOri = targetMacros[0]?.orient ?? lead.orient
      const sharedOrient = targetMacros.every(m => m.orient === firstOri) ? firstOri : null
      return {
        instName: lead.inst_name,
        master: lead.master,
        kind: lead.kind,
        orient: lead.orient,
        targetInsts,
        unlockedCount,
        allLocked,
        anyChanged,
        sharedOrient,
        canWrite: writable,
      }
    }
    if (contextMenu.paneId === PRIMARY_PANE_ID) {
      return {
        hasCtsPack: Boolean(ctsPackStore || detail?.cts_pack),
        hasConnectivityPack: Boolean(detail?.connectivity_pack),
        viewMode: primaryPaneMode,
        macroContext: buildMacroContext(detail?.scene, overrides, selectedSet, canWrite),
      }
    }
    const ctrl = secondaryControllersRef.current.get(contextMenu.paneId)
    const acc = ctrl?.getCommandAccessor()
    return {
      hasCtsPack: Boolean(acc?.ctsPackStore),
      hasConnectivityPack: Boolean(acc?.hasConnectivityPack),
      viewMode: ctrl?.getViewMode() || 'layout',
      macroContext: buildMacroContext(acc?.scene, new Map(), new Set(), false),
    }
  }, [canWrite, contextMenu, ctsPackStore, detail?.connectivity_pack, detail?.cts_pack, detail?.scene, overrides, primaryPaneMode, secondaryControllersRef, selectedSet])

  const handleContextOrientMacros = useCallback((
    paneId: string,
    targets: string[],
    op: MacroOrientOp,
    explicitOrient?: Orient,
  ) => {
    if (paneId !== PRIMARY_PANE_ID || !canWrite || !detail?.scene || targets.length === 0) return
    const { effectiveMacros } = evaluateSandboxState(detail.scene, overrides)
    const byInst = new Map(effectiveMacros.map(m => [m.inst_name, m]))
    const next = new Map(overrides)
    let changed = 0
    for (const inst of targets) {
      const cur = byInst.get(inst)
      if (!cur || cur.locked) continue
      const nextOrient = applyMacroOrientOp(cur.orient, op, explicitOrient)
      if (nextOrient === cur.orient) continue
      const oriented = orientBoxInPlace(cur.llx, cur.lly, cur.width, cur.height, cur.orient, nextOrient)
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: oriented.llx,
        lly: oriented.lly,
        orient: oriented.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: cur.locked,
        ...(prevOv?.unplaced ? { unplaced: true } : {}),
      })
      changed += 1
    }
    if (changed === 0) return
    setTool('sandbox')
    setSelectedSet(new Set(targets))
    setSelectedInst(targets[0] || '')
    setOverrides(next)
  }, [canWrite, detail?.scene, overrides, setOverrides, setSelectedInst, setSelectedSet, setTool])

  const handleContextToggleLockMacros = useCallback((paneId: string, targets: string[]) => {
    if (paneId !== PRIMARY_PANE_ID || !canWrite || !detail?.scene || targets.length === 0) return
    const { effectiveMacros } = evaluateSandboxState(detail.scene, overrides)
    const byInst = new Map(effectiveMacros.map(m => [m.inst_name, m]))
    const resolved = targets.map(t => byInst.get(t)).filter((m): m is NonNullable<typeof m> => Boolean(m))
    if (!resolved.length) return
    const targetLocked = !resolved.every(m => m.locked)
    const next = new Map(overrides)
    for (const cur of resolved) {
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: targetLocked,
        ...(prevOv?.unplaced ? { unplaced: true } : {}),
      })
    }
    setTool('sandbox')
    setSelectedSet(new Set(targets))
    setSelectedInst(targets[0] || '')
    setOverrides(next)
  }, [canWrite, detail?.scene, overrides, setOverrides, setSelectedInst, setSelectedSet, setTool])

  const handleContextResetMacros = useCallback((paneId: string, targets: string[]) => {
    if (paneId !== PRIMARY_PANE_ID || !canWrite || targets.length === 0) return
    const next = new Map(overrides)
    let removed = 0
    for (const inst of targets) {
      if (next.delete(inst)) removed += 1
    }
    if (removed === 0) return
    setOverrides(next)
  }, [canWrite, overrides, setOverrides])

  return {
    onlyChangedTcl,
    setOnlyChangedTcl,
    cleanSlateTcl,
    setCleanSlateTcl,
    autoPlaceDockOpen,
    setAutoPlaceDockOpen,
    autoPlaceDockTab,
    setAutoPlaceDockTab,
    showMiniDrcOverlay,
    setShowMiniDrcOverlay,
    miniDrcConfig,
    setMiniDrcConfig,
    activeAutoPlaceJob,
    setActiveAutoPlaceJob,
    selectedAutoPlaceCandId,
    setSelectedAutoPlaceCandId,
    goldenPoolSummary,
    setGoldenPoolSummary,
    miniDrcReport,
    miniDrcRunning,
    miniDrcBadge,
    handleApplyAutoPlaceCandidate,
    handleOpenAutoPlacementDock,
    handleFocusMiniDrcBbox,
    handleDownloadCleanSlateTcl,
    handleSetShowMiniDrcOverlayCmd,
    handleRunAutoPlacementCmd,
    handleSelectAutoPlaceCandidateCmd,
    handleSaveAutoPlaceDecisionCmd,
    handleRegisterGoldenFpCmd,
    handleBuildGoldenPlaybookLooCmd,
    contextMenuMeta,
    handleContextOrientMacros,
    handleContextToggleLockMacros,
    handleContextResetMacros,
  }
}
