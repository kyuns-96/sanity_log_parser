import type { AtlasCatalog } from '@/features/atlas/atlasContext'
import type { TopCatalogData, TopFloorplanPlan, TopSubblockBundle } from '../topFloorplan'
import { compareStageKeys, type DesignStep, getStageSpec, normalizeDesignStep } from '../designSteps'
import {
  summarizeChecklistViewsClient,
  type ChecklistCopiedFrom,
  type ChecklistPreset,
  type ChecklistPresetScope,
  type ChecklistPresetsResponse,
  type DataChainGroupRule,
  type ReusableProjectSource,
  type ReusableReviewSettingsResponse,
  type ReusableSourcesResponse,
} from '../checklistReuse'
import {
  normalizeViewerCtsPanelTab,
  normalizeViewerInspectorTab,
  summarizeViewerPresetViews,
  type ViewerPreset,
  type ViewerPresetKind,
  type ViewerPresetViewEntry,
  type ViewerPresetsResponse,
} from '../viewerPresets'
import {
  AHB_CHECKLIST_ITEM_ID,
  BIST_CHECKLIST_ITEM_ID,
  BIST_PALETTE,
  CMU_CHECKLIST_ITEM_ID,
  DEFAULT_SUBBLOCK_CHECKLIST_ITEMS,
  DEFAULT_TOP_CHECKLIST_ITEMS,
  type AhbSramEntry,
  type CellPackSummary,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type ConfluenceInstanceSummary,
  type ConfluencePreviewData,
  type ConfluencePublishOptions,
  type ConfluenceTargetConfig,
  type ConfluenceUserBoundSummary,
  type DatapathFlow,
  type FloorplanMetricsData,
  type FloorplanScene,
  type FloorplanVersionDetail,
  type FloorplanVersionSummary,
  type FloorplanWorkspaceData,
  type MacroOverride,
  type PlacementProposal,
  type ReviewPin,
  type SiblingStepSummary,
  type StepKpiSummary,
} from './types'
import type { CtsClockSummary, CtsPackSummary } from '../ctsPack'
import type { UserFloorplanBound } from '../boundCommands'
import { evaluateSandboxState, generateClientTcl } from './geometry'
import {
  DEMO_STEP_PROFILE,
  buildDemoScene,
  demoState,
  ensureDemoPresets,
  ensureDemoViewerPresets,
  getDemoStageProfile,
  withDemoModuleBins,
} from './demoScene'

