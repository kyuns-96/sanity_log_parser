/**
 * Category A4 View Executor: Clock Tree Synthesis (CTS), Scan / DFT Review,
 * PrimeTime Timing Overlay, and PPA AI Triage Overlay actions.
 */

import type { CtsViewState } from '../ctsPack'
import { resolveLegacyCtsSinkNames } from '../ctsLegacySinkNames'
import { PRIMARY_PANE_ID } from '../splitLayout'
import type { FloorplanAction } from '../floorplanCommandSchema'
import {
  compileWildcardMatcher,
  resolveClockId,
  resolveTargetPanes,
  type FloorplanCommandHost,
} from './engineTypesAndMatchers'
import { runFloorplanQueryAsync } from './queryRunnerAsync'
import i18n from '@/lib/i18n'

export type ViewCtsScanAndPtActionType =
  | 'cts.set_state'
  | 'cts.focus_sink'
  | 'cts.open_tab'
  | 'cts.open_tree_split'
  | 'scan.set_state'
  | 'scan.focus_occ_cluster'
  | 'scan.focus_chain'
  | 'scan.open_tab'
  | 'pt.control'
  | 'ppa.highlight_findings'
  | 'ppa.open_compare_split'

export type ViewCtsScanAndPtAction = Extract<FloorplanAction, { type: ViewCtsScanAndPtActionType }>

const CTS_SCAN_AND_PT_TYPES: ReadonlySet<FloorplanAction['type']> = new Set<ViewCtsScanAndPtActionType>([
  'cts.set_state',
  'cts.focus_sink',
  'cts.open_tab',
  'cts.open_tree_split',
  'scan.set_state',
  'scan.focus_occ_cluster',
  'scan.focus_chain',
  'scan.open_tab',
  'pt.control',
  'ppa.highlight_findings',
  'ppa.open_compare_split',
])

export function isViewCtsScanAndPtAction(action: FloorplanAction): action is ViewCtsScanAndPtAction {
  return CTS_SCAN_AND_PT_TYPES.has(action.type)
}

