/** Compact JSON context digest builder for OA Floorplan AI Planner. */
import { DEFAULT_CTS_VIEW_STATE } from '../ctsPack'
import { hasDriveClockSplitData, hasDriveD8Data, hasDriveDeltaData, normalizeDensityMapMode } from '../densityMap'
import { extractSceneCellComposition } from '../floorplanApi'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'
import { resolveVersionStage } from '../designSteps'
import { FLOORPLAN_COMMAND_SCHEMA_VERSION } from '../floorplanCommandSchema'
import { getEffectiveMacrosForPane, type FloorplanCommandHost } from './engineTypesAndMatchers'
import { countCornerVertices, hasRoiSplitVertices } from '../utilProbePolygon'
import { psToNs } from '../../timing/timingUnits'
import {
  DEFAULT_FLOW_STEP_MODE,
  buildDataFlowStepPlan,
  clampFlowStep,
  currentFlowView,
  flowViewsOf,
  resolveMermaidToFloorplan,
  subgraphGroups,
} from '../mermaidDataPath'

/* -------------------------------------------------------------------------- */
/* Compact Context Digest (Phase 2 LLM Input Contract, ~3–8 KB)               */
/* -------------------------------------------------------------------------- */

export function buildFloorplanContextDigest(host: FloorplanCommandHost): Record<string, unknown> {
  const focusedPane = host.panes.find(p => p.paneId === host.focusedPaneId) || host.panes[0] || null
  const primaryPane = host.panes.find(p => p.isPrimary) || focusedPane
  const sc = focusedPane?.scene || null
  const viewState = focusedPane?.canvasHandle?.getViewState() || null
  const auxState = focusedPane?.canvasHandle?.getCanvasAuxState() || null

  const macroKindCounts: Record<string, number> = {}
  const macroMasterCounts = new Map<string, { master: string; kind: string; count: number }>()
  const macroPrefixCounts = new Map<string, number>()
  if (sc) {
    for (const m of sc.macros) {
      macroKindCounts[m.kind] = (macroKindCounts[m.kind] || 0) + 1
      const mEntry = macroMasterCounts.get(m.master)
      if (mEntry) mEntry.count += 1
      else macroMasterCounts.set(m.master, { master: m.master, kind: m.kind, count: 1 })
      const slash = m.inst_name.lastIndexOf('/')
      const pref = m.hier_prefix || (slash > 0 ? m.inst_name.slice(0, slash) : '')
      if (pref) macroPrefixCounts.set(pref, (macroPrefixCounts.get(pref) || 0) + 1)
    }
  }
  const macroMastersSummary = Array.from(macroMasterCounts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
  const macroPrefixesSummary = Array.from(macroPrefixCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([prefix, count]) => ({ prefix, count }))

  const topModules = focusedPane?.cellPackStore
    ? focusedPane.cellPackStore.treeRoots
        .slice(0, 24)
        .map(r => ({
          path: r.node.path,
          cells: r.subtreeCellCount,
          area_um2: Number(r.subtreeAreaUm2.toFixed(1)),
        }))
    : (sc?.module_regions || []).slice(0, 24).map(mr => ({
        path: mr.hier_path,
        cells: mr.cell_count,
        area_um2: Number(mr.area_um2.toFixed(1)),
      }))

  const ctsClocks = focusedPane?.ctsPackStore
    ? focusedPane.ctsPackStore.index.clocks.slice(0, 20).map(c => ({
        id: c.id,
        name: c.name,
        sinks: c.sink_count,
        max_depth: c.max_depth,
        skew_ps: c.global_skew_ps,
        oob: c.out_of_bound_sinks,
      }))
    : []

  const routingLayers = focusedPane?.routingPackStore
    ? focusedPane.routingPackStore.index.layers.map(l => ({
        id: l.id,
        name: l.name,
        kind: l.kind,
        peak_pct: l.peak_pct,
        overflow_bins: l.overflow_bins,
      }))
    : []

  const curProj = host.projects.find(p => p.id === host.projectId)
  const explicitTopId = (curProj?.top_block_id || '').trim()
  const effectiveTopBlock = curProj
    ? (explicitTopId
      ? curProj.blocks.find(b => b.nativeId === explicitTopId || b.id === explicitTopId)
      : curProj.blocks.find(b => b.name.trim() === curProj.name.trim()))
    : undefined

  return {
    schema: FLOORPLAN_COMMAND_SCHEMA_VERSION,
    scope: {
      project: host.projectName,
      block: host.blockName,
      scope_kind: sc?.scope_kind || (host.isTop ? 'top' : 'subblock'),
      is_top_block: host.isTop,
      top_block_name: effectiveTopBlock?.name || null,
      top_block_explicit: Boolean(explicitTopId),
      is_favorite_project: Boolean(host.isFavoriteProject),
      is_favorite_block: Boolean(host.isFavoriteBlock),
      design_name: sc?.design_name || '',
      fp_ver: host.detail?.fp_version?.fp_ver || sc?.fp_ver || '',
      design_stage: host.detail?.fp_version?.design_stage || sc?.design_stage || null,
      die_bbox: sc?.die_bbox || null,
      die_center: sc?.die_bbox
        ? [
            Number(((sc.die_bbox[0] + sc.die_bbox[2]) * 0.5).toFixed(1)),
            Number(((sc.die_bbox[1] + sc.die_bbox[3]) * 0.5).toFixed(1)),
          ]
        : null,
      can_write: host.canWrite,
      unsaved_changes: host.unsavedChanges
        ? { review: host.unsavedChanges.review, moved_macros: host.unsavedChanges.movedMacros }
        : null,
      compare_fp_id: host.compareFpId || null,
    },
    available_data: {
      has_cell_pack: Boolean(focusedPane?.cellPackStore),
      has_per_cell_vth: Boolean(focusedPane?.cellPackStore?.hasCellAttrs),
      has_high_res_vt_raster: Boolean(focusedPane?.cellPackStore?.hasVtRaster),
      has_cell_name_pack: Boolean(focusedPane?.cellNamePackStore),
      has_full_hier_tree: Boolean(focusedPane?.cellNamePackStore?.hierTree),
      hier_max_depth: focusedPane?.cellNamePackStore?.hierTree?.maxDepth ?? focusedPane?.cellPackStore?.index.hier_depth ?? 0,
      has_pin_pack: Boolean(focusedPane?.pinPackStore),
      has_pmk_pack: Boolean(focusedPane?.hasPmkPack || focusedPane?.pmkPackSummary || focusedPane?.pmkPackStore),
      pmk_summary: focusedPane?.pmkPackSummary
        ? {
            cell_count: focusedPane.pmkPackSummary.cell_count,
            area_um2: focusedPane.pmkPackSummary.area_um2,
            type_counts: focusedPane.pmkPackSummary.type_counts,
          }
        : null,
      has_net_route_pack: Boolean(focusedPane?.hasNetRoutePack),
      has_connectivity_pack: Boolean(focusedPane?.hasConnectivityPack),
      has_cts_pack: Boolean(focusedPane?.ctsPackStore),
      has_scan_pack: Boolean(focusedPane?.hasScanPack || focusedPane?.scanPackStore),
      scan_summary: focusedPane?.scanPackStore
        ? (() => {
            const st = focusedPane.scanPackStore!
            const occ = st.getOccAnalysis(focusedPane.scanView?.occClusterThresholdUm).summary
            const t = st.index.totals
            return {
              source_tool: st.index.source_tool,
              has_scan_def: st.index.has_scan_def,
              occ_count: occ.occ_count,
              occ_cluster_count: occ.cluster_count,
              occ_clustered_count: occ.clustered_occ_count,
              occ_threshold_um: occ.default_threshold_um,
              chain_count: t.chain_count,
              mean_detour_ratio: t.mean_detour_ratio,
              total_cross_macro_hops: t.total_cross_macro_hops,
              total_long_hops: t.total_long_hops,
              edt_count: t.edt_count,
              wbr_count: t.wbr_count,
              lockup_count: t.lockup_count,
              overlay_enabled: Boolean(focusedPane.scanView?.enabled),
            }
          })()
        : null,
      has_routing_pack: Boolean(focusedPane?.hasRoutingPack || focusedPane?.routingPackStore),
      routing_tiled_v2: Boolean(focusedPane?.routingPackStore?.isTiledV2),
      has_vt_data: Boolean(auxState?.hasVtData),
      has_drive_data: Boolean(auxState?.hasDriveData),
      has_kind_ratio_data: Boolean(auxState?.hasKindRatioData),
      has_kind_raster: Boolean(focusedPane?.cellPackStore?.hasKindRaster),
      has_cell_composition_api: Boolean(focusedPane?.fpId || host.selectedFpId),
      cell_composition: (() => {
        const comp = focusedPane?.cellComposition ?? extractSceneCellComposition(sc, focusedPane?.fpId || host.selectedFpId)
        if (!comp?.has_area_breakdown) return null
        const b = comp.totals
        const pickBucket = (x: typeof b.comb, withAttr: boolean) => ({
          count: x.count,
          area_um2: x.area_um2,
          pct_of_std: x.pct_of_std,
          pct_of_total_cell: x.pct_of_total_cell,
          pct_of_die: x.pct_of_die,
          ...(withAttr && x.vth?.lvt_all_pct !== undefined ? { lvt_pct: x.vth.lvt_all_pct } : {}),
          ...(withAttr && x.drive?.d4_plus_pct !== undefined ? { d4_plus_pct: x.drive.d4_plus_pct } : {}),
        })
        return {
          source: comp.source,
          has_clock_split: comp.has_clock_split,
          has_attr_breakdown: comp.has_attr_breakdown,
          denominators: comp.denominators,
          comb: pickBucket(b.comb, true),
          ff: pickBucket(b.ff, true),
          lat: pickBucket(b.lat, false),
          clk: pickBucket(b.clk, false),
          seq: pickBucket(b.seq, false),
        }
      })(),
      has_high_res_drive_raster: Boolean(focusedPane?.cellPackStore?.hasDriveRaster),
      has_drive_d8_data: hasDriveD8Data(sc, focusedPane?.metrics, focusedPane?.cellPackStore),
      has_drive_clock_split: hasDriveClockSplitData(sc, focusedPane?.cellPackStore),
      has_drive_delta: hasDriveDeltaData(sc, host.detail?.compare_scene, focusedPane?.cellPackStore),
      has_power_data: Boolean(focusedPane?.metrics?.has_power || focusedPane?.metrics?.root?.power?.total_mw != null),
      has_metrics: Boolean(focusedPane?.metrics),
      has_compare_scene: Boolean(host.detail?.compare_scene),
      macro_count: sc?.macros.length || 0,
      macro_kinds: macroKindCounts,
      cell_counts: (() => {
        const macroCnt = sc?.macros.length || 0
        const nameTotals = focusedPane?.cellNamePackStore?.index.totals
        const packTotals = focusedPane?.cellPackStore?.index.totals
        const ffCnt = nameTotals?.ff_count ?? packTotals?.ff_count ?? 0
        const latCnt = nameTotals?.lat_count ?? packTotals?.lat_count ?? 0
        const stdTotal = nameTotals?.cell_count ?? packTotals?.cell_count ?? 0
        const normalCnt = nameTotals?.std_count ?? Math.max(0, stdTotal - ffCnt - latCnt)
        return { macro: macroCnt, ff: ffCnt, lat: latCnt, normal: normalCnt, total: macroCnt + stdTotal }
      })(),
      pin_count: sc?.pins.length || 0,
      bist_groups: (sc?.bist_summary || []).slice(0, 20).map(b => ({ group: b.bist_group, count: b.member_count })),
      bus_instances: (sc?.bus_instances || []).slice(0, 30).map(bi => ({
        hier_path: bi.hier_path,
        bus_name: bi.bus_name || '',
        protocol: bi.protocol || 'OTHER',
        role: bi.role || 'async_bridge',
        is_macro: Boolean(bi.is_macro),
        related_srams: (bi.related_srams || []).slice(0, 8),
      })),
      pt_path_count: auxState?.ptPathCount ?? 0,
      has_db_sta: Boolean(auxState?.hasDbSta),
      sta_summary: auxState?.hasDbSta
        ? {
            active: auxState.staActive,
            scenario_count: auxState.staScenarioCount,
            scenario: auxState.staScenario,
            check_filter: auxState.staCheckFilter,
            cause_filter: auxState.staCauseFilter,
            heatmap_metric: auxState.staHeatmapMetric,
            show_bundles: auxState.staShowBundles,
            show_clock_paths: auxState.staShowClockPaths,
            setup_wns_ns: auxState.staSetupWnsPs !== null ? psToNs(auxState.staSetupWnsPs) : null,
            hold_wns_ns: auxState.staHoldWnsPs !== null ? psToNs(auxState.staHoldWnsPs) : null,
            setup_nvp: auxState.staSetupNvp,
            hold_nvp: auxState.staHoldNvp,
          }
        : null,
    },
    workspace: {
      is_fullscreen: host.isFullscreen,
      is_split: host.isSplit,
      camera_sync: host.cameraSync,
      focused_pane_id: host.focusedPaneId,
      tool: host.tool,
      panes: host.panes.map(p => ({
        pane_id: p.paneId,
        pane_number: p.paneNumber,
        is_primary: p.isPrimary,
        context: p.contextText,
        density_map: p.activeDensityMap,
        cts_enabled: p.ctsView.enabled,
        view_mode: p.paneViewMode || 'layout',
      })),
      split_dividers: host.splitDividers || [],
      show_step_progression: Boolean(host.showStepProgression),
      inspector_width: host.inspectorWidthOverride || 'auto',
      top_review_mode: host.topReviewMode || 'planner',
      available_uploads_count: host.availableUploads?.length || 0,
      tabs: host.tabs,
      sibling_steps: (host.detail?.sibling_steps || []).map(s => ({
        fp_id: s.id,
        step: s.step || s.fp_ver,
        peak_density: s.step_kpi?.density_peak_pct ?? null,
        worst_skew_ps: s.step_kpi?.cts_worst_skew_ps ?? null,
      })),
      all_versions: host.versions.slice(0, 30).map(v => ({
        fp_id: v.id,
        fp_ver: v.fp_ver,
        step: resolveVersionStage(v) || v.design_stage || v.step || null,
        eco_num: v.eco_num || v.linked_eco_num || null,
        net_ver: v.net_ver || v.linked_net_ver || null,
        revision: v.revision || v.linked_revision || null,
        active: v.id === host.selectedFpId,
      })),
      catalog_projects: host.projects.slice(0, 20).map(p => ({
        id: p.id,
        name: p.name,
        blocks: p.blocks.slice(0, 20).map(b => ({ id: b.id, name: b.name })),
      })),
      viewer_presets: host.viewerPresets.slice(0, 20).map(p => ({ id: p.id, name: p.name, kind: p.preset_kind })),
    },
    active_view: {
      camera: viewState ? { zoom: viewState.zoom, panX: viewState.panX, panY: viewState.panY } : null,
      layers: viewState?.layers || null,
      density_map: focusedPane?.activeDensityMap || 'off',
      heatmap_cell_scope: auxState?.heatmapCellScope ?? 'all',
      density_delta_on: host.densityDeltaOn,
      vt_min_lvt_pct: auxState?.vtMinLvtPct ?? 0,
      vt_split_llp: auxState?.vtSplitLlp ?? false,
      vt_focus_class: auxState?.vtFocusClass ?? 'all',
      vt_filter_mode: auxState?.vtFilterMode ?? 'all',
      target_lvt_pct: auxState?.targetLvtPct ?? null,
      drive_focus_bucket: auxState?.driveFocusBucket ?? 'all',
      drive_min_pct: auxState?.driveMinPct ?? 0,
      drive_relative_scale: auxState?.driveRelativeScale ?? true,
      drive_exclude_clock: auxState?.driveExcludeClock ?? false,
      drive_show_hotspots: auxState?.driveShowHotspots ?? true,
      routing_layer_id: auxState?.routingLayerId ?? 0,
      routing_min_pct: auxState?.routingMinPct ?? 0,
      show_physical_pins: auxState?.showPhysicalPins ?? false,
      pin_color_mode: auxState?.pinColorMode ?? 'layer',
      net_routes: {
        enabled: auxState?.netRouteEnabled ?? false,
        mode: auxState?.netRouteMode ?? 'viewport',
        show_vias: auxState?.netRouteShowVias ?? true,
        opacity: auxState?.netRouteOpacity ?? 0.85,
        search_query: auxState?.netRouteSearchQuery ?? '',
        matched_pins: auxState?.netRouteMatchedPinCount ?? 0,
      },
      flyline: {
        enabled: auxState?.flylineEnabled ?? false,
        mode: auxState?.flylineMode ?? 'through_combi',
        direction: auxState?.flylineDirection ?? 'both',
        max_fanout: auxState?.flylineMaxFanout ?? 512,
        bundle_by_module: auxState?.flylineBundleByModule ?? false,
        shown_lines: auxState?.flylineShownLines ?? 0,
        fanin_count: auxState?.flylineFaninCount ?? 0,
        fanout_count: auxState?.flylineFanoutCount ?? 0,
      },
      schematic_trace: host.getSchematicStateSummary?.() ?? null,
      cell_kind_filter: focusedPane?.cellKindFilter ?? 'all',
      cell_select_mode: auxState?.cellSelectMode ?? false,
      selected_cells_count: auxState?.selectedCellsCount ?? 0,
      selected_cells_pair_distance_um: auxState?.selectedCellsPairDistanceUm ?? null,
      painted_cells_count: auxState?.paintedCellsCount ?? 0,
      snap_enabled: auxState?.snapEnabled ?? true,
      snap_um: auxState?.snapUm ?? 5,
      color_by: focusedPane?.colorBy || 'kind',
      selected_inst: focusedPane?.selectedInst || '',
      selected_module: focusedPane?.selectedModule || '',
      selected_modules: (focusedPane?.selectedModules || []).slice(0, 20),
      selected_modules_count: focusedPane?.selectedModules?.length ?? 0,
      selected_bist_group: host.selectedBistGroup,
      selected_macro_count: host.selectedSet.size,
      module_layers: (focusedPane?.moduleLayers || []).slice(0, 20).map(l => ({
        path: l.path,
        group: l.groupName || null,
        ...(l.isPin ? { is_pin: true } : {}),
        ...(l.fillStyle ? { fill_style: l.fillStyle } : {}),
      })),
      mermaid_datapath: (() => {
        const edges = host.flowEdges || []
        const src = (host.mermaidSource || '').trim()
        if (!edges.length && !src) return null
        const resolved = src
          ? resolveMermaidToFloorplan(src, {
              scene: primaryPane?.scene ?? null,
              cellPackStore: primaryPane?.cellPackStore,
              cellNamePackStore: primaryPane?.cellNamePackStore,
              macros: primaryPane ? getEffectiveMacrosForPane(host, primaryPane) : [],
            })
          : null
        const parsed = resolved?.parsed
        const placedGids = new Set((primaryPane?.moduleLayers || []).map(l => l.groupId).filter((x): x is string => Boolean(x)))
        const unmappedIds = parsed ? parsed.nodes.filter(n => !placedGids.has(n.groupId) && !n.virtual).map(n => n.id) : []
        const virtualIds = parsed ? parsed.nodes.filter(n => !placedGids.has(n.groupId) && n.virtual).map(n => n.id) : []
        const stepMode = host.flowStepMode ?? DEFAULT_FLOW_STEP_MODE
        const stepUnit = host.flowStepUnit ?? 'stage'
        const curVw = currentFlowView(edges, host.flowView)
        const nameByGroupId = new Map<string, string>()
        if (parsed) {
          for (const n of parsed.nodes) nameByGroupId.set(n.groupId, n.label)
        }
        for (const l of primaryPane?.moduleLayers || []) {
          if (l.groupId && !nameByGroupId.has(l.groupId)) nameByGroupId.set(l.groupId, l.groupName || l.path)
        }
        const plan = buildDataFlowStepPlan(curVw?.edges || [], {
          unit: stepUnit,
          allEdges: edges,
          allGroupIds: parsed ? parsed.nodes.map(n => n.groupId) : Array.from(nameByGroupId.keys()),
          nameByGroupId,
        })
        const activeStep = clampFlowStep(host.flowStep, plan.steps.length)
        const curStepObj = activeStep > 0 ? plan.steps[activeStep - 1] : null
        return {
          active: true,
          node_count: parsed ? parsed.nodes.length : placedGids.size,
          mapped_count: parsed ? parsed.nodes.length - unmappedIds.length - virtualIds.length : placedGids.size,
          guessed_nodes: (resolved?.guessedNodes || []).slice(0, 12).map(g => `${g.node.id}=${g.layers[0].path}`),
          unmapped_nodes: unmappedIds.slice(0, 12),
          virtual_nodes: virtualIds.slice(0, 12),
          undeclared_nodes: parsed ? parsed.nodes.filter(n => n.undeclared).slice(0, 12).map(n => n.id) : [],
          subgraphs: parsed ? subgraphGroups(parsed).slice(0, 16).map(sg => `${sg.title} (${sg.groupIds.length})`) : [],
          nodes: parsed ? parsed.nodes.slice(0, 48).map(n => `${n.id}=${n.label}`) : [],
          edge_count: edges.length,
          flow_view: curVw?.view ?? null,
          flow_view_counts: Object.fromEntries(flowViewsOf(edges).map(v => [v.view, v.edges.length])),
          flow_step_mode: stepMode,
          flow_step_unit: stepUnit,
          flow_step: stepMode === 'all' ? null : (activeStep || null),
          flow_step_count: plan.steps.length,
          current_step_title: stepMode === 'all' ? null : (curStepObj?.title ?? null),
        }
      })(),
      cts: focusedPane?.ctsView || DEFAULT_CTS_VIEW_STATE,
      pmk: focusedPane?.pmkView || { enabled: false, types: [], opacity: 0.9 },
      inspector_tab: focusedPane?.inspectorTab || 'layout',
      cts_panel_tab: focusedPane?.ctsPanelTab || 'overview',
      ruler_count: auxState?.rulerCount ?? 0,
      util_probe_count: host.utilProbes?.length ?? 0,
      util_instance: host.instanceUtilResult
        ? {
            path: host.instanceUtilResult.path,
            mode: host.instanceUtilResult.options.territoryMode,
            effective_total_util_pct: host.instanceUtilResult.summary.effectiveTotalUtilPct !== null
              ? Number(host.instanceUtilResult.summary.effectiveTotalUtilPct.toFixed(1))
              : null,
            effective_self_util_pct: host.instanceUtilResult.summary.effectiveSelfUtilPct !== null
              ? Number(host.instanceUtilResult.summary.effectiveSelfUtilPct.toFixed(1))
              : null,
            ...(host.instanceUtilResult.summary.kindBreakdown
              ? {
                  comb_util_pct: host.instanceUtilResult.summary.kindBreakdown.combUtilPct !== null
                    ? Number(host.instanceUtilResult.summary.kindBreakdown.combUtilPct.toFixed(1))
                    : null,
                  ff_util_pct: host.instanceUtilResult.summary.kindBreakdown.ffUtilPct !== null
                    ? Number(host.instanceUtilResult.summary.kindBreakdown.ffUtilPct.toFixed(1))
                    : null,
                  ff_area_share_pct: host.instanceUtilResult.summary.kindBreakdown.ffAreaSharePct !== null
                    ? Number(host.instanceUtilResult.summary.kindBreakdown.ffAreaSharePct.toFixed(1))
                    : null,
                }
              : {}),
            cluster_count: host.instanceUtilResult.clusters.length,
            outlier_count: host.instanceUtilResult.outliers.length,
            include_outliers: host.instanceUtilResult.options.includeOutliers,
            show_territory: Boolean(host.showInstanceTerritory),
            show_outliers: Boolean(host.showInstanceOutliers),
          }
        : null,
    },
    entities: {
      top_modules: topModules,
      macro_masters: macroMastersSummary,
      macro_prefixes: macroPrefixesSummary,
      cts_clocks: ctsClocks,
      routing_layers: routingLayers,
      user_bounds: host.userBounds.slice(0, 20).map(b => {
        const an = host.boundAnalyses.get(b.id)
        const su = host.boundStdUtils?.get(b.id)
        return {
          id: b.id,
          name: b.name,
          type: b.bound_type,
          ff_only: Boolean(b.ff_only),
          inside_pct: an?.insidePct ?? null,
          outside_cells: an?.estimatedOutsideCells ?? 0,
          ...(su && su.effectiveUtilPct !== null ? { std_util_pct: Number(su.effectiveUtilPct.toFixed(1)) } : {}),
        }
      }),
      util_probes: (host.utilProbes || []).slice(0, 12).map(p => {
        const res = host.utilProbeResults?.get(p.id)
        return {
          id: p.id,
          label: p.label,
          shape: p.shape,
          vertex_count: p.points.length,
          corner_count: countCornerVertices(p.points),
          has_split_vertices: hasRoiSplitVertices(p.points),
          effective_util_pct: res && res.effectiveUtilPct !== null ? Number(res.effectiveUtilPct.toFixed(1)) : null,
          gross_util_pct: res && res.grossUtilPct !== null ? Number(res.grossUtilPct.toFixed(1)) : null,
        }
      }),
      checklist: (host.checklistItems.length
        ? host.checklistItems.map(item => {
            const vRow = host.checklistVerdicts.find(v => v.item_id === item.id)
            return {
              step: item.number,
              item_id: item.id,
              title: item.title,
              verdict: vRow?.verdict || 'PENDING',
              views: item.views.map((vw, vi) => ({
                index: vi + 1,
                id: vw.id,
                caption: vw.caption,
                density_map: vw.densityMap,
                cts_enabled: vw.ctsEnabled,
                module_count: vw.moduleCount,
              })),
            }
          })
        : host.checklistVerdicts.map((v, idx) => ({
            step: idx + 1,
            item_id: v.item_id,
            title: v.title,
            verdict: v.verdict,
            views: [],
          }))),
      active_checklist_view: host.activeChecklistView
        ? {
            item_id: host.activeChecklistView.itemId,
            item_number: host.activeChecklistView.itemNumber,
            item_title: host.activeChecklistView.itemTitle,
            view_id: host.activeChecklistView.viewId,
            caption: host.checklistItems
              .find(i => i.id === host.activeChecklistView?.itemId)
              ?.views.find(v => v.id === host.activeChecklistView?.viewId)?.caption
              || host.activeChecklistView.itemTitle,
          }
        : null,
      custom_views: host.customViews.slice(0, 16).map((cv, idx) => ({
        index: idx + 1,
        id: cv.id,
        caption: cv.caption,
        active: cv.id === host.activeCustomViewId,
        density_map: normalizeDensityMapMode(cv.densityMap),
        cts_enabled: Boolean(cv.cts?.enabled),
        module_count: cv.moduleLayers?.length || 0,
      })),
      override_count: primaryPane?.isPrimary ? host.overrides.size : 0,
      unplaced_macro_count: primaryPane?.isPrimary
        ? Array.from(host.overrides.values()).filter(o => o.unplaced).length
        : 0,
      review_pin_count: host.reviewPins.length,
      blockage_count: resolveEffectiveBlockages(primaryPane?.scene?.regions, host.userBlockages).active.length,
      ahb_sram_count: host.ahbSramList?.length || 0,
      datapath_count: host.datapaths?.length || 0,
      auto_placement: {
        job_id: host.autoPlacementJob?.job_id || null,
        status: host.autoPlacementJob?.status || null,
        mode: host.autoPlacementJob?.mode || null,
        candidate_count: host.autoPlacementJob?.result?.candidates?.length || 0,
        selected_candidate_id: host.selectedAutoPlacementCandidateId || null,
        clean_slate_tcl: Boolean(host.cleanSlateTcl),
        vlm_applied: Boolean(host.autoPlacementJob?.result?.llm_review_summary?.vlm_applied),
        vlm_mode: host.autoPlacementJob?.result?.llm_review_summary?.effective_image_mode || null,
        golden_pool_count: host.goldenPoolSummary?.golden_fps?.length ?? null,
        golden_playbook_ready: Boolean(host.goldenPoolSummary?.playbook),
        current_is_golden: Boolean(
          host.goldenPoolSummary?.golden_fps?.some(it => it.fp_version_id === host.selectedFpId),
        ),
      },
      mini_drc: host.miniDrcReport
        ? {
            legality_pass: host.miniDrcReport.legalityPass,
            errors: host.miniDrcReport.errorCount,
            warnings: host.miniDrcReport.warningCount,
            composite_score: host.miniDrcReport.scores.compositeScore,
            overlay_on: Boolean(host.showMiniDrcOverlay),
          }
        : null,
      ppa: {
        has_power: Boolean(primaryPane?.metrics?.has_power || primaryPane?.metrics?.root?.power?.total_mw != null),
        stage_mismatch: Boolean(primaryPane?.metrics?.stage_mismatch),
        has_comparison: Boolean(host.ppaContext?.has_comparison),
        comparison_id: host.ppaContext?.comparison_id || null,
        has_baseline_fp: Boolean(host.ppaContext?.baseline_fp_version_id),
        triage_counts: host.ppaContext?.triage?.counts || null,
        tracking_net_ver: host.ppaContext?.tracking?.net_ver || null,
        tracking_needs_attention: Boolean(host.ppaContext?.tracking?.needs_attention),
      },
    },
  }
}