export async function handleDemoFloorplanRequest<T>(
  catalog: AtlasCatalog | null,
  path: string,
  body?: Record<string, unknown>,
  normalizeViewConfig?: (raw: ChecklistViewConfig) => ChecklistViewConfig,
): Promise<T> {
  const _normalizeView = normalizeViewConfig || ((v: ChecklistViewConfig) => v)
  // Synthetic memory demo handler
  ensureDemoPresets()
  ensureDemoViewerPresets()
  const allCatalogProjs = catalog?.projects || []
  const resolveDemoProject = (rawId?: string | null) => {
    if (rawId) {
      const dec = decodeURIComponent(rawId)
      const hit = allCatalogProjs.find(p => (p.area_id || p.id) === dec || p.id === dec)
      if (hit) return hit
    }
    return allCatalogProjs[0]
  }
  const getDemoTemplate = (pid: string): FloorplanWorkspaceData['checklist_template'] => (
    demoState.templates[pid] || {
      top_items: DEFAULT_TOP_CHECKLIST_ITEMS.map(x => ({ ...x })),
      subblock_items: DEFAULT_SUBBLOCK_CHECKLIST_ITEMS.map(x => ({ ...x })),
    }
  )

  if (path === '/pat' && !body) {
    return { registered: demoState.patRegistered, revision: demoState.patRevision } as T
  }
  if (path === '/pat' && body) {
    demoState.patRegistered = true
    demoState.patRevision += 1
    return { registered: true, revision: demoState.patRevision } as T
  }
  if (path === '/pat/remove' && body) {
    demoState.patRegistered = false
    demoState.patRevision += 1
    return { registered: false, revision: demoState.patRevision } as T
  }

  if (path.startsWith('/checklist-reuse/sources') && !body) {
    const url = new URL(`http://demo.local${path}`)
    const targetPid = url.searchParams.get('target_project_id') || ''
    const projects: ReusableProjectSource[] = allCatalogProjs.map((p, idx) => {
      const pid = p.area_id || p.id
      const tpl = getDemoTemplate(pid)
      const pBlocks = p.blocks || []
      const subB = pBlocks[1] || pBlocks[0]
      const subVid = `demo-fp-${pid}-sub-12`
      const savedSubRev = demoState.reviews[subVid]
      const sampleViews: Record<string, ChecklistViewConfig[]> = savedSubRev?.checklist_views || (idx === 0 ? {
        chk_data_chain_mem: [{
          id: 'v1',
          caption: 'Data chain · L1 → ALU → TEX',
          colorBy: 'kind',
          layers: { density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: true, reviewPins: false, diffOverlay: false },
          moduleLayers: [
            { path: 'u_l1', color: '#2f7ed8', groupId: 'demo-g1', groupName: 'L1 Input', matchPattern: '*l1*' },
            { path: 'u_alu_cluster', color: '#e0663a', groupId: 'demo-g2', groupName: 'ALU Core', matchPattern: '*alu*' },
            { path: 'u_tex', color: '#2a9d6f', groupId: 'demo-g3', groupName: 'TEX Out', matchPattern: '*tex*' },
          ],
          groupRules: [
            { groupId: 'demo-g1', groupName: 'L1 Input', color: '#2f7ed8', order: 0, patterns: ['*l1*'], target: 'instance' },
            { groupId: 'demo-g2', groupName: 'ALU Core', color: '#e0663a', order: 1, patterns: ['*alu*'], target: 'instance' },
            { groupId: 'demo-g3', groupName: 'TEX Out', color: '#2a9d6f', order: 2, patterns: ['*tex*'], target: 'instance' },
          ],
          highlightAhb: false,
          zoom: 1,
          panX: 0,
          panY: 0,
        }],
      } : {})
      const sampleAhb: AhbSramEntry[] = savedSubRev?.ahb_sram_list || (idx === 0 ? [
        { inst_name: 'u_l1/sram_tag_0', master: 'SRAM_256x64', note: '좌측 AHB Async Bridge 포트 근접 확인' },
        { inst_name: 'u_warp/rf_bank_0', master: 'RF_128x64', note: '하단 AHB 슬레이브 포트 경유 거리 검토' },
      ] : [])
      const sampleCustom = savedSubRev?.custom_views || []
      const sum = summarizeChecklistViewsClient(sampleViews, sampleCustom, sampleAhb)
      const versions = subB && (sum.total_view_count || sum.custom_view_count || sum.ahb_sram_count) ? [{
        fp_version_id: subVid,
        block_id: subB.area_id || subB.id,
        block_name: subB.name,
        fp_ver: 'FP_v1.2',
        scope_kind: 'subblock' as const,
        summary: sum,
        updated_at: new Date().toISOString(),
        updated_by: 'demo_user',
      }] : []
      return {
        project_id: pid,
        project_name: p.name,
        is_baseline: idx === 0 && Boolean(targetPid && targetPid !== pid),
        is_current: pid === targetPid,
        has_custom_template: Boolean(demoState.templates[pid]),
        template_updated_at: demoState.templates[pid] ? new Date().toISOString() : null,
        template_updated_by: demoState.templates[pid] ? 'demo_user' : '',
        checklist_template: tpl,
        versions,
      }
    })
    return { projects, baseline_project_id: allCatalogProjs[0] ? (allCatalogProjs[0].area_id || allCatalogProjs[0].id) : null } as ReusableSourcesResponse as T
  }

  const reusableVerMatch = /^\/versions\/([^/]+)\/reusable-settings$/.exec(path)
  if (reusableVerMatch && !body) {
    const vid = decodeURIComponent(reusableVerMatch[1])
    const matchedProj = allCatalogProjs.find(p => vid.includes(p.area_id || p.id)) || allCatalogProjs[0]
    const pid = matchedProj?.area_id || matchedProj?.id || 'demo-proj'
    const blk = matchedProj?.blocks?.[1] || matchedProj?.blocks?.[0]
    const saved = demoState.reviews[vid]
    const cviews: Record<string, ChecklistViewConfig[]> = saved?.checklist_views || {
      chk_data_chain_mem: [{
        id: 'v1',
        caption: 'Data chain · L1 → ALU → TEX',
        colorBy: 'kind',
        layers: { density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: true, reviewPins: false, diffOverlay: false },
        moduleLayers: [
          { path: 'u_l1', color: '#2f7ed8', groupId: 'demo-g1', groupName: 'L1 Input', matchPattern: '*l1*' },
          { path: 'u_alu_cluster', color: '#e0663a', groupId: 'demo-g2', groupName: 'ALU Core', matchPattern: '*alu*' },
          { path: 'u_tex', color: '#2a9d6f', groupId: 'demo-g3', groupName: 'TEX Out', matchPattern: '*tex*' },
        ],
        groupRules: [
          { groupId: 'demo-g1', groupName: 'L1 Input', color: '#2f7ed8', order: 0, patterns: ['*l1*'], target: 'instance' },
          { groupId: 'demo-g2', groupName: 'ALU Core', color: '#e0663a', order: 1, patterns: ['*alu*'], target: 'instance' },
          { groupId: 'demo-g3', groupName: 'TEX Out', color: '#2a9d6f', order: 2, patterns: ['*tex*'], target: 'instance' },
        ],
        highlightAhb: false,
        zoom: 1,
        panX: 0,
        panY: 0,
      }],
    }
    const custom = saved?.custom_views || []
    const ahb: AhbSramEntry[] = saved?.ahb_sram_list || [
      { inst_name: 'u_l1/sram_tag_0', master: 'SRAM_256x64', note: '좌측 AHB Async Bridge 포트 근접 확인' },
      { inst_name: 'u_warp/rf_bank_0', master: 'RF_128x64', note: '하단 AHB 슬레이브 포트 경유 거리 검토' },
    ]
    const resp: ReusableReviewSettingsResponse = {
      source_meta: {
        project_id: pid,
        project_name: matchedProj?.name || 'DemoProject',
        block_id: blk?.area_id || blk?.id || 'blk',
        block_name: blk?.name || 'SUB_BLK',
        fp_version_id: vid,
        fp_ver: vid.includes('top') || vid.endsWith('11') ? 'FP_v1.1' : 'FP_v1.2',
        scope_kind: vid.includes('top') ? 'top' : 'subblock',
      },
      checklist_template: getDemoTemplate(pid),
      checklist_views: cviews,
      custom_views: custom,
      ahb_sram_list: ahb,
      summary: summarizeChecklistViewsClient(cviews, custom, ahb),
    }
    return resp as T
  }

  if (path === '/checklist-presets' && !body) {
    const resp: ChecklistPresetsResponse = {
      personal: demoState.personalPresets,
      shared: demoState.sharedPresets,
      can_manage_shared: true,
      personal_revision: demoState.personalPresetRev,
      shared_revision: demoState.sharedPresetRev,
    }
    return resp as T
  }

  if (path === '/checklist-presets' && body) {
    const scope: ChecklistPresetScope = body.scope === 'shared' ? 'shared' : 'personal'
    const strip = scope === 'shared'
    const now = new Date().toISOString()
    const id = typeof body.preset_id === 'string' && body.preset_id ? body.preset_id : `preset-${Date.now().toString(36)}`
    const cviews = (body.checklist_views as Record<string, ChecklistViewConfig[]>) || {}
    const custom = (body.custom_views as ChecklistViewConfig[]) || []
    const ahb = strip ? [] : ((body.ahb_sram_list as AhbSramEntry[]) || [])
    const rec: ChecklistPreset = {
      id,
      scope,
      name: String(body.name || '새 프리셋').trim(),
      description: String(body.description || '').trim(),
      scope_kind: (body.scope_kind as 'both' | 'top' | 'subblock') || 'both',
      checklist_template: (body.checklist_template as ChecklistPreset['checklist_template']) || null,
      checklist_views: cviews,
      custom_views: custom,
      ahb_sram_list: ahb,
      summary: summarizeChecklistViewsClient(cviews, custom, ahb),
      design_stripped: strip,
      source_project_name: strip ? '' : String(body.source_project_name || ''),
      source_block_name: strip ? '' : String(body.source_block_name || ''),
      created_by: 'demo_user',
      updated_by: 'demo_user',
      created_at: now,
      updated_at: now,
    }
    if (scope === 'shared') {
      demoState.sharedPresets = [rec, ...demoState.sharedPresets.filter(p => p.id !== id)]
      demoState.sharedPresetRev += 1
      return { preset: rec, revision: demoState.sharedPresetRev } as T
    }
    demoState.personalPresets = [rec, ...demoState.personalPresets.filter(p => p.id !== id)]
    demoState.personalPresetRev += 1
    return { preset: rec, revision: demoState.personalPresetRev } as T
  }

  const delPresetMatch = /^\/checklist-presets\/([^/]+)\/delete$/.exec(path)
  if (delPresetMatch && body) {
    const pid = decodeURIComponent(delPresetMatch[1])
    if (body.scope === 'shared') {
      demoState.sharedPresets = demoState.sharedPresets.filter(p => p.id !== pid)
      demoState.sharedPresetRev += 1
      return { deleted_id: pid, revision: demoState.sharedPresetRev } as T
    }
    demoState.personalPresets = demoState.personalPresets.filter(p => p.id !== pid)
    demoState.personalPresetRev += 1
    return { deleted_id: pid, revision: demoState.personalPresetRev } as T
  }

  if (path === '/viewer-presets' && !body) {
    const resp: ViewerPresetsResponse = {
      personal: demoState.personalViewerPresets,
      shared: demoState.sharedViewerPresets,
      can_manage_shared: true,
      personal_revision: demoState.personalViewerPresetRev,
      shared_revision: demoState.sharedViewerPresetRev,
    }
    return resp as T
  }

  if (path === '/viewer-presets' && body) {
    const scope: ChecklistPresetScope = body.scope === 'shared' ? 'shared' : 'personal'
    const strip = scope === 'shared'
    const now = new Date().toISOString()
    const id = typeof body.preset_id === 'string' && body.preset_id ? body.preset_id : `vpreset-${Date.now().toString(36)}`
    const presetKind: ViewerPresetKind = body.preset_kind === 'tabset' ? 'tabset' : 'single'
    const rawViews = Array.isArray(body.views) ? (body.views as ViewerPresetViewEntry[]) : []
    const bounded = (presetKind === 'single' ? rawViews.slice(0, 1) : rawViews.slice(0, 12)).map((entry, idx) => ({
      title: String(entry?.title || entry?.config?.caption || `Window ${idx + 1}`).trim().slice(0, 60) || `Window ${idx + 1}`,
      inspector_tab: normalizeViewerInspectorTab(entry?.inspector_tab),
      cts_panel_tab: normalizeViewerCtsPanelTab(entry?.cts_panel_tab),
      config: {
        ...(entry?.config || {}),
        layers: {
          ...(entry?.config?.layers || {}),
          datapaths: false,
          reviewPins: false,
        },
        moduleLayers: strip ? [] : (entry?.config?.moduleLayers || []),
        selectedModule: strip ? '' : (entry?.config?.selectedModule || ''),
        selectedInst: strip ? '' : (entry?.config?.selectedInst || ''),
        selectedBistGroup: strip ? '' : (entry?.config?.selectedBistGroup || ''),
        zoom: strip ? 1 : (entry?.config?.zoom ?? 1),
        panX: strip ? 0 : (entry?.config?.panX ?? 0),
        panY: strip ? 0 : (entry?.config?.panY ?? 0),
      } as ChecklistViewConfig,
    }))
    const rawIdx = typeof body.active_view_index === 'number' ? Math.trunc(body.active_view_index) : 0
    const activeIdx = Math.max(0, Math.min(Math.max(0, bounded.length - 1), rawIdx))
    const rec: ViewerPreset = {
      id,
      scope,
      preset_kind: presetKind,
      name: String(body.name || '새 뷰 프리셋').trim().slice(0, 120),
      description: String(body.description || '').trim().slice(0, 500),
      views: bounded,
      active_view_index: activeIdx,
      summary: summarizeViewerPresetViews(bounded),
      design_stripped: strip,
      source_project_name: strip ? '' : String(body.source_project_name || ''),
      source_block_name: strip ? '' : String(body.source_block_name || ''),
      created_by: 'demo_user',
      updated_by: 'demo_user',
      created_at: now,
      updated_at: now,
    }
    if (scope === 'shared') {
      demoState.sharedViewerPresets = [rec, ...demoState.sharedViewerPresets.filter(p => p.id !== id)]
      demoState.sharedViewerPresetRev += 1
      return { preset: rec, revision: demoState.sharedViewerPresetRev } as T
    }
    demoState.personalViewerPresets = [rec, ...demoState.personalViewerPresets.filter(p => p.id !== id)]
    demoState.personalViewerPresetRev += 1
    return { preset: rec, revision: demoState.personalViewerPresetRev } as T
  }

  const delViewerPresetMatch = /^\/viewer-presets\/([^/]+)\/delete$/.exec(path)
  if (delViewerPresetMatch && body) {
    const pid = decodeURIComponent(delViewerPresetMatch[1])
    if (body.scope === 'shared') {
      demoState.sharedViewerPresets = demoState.sharedViewerPresets.filter(p => p.id !== pid)
      demoState.sharedViewerPresetRev += 1
      return { deleted_id: pid, revision: demoState.sharedViewerPresetRev } as T
    }
    demoState.personalViewerPresets = demoState.personalViewerPresets.filter(p => p.id !== pid)
    demoState.personalViewerPresetRev += 1
    return { deleted_id: pid, revision: demoState.personalViewerPresetRev } as T
  }

  const wsMatch = /^\/projects\/([^/]+)\/workspace/.exec(path)
  const tplMatch = /^\/projects\/([^/]+)\/checklist-template$/.exec(path)
  const cfgMatch = /^\/projects\/([^/]+)\/confluence-config$/.exec(path)
  const blkSettingsMatch = /^\/projects\/([^/]+)\/block-settings$/.exec(path)
  const proj = resolveDemoProject(wsMatch?.[1] || tplMatch?.[1] || cfgMatch?.[1] || blkSettingsMatch?.[1])
  const areaProjId = proj?.area_id || proj?.id || 'demo-proj'
  const blocks = proj?.blocks || []
  const topBlk = blocks[0]
  const subBlk = blocks[1] || blocks[0]
  const defaultTpl = getDemoTemplate(areaProjId)

  const buildDemoStepSummaries = (
    targetProj: typeof proj,
    targetBlk: typeof topBlk,
    isTop: boolean,
  ): FloorplanVersionSummary[] => {
    if (!targetBlk) return []
    const tProjId = targetProj?.area_id || targetProj?.id || 'demo-proj'
    const tBlkId = targetBlk.area_id || targetBlk.id
    const blkVers = targetBlk.versions || []
    const seenSeries = new Set<string>()
    const seriesSpecs: {
      baseVid: string
      netVer: string
      revision: string
      layout: 'PRE' | 'POST'
      stages: string[]
      revShift: number
    }[] = []
    for (const av of blkVers) {
      const nv = av.net_ver || 'NET_02'
      const rv = av.revision || 'rev2'
      const ly: 'PRE' | 'POST' = av.layout === 'PRE' ? 'PRE' : 'POST'
      const sk = `${nv}|${rv}|${ly}`
      if (seenSeries.has(sk)) continue
      seenSeries.add(sk)
      const idx = seriesSpecs.length
      seriesSpecs.push({
        baseVid: av.area_id || av.id,
        netVer: nv,
        revision: rv,
        layout: ly,
        stages: isTop
          ? ['syn', 'place', 'cts', 'route_opt', 'chip_finish', 'eco01']
          : idx === 0
            ? ['syn', 'place', 'cts', 'psyn', 'route', 'route_opt', 'chip_finish', 'eco01', 'eco02']
            : ['syn', 'place', 'cts', 'route_opt', 'chip_finish'],
        revShift: idx === 0 ? 0 : -60,
      })
      if (seriesSpecs.length >= 2) break
    }
    if (!seriesSpecs.length) {
      seriesSpecs.push({
        baseVid: `demo-ver-${tBlkId}-r2`,
        netVer: 'NET_02',
        revision: 'rev2',
        layout: 'POST',
        stages: isTop
          ? ['syn', 'place', 'cts', 'route_opt', 'chip_finish', 'eco01']
          : ['syn', 'place', 'cts', 'psyn', 'route', 'route_opt', 'chip_finish', 'eco01', 'eco02'],
        revShift: 0,
      })
    }

    const list: FloorplanVersionSummary[] = []
    for (const vs of seriesSpecs) {
      for (const st of vs.stages) {
        const prof = getDemoStageProfile(st)
        const stageVid = `${vs.baseVid}-${st}`
        const id = `demo-fp::${tProjId}::${tBlkId}::${stageVid}::${st}::${isTop ? 'top' : 'sub'}::${vs.revShift}`
        const fpVer = `${vs.netVer}/${vs.revision}/${vs.layout}/${st}`
        const hasCts = st !== 'syn' && st !== 'place'
        const saved = demoState.reviews[id]
        const defaultVerdict: FloorplanVersionSummary['overall_verdict'] =
          saved?.overall_verdict || (isTop ? 'PASS' : (st === 'syn' || st === 'place' || st === 'eco02' ? 'PASS' : st === 'cts' || st === 'psyn' ? 'WARN' : 'PENDING'))
        const cellCount = Math.round((isTop ? 48000 : 263700) * prof.cellScale)
        const peakPct = Math.min(96, (isTop ? 60 : 68) + prof.densityBoost)
        const meanPct = Math.round(((isTop ? 36 : 44) + prof.densityBoost * 0.65) * 10) / 10
        const hotspots = peakPct >= 85 ? Math.max(2, Math.round((peakPct - 82) * 3)) : 0
        list.push({
          id,
          project_id: tProjId,
          block_id: tBlkId,
          fp_ver: fpVer,
          prev_fp_ver: null,
          step: st,
          design_stage: st,
          tool_name: 'fc',
          area_version_id: stageVid,
          native_version_id: stageVid,
          net_ver: vs.netVer,
          revision: vs.revision,
          layout: vs.layout,
          eco_num: st,
          scope_kind: isTop ? 'top' : 'subblock',
          title: `${isTop ? (targetProj?.name || 'SOC_TOP') : targetBlk.name} · ${vs.netVer} · ${vs.revision} · ${st.toUpperCase()}`,
          design_name: isTop ? (targetProj?.name || 'SOC_TOP') : targetBlk.name,
          linked_net_ver: vs.netVer,
          linked_revision: vs.revision,
          linked_layout: vs.layout,
          linked_eco_num: st,
          linked_area_upload_id: `demo-up-${tBlkId}-${stageVid}`,
          stats: {
            die_width_um: isTop ? 2400 : 1200,
            die_height_um: isTop ? 1800 : 900,
            macro_count: isTop ? 6 : 10,
            sram_count: isTop ? 0 : 7,
            std_cell_count: cellCount,
          },
          step_kpi: {
            std_cell_count: cellCount,
            macro_count: isTop ? 6 : 10,
            sram_count: isTop ? 0 : 7,
            ignored_cell_count: st === 'chip_finish' || st.startsWith('eco') ? 42800 : 3200,
            die_area_um2: isTop ? 4320000 : 1080000,
            density_peak_pct: peakPct,
            density_mean_pct: meanPct,
            density_hotspot_bins: hotspots,
            has_cell_pack: !isTop,
            has_cts_pack: hasCts,
            cell_pack_cell_count: !isTop ? cellCount : undefined,
            cts_clock_count: hasCts ? 11 : undefined,
            cts_node_count: hasCts ? prof.ctsBuffers : undefined,
            cts_sink_count: hasCts ? 14200 : undefined,
            cts_max_depth: hasCts ? 9 : undefined,
            cts_worst_skew_ps: hasCts ? prof.ctsSkewPs : undefined,
            cts_out_of_bound_sinks: hasCts ? prof.ctsOob : undefined,
            cts_routing_mode: hasCts ? (st === 'cts' ? 'trunk' : 'full') : undefined,
          },
          has_cell_pack: !isTop,
          has_cts_pack: hasCts,
          has_routing_pack: !isTop && hasCts,
          has_net_route_pack: hasCts,
          overall_verdict: defaultVerdict,
          open_action_pins: saved ? saved.review_pins.filter(p => !p.resolved && p.severity === 'ACTION').length : (!isTop && st === 'cts' ? 1 : 0),
        })
      }
    }
    return list
  }

  if (wsMatch && !body) {
    const url = new URL(`http://demo.local${path}`)
    const bid = url.searchParams.get('block_id') || ''
    const allVers: FloorplanVersionSummary[] = [
      ...buildDemoStepSummaries(proj, topBlk, true),
      ...(subBlk && subBlk !== topBlk ? buildDemoStepSummaries(proj, subBlk, false) : []),
    ]
    const filteredVers = bid ? allVers.filter(v => v.block_id === bid) : allVers
    const areaUploads = filteredVers.map(v => ({
      id: v.linked_area_upload_id || `demo-up-${v.id}`,
      block_id: v.block_id,
      version_id: v.area_version_id || 'demo-ver-1',
      original_filename: `area_power_${v.net_ver || 'net02'}_${v.revision || 'rev2'}_${v.step || 'cts'}.csv`,
      process_label: 'TT',
      design_stage: (v.step as DesignStep) || 'cts',
      step: (normalizeDesignStep(v.step) || 'cts') as DesignStep,
    }))
    return {
      project_id: areaProjId,
      project_name: proj?.name || 'DemoProject',
      artifact_table_ready: true,
      storage_mode: 'di_design_artifact',
      versions: filteredVers,
      checklist_template: defaultTpl,
      project_confluence: demoState.confluenceCfg['project'] || { space_key: 'SOCFP', parent_page_id: '102030', raw_url: 'https://confluence.example/pages/viewpage.action?pageId=102030' },
      block_confluence: demoState.confluenceCfg,
      block_settings: { ...demoState.blockSettings },
      available_area_uploads: areaUploads,
      confluence_pat: { registered: demoState.patRegistered, revision: demoState.patRevision },
    } as T
  }

  if (tplMatch && body) {
    demoState.templates[areaProjId] = body as unknown as FloorplanWorkspaceData['checklist_template']
    return demoState.templates[areaProjId] as T
  }

  if (cfgMatch && body) {
    const raw = String(body.parent_url_or_id || '')
    const m = /pageId=(\d+)|\/pages\/(\d+)|^(\d+)$/.exec(raw.trim())
    const pid = m ? (m[1] || m[2] || m[3]) : '102030'
    const key = body.block_id ? String(body.block_id) : 'project'
    demoState.confluenceCfg[key] = { space_key: String(body.space_key || 'SOCFP'), parent_page_id: pid, raw_url: raw }
    return demoState.confluenceCfg[key] as T
  }

  if (blkSettingsMatch && body) {
    const key = String(body.block_id || '')
    const rawTarget = body.target_lvt_pct
    let targetLvt: number | null = null
    if (rawTarget !== null && rawTarget !== undefined && rawTarget !== '') {
      const n = Number(rawTarget)
      if (Number.isFinite(n) && n >= 0.1 && n <= 100) {
        targetLvt = Math.round(n * 10) / 10
      }
    }
    if (key) {
      demoState.blockSettings[key] = { target_lvt_pct: targetLvt }
    }
    return { block_id: key, target_lvt_pct: targetLvt } as T
  }

  const verMatch = /^\/versions\/([^/?]+)$/.exec(path.split('?')[0])
  if (verMatch && !body) {
    const vid = decodeURIComponent(verMatch[1])
    const url = new URL(`http://demo.local${path}`)
    const cmpVid = url.searchParams.get('compare_fp_version_id')
    const allDemoVers: FloorplanVersionSummary[] = []
    for (const cp of allCatalogProjs) {
      const cTop = cp.blocks?.[0]
      const cSub = cp.blocks?.[1]
      allDemoVers.push(...buildDemoStepSummaries(cp, cTop, true))
      if (cSub && cSub !== cTop) allDemoVers.push(...buildDemoStepSummaries(cp, cSub, false))
    }
    const matched = allDemoVers.find(v => v.id === vid) || buildDemoStepSummaries(proj, subBlk, false)[0]
    const step = (normalizeDesignStep(matched?.eco_num || matched?.design_stage || matched?.step) || 'cts') as DesignStep
    const isTop = matched?.scope_kind === 'top'
    const blkName = matched?.design_name || (isTop ? (proj?.name || 'SOC_TOP') : (subBlk?.name || 'SUB_BLK'))
    const fpVer = matched?.fp_ver || `NET_02/rev2/POST/${step}`
    const revShift = vid.endsWith('::-60') ? -60 : 0
    const scene = buildDemoScene(isTop, blkName, fpVer, step, {
      net_ver: matched?.net_ver || 'NET_02',
      revision: matched?.revision || 'rev2',
      layout: matched?.layout === 'PRE' ? 'PRE' : 'POST',
      eco_num: matched?.eco_num || step,
      revShift,
    })

    let compareScene: FloorplanScene | null = null
    let compareFpVer: (FloorplanVersionSummary & { cell_pack?: CellPackSummary | null; cts_pack?: CtsPackSummary | null }) | null = null
    if (cmpVid) {
      const cmpItem = allDemoVers.find(v => v.id === cmpVid)
      const cmpStep = (normalizeDesignStep(cmpItem?.eco_num || cmpItem?.design_stage || cmpItem?.step) || 'place') as DesignStep
      const cmpShift = cmpVid.endsWith('::-60') ? -60 : 0
      const cmpIsTop = cmpItem?.scope_kind === 'top'
      compareScene = buildDemoScene(
        cmpIsTop,
        cmpItem?.design_name || blkName,
        cmpItem?.fp_ver || `NET_02/rev1/POST/${cmpStep}`,
        cmpStep,
        {
          net_ver: cmpItem?.net_ver || 'NET_02',
          revision: cmpItem?.revision || 'rev1',
          layout: cmpItem?.layout === 'PRE' ? 'PRE' : 'POST',
          eco_num: cmpItem?.eco_num || cmpStep,
          revShift: cmpShift,
        },
      )
      if (cmpItem) {
        compareFpVer = {
          ...cmpItem,
          stats: compareScene.stats,
          cell_pack: cmpIsTop ? null : {
            pack_id: `demo-${cmpItem.design_name}-${cmpItem.fp_ver}`,
            format_version: 1,
            design_stage: cmpStep,
            index_artifact_id: `demo-idx-${cmpItem.design_name}-${cmpItem.fp_ver}`,
            parts: [{ part_no: 0, artifact_id: `demo-part0-${cmpItem.design_name}-${cmpItem.fp_ver}`, byte_length: 0 }],
            cell_count: compareScene.stats.std_cell_count || 0,
            total_bytes: 0,
            hier_depth: 2,
          },
          cts_pack: null,
        }
      }
    }

    const siblings = allDemoVers
      .filter(v => (
        v.project_id === matched.project_id
        && v.block_id === matched.block_id
        && v.net_ver === matched.net_ver
        && v.revision === matched.revision
        && v.layout === matched.layout
        && (v.eco_num || v.step)
      ))
      .sort((a, b) => compareStageKeys(a.eco_num || a.step, b.eco_num || b.step))
      .map(s => ({
        id: s.id,
        step: normalizeDesignStep(s.eco_num || s.step) || s.step || 'cts',
        eco_num: s.eco_num || s.step || null,
        native_version_id: s.native_version_id || null,
        area_version_id: s.area_version_id || null,
        fp_ver: s.fp_ver,
        tool_name: s.tool_name,
        overall_verdict: s.overall_verdict,
        open_action_pins: s.open_action_pins,
        has_cell_pack: Boolean(s.has_cell_pack),
        has_cts_pack: Boolean(s.has_cts_pack),
        linked_area_upload_id: s.linked_area_upload_id,
        step_kpi: s.step_kpi,
      }))

    const savedRev = demoState.reviews[vid] || {
      overall_verdict: matched.overall_verdict,
      summary_note: isTop ? 'Sub-block 채널 간격 양호' : `${getStageSpec(step).label} 단계 물리 리뷰 메모 — MBIST_G2 rf_bank_1 이격 및 밀집 구간 확인`,
      checklist: [],
      review_pins: !isTop && step === 'cts'
        ? [{ id: 'p1', number: 1, x: 1020, y: 160, severity: 'ACTION' as const, title: 'MBIST_G2 rf_bank_1 이격 과다', comment: 'rf_bank_0 옆으로 이동 검토 (Designer 배치 툴 확인)', resolved: false }]
        : [],
      datapaths: isTop ? [] : [{ id: 'dp1', name: 'Main Shader Pipe', color: '#2563eb', waypoints: [{ label: 'in_pkt_data', x: 10, y: 520 }, { label: 'u_l1', x: 290, y: 560 }, { label: 'u_alu_cluster', x: 610, y: 500 }, { label: 'u_tex', x: 830, y: 510 }, { label: 'out_pix_data', x: 1190, y: 480 }], note: '좌→우 직선 플로우' }],
      ahb_sram_list: isTop ? [] : [
        { inst_name: 'u_l1/sram_tag_0', master: 'SRAM_256x64', note: '좌측 AHB Async Bridge 포트 근접 확인' },
        { inst_name: 'u_warp/rf_bank_0', master: 'RF_128x64', note: '하단 AHB 슬레이브 포트 경유 거리 검토' },
      ],
    }

    const prof = getDemoStageProfile(step)
    const scale = prof.cellScale
    const totalArea = Math.round(482600 * scale)
    const logicArea = Math.round(362800 * scale)
    const ctsArea = Math.round(totalArea * (prof.ctsAreaPct / 100))
    const slvtPct = 0.0
    const lvtTotalPct = Math.max(10, +(34.2 + prof.lvtDelta).toFixed(1))
    const rvtTotalPct = Math.max(20, +(49.6 - prof.lvtDelta * 0.7).toFixed(1))
    const hvtTotalPct = Math.max(4, +(100 - lvtTotalPct - rvtTotalPct).toFixed(1))
    const lvtLlpPct = +(lvtTotalPct * 0.34).toFixed(1)
    const lvtRegPct = +(lvtTotalPct - lvtLlpPct).toFixed(1)
    const rvtLlpPct = +(rvtTotalPct * 0.29).toFixed(1)
    const rvtRegPct = +(rvtTotalPct - rvtLlpPct).toFixed(1)
    const hvtLlpPct = +(hvtTotalPct * 0.33).toFixed(1)
    const hvtRegPct = +(hvtTotalPct - hvtLlpPct).toFixed(1)

    return {
      fp_version: {
        ...matched,
        stats: scene.stats,
        overall_verdict: savedRev.overall_verdict,
        open_action_pins: savedRev.review_pins.filter(p => !p.resolved && p.severity === 'ACTION').length,
      },
      scene,
      compare_scene: compareScene,
      compare_fp_version: compareFpVer,
      cell_pack: isTop ? null : {
        pack_id: `demo-${blkName}-${fpVer}`,
        format_version: 2,
        design_stage: step,
        index_artifact_id: `demo-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        cell_count: scene.stats.std_cell_count || 0,
        total_bytes: 0,
        hier_depth: 2,
      },
      cell_name_pack: isTop ? null : {
        pack_id: `demo-names-${blkName}-${fpVer}`,
        format_version: 1,
        design_stage: step,
        index_artifact_id: `demo-names-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-names-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        cell_count: scene.stats.std_cell_count || 0,
        ff_count: Math.round((scene.stats.std_cell_count || 0) * 0.16),
        lat_count: Math.round((scene.stats.std_cell_count || 0) * 0.035),
        std_count: Math.round((scene.stats.std_cell_count || 0) * 0.805),
        parent_count: 16,
        block_count: 1,
        total_bytes: 0,
      },
      pin_pack: isTop ? null : {
        pack_id: `demo-pins-${blkName}-${fpVer}`,
        cell_pack_id: `demo-${blkName}-${fpVer}`,
        format_version: 1,
        design_stage: step,
        index_artifact_id: `demo-pins-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-pins-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        pin_layers: ['M1', 'M2', 'M3', 'M4'],
        template_count: 18,
        pin_count: 142,
        rect_count: 196,
        poly_count: 15,
        std_cell_count: scene.stats.std_cell_count || 0,
        mapped_cell_count: scene.stats.std_cell_count || 0,
        macro_count: scene.macros.length,
        mapped_macro_count: scene.macros.length,
        total_bytes: 0,
      },
      cts_pack: matched.has_cts_pack ? {
        pack_id: `demo-cts-${blkName}-${fpVer}`,
        format_version: 1,
        index_artifact_id: `demo-cts-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-cts-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        source_tool: 'fc',
        routing_mode: step === 'cts' ? 'trunk' : 'full',
        corner: 'TT_0p75V_25C',
        clock_count: 11,
        bound_count: 3,
        node_count: prof.ctsBuffers,
        sink_count: 14200,
        route_seg_count: step === 'cts' ? 4200 : 12800,
        max_depth: 9,
        global_worst_skew_ps: prof.ctsSkewPs,
        out_of_bound_sinks: prof.ctsOob,
        total_bytes: 0,
      } : null,
      routing_pack: matched.has_routing_pack ? {
        pack_id: `demo-rtg-${blkName}-${fpVer}`,
        format_version: 1,
        design_stage: step,
        index_artifact_id: `demo-rtg-idx-${blkName}-${fpVer}`,
        parts: [{ part_no: 0, artifact_id: `demo-rtg-part0-${blkName}-${fpVer}`, byte_length: 0 }],
        source_tool: 'def',
        metric_kind: 'track_util_pct',
        grid_cols: 512,
        grid_rows: 512,
        bin_um_w: Math.round(((scene.die_bbox[2] - scene.die_bbox[0]) / 512) * 1000) / 1000,
        bin_um_h: Math.round(((scene.die_bbox[3] - scene.die_bbox[1]) / 512) * 1000) / 1000,
        layer_count: 11,
        metal_layer_count: 8,
        total_segments: 2_480_000,
        peak_pct: 118,
        mean_pct: 51.4,
        p95_pct: 86,
        hotspot_bins: 14200,
        overflow_bins: 1850,
        total_bytes: 1_850_000,
      } : null,
      net_route_pack: matched.has_net_route_pack ? {
        pack_id: `demo-net-${blkName}-${fpVer}`,
        format_version: 1,
        design_stage: step,
        index_artifact_id: `demo-net-idx-${blkName}-${fpVer}`,
        cas_backend: 'cas_table' as const,
        source_tool: 'def',
        includes_clock_nets: false,
        metal_layers: ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'],
        ndr_rule_count: 2,
        chunk_count: 24,
        net_count: 148_200,
        segment_count: 2_480_000,
        via_total_count: 1_640_000,
        via_exception_count: 192_000,
        ndr_net_count: 785,
        compressed_chunk_bytes: 4_180_000,
        uncompressed_chunk_bytes: 8_940_000,
        index_bytes: 28_400,
        total_bytes: 4_208_400,
        total_wirelength_um: 6_842_100,
      } : null,
      sibling_steps: siblings,
      attachments: [],
      review: savedRev,
      carried_over: { prev_fp_ver: null, pins: [], checklist_issues: [] },
      proposals: demoState.proposals[vid] || [],
      metrics: {
        upload_id: matched.linked_area_upload_id || 'demo-up-1',
        version_id: matched.area_version_id || 'demo-ver-1',
        original_filename: `area_power_${matched.net_ver || 'net02'}_${matched.revision || 'rev2'}_${step}.csv`,
        process_label: 'TT',
        root: {
          area: {
            total_area: String(totalArea),
            logic_area: String(logicArea),
            sram_area: '98400',
            cts_area: String(ctsArea),
            cts_area_pct: prof.ctsAreaPct.toFixed(2),
            gate_count: Math.round(17276190 * scale),
          },
          vth: {
            vt_slvt_pct: String(slvtPct),
            vt_slvt_llp_pct: '0.0',
            vt_lvt_pct: String(lvtRegPct),
            vt_lvt_llp_pct: String(lvtLlpPct),
            vt_rvt_pct: String(rvtRegPct),
            vt_rvt_llp_pct: String(rvtLlpPct),
            vt_hvt_pct: String(hvtRegPct),
            vt_hvt_llp_pct: String(hvtLlpPct),
          },
          drive: { drv_sub1x_pct: '11.2', drv_d1_d3_pct: '72.5', drv_d4_plus_pct: '16.3', bins: { D0P5: '3.2', D0P7: '8.0', D1: '34.5', D2: '24.0', D3: '14.0', D4: '9.1', D6: '4.4', D8: '2.1', D12: '0.7' } },
        },
        instances: [
          { path: 'u_l1', name: 'u_l1', depth: 1, area: { total_area: String(Math.round(112000 * scale)), logic_area: String(Math.round(58400 * scale)), sram_area: '53600', cts_area_pct: prof.ctsAreaPct.toFixed(1), gate_count: Math.round(2780952 * scale) }, vth: { vt_slvt_pct: '0.0', vt_slvt_llp_pct: '0.0', vt_lvt_pct: String(Math.max(6, +(13.5 + prof.lvtDelta * 0.5).toFixed(1))), vt_lvt_llp_pct: String(Math.max(5, +(14.5 + prof.lvtDelta * 0.5).toFixed(1))), vt_rvt_pct: '39.0', vt_rvt_llp_pct: '17.0', vt_hvt_pct: String(Math.max(2, +(10.5 - prof.lvtDelta * 0.6).toFixed(1))), vt_hvt_llp_pct: String(Math.max(2, +(5.5 - prof.lvtDelta * 0.4).toFixed(1))) }, drive: { drv_sub1x_pct: '14.0', drv_d1_d3_pct: '74.0', drv_d4_plus_pct: '12.0', bins: { D1: '38.0', D2: '24.0', D4: '8.0' } } },
          { path: 'u_alu_cluster', name: 'u_alu_cluster', depth: 1, area: { total_area: String(Math.round(164200 * scale)), logic_area: String(Math.round(164200 * scale)), sram_area: '0', cts_area_pct: (prof.ctsAreaPct * 1.15).toFixed(1), gate_count: Math.round(7819047 * scale) }, vth: { vt_slvt_pct: '0.0', vt_slvt_llp_pct: '0.0', vt_lvt_pct: String(Math.max(10, +(34.2 + prof.lvtDelta * 0.7).toFixed(1))), vt_lvt_llp_pct: String(Math.max(4, +(12.0 + prof.lvtDelta * 0.3).toFixed(1))), vt_rvt_pct: '31.8', vt_rvt_llp_pct: '12.0', vt_hvt_pct: String(Math.max(2, +(6.8 - prof.lvtDelta * 0.6).toFixed(1))), vt_hvt_llp_pct: String(Math.max(2, +(3.2 - prof.lvtDelta * 0.4).toFixed(1))) }, drive: { drv_sub1x_pct: '7.5', drv_d1_d3_pct: '69.0', drv_d4_plus_pct: '23.5', bins: { D1: '30.0', D2: '25.0', D4: '13.5', D8: '6.2' } } },
          { path: 'u_tex', name: 'u_tex', depth: 1, area: { total_area: String(Math.round(131000 * scale)), logic_area: String(Math.round(89200 * scale)), sram_area: '41800', cts_area_pct: prof.ctsAreaPct.toFixed(1), gate_count: Math.round(4247619 * scale) }, vth: { vt_slvt_pct: '0.0', vt_slvt_llp_pct: '0.0', vt_lvt_pct: '18.5', vt_lvt_llp_pct: '10.5', vt_rvt_pct: '36.0', vt_rvt_llp_pct: '17.0', vt_hvt_pct: '11.5', vt_hvt_llp_pct: '6.5' }, drive: { drv_sub1x_pct: '13.2', drv_d1_d3_pct: '74.8', drv_d4_plus_pct: '12.0', bins: { D1: '36.0', D2: '25.8', D4: '8.0' } } },
          { path: 'u_warp', name: 'u_warp', depth: 1, area: { total_area: String(Math.round(75400 * scale)), logic_area: String(Math.round(51000 * scale)), sram_area: '24400', cts_area_pct: prof.ctsAreaPct.toFixed(1), gate_count: Math.round(2428571 * scale) }, vth: { vt_slvt_pct: '0.0', vt_slvt_llp_pct: '0.0', vt_lvt_pct: '15.0', vt_lvt_llp_pct: '9.0', vt_rvt_pct: '35.0', vt_rvt_llp_pct: '17.0', vt_hvt_pct: '15.0', vt_hvt_llp_pct: '9.0' }, drive: { drv_sub1x_pct: '12.0', drv_d1_d3_pct: '75.0', drv_d4_plus_pct: '13.0', bins: { D1: '35.0', D2: '26.0', D4: '9.0' } } },
        ],
      },
      publishes: demoState.publishes[vid] || [],
    } as T
  }

  const revSaveMatch = /^\/versions\/([^/]+)\/review$/.exec(path)
  if (revSaveMatch && body) {
    demoState.reviews[revSaveMatch[1]] = body as unknown as FloorplanVersionDetail['review']
    return { id: 'rev-1', ...body } as T
  }

  const propSaveMatch = /^\/versions\/([^/]+)\/proposals$/.exec(path)
  if (propSaveMatch && body) {
    const vid = propSaveMatch[1]
    const list = demoState.proposals[vid] || []
    const item: PlacementProposal = {
      id: `prop-${list.length + 1}`,
      title: String(body.title || 'Proposal'),
      note: String(body.note || ''),
      overrides: (body.overrides as MacroOverride[]) || [],
      changed_count: ((body.overrides as MacroOverride[]) || []).length,
      out_of_bounds_count: 0,
      overlap_count: 0,
      created_by: 'demo_user',
      created_at: new Date().toISOString(),
    }
    demoState.proposals[vid] = [item, ...list]
    return item as T
  }

  const prevMatch = /^\/versions\/([^/]+)\/confluence-preview$/.exec(path)
  if (prevMatch && body) {
    const vid = prevMatch[1]
    const isTop = vid.includes('top')
    const blkName = isTop ? (proj?.name || 'SOC_TOP') : (subBlk?.name || 'GPU')
    const fpVer = vid.endsWith('11') && !isTop ? 'FP_v1.1' : (isTop ? 'FP_v1.1' : 'FP_v1.2')
    const revNo = (demoState.publishes[vid]?.length || 0) + 1
    const suffix = String(body.title_suffix || '').trim()
    const title = `[${proj?.name || 'Atlas'}][${blkName}] Floorplan Review - ${fpVer}${suffix ? ` · ${suffix}` : ''} (Rev.${revNo})`
    const cfg = demoState.confluenceCfg[subBlk?.area_id || ''] || demoState.confluenceCfg['project'] || { space_key: 'SOCFP', parent_page_id: '102030', raw_url: '' }
    const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const badge = (v: string) => {
      const up = (v || 'PENDING').toUpperCase()
      const pal: Record<string, [string, string, string]> = {
        PASS: ['Green', '#dcfce7', '#166534'],
        WARN: ['Yellow', '#fef3c7', '#92400e'],
        ACTION: ['Red', '#fee2e2', '#991b1b'],
        'N/A': ['Grey', '#f1f5f9', '#475569'],
      }
      const [col, bg, fg] = pal[up] || ['Grey', '#f1f5f9', '#475569']
      const lbl = up === 'PENDING' ? '미검토' : up
      return {
        xhtml: `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${col}</ac:parameter><ac:parameter ac:name="title">${lbl}</ac:parameter></ac:structured-macro>`,
        html: `<span class="badge" style="background:${bg};color:${fg};">${lbl}</span>`,
      }
    }

    const liveRev = (body.live_review as FloorplanVersionDetail['review'] | undefined) || demoState.reviews[vid] || {
      overall_verdict: isTop ? 'PASS' : 'WARN',
      summary_note: isTop ? 'Sub-block 채널 간격 양호' : 'MBIST_G2의 rf_bank_1 우하단 이격 확인 필요',
      checklist: [],
      review_pins: [],
      datapaths: [],
      ahb_sram_list: [],
    }
    const demoScene = buildDemoScene(isTop, blkName, fpVer)
    const macroByName = new Map(demoScene.macros.map(m => [m.inst_name, m]))
    const macroByShort = new Map(demoScene.macros.map(m => [m.inst_name.split('/').pop() || m.inst_name, m]))
    const ahbRows = (liveRev.ahb_sram_list || []).filter(e => e.inst_name?.trim()).map(e => {
      const hit = macroByName.get(e.inst_name) || macroByShort.get(e.inst_name.split('/').pop() || e.inst_name)
      return {
        inst_name: hit ? hit.inst_name : e.inst_name,
        master: e.master || hit?.master || '—',
        llx: hit?.llx ?? null,
        lly: hit?.lly ?? null,
        orient: hit?.orient ?? '—',
        bist_group: hit?.bist_group ?? '—',
        note: e.note || '',
      }
    })
    const tplItems = (isTop ? defaultTpl.top_items : defaultTpl.subblock_items).filter(x => x.active)
    const vMap = new Map((liveRev.checklist || []).map(c => [c.item_id, c]))
    const mergedChecklist = tplItems.map(it => {
      const cur = vMap.get(it.id)
      return {
        item_id: it.id,
        title: cur?.title || it.title,
        description: cur?.description || it.description,
        verdict: cur?.verdict || 'PENDING',
        comment: cur?.comment || '',
        include_in_export: cur?.include_in_export !== false,
      }
    }).filter(r => r.include_in_export)

    const rawSnaps = (Array.isArray(body.captured_snapshots) ? body.captured_snapshots : []) as NonNullable<ConfluencePublishOptions['captured_snapshots']>
    const atts: { filename: string; byte_length: number; comment: string }[] = []
    const chkSnapMap = new Map<string, { filename: string; caption: string; mime: string; b64: string }[]>()
    const mainSnaps: { filename: string; caption: string; mime: string; b64: string }[] = []
    for (const s of rawSnaps) {
      const bytes = Math.floor((s.content_base64.length * 3) / 4)
      atts.push({ filename: s.filename, byte_length: bytes, comment: s.caption || '도면 캡처' })
      const rec = { filename: s.filename, caption: s.caption || s.filename, mime: s.mime_type || 'image/png', b64: s.content_base64 }
      if (s.checklist_item_id) {
        const arr = chkSnapMap.get(s.checklist_item_id) || []
        arr.push(rec)
        chkSnapMap.set(s.checklist_item_id, arr)
      } else {
        mainSnaps.push(rec)
      }
    }
    if (body.include_overview === true) atts.push({ filename: 'fp_01_overview.png', byte_length: 62400, comment: 'Floorplan Overview' })
    if (body.include_bist === true && !isTop && !chkSnapMap.has('chk_bist_group_mem')) {
      atts.push({ filename: 'fp_02_bist_groups.png', byte_length: 54800, comment: 'Memory BIST Groups' })
    }

    const useGrid = body.screenshot_layout !== 'stack'
    const activeInsts = (Array.isArray(body.active_instances_summary) ? body.active_instances_summary : []) as ConfluenceInstanceSummary[]
    const counts = { PASS: 0, WARN: 0, ACTION: 0, 'N/A': 0, PENDING: 0 }
    for (const r of mergedChecklist) counts[(r.verdict in counts ? r.verdict : 'PENDING') as keyof typeof counts]++
    const totalShots = mainSnaps.length + mergedChecklist.reduce((sum, r) => sum + (chkSnapMap.get(r.item_id)?.length || 0), 0)

    const renderSection = (forHtml: boolean) => {
      const bOf = (v: string) => (forHtml ? badge(v).html : badge(v).xhtml)
      const imgOf = (rec: { filename: string; caption: string; mime: string; b64: string }, width = 920) =>
        forHtml
          ? `<p class="fp-shot-cap"><strong>${esc(rec.caption)}</strong></p><figure class="fp-fig"><img src="data:${rec.mime};base64,${rec.b64}" alt="${esc(rec.caption)}" title="${esc(rec.filename)}" /></figure>`
          : `<p class="fp-shot-cap"><strong>${esc(rec.caption)}</strong></p><p><ac:image ac:width="${width}"><ri:attachment ri:filename="${esc(rec.filename)}"/></ac:image></p>`

      const renderShotPairs = (shots: { filename: string; caption: string; mime: string; b64: string }[]) => {
        if (!shots.length) return []
        if (!useGrid || shots.length === 1) return shots.map(s => imgOf(s, 920))
        const rows: string[] = [`<table class="fp-shot-grid"><tbody>`]
        for (let i = 0; i < shots.length; i += 2) {
          const left = shots[i]
          const right = shots[i + 1]
          if (!right) {
            rows.push(`<tr><td colspan="2" style="width:100%;vertical-align:top;">${imgOf(left, 920)}</td></tr>`)
          } else {
            rows.push(
              `<tr><td style="width:50%;vertical-align:top;">${imgOf(left, 520)}</td>` +
              `<td style="width:50%;vertical-align:top;">${imgOf(right, 520)}</td></tr>`,
            )
          }
        }
        rows.push(`</tbody></table>`)
        return rows
      }

      const renderAhbTable = () => {
        if (!ahbRows.length) return `<p style="color:#92400e;font-size:13px;"><em>※ AHB Bus Access 필요 SRAM Memory List 미등록</em></p>`
        return `<p><strong>AHB Bus Access 필요 SRAM Memory List (${ahbRows.length}개)</strong></p><table><thead><tr><th>#</th><th>SRAM Instance</th><th>Master</th><th>배치 좌표 (µm)</th><th>방향</th><th>BIST Group</th><th>Async Bridge / 포트 근접 메모</th></tr></thead><tbody>${ahbRows.map((sr, i) => `<tr><td>${i + 1}</td><td><code>${esc(sr.inst_name)}</code></td><td><code>${esc(sr.master)}</code></td><td>${sr.llx !== null && sr.lly !== null ? `<code>(${sr.llx}, ${sr.lly})</code>` : '<span style="color:#92400e;">도면 미매칭</span>'}</td><td><code>${esc(sr.orient)}</code></td><td>${esc(sr.bist_group)}</td><td>${sr.note ? esc(sr.note) : '—'}</td></tr>`).join('')}</tbody></table>`
      }

      const rawBounds = (liveRev.user_bounds || []) as UserFloorplanBound[]
      const ubSummaryArr = (Array.isArray(body.user_bounds_summary) ? body.user_bounds_summary : []) as ConfluenceUserBoundSummary[]
      const ubSummaryMap = new Map(ubSummaryArr.map(s => [s.id || s.name, s]))
      const renderUserBoundsTable = () => {
        if (!rawBounds.length) return ''
        const cmdLines: string[] = []
        const rowsHtml = rawBounds.map((ub, i) => {
          const toolLbl = ub.source_tool === 'fusion_compiler' ? 'Fusion Compiler' : 'Innovus'
          const allPts = [...(ub.points || []), ...((ub.extra_polygons || []).flat())]
          const xs = allPts.map(p => p[0])
          const ys = allPts.map(p => p[1])
          const coordStr = xs.length ? `<code>(${Math.min(...xs).toFixed(1)}, ${Math.min(...ys).toFixed(1)}) ~ (${Math.max(...xs).toFixed(1)}, ${Math.max(...ys).toFixed(1)})</code>` : '—'
          const patStr = ub.member_patterns?.length ? ub.member_patterns.slice(0, 4).map(p => `<code>${esc(p)}</code>`).join(', ') : '—'
          const sum = ubSummaryMap.get(ub.id) || ubSummaryMap.get(ub.name)
          const ffOnly = Boolean(ub.ff_only)
          const btypeLbl = ffOnly ? `${ub.bound_type.toUpperCase()} · FF ONLY` : ub.bound_type.toUpperCase()
          const containStr = sum && sum.inside_pct !== null
            ? `<span style="color:${sum.inside_pct >= 99.5 && !sum.outside_macros.length ? '#166534' : sum.inside_pct >= 80 && !sum.outside_macros.length ? '#b45309' : '#dc2626'};font-weight:700;">${ffOnly ? 'FF/LAT ' : ''}${sum.inside_pct.toFixed(1)}% 포함</span>${sum.outside_cells > 0 ? ` (이탈 ${ffOnly ? '' : '~'}${sum.outside_cells.toLocaleString()} ${ffOnly ? 'FF/LAT' : 'cells'})` : ''}`
            : '—'
          if (ub.command?.trim()) cmdLines.push(`# [${toolLbl}] ${ub.name}\n${ub.command.trim()}`)
          return `<tr><td>${i + 1}</td><td><code>${esc(ub.name)}</code></td><td>${esc(toolLbl)}</td><td><code>${esc(btypeLbl)}</code></td><td>${coordStr}</td><td>${patStr}</td><td>${containStr}</td></tr>`
        }).join('')
        const cmdBlock = cmdLines.length
          ? `<pre style="margin:6px 0 12px;padding:9px 12px;border:1px solid #cbd5e1;border-radius:6px;background:#0f172a;color:#e2e8f0;overflow:auto;font-size:11.5px;line-height:1.45;"><code style="background:transparent;color:inherit;padding:0;font-size:inherit;">${esc(cmdLines.join('\n'))}</code></pre>`
          : ''
        return `<p><strong>CMU Floorplan Bound 설정 (${rawBounds.length}개)</strong></p><table><thead><tr><th>#</th><th>Bound 이름</th><th>Tool</th><th>유형</th><th>좌표 (µm)</th><th>대상 패턴</th><th>포함률 / 이탈</th></tr></thead><tbody>${rowsHtml}</tbody></table>${cmdBlock}`
      }

      const lines: string[] = [
        `<p><strong>Design Atlas Floorplan Review</strong> · <code>Rev.${revNo}</code></p>`,
        `<table class="fp-meta-tbl"><tbody>`,
        `<tr><th>Project / 대상</th><td><strong>${esc(proj?.name || 'Atlas')}</strong> / ${isTop ? 'TOP (Full-chip)' : `Sub-block (${esc(blkName)})`}</td><th>Floorplan 버전</th><td><strong>${esc(fpVer)}</strong></td><th>종합 판정</th><td>${bOf(liveRev.overall_verdict)}</td></tr>`,
        `<tr><th>첨부 스크린샷</th><td><strong>${totalShots}장</strong></td><th>체크리스트</th><td colspan="3">${mergedChecklist.length ? `PASS <strong>${counts.PASS}</strong> · WARN <strong>${counts.WARN}</strong> · ACTION <strong>${counts.ACTION}</strong> · 미검토 ${counts.PENDING}` : '—'}</td></tr>`,
        `</tbody></table>`,
      ]
      if (liveRev.summary_note?.trim()) {
        const noteHtml = esc(liveRev.summary_note.trim()).replace(/\n/g, '<br/>')
        lines.push(forHtml
          ? `<div class="info-box"><strong>종합 검토 의견</strong><p>${noteHtml}</p></div>`
          : `<ac:structured-macro ac:name="info"><ac:parameter ac:name="title">종합 검토 의견</ac:parameter><ac:rich-text-body><p>${noteHtml}</p></ac:rich-text-body></ac:structured-macro>`)
      }

      let secNo = 1
      if (mainSnaps.length) {
        lines.push(`<h2>${secNo++}. Floorplan 추가 뷰 스크린샷 (${mainSnaps.length}장)</h2>`)
        lines.push(...renderShotPairs(mainSnaps))
      }

      let ahbRendered = false
      let boundsRendered = false
      if (mergedChecklist.length) {
        lines.push(`<h2>${secNo++}. 체크리스트별 Floorplan 스크린샷</h2>`)
        const pendingCards: { idx: number; r: ChecklistVerdict; snaps: { filename: string; caption: string; mime: string; b64: string }[] }[] = []
        const renderCompactCard = (c: { idx: number; r: ChecklistVerdict; snaps: { filename: string; caption: string; mime: string; b64: string }[] }, imgWidth = 520) => {
          const parts = [`<p class="fp-chk-card-head"><strong>${c.idx}. ${esc(c.r.title)}</strong> ${bOf(c.r.verdict)}</p>`]
          if (c.r.comment.trim()) parts.push(`<p class="fp-chk-comment">${esc(c.r.comment.trim()).replace(/\n/g, '<br/>')}</p>`)
          if (c.snaps.length) parts.push(imgOf(c.snaps[0], imgWidth))
          return parts.join('')
        }
        const flushCards = () => {
          if (!pendingCards.length) return
          lines.push(`<table class="fp-shot-grid"><tbody>`)
          for (let i = 0; i < pendingCards.length; i += 2) {
            const left = pendingCards[i]
            const right = pendingCards[i + 1]
            if (!right) {
              lines.push(`<tr><td colspan="2" style="width:100%;vertical-align:top;">${renderCompactCard(left, 920)}</td></tr>`)
            } else {
              lines.push(
                `<tr><td style="width:50%;vertical-align:top;">${renderCompactCard(left, 520)}</td>` +
                `<td style="width:50%;vertical-align:top;">${renderCompactCard(right, 520)}</td></tr>`,
              )
            }
          }
          lines.push(`</tbody></table>`)
          pendingCards.length = 0
        }

        mergedChecklist.forEach((r, i) => {
          const idx = i + 1
          const itemSnaps = chkSnapMap.get(r.item_id) || []
          const isWide = r.item_id === AHB_CHECKLIST_ITEM_ID || (r.item_id === CMU_CHECKLIST_ITEM_ID && rawBounds.length > 0) || itemSnaps.length >= 2 || !useGrid
          if (!isWide) {
            pendingCards.push({ idx, r, snaps: itemSnaps })
            return
          }
          flushCards()
          lines.push(`<h3>${idx}. ${esc(r.title)} ${bOf(r.verdict)}</h3>`)
          if (r.comment.trim()) lines.push(`<p>${esc(r.comment.trim()).replace(/\n/g, '<br/>')}</p>`)
          if (r.item_id === CMU_CHECKLIST_ITEM_ID && rawBounds.length > 0) {
            lines.push(renderUserBoundsTable())
            boundsRendered = true
          }
          if (r.item_id === AHB_CHECKLIST_ITEM_ID) {
            lines.push(renderAhbTable())
            ahbRendered = true
          }
          if (itemSnaps.length) lines.push(...renderShotPairs(itemSnaps))
        })
        flushCards()
      }
      if (rawBounds.length && !boundsRendered) lines.push(renderUserBoundsTable())
      if (ahbRows.length && !ahbRendered) lines.push(renderAhbTable())

      if (body.include_instances === true && activeInsts.length) {
        lines.push(`<h2>${secNo++}. 표시 Instance 물리 배치 요약</h2>`)
        lines.push(`<table><thead><tr><th>Instance 경로</th><th>Std-cell 수</th><th>셀 면적 (µm²)</th><th>소속 Hard Macro</th></tr></thead><tbody>`)
        for (const inst of activeInsts) {
          lines.push(`<tr><td><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${esc(inst.color)};margin-right:6px;"></span><code>${esc(inst.path)}</code></td><td>${inst.cell_count.toLocaleString()}</td><td>${inst.area_um2.toLocaleString()}</td><td>${inst.macro_count}</td></tr>`)
        }
        lines.push(`</tbody></table>`)
      }
      const ctsClocks = (Array.isArray(body.cts_clocks_summary) ? body.cts_clocks_summary : []) as CtsClockSummary[]
      if (body.include_cts_summary === true && ctsClocks.length) {
        lines.push(`<h2>${secNo++}. CTS · Clock Tree QoR 요약</h2>`)
        lines.push(`<table><thead><tr><th>Clock</th><th>Sink 수</th><th>Clock Cell</th><th>Depth (Min~Max)</th><th>Latency (Min~Max ps)</th><th>Global Skew (ps)</th><th>Max Slew (ps)</th><th>Bound 이탈</th></tr></thead><tbody>`)
        for (const ck of ctsClocks) {
          const latStr = ck.min_latency_ps !== null && ck.max_latency_ps !== null ? `${ck.min_latency_ps} ~ ${ck.max_latency_ps}` : '—'
          const oobHtml = ck.out_of_bound_sinks > 0 ? `<span style="color:#dc2626;font-weight:700;">${ck.out_of_bound_sinks}개</span>` : '0'
          lines.push(`<tr><td><code>${esc(ck.name)}</code></td><td>${ck.sink_count.toLocaleString()}</td><td>${ck.cell_count.toLocaleString()}</td><td>L${ck.min_depth} ~ L${ck.max_depth}</td><td>${latStr}</td><td><strong>${ck.global_skew_ps ?? '—'}</strong></td><td>${ck.max_slew_ps ?? '—'}</td><td>${oobHtml}</td></tr>`)
        }
        lines.push(`</tbody></table>`)
      }
      if (body.include_step_progression === true) {
        const allDemoVers: FloorplanVersionSummary[] = [
          ...buildDemoStepSummaries(proj, topBlk, true),
          ...(subBlk && subBlk !== topBlk ? buildDemoStepSummaries(proj, subBlk, false) : []),
        ]
        const curDemo = allDemoVers.find(v => v.id === vid)
        const sibs = curDemo
          ? allDemoVers
              .filter(v => v.block_id === curDemo.block_id && v.net_ver === curDemo.net_ver && v.revision === curDemo.revision && v.layout === curDemo.layout)
              .sort((a, b) => compareStageKeys(a.eco_num || a.step, b.eco_num || b.step))
          : []
        if (sibs.length) {
          const firstLbl = getStageSpec(sibs[0].eco_num || sibs[0].step).label
          const lastLbl = getStageSpec(sibs[sibs.length - 1].eco_num || sibs[sibs.length - 1].step).label
          lines.push(`<h2>${secNo++}. 물리 단계 · ECO 추이 요약 (${esc(firstLbl)} → ${esc(lastLbl)})</h2>`)
          lines.push(`<table><thead><tr><th>ECO / 단계</th><th>판정</th><th>Std-cell 수</th><th>Density Peak / Mean</th><th>Hotspot (≥85%)</th><th>CTS Buffers</th><th>Worst Skew (ps)</th><th>Bound 이탈</th></tr></thead><tbody>`)
          for (const s of sibs) {
            const k = s.step_kpi || {}
            const stepTag = getStageSpec(s.eco_num || s.step).label
            const curMark = s.id === vid ? ' <em>(현재)</em>' : ''
            lines.push(`<tr><td><strong>${esc(stepTag)}</strong>${curMark}</td><td>${bOf(s.overall_verdict)}</td><td>${k.std_cell_count != null ? k.std_cell_count.toLocaleString() : '—'}</td><td>${k.density_peak_pct != null ? `${k.density_peak_pct}%` : '—'} / ${k.density_mean_pct != null ? `${k.density_mean_pct}%` : '—'}</td><td>${k.density_hotspot_bins ?? '—'}</td><td>${k.cts_node_count != null ? k.cts_node_count.toLocaleString() : '—'}</td><td>${k.cts_worst_skew_ps != null ? `${k.cts_worst_skew_ps} ps` : '—'}</td><td>${k.cts_out_of_bound_sinks ?? '—'}</td></tr>`)
          }
          lines.push(`</tbody></table>`)
        }
      }
      if (body.include_metrics === true) {
        lines.push(`<h2>${secNo++}. 물리 지표 요약 (Area · LVT Ratio · Drive Strength)</h2>`)
        lines.push(`<table><thead><tr><th>분류</th><th>주요 지표</th><th>수치</th></tr></thead><tbody><tr><td><strong>Area</strong></td><td>Total / Logic / SRAM / CTS</td><td>Total 482,600 · Logic 362,800 · SRAM 98,400 · CTS 4.43%</td></tr><tr><td><strong>Vth</strong></td><td>LVT / RVT / HVT</td><td><strong>LVT 34.2%</strong> · RVT 49.6% · HVT 16.2%</td></tr><tr><td><strong>Drive</strong></td><td>sub-1x / D1–D3 / D4+</td><td>sub-1x 11.2% · D1–D3 72.5% · D4+ 16.3%</td></tr></tbody></table>`)
      }
      if (body.include_pins === true && liveRev.review_pins?.length) {
        lines.push(`<h2>${secNo++}. 도면 위치별 코멘트 (Review Pins)</h2>`)
        lines.push(`<table><thead><tr><th>#</th><th>구분</th><th>좌표 (µm)</th><th>제목 및 상세 의견</th><th>상태</th></tr></thead><tbody>`)
        for (const pin of liveRev.review_pins) {
          lines.push(`<tr><td><strong>#${pin.number}</strong></td><td>${bOf(pin.severity)}</td><td><code>(${pin.x}, ${pin.y})</code></td><td><strong>${esc(pin.title)}</strong>${pin.comment ? `<br/>${esc(pin.comment)}` : ''}</td><td>${pin.resolved ? '해결됨' : '미해결'}</td></tr>`)
        }
        lines.push(`</tbody></table>`)
      }
      return lines.join('\n')
    }

    const storage_xhtml = renderSection(false)
    const standalone_html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"/><title>${esc(title)}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Pretendard","Segoe UI",sans-serif;color:#0f172a;background:#fff;max-width:1240px;margin:16px auto;padding:0 20px 32px;line-height:1.48;font-size:13.5px}h1{font-size:19px;border-bottom:2px solid #0f172a;padding-bottom:6px;margin:0 0 10px}h2{font-size:15.5px;margin:18px 0 8px;border-left:3.5px solid #2563eb;padding-left:9px}h3{font-size:14px;margin:14px 0 6px;display:flex;align-items:center;gap:8px}h4{font-size:13.5px;margin:12px 0 6px;display:flex;align-items:center;gap:8px}table{border-collapse:collapse;width:100%;margin:8px 0 14px;font-size:12.5px}th,td{border:1px solid #cbd5e1;padding:6px 9px;text-align:left;vertical-align:top}th{background:#f8fafc;font-weight:600;color:#334155;white-space:nowrap}table.fp-shot-grid{border-collapse:separate;border-spacing:10px;margin:6px -10px 14px;width:calc(100% + 20px);table-layout:fixed}table.fp-shot-grid td{border:1px solid #cbd5e1;border-radius:8px;background:#f8fafc;padding:10px}table.fp-shot-grid td:empty{border:none;background:transparent}.fp-chk-card-head{margin:0 0 5px;font-size:13px;display:flex;align-items:center;justify-content:space-between;gap:8px}.fp-chk-comment{margin:0 0 6px;font-size:12.5px;color:#334155}.fp-shot-cap{margin:0 0 6px;font-size:12.5px;color:#1e293b}code{font-family:monospace;background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:12px}.badge{display:inline-block;padding:2px 8px;border-radius:4px;font-weight:700;font-size:11px;white-space:nowrap}.info-box{margin:10px 0 14px;padding:10px 13px;border:1px solid #bfdbfe;border-left:4px solid #2563eb;border-radius:6px;background:#eff6ff}.info-box strong{display:block;margin-bottom:3px;color:#1e3a8a}.info-box p{margin:0}.fp-fig{margin:4px 0 8px;padding:6px;border:1px solid #e2e8f0;border-radius:6px;background:#fff}table.fp-shot-grid .fp-fig{margin:0;padding:4px}.fp-fig img{display:block;width:100%;height:auto;border-radius:4px;background:#fff}</style></head><body><h1>${esc(title)}</h1>${renderSection(true)}</body></html>`
    return {
      title,
      publish_rev: revNo,
      space_key: cfg.space_key || 'SOCFP',
      parent_page_id: cfg.parent_page_id || '102030',
      attachment_count: atts.length,
      total_attachment_bytes: atts.reduce((s, a) => s + a.byte_length, 0),
      attachments: atts,
      storage_xhtml,
      standalone_html,
    } as T
  }

  const pubMatch = /^\/versions\/([^/]+)\/confluence-publish$/.exec(path)
  if (pubMatch && body) {
    const vid = pubMatch[1]
    if (body.live_review) {
      demoState.reviews[vid] = body.live_review as FloorplanVersionDetail['review']
    }
    const list = demoState.publishes[vid] || []
    const revNo = list.length + 1
    const rawSnaps = Array.isArray(body.captured_snapshots) ? body.captured_snapshots : []
    const hasBistLive = rawSnaps.some((s: { checklist_item_id?: string | null }) => s.checklist_item_id === 'chk_bist_group_mem')
    const attCount = rawSnaps.length + (body.include_overview === true ? 1 : 0) + (body.include_bist === true && !hasBistLive ? 1 : 0)
    const entry = {
      id: `pub-${revNo}`,
      publish_rev: revNo,
      title: `[${proj?.name || 'Atlas'}] Floorplan Review (Rev.${revNo})`,
      space_key: 'SOCFP',
      parent_page_id: '102030',
      page_id: String(900100 + revNo),
      page_url: `https://confluence.example/pages/viewpage.action?pageId=${900100 + revNo}`,
      attachment_count: attCount,
      total_attachment_bytes: 117200 + rawSnaps.length * 95000,
      created_at: new Date().toISOString(),
    }
    demoState.publishes[vid] = [entry, ...list]
    return entry as T
  }

  // --- TOP Floorplan Review Demo APIs ---
  const topCatMatch = /^\/projects\/([^/?]+)\/top-catalog/.exec(path)
  if (topCatMatch && !body) {
    const pid = decodeURIComponent(topCatMatch[1])
    const demoSubBlocks = [
      {
        block_id: 'demo-blk-cpu',
        block_name: 'CPU_CORE',
        is_top: false,
        fp_versions: [
          {
            id: 'demo-top-sub::cpu::cts',
            block_id: 'demo-blk-cpu',
            fp_ver: 'NET_02/rev2/POST/cts',
            step: 'cts',
            design_stage: 'cts',
            net_ver: 'NET_02',
            revision: 'rev2',
            layout: 'POST',
            eco_num: 'cts',
            scope_kind: 'subblock' as const,
            design_name: 'CPU_CORE',
            title: 'CPU_CORE · NET_02 · rev2 · CTS',
            stats: { die_width_um: 920, die_height_um: 760, die_area_um2: 646400, std_cell_area_um2: 332000, macro_area_um2: 148000, sram_count: 6, macro_count: 7, pin_count: 14 },
          },
          {
            id: 'demo-top-sub::cpu::place',
            block_id: 'demo-blk-cpu',
            fp_ver: 'NET_02/rev1/POST/place',
            step: 'place',
            design_stage: 'place',
            net_ver: 'NET_02',
            revision: 'rev1',
            layout: 'POST',
            eco_num: 'place',
            scope_kind: 'subblock' as const,
            design_name: 'CPU_CORE',
            title: 'CPU_CORE · NET_02 · rev1 · PLACE',
            stats: { die_width_um: 920, die_height_um: 760, die_area_um2: 646400, std_cell_area_um2: 318000, macro_area_um2: 148000, sram_count: 6, macro_count: 7, pin_count: 14 },
          },
        ],
        area_uploads: [
          {
            id: 'demo-area-cpu-cts',
            block_id: 'demo-blk-cpu',
            version_id: 'demo-ver-cpu',
            original_filename: 'cpu_core_cts_area.csv',
            process_label: 'TT',
            design_stage: 'cts',
            step: 'cts',
            total_area: 480000,
            logic_area: 332000,
            sram_area: 148000,
            total_cells: 245000,
            sram_cells: 6,
            gate_count: 1660000,
          },
        ],
      },
      {
        block_id: 'demo-blk-gpu',
        block_name: 'GPU_SHADER',
        is_top: false,
        fp_versions: [
          {
            id: 'demo-top-sub::gpu::cts',
            block_id: 'demo-blk-gpu',
            fp_ver: 'NET_02/rev2/POST/cts',
            step: 'cts',
            design_stage: 'cts',
            net_ver: 'NET_02',
            revision: 'rev2',
            layout: 'POST',
            eco_num: 'cts',
            scope_kind: 'subblock' as const,
            design_name: 'GPU_SHADER',
            title: 'GPU_SHADER · NET_02 · rev2 · CTS',
            stats: { die_width_um: 1140, die_height_um: 1320, die_area_um2: 1382400, std_cell_area_um2: 718000, macro_area_um2: 335000, sram_count: 8, macro_count: 10, pin_count: 16 },
          },
        ],
        area_uploads: [
          {
            id: 'demo-area-gpu-cts',
            block_id: 'demo-blk-gpu',
            version_id: 'demo-ver-gpu',
            original_filename: 'gpu_shader_cts_area.csv',
            process_label: 'TT',
            design_stage: 'cts',
            step: 'cts',
            total_area: 1053000,
            logic_area: 718000,
            sram_area: 335000,
            total_cells: 512000,
            sram_cells: 8,
            gate_count: 3590000,
          },
        ],
      },
      {
        block_id: 'demo-blk-npu',
        block_name: 'NPU_TILE',
        is_top: false,
        fp_versions: [
          {
            id: 'demo-top-sub::npu::cts',
            block_id: 'demo-blk-npu',
            fp_ver: 'NET_02/rev2/POST/cts',
            step: 'cts',
            design_stage: 'cts',
            net_ver: 'NET_02',
            revision: 'rev2',
            layout: 'POST',
            eco_num: 'cts',
            scope_kind: 'subblock' as const,
            design_name: 'NPU_TILE',
            title: 'NPU_TILE · NET_02 · rev2 · CTS',
            stats: { die_width_um: 920, die_height_um: 700, die_area_um2: 644000, std_cell_area_um2: 356000, macro_area_um2: 142000, sram_count: 6, macro_count: 6, pin_count: 12 },
          },
        ],
        area_uploads: [
          {
            id: 'demo-area-npu-cts',
            block_id: 'demo-blk-npu',
            version_id: 'demo-ver-npu',
            original_filename: 'npu_tile_cts_area.csv',
            process_label: 'TT',
            design_stage: 'cts',
            step: 'cts',
            total_area: 498000,
            logic_area: 356000,
            sram_area: 142000,
            total_cells: 268000,
            sram_cells: 6,
            gate_count: 1780000,
          },
        ],
      },
      {
        block_id: 'demo-blk-isp',
        block_name: 'ISP_DMA',
        is_top: false,
        fp_versions: [],
        area_uploads: [
          {
            id: 'demo-area-isp-syn',
            block_id: 'demo-blk-isp',
            version_id: 'demo-ver-isp',
            original_filename: 'isp_dma_syn_area.csv',
            process_label: 'TT',
            design_stage: 'syn',
            step: 'syn',
            total_area: 218000,
            logic_area: 168000,
            sram_area: 50000,
            total_cells: 124000,
            sram_cells: 4,
            gate_count: 840000,
          },
        ],
      },
    ]
    const topBlk = proj?.blocks.find(b => b.name.trim() === proj.name.trim()) || proj?.blocks?.[0]
    const topBlkId = topBlk?.area_id || topBlk?.id || 'demo-blk-top'
    const topBlkName = proj?.name || topBlk?.name || 'SOC_TOP'
    const topSummaries = buildDemoStepSummaries(proj, topBlk, true)
    const demoBlocksWithTop = [
      ...demoSubBlocks,
      {
        block_id: topBlkId,
        block_name: topBlkName,
        is_top: true,
        fp_versions: topSummaries.map(v => ({
          id: v.id,
          block_id: topBlkId,
          fp_ver: v.fp_ver,
          step: v.step,
          design_stage: v.design_stage,
          net_ver: v.net_ver,
          revision: v.revision,
          layout: v.layout,
          eco_num: v.eco_num,
          scope_kind: 'top' as const,
          design_name: v.design_name || topBlkName,
          title: v.title || v.fp_ver,
          stats: v.stats || { die_width_um: 2400, die_height_um: 1800, macro_count: 6, sram_count: 0, pin_count: 4 },
        })),
        area_uploads: [],
      },
    ]
    const out: TopCatalogData = {
      project_id: pid,
      project_name: proj?.name || 'SOC_TOP',
      unit_area: 0.2,
      blocks: demoBlocksWithTop,
      top_plans: demoState.topPlans[pid] || [],
    }
    return out as T
  }

  const topBundleMatch = /^\/versions\/([^/?]+)\/top-subblock-bundle/.exec(path)
  if (topBundleMatch && !body) {
    const fvid = decodeURIComponent(topBundleMatch[1])
    if (fvid.includes('::cpu::')) {
      const bundle: TopSubblockBundle = {
        fp_version_id: fvid,
        block_id: 'demo-blk-cpu',
        block_name: 'CPU_CORE',
        fp_ver: fvid.endsWith('place') ? 'NET_02/rev1/POST/place' : 'NET_02/rev2/POST/cts',
        step: fvid.endsWith('place') ? 'place' : 'cts',
        design_name: 'CPU_CORE',
        die_bbox: [0, 0, 920, 760],
        die_polygon: [[0, 0], [920, 0], [920, 520], [700, 520], [700, 760], [0, 760]],
        macros: [
          { inst_name: 'u_l1i/sram_0', master: 'SRAM_256x64', kind: 'sram', llx: 40, lly: 540, width: 150, height: 170, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_l1i/sram_1', master: 'SRAM_256x64', kind: 'sram', llx: 210, lly: 540, width: 150, height: 170, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_l1d/sram_0', master: 'SRAM_256x64', kind: 'sram', llx: 380, lly: 540, width: 150, height: 170, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_l2/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 40, lly: 280, width: 180, height: 210, orient: 'N', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 40, lly: 40, width: 180, height: 210, orient: 'N', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_btb/rf_0', master: 'RF_128x64', kind: 'sram', llx: 720, lly: 290, width: 140, height: 180, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          {
            inst_name: 'u_dbg/rom_0',
            master: 'BOOT_ROM',
            kind: 'macro',
            llx: 720,
            lly: 60,
            width: 160,
            height: 160,
            orient: 'N',
            status: 'FIXED',
            halo_um: [6, 6, 6, 6],
            polygon: [[0, 0], [160, 0], [160, 90], [90, 90], [90, 160], [0, 160]],
          },
        ],
        pins: [
          { name: 'ahb_cpu_gpu_haddr[31:0]', direction: 'OUTPUT', x: 920, y: 390, side: 'R' },
          { name: 'ahb_cpu_gpu_hwdata[31:0]', direction: 'OUTPUT', x: 920, y: 350, side: 'R' },
          { name: 'ahb_cpu_gpu_hrdata[31:0]', direction: 'INPUT', x: 920, y: 310, side: 'R' },
          { name: 'ahb_cpu_gpu_htrans[1:0]', direction: 'OUTPUT', x: 920, y: 280, side: 'R' },
          { name: 'ahb_cpu_gpu_hready', direction: 'INPUT', x: 920, y: 260, side: 'R' },
          { name: 'apb_pll_paddr[15:0]', direction: 'OUTPUT', x: 920, y: 130, side: 'R' },
          { name: 'apb_pll_pwdata[31:0]', direction: 'OUTPUT', x: 920, y: 95, side: 'R' },
          { name: 'ahb_cpu_npu_haddr[31:0]', direction: 'OUTPUT', x: 420, y: 0, side: 'B' },
          { name: 'ahb_cpu_npu_hwdata[31:0]', direction: 'OUTPUT', x: 465, y: 0, side: 'B' },
          { name: 'ahb_cpu_npu_hrdata[31:0]', direction: 'INPUT', x: 510, y: 0, side: 'B' },
          { name: 'ahb_cpu_npu_hsel', direction: 'OUTPUT', x: 550, y: 0, side: 'B' },
          { name: 'irq_gpu_done', direction: 'INPUT', x: 920, y: 450, side: 'R' },
          { name: 'irq_npu_done', direction: 'INPUT', x: 320, y: 0, side: 'B' },
          { name: 'clk_cpu_in', direction: 'INPUT', x: 820, y: 0, side: 'B' },
        ],
        stats: { die_width_um: 920, die_height_um: 760, die_area_um2: 646400, std_cell_area_um2: fvid.endsWith('place') ? 318000 : 332000, macro_area_um2: 148000, sram_count: 6, macro_count: 7 },
      }
      return bundle as T
    }
    if (fvid.includes('::gpu::')) {
      const bundle: TopSubblockBundle = {
        fp_version_id: fvid,
        block_id: 'demo-blk-gpu',
        block_name: 'GPU_SHADER',
        fp_ver: 'NET_02/rev2/POST/cts',
        step: 'cts',
        design_name: 'GPU_SHADER',
        die_bbox: [0, 0, 1140, 1320],
        die_polygon: [[340, 0], [1140, 0], [1140, 1320], [0, 1320], [0, 360], [340, 360]],
        macros: [
          { inst_name: 'u_tex/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 60, lly: 1020, width: 200, height: 240, orient: 'N', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_tex/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 290, lly: 1020, width: 200, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 860, lly: 1020, width: 220, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 860, lly: 740, width: 220, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_2', master: 'SRAM_512x128', kind: 'sram', llx: 860, lly: 460, width: 220, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_l2/sram_3', master: 'SRAM_512x128', kind: 'sram', llx: 860, lly: 180, width: 220, height: 240, orient: 'FN', status: 'FIXED', halo_um: [8, 8, 8, 8] },
          { inst_name: 'u_rf/bank_0', master: 'RF_256x64', kind: 'sram', llx: 400, lly: 80, width: 180, height: 220, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          { inst_name: 'u_rf/bank_1', master: 'RF_256x64', kind: 'sram', llx: 610, lly: 80, width: 180, height: 220, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
          {
            inst_name: 'u_disp/phy_tx',
            master: 'DP_TX_PHY',
            kind: 'macro',
            llx: 880,
            lly: 30,
            width: 210,
            height: 130,
            orient: 'N',
            status: 'FIXED',
            halo_um: [10, 10, 10, 10],
            polygon: [[0, 0], [210, 0], [210, 130], [120, 130], [120, 65], [0, 65]],
          },
        ],
        pins: [
          { name: 'ahb_cpu_gpu_haddr[31:0]', direction: 'INPUT', x: 0, y: 940, side: 'L' },
          { name: 'ahb_cpu_gpu_hwdata[31:0]', direction: 'INPUT', x: 0, y: 900, side: 'L' },
          { name: 'ahb_cpu_gpu_hrdata[31:0]', direction: 'OUTPUT', x: 0, y: 860, side: 'L' },
          { name: 'ahb_cpu_gpu_htrans[1:0]', direction: 'INPUT', x: 0, y: 830, side: 'L' },
          { name: 'ahb_cpu_gpu_hready', direction: 'OUTPUT', x: 0, y: 805, side: 'L' },
          { name: 'irq_gpu_done', direction: 'OUTPUT', x: 0, y: 1010, side: 'L' },
          { name: 'axi_npu_gpu_awaddr[31:0]', direction: 'INPUT', x: 0, y: 560, side: 'L' },
          { name: 'axi_npu_gpu_wdata[127:0]', direction: 'INPUT', x: 0, y: 515, side: 'L' },
          { name: 'axi_npu_gpu_rdata[127:0]', direction: 'OUTPUT', x: 0, y: 470, side: 'L' },
          { name: 'axi_ddr0_awaddr[39:0]', direction: 'OUTPUT', x: 460, y: 0, side: 'B' },
          { name: 'axi_ddr0_wdata[127:0]', direction: 'OUTPUT', x: 520, y: 0, side: 'B' },
          { name: 'axi_ddr0_rdata[127:0]', direction: 'INPUT', x: 580, y: 0, side: 'B' },
          { name: 'axi_ddr1_awaddr[39:0]', direction: 'OUTPUT', x: 860, y: 0, side: 'B' },
          { name: 'axi_ddr1_wdata[127:0]', direction: 'OUTPUT', x: 920, y: 0, side: 'B' },
          { name: 'axi_ddr1_rdata[127:0]', direction: 'INPUT', x: 980, y: 0, side: 'B' },
          { name: 'dp_tx[0]', direction: 'OUTPUT', x: 1140, y: 840, side: 'R' },
        ],
        stats: { die_width_um: 1140, die_height_um: 1320, die_area_um2: 1382400, std_cell_area_um2: 718000, macro_area_um2: 335000, sram_count: 8, macro_count: 9 },
      }
      return bundle as T
    }
    const bundle: TopSubblockBundle = {
      fp_version_id: fvid,
      block_id: 'demo-blk-npu',
      block_name: 'NPU_TILE',
      fp_ver: 'NET_02/rev2/POST/cts',
      step: 'cts',
      design_name: 'NPU_TILE',
      die_bbox: [0, 0, 920, 700],
      die_polygon: [[0, 0], [920, 0], [920, 700], [0, 700]],
      macros: [
        { inst_name: 'u_wbuf/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 60, lly: 440, width: 190, height: 210, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_wbuf/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 280, lly: 440, width: 190, height: 210, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_abuf/sram_0', master: 'SRAM_512x128', kind: 'sram', llx: 60, lly: 60, width: 190, height: 210, orient: 'N', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_abuf/sram_1', master: 'SRAM_512x128', kind: 'sram', llx: 280, lly: 60, width: 190, height: 210, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_obuf/sram_0', master: 'SRAM_256x64', kind: 'sram', llx: 700, lly: 440, width: 160, height: 200, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
        { inst_name: 'u_obuf/sram_1', master: 'SRAM_256x64', kind: 'sram', llx: 700, lly: 80, width: 160, height: 200, orient: 'FN', status: 'FIXED', halo_um: [6, 6, 6, 6] },
      ],
      pins: [
        { name: 'ahb_cpu_npu_haddr[31:0]', direction: 'INPUT', x: 420, y: 700, side: 'T' },
        { name: 'ahb_cpu_npu_hwdata[31:0]', direction: 'INPUT', x: 465, y: 700, side: 'T' },
        { name: 'ahb_cpu_npu_hrdata[31:0]', direction: 'OUTPUT', x: 510, y: 700, side: 'T' },
        { name: 'ahb_cpu_npu_hsel', direction: 'INPUT', x: 550, y: 700, side: 'T' },
        { name: 'irq_npu_done', direction: 'OUTPUT', x: 600, y: 700, side: 'T' },
        { name: 'axi_npu_gpu_awaddr[31:0]', direction: 'OUTPUT', x: 0, y: 470, side: 'L' },
        { name: 'axi_npu_gpu_wdata[127:0]', direction: 'OUTPUT', x: 0, y: 420, side: 'L' },
        { name: 'axi_npu_gpu_rdata[127:0]', direction: 'INPUT', x: 0, y: 370, side: 'L' },
      ],
      stats: { die_width_um: 920, die_height_um: 700, die_area_um2: 644000, std_cell_area_um2: 356000, macro_area_um2: 142000, sram_count: 6, macro_count: 6 },
    }
    return bundle as T
  }

  const topSaveMatch = /^\/projects\/([^/]+)\/top-plans$/.exec(path)
  if (topSaveMatch && body) {
    const pid = decodeURIComponent(topSaveMatch[1])
    const list = demoState.topPlans[pid] || []
    const existingId = typeof body.plan_id === 'string' && body.plan_id ? body.plan_id : null
    const now = new Date().toISOString()
    const saved: TopFloorplanPlan = {
      ...(body as unknown as TopFloorplanPlan),
      id: existingId || `demo-top-plan-${Date.now()}`,
      entity_id: existingId || `demo-top-plan-ent-${Date.now()}`,
      row_version: existingId ? ((list.find(x => x.id === existingId)?.row_version || 1) + 1) : 1,
      created_by: 'Demo Engineer',
      updated_at: now,
    }
    demoState.topPlans[pid] = [saved, ...list.filter(x => x.id !== saved.id)]
    return saved as T
  }

  const topDelMatch = /^\/top-plans\/([^/]+)\/delete$/.exec(path)
  if (topDelMatch && body) {
    const planId = decodeURIComponent(topDelMatch[1])
    for (const key of Object.keys(demoState.topPlans)) {
      demoState.topPlans[key] = demoState.topPlans[key].filter(x => x.id !== planId)
    }
    return { id: planId, deleted: true } as T
  }

  return {} as T
}