export async function executeViewCtsScanAndPtAction(
  host: FloorplanCommandHost,
  action: ViewCtsScanAndPtAction,
  record: (ok: boolean, detail: string) => void,
): Promise<void> {
  switch (action.type) {
    /* ── A4. CTS Analysis ── */
    case 'cts.set_state': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        if (!p.ctsPackStore && action.enabled !== false) continue
        const next: CtsViewState = { ...p.ctsView }
        const isLongestPathOnlyAction =
          action.enabled === undefined
          && (
            action.longestPathClocks !== undefined
            || action.showLongestPathGenPoints !== undefined
            || action.showLongestPathSinks !== undefined
            || action.fitLongestPaths !== undefined
          )
          && action.clock === undefined
          && action.colorBy === undefined
          && action.routeColorBy === undefined
          && action.showSinks === undefined
          && action.showMacroSinks === undefined
          && action.showBounds === undefined
          && action.showClockCells === undefined
          && action.showTrunkRoutes === undefined
          && action.showLeafRoutes === undefined
          && action.highlightNdrShield === undefined
          && action.selectedDepth === undefined
          && action.selectedNodeId === undefined
          && action.latencyRangePs === undefined
          && action.skewRangePs === undefined
          && action.boundName === undefined
        if (action.enabled !== undefined) next.enabled = action.enabled
        else if (p.ctsPackStore && !isLongestPathOnlyAction) next.enabled = true
        if (action.clock !== undefined) {
          if (action.clock === null) {
            next.clockId = null
            next.clockName = null
          } else {
            const cid = resolveClockId(p.ctsPackStore, action.clock)
            if (cid !== null) {
              next.clockId = cid
              next.clockName = p.ctsPackStore?.clockNameById.get(cid) || action.clock
            }
          }
        }
        if (action.includeDerivedClocks !== undefined) next.includeDerivedClocks = action.includeDerivedClocks
        if (action.colorBy !== undefined) next.colorBy = action.colorBy
        if (action.routeColorBy !== undefined) next.routeColorBy = action.routeColorBy
        if (action.subtreeBuckets !== undefined) next.subtreeBuckets = action.subtreeBuckets
        if (action.selectedNodeId !== undefined) next.selectedNodeId = action.selectedNodeId
        if (action.longestPathClocks !== undefined && p.ctsPackStore) {
          const ids: number[] = []
          const names: string[] = []
          for (const clkSpec of action.longestPathClocks) {
            const cid = resolveClockId(p.ctsPackStore, clkSpec)
            if (cid !== null && !ids.includes(cid)) {
              ids.push(cid)
              names.push(p.ctsPackStore.clockNameById.get(cid) || clkSpec)
            }
          }
          next.longestPathClockIds = ids
          next.longestPathClockNames = names
        }
        if (action.showLongestPathGenPoints !== undefined) next.showLongestPathGenPoints = action.showLongestPathGenPoints
        if (action.showLongestPathSinks !== undefined) next.showLongestPathSinks = action.showLongestPathSinks
        if (action.showSinks !== undefined) next.showSinks = action.showSinks
        if (action.showMacroSinks !== undefined) next.showMacroSinks = action.showMacroSinks
        if (action.showBounds !== undefined) next.showBounds = action.showBounds
        if (action.showClockCells !== undefined) next.showClockCells = action.showClockCells
        if (action.showTrunkRoutes !== undefined) next.showTrunkRoutes = action.showTrunkRoutes
        if (action.showLeafRoutes !== undefined) next.showLeafRoutes = action.showLeafRoutes
        if (action.highlightNdrShield !== undefined) next.highlightNdrShield = action.highlightNdrShield
        if (action.selectedDepth !== undefined) next.selectedDepth = action.selectedDepth
        if (action.latencyRangePs !== undefined) next.latencyRangePs = action.latencyRangePs
        if (action.skewRangePs !== undefined) next.skewRangePs = action.skewRangePs
        if (action.boundName !== undefined) {
          if (action.boundName === null) {
            next.selectedBoundId = null
            next.boundName = null
          } else if (p.ctsPackStore) {
            const bm = compileWildcardMatcher(action.boundName)
            const bHit = p.ctsPackStore.index.bounds.find(b => bm(b.name))
            if (bHit) {
              next.selectedBoundId = bHit.id
              next.boundName = bHit.name
            }
          }
        }
        if (next.enabled && p.activeDensityMap !== 'off') {
          p.setDensityMap('off')
          p.canvasHandle?.applyViewState({ densityMap: 'off' })
        }
        p.setCtsView(next)
        if (next.enabled) p.setInspectorTab('cts')
        if (action.fitLongestPaths && p.canvasHandle) {
          p.canvasHandle.fitCtsLongestPaths()
        }
        cnt++
      }
      record(cnt > 0, cnt > 0 ? i18n.t('CTS 오버레이 설정 적용') : i18n.t('CTS 팩이 로드되지 않았습니다.'))
      return
    }

    case 'cts.focus_sink': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      const store = pane?.ctsPackStore
      if (!pane || !store || !pane.canvasHandle) {
        record(false, i18n.t('CTS 팩이 로드되지 않았습니다.'))
        return
      }
      let sinkIdx: number | null = null
      if (action.mode === 'index' && action.sinkIdx !== undefined) {
        sinkIdx = action.sinkIdx < store.sinks.count ? action.sinkIdx : null
      } else {
        const qRes = await runFloorplanQueryAsync(host, {
          type: 'query.cts_sinks',
          clock: action.clock,
          pattern: action.pattern,
          status: action.mode === 'oob' ? 'oob' : 'all',
          sortBy: action.mode === 'worst_latency' ? 'arrival' : 'skew_abs',
          limit: 1,
          pane: pane.paneId,
        })
        const first = qRes.rows[0]
        if (first && typeof first.sinkIdx === 'number') sinkIdx = first.sinkIdx
      }
      if (sinkIdx === null) {
        record(false, i18n.t('조건({{mode}})에 맞는 CTS Sink를 찾지 못했습니다.', { mode: action.mode }))
        return
      }
      if (!store.hasSinkNames && pane.cellNamePackStore && store.needsFallbackSinkName(sinkIdx)) {
        await resolveLegacyCtsSinkNames(store, pane.cellNamePackStore, pane.cellPackStore, [sinkIdx], { maxBatch: 1 })
      }
      const rec = store.getSinkRecord(sinkIdx)
      if (!rec) {
        record(false, i18n.t('Sink #{{sinkIdx}} 정보를 읽지 못했습니다.', { sinkIdx }))
        return
      }
      if (pane.activeDensityMap !== 'off') {
        pane.setDensityMap('off')
        pane.canvasHandle.applyViewState({ densityMap: 'off' })
      }
      pane.setCtsView({
        ...pane.ctsView,
        enabled: true,
        colorBy: action.mode === 'worst_latency' ? 'latency' : action.mode === 'worst_skew' ? 'skew' : pane.ctsView.colorBy,
        selectedSinkIdx: sinkIdx,
        selectedNodeId: null,
      })
      pane.setInspectorTab('cts')
      pane.setCtsPanelTab('sinks')
      pane.canvasHandle.focusPoint(rec.xUm, rec.yUm, action.minZoom ?? 3.2)
      record(true, `${rec.label} (${rec.clockName}, skew=${rec.skewPs ?? '-'}ps, lat=${rec.arrivalPs ?? '-'}ps)`)
      return
    }

    case 'cts.open_tab': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane) {
        record(false, i18n.t('대상 창을 찾지 못했습니다.'))
        return
      }
      pane.setInspectorTab('cts')
      pane.setCtsPanelTab(action.tab)
      if (pane.ctsPackStore && !pane.ctsView.enabled) {
        pane.setCtsView({ ...pane.ctsView, enabled: true })
      }
      record(true, i18n.t('CTS \'{{tab}}\' 탭 열기', { tab: action.tab }))
      return
    }

    case 'cts.open_tree_split': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      const srcId = pane?.paneId || host.focusedPaneId || PRIMARY_PANE_ID
      if (!host.openCtsTreeSplit) {
        record(false, i18n.t('CTS 트리 분할 기능이 연결되지 않았습니다.'))
        return
      }
      host.openCtsTreeSplit(srcId, action.axis || 'row', action.graphMode || 'latency')
      record(true, i18n.t('CTS 클럭 트리 분할 창 열기 ({{axis}} · {{graphMode}})', { axis: action.axis || 'row', graphMode: action.graphMode || 'latency' }))
      return
    }

    /* ── A4b. Scan / DFT Review ── */
    case 'scan.set_state': {
      const panes = resolveTargetPanes(host, action.pane)
      let applied = 0
      for (const pane of panes) {
        if (!pane.setScanView) continue
        pane.setScanView(prev => ({
          ...prev,
          ...(action.enabled !== undefined ? { enabled: action.enabled } : { enabled: true }),
          ...(action.showOcc !== undefined ? { showOcc: action.showOcc } : {}),
          ...(action.showOccClusters !== undefined ? { showOccClusters: action.showOccClusters } : {}),
          ...(action.showOccCtsLinks !== undefined ? { showOccCtsLinks: action.showOccCtsLinks } : {}),
          ...(action.showChains !== undefined ? { showChains: action.showChains } : {}),
          ...(action.showLongHops !== undefined ? { showLongHops: action.showLongHops } : {}),
          ...(action.showCrossMacroOnly !== undefined ? { showCrossMacroOnly: action.showCrossMacroOnly } : {}),
          ...(action.showDftElements !== undefined ? { showDftElements: action.showDftElements } : {}),
          ...(action.elementKind !== undefined ? { elementKind: action.elementKind } : {}),
          ...(action.partition !== undefined ? { partition: action.partition } : {}),
          ...(action.selectedChainIds !== undefined ? { selectedChainIds: action.selectedChainIds ?? [] } : {}),
          ...(action.occClusterThresholdUm !== undefined ? { occClusterThresholdUm: action.occClusterThresholdUm } : {}),
        }))
        if (action.tab) {
          pane.setInspectorTab('scan')
          pane.setScanPanelTab?.(action.tab)
        }
        applied++
      }
      record(applied > 0, applied > 0 ? i18n.t('Scan 오버레이 설정 적용') : i18n.t('대상 창에 Scan 상태가 연결되지 않았습니다.'))
      return
    }

    case 'scan.focus_occ_cluster': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      const store = pane?.scanPackStore
      if (!pane || !store || !pane.canvasHandle) {
        record(false, i18n.t('Scan 팩이 로드되지 않았습니다.'))
        return
      }
      const th = action.thresholdUm ?? pane.scanView?.occClusterThresholdUm ?? null
      const occRes = store.getOccAnalysis(th)
      pane.setInspectorTab('scan')
      pane.setScanPanelTab?.('occ')
      if (action.occName) {
        const matcher = compileWildcardMatcher(action.occName)
        const hit = store.index.occ_elements.find(o => matcher(o.name) || matcher(o.hier_path))
        if (!hit) {
          record(false, i18n.t('\'{{occName}}\'와 일치하는 OCC를 찾지 못했습니다.', { occName: action.occName }))
          return
        }
        pane.setScanView?.(prev => ({
          ...prev,
          enabled: true,
          showOcc: true,
          showOccClusters: true,
          ...(action.thresholdUm !== undefined ? { occClusterThresholdUm: action.thresholdUm } : {}),
        }))
        const [x0, y0, x1, y1] = hit.bbox_um
        if (x1 - x0 > 4 || y1 - y0 > 4) pane.canvasHandle.focusBbox(hit.bbox_um, 0.35)
        else pane.canvasHandle.focusPoint(hit.cx_um, hit.cy_um, action.minZoom ?? 6)
        record(true, i18n.t('OCC \'{{name}}\' 포커스 (최근접 OCC {{nearestPeerUm}}μm)', { name: hit.name, nearestPeerUm: hit.nearest_peer_um ?? '-' }))
        return
      }
      if (occRes.summary.clusters.length > 0 && action.clusterId !== -1) {
        const targetCid = action.clusterId !== undefined && action.clusterId >= 0 ? action.clusterId : 0
        const cl = occRes.summary.clusters.find(c => c.cluster_id === targetCid) || occRes.summary.clusters[0]
        pane.setScanView?.(prev => ({
          ...prev,
          enabled: true,
          showOcc: true,
          showOccClusters: true,
          selectedClusterId: cl.cluster_id,
          ...(action.thresholdUm !== undefined ? { occClusterThresholdUm: action.thresholdUm } : {}),
        }))
        pane.canvasHandle.focusBbox(cl.bbox_um, 0.32)
        record(true, i18n.t('OCC 군집 #{{clusterId}} 포커스 (OCC {{count}}개, span {{spanUm}}μm)', { clusterId: cl.cluster_id + 1, count: cl.size, spanUm: cl.span_um }))
        return
      }
      if (occRes.summary.hull_bbox_um) {
        pane.setScanView?.(prev => ({
          ...prev,
          enabled: true,
          showOcc: true,
          showOccClusters: true,
          selectedClusterId: null,
          ...(action.thresholdUm !== undefined ? { occClusterThresholdUm: action.thresholdUm } : {}),
        }))
        pane.canvasHandle.focusBbox(occRes.summary.hull_bbox_um, 0.25)
        record(true, i18n.t('전체 OCC {{occCount}}개 영역 포커스 (군집 {{clusterCount}}개)', { occCount: occRes.summary.occ_count, clusterCount: occRes.summary.cluster_count }))
        return
      }
      record(false, i18n.t('표시할 OCC Controller가 없습니다.'))
      return
    }

    case 'scan.focus_chain': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      const store = pane?.scanPackStore
      if (!pane || !store || !pane.canvasHandle) {
        record(false, i18n.t('Scan 팩이 로드되지 않았습니다.'))
        return
      }
      pane.setInspectorTab('scan')
      pane.setScanPanelTab?.('chains')
      const mode = action.mode || (action.hopIndex !== undefined ? 'worst_hop' : 'chain')
      if (mode === 'worst_cross_macro' || mode === 'worst_hop') {
        const candHops = store.index.long_hops.filter(h => {
          if (mode === 'worst_cross_macro' && !h.crosses_macro) return false
          if (action.chainId !== undefined && h.chain_id !== action.chainId) return false
          if (action.chainName) {
            const m = compileWildcardMatcher(action.chainName)
            if (!m(h.chain_name)) return false
          }
          if (action.hopIndex !== undefined && h.hop_index !== action.hopIndex) return false
          return true
        })
        const hop = candHops[0] || store.index.long_hops[0]
        if (hop) {
          pane.setScanView?.(prev => ({
            ...prev,
            enabled: true,
            showChains: true,
            showLongHops: true,
            selectedChainIds: prev.selectedChainIds.includes(hop.chain_id)
              ? prev.selectedChainIds
              : [...prev.selectedChainIds.slice(-11), hop.chain_id],
            highlightedHop: { chainId: hop.chain_id, hopIndex: hop.hop_index },
          }))
          pane.canvasHandle.focusBbox(
            [Math.min(hop.x0_um, hop.x1_um), Math.min(hop.y0_um, hop.y1_um), Math.max(hop.x0_um, hop.x1_um), Math.max(hop.y0_um, hop.y1_um)],
            0.32,
          )
          record(true, i18n.t('{{chainName}} hop #{{hopIndex}} 포커스 ({{manhattanUm}}μm{{crossedMacroName}})', { chainName: hop.chain_name, hopIndex: hop.hop_index, manhattanUm: hop.manhattan_um, crossedMacroName: hop.crosses_macro ? i18n.t(', Macro 횡단 {{crossedMacroName}}', { crossedMacroName: hop.crossed_macro_name || '' }) : '' }))
          return
        }
      }
      let targetChain = action.chainId !== undefined ? store.chainById.get(action.chainId) : undefined
      if (!targetChain && action.chainName) {
        const m = compileWildcardMatcher(action.chainName)
        targetChain = store.index.chains.find(c => m(c.name))
      }
      if (!targetChain && store.index.chains.length > 0) {
        const sorted = store.index.chains.slice().sort((a, b) =>
          mode === 'worst_detour'
            ? b.detour_ratio - a.detour_ratio
            : (b.cross_macro_hop_count - a.cross_macro_hop_count) || (b.total_wl_um - a.total_wl_um),
        )
        targetChain = sorted[0]
      }
      if (!targetChain || !targetChain.bbox_um) {
        record(false, i18n.t('포커스할 Scan 체인을 찾지 못했습니다.'))
        return
      }
      const cid = targetChain.id
      pane.setScanView?.(prev => ({
        ...prev,
        enabled: true,
        showChains: true,
        selectedChainIds: prev.selectedChainIds.includes(cid) ? prev.selectedChainIds : [...prev.selectedChainIds.slice(-11), cid],
      }))
      pane.canvasHandle.focusBbox(targetChain.bbox_um, 0.28)
      record(true, i18n.t('Scan 체인 \'{{name}}\' 포커스 (WL {{totalWlUm}}μm, detour {{detourRatio}}x)', { name: targetChain.name, totalWlUm: targetChain.total_wl_um, detourRatio: targetChain.detour_ratio }))
      return
    }

    case 'scan.open_tab': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane) {
        record(false, i18n.t('대상 창을 찾지 못했습니다.'))
        return
      }
      pane.setInspectorTab('scan')
      pane.setScanPanelTab?.(action.tab)
      if (pane.scanPackStore && !pane.scanView?.enabled) {
        pane.setScanView?.({ enabled: true })
      }
      record(true, i18n.t('Scan \'{{tab}}\' 탭 열기', { tab: action.tab }))
      return
    }

    /* ── PrimeTime & PPA Overlays ── */
    case 'pt.control': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        return
      }
      const res = pane.canvasHandle.controlPtTiming({
        action: action.action,
        pathId: action.pathId,
        showWaypoints: action.showWaypoints,
        reportText: action.reportText,
        importMode: action.importMode,
        timeUnit: action.timeUnit,
        stageIndex: action.stageIndex,
        scenario: action.scenario,
        mode: action.mode,
        checkType: action.checkType,
        cause: action.cause,
        topN: action.topN,
        heatmap: action.heatmap,
        showBundles: action.showBundles,
        showClockPaths: action.showClockPaths,
      })
      record(res.ok, res.detail)
      return
    }

    case 'ppa.highlight_findings': {
      if (!host.ppaContext?.triage?.findings?.length) {
        record(false, i18n.t('연결된 PPA AI 이상치 분석 결과가 없습니다.'))
        return
      }
      if (!host.highlightPpaFindings) {
        record(false, i18n.t('PPA 이상치 하이라이트 기능이 준비되지 않았습니다.'))
        return
      }
      host.highlightPpaFindings(action.verdicts ?? ['unexpected', 'needs_review'])
      record(true, i18n.t('PPA 이상치 모듈을 도면에 하이라이트했습니다.'))
      return
    }

    case 'ppa.open_compare_split': {
      if (!host.ppaContext?.baseline_fp_version_id) {
        record(false, i18n.t('PPA 비교 기준 버전에 대응하는 Floorplan 도면이 없습니다.'))
        return
      }
      if (!host.openPpaSplitCompare) {
        record(false, i18n.t('PPA 기준 분할 비교 기능이 준비되지 않았습니다.'))
        return
      }
      host.openPpaSplitCompare()
      record(true, i18n.t('PPA 기준 도면과 현재 도면을 Split View로 열었습니다.'))
      return
    }

    default: {
      const exhaustive: never = action
      void exhaustive
    }
  }
}
