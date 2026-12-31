/** Synchronous local data query runner (`runFloorplanQuery`). */
import { CTS_SINK_FLAG_LATCH, CTS_SINK_FLAG_MACRO_CLK, CTS_SINK_FLAG_OUT_OF_BOUND, CTS_SINK_FLAG_SKEW_OUTLIER, CTS_SINK_FLAG_SLEW_VIOL } from '../ctsPack'
import { computeClockLongestPaths } from '../canvas/ctsLongestPath'
import { computeDensityDeltaMap, computeDensityMap, normalizeDensityMapMode, sortDriveModuleRankings } from '../densityMap'
import { evaluateSandboxState, extractSceneCellComposition, type FloorplanCellCompositionData } from '../floorplanApi'
import { blockageBbox, resolveEffectiveBlockages } from '../canvas/blockageModel'
import { allBoundPolygons, boundBbox, rectToPolygon } from '../boundCommands'
import {
  DEFAULT_INSTANCE_UTIL_OPTIONS,
  buildStdUtilContext,
  computeInstanceStdUtilization,
  computeRegionStdUtilization,
  pointsBbox,
  type StdUtilKindBreakdown,
} from '../stdUtilization'
import { PRIMARY_PANE_ID } from '../splitLayout'
import { resolveVersionStage } from '../designSteps'
import { type FloorplanQuery } from '../floorplanCommandSchema'
import { type FloorplanCommandHost, type QueryResultEntry, compileWildcardMatcher, formatVersionLabel, getEffectiveMacrosForPane, bboxIntersects, macroBoundsOf, pointInBbox, pointMatchesSpatialSide, resolveClockId, resolveRoutingLayerId, resolveTargetPanes } from './engineTypesAndMatchers'
import { buildFloorplanContextDigest } from './contextDigest'
import { findGridHotspots } from './packingAndHotspots'
import { buildPlacementBrief } from './macroPlacementAnalysis'
import { computeCellLegendItems, groupAnchorsOf } from '../canvas/bistAndLegendHelpers'
import {
  DEFAULT_FLOW_STEP_MODE,
  analyzeDataFlowPlacement,
  buildDataFlowStepPlan,
  clampFlowStep,
  currentFlowView,
  detourPlaces,
  resolveMermaidToFloorplan,
} from '../mermaidDataPath'
import { runGetCellsSyncFallback, runGetNetsSyncFallback, runGetPinsSyncFallback } from './queryRunnerAsync'
import i18n from '@/lib/i18n'
import { drcMessage } from '../drc/drcMessage'
import { formatPsAsNsCompact, psToNs } from '../../timing/timingUnits'

/* -------------------------------------------------------------------------- */
/* Local Read-Only Query Runner                                               */
/* -------------------------------------------------------------------------- */

function kindUtilFields(kb?: StdUtilKindBreakdown | null): Record<string, unknown> {
  if (!kb) return {}
  return {
    comb_util_pct: kb.combUtilPct !== null ? Number(kb.combUtilPct.toFixed(1)) : null,
    ff_util_pct: kb.ffUtilPct !== null ? Number(kb.ffUtilPct.toFixed(1)) : null,
    clk_util_pct: kb.clkUtilPct !== null ? Number(kb.clkUtilPct.toFixed(1)) : null,
    ff_area_share_pct: kb.ffAreaSharePct !== null ? Number(kb.ffAreaSharePct.toFixed(1)) : null,
  }
}

export function formatCellCompositionQueryResult(
  comp: FloorplanCellCompositionData | null,
  query: Extract<FloorplanQuery, { type: 'query.cell_composition' }>,
  paneId?: string,
  cellPackStore?: import('../cellPack').CellPackStore | null,
): QueryResultEntry {
  if (!comp) {
    return {
      queryType: 'query.cell_composition',
      title: i18n.t('Combi · F/F 셀 면적 구성'),
      summary: i18n.t('현재 버전에 셀 구성(Combi/F/F) 데이터가 로드되지 않았습니다.'),
      rows: [],
    }
  }
  const { totals, denominators: den } = comp
  const fmtPct = (v: number | null | undefined) => (v != null && Number.isFinite(v) ? `${v.toFixed(2)}%` : '—')
  const fmtArea = (v: number | null | undefined) => (v != null && Number.isFinite(v) ? `${Math.round(v).toLocaleString()} µm²` : '—')

  if (!comp.has_area_breakdown) {
    const stdCnt = Math.max(1, totals.all.count)
    const ffCntPct = (totals.ff.count / stdCnt) * 100
    const combCntPct = (totals.comb.count / stdCnt) * 100
    return {
      queryType: 'query.cell_composition',
      title: i18n.t('Combi · F/F 셀 개수 구성 (면적 미분리 레거시 버전)'),
      summary: i18n.t('이 버전은 DAFPCELL 팩이 없어 정확한 면적(µm²) 분리가 불가합니다. 셀 개수 기준: F/F {{count}}개({{ffCntPct}}%) · Combi {{count2}}개({{combCntPct}}%) / 전체 STD {{count3}}개', { count: totals.ff.count.toLocaleString(), ffCntPct: ffCntPct.toFixed(1), count2: totals.comb.count.toLocaleString(), combCntPct: combCntPct.toFixed(1), count3: totals.all.count.toLocaleString() }),
      rows: [
        { bucket: 'comb', count: totals.comb.count, area_um2: null },
        { bucket: 'ff', count: totals.ff.count, area_um2: null },
        { bucket: 'lat', count: totals.lat.count, area_um2: null },
        { bucket: 'clk', count: totals.clk.count, area_um2: null },
      ],
      rawData: comp,
    }
  }

  const ff = totals.ff
  const comb = totals.comb
  const seq = totals.seq
  const clk = totals.clk
  const lat = totals.lat

  const summaryParts = [
    i18n.t('F/F {{areaUm2}} ({{count}}개) — Logic(STD) 대비 {{pctOfStd}}, 전체 셀(Logic+Macro) 대비 {{pctOfTotalCell}}, Die 대비 {{pctOfDie}}', { areaUm2: fmtArea(ff.area_um2), count: ff.count.toLocaleString(), pctOfStd: fmtPct(ff.pct_of_std), pctOfTotalCell: fmtPct(ff.pct_of_total_cell), pctOfDie: fmtPct(ff.pct_of_die) }),
    i18n.t('Combi {{areaUm2}} ({{count}}개) — Logic 대비 {{pctOfStd}}, 전체 셀 대비 {{pctOfTotalCell}}, Die 대비 {{pctOfDie}}', { areaUm2: fmtArea(comb.area_um2), count: comb.count.toLocaleString(), pctOfStd: fmtPct(comb.pct_of_std), pctOfTotalCell: fmtPct(comb.pct_of_total_cell), pctOfDie: fmtPct(comb.pct_of_die) }),
  ]
  if (lat.count > 0) summaryParts.push(`Latch ${fmtArea(lat.area_um2)} (STD ${fmtPct(lat.pct_of_std)}) · Seq(FF+Lat) STD ${fmtPct(seq.pct_of_std)}`)
  if (comp.has_clock_split && clk.count > 0) summaryParts.push(`Clock ${fmtArea(clk.area_um2)} (STD ${fmtPct(clk.pct_of_std)})`)
  if (comp.has_attr_breakdown) {
    const attrBits: string[] = []
    if (comb.vth?.lvt_all_pct !== undefined && ff.vth?.lvt_all_pct !== undefined) {
      attrBits.push(`LVT: Combi ${comb.vth.lvt_all_pct.toFixed(1)}% vs F/F ${ff.vth.lvt_all_pct.toFixed(1)}%`)
    }
    if (comb.drive?.d4_plus_pct !== undefined && ff.drive?.d4_plus_pct !== undefined) {
      attrBits.push(`D4+: Combi ${comb.drive.d4_plus_pct.toFixed(1)}% vs F/F ${ff.drive.d4_plus_pct.toFixed(1)}%`)
    }
    if (attrBits.length) summaryParts.push(attrBits.join(' · '))
  }
  summaryParts.push(i18n.t('분모: STD {{stdCellAreaUm2}} · Macro {{macroAreaUm2}} · 전체 셀 {{totalCellAreaUm2}} · Die {{dieAreaUm2}}', { stdCellAreaUm2: fmtArea(den.std_cell_area_um2), macroAreaUm2: fmtArea(den.macro_area_um2), totalCellAreaUm2: fmtArea(den.total_cell_area_um2), dieAreaUm2: fmtArea(den.die_area_um2) }))

  let modules = [...(comp.modules || [])]
  if (!modules.length && cellPackStore) {
    const totalStd = Math.max(1e-9, den.std_cell_area_um2)
    const totalFf = Math.max(1e-9, ff.area_um2 ?? 0)
    for (const entry of cellPackStore.treeByPath.values()) {
      const a = entry.subtreeAreaUm2
      if (a <= 0 || !entry.hasSubtreeKindAreas) continue
      const ffA = entry.subtreeFfAreaUm2
      const latA = entry.subtreeLatAreaUm2
      const clkA = entry.subtreeClkAreaUm2
      const combA = entry.subtreeCombAreaUm2
      const seqA = ffA + latA
      const ffCnt = entry.node.ff_count ?? 0
      const latCnt = entry.node.lat_count ?? 0
      const clkCnt = entry.node.clk_count ?? 0
      modules.push({
        path: entry.node.path,
        name: entry.node.name,
        depth: entry.node.depth,
        cell_count: entry.subtreeCellCount,
        cell_area_um2: Number(a.toFixed(2)),
        comb_count: Math.max(0, entry.subtreeCellCount - ffCnt - latCnt - clkCnt),
        comb_area_um2: Number(combA.toFixed(2)),
        ff_count: ffCnt,
        ff_area_um2: Number(ffA.toFixed(2)),
        lat_count: latCnt,
        lat_area_um2: Number(latA.toFixed(2)),
        clk_count: clkCnt,
        clk_area_um2: Number(clkA.toFixed(2)),
        seq_count: ffCnt + latCnt,
        seq_area_um2: Number(seqA.toFixed(2)),
        comb_area_pct: Number(((combA / a) * 100).toFixed(2)),
        ff_area_pct: Number(((ffA / a) * 100).toFixed(2)),
        seq_area_pct: Number(((seqA / a) * 100).toFixed(2)),
        clk_area_pct: Number(((clkA / a) * 100).toFixed(2)),
        share_of_block_std_pct: Number(((a / totalStd) * 100).toFixed(2)),
        share_of_block_ff_pct: totalFf > 0 ? Number(((ffA / totalFf) * 100).toFixed(2)) : null,
      })
    }
  }

  if (query.pattern) {
    const pat = compileWildcardMatcher(query.pattern)
    modules = modules.filter(m => pat(m.path) || pat(m.name))
  }
  if (query.maxDepth !== undefined) {
    modules = modules.filter(m => m.depth <= query.maxDepth!)
  }
  const sortBy = query.sortBy ?? 'ff_area'
  modules.sort((a, b) => {
    if (sortBy === 'ff_area_pct') return (b.ff_area_pct ?? -1) - (a.ff_area_pct ?? -1) || b.ff_area_um2 - a.ff_area_um2
    if (sortBy === 'comb_area') return b.comb_area_um2 - a.comb_area_um2
    if (sortBy === 'total_area') return b.cell_area_um2 - a.cell_area_um2
    if (sortBy === 'ff_count') return b.ff_count - a.ff_count
    return b.ff_area_um2 - a.ff_area_um2
  })
  const limit = query.limit ?? 20
  const sliced = modules.slice(0, limit)

  const rows: Record<string, unknown>[] = [
    {
      row_kind: 'block_totals',
      std_cell_area_um2: den.std_cell_area_um2,
      macro_area_um2: den.macro_area_um2,
      total_cell_area_um2: den.total_cell_area_um2,
      die_area_um2: den.die_area_um2,
      comb_count: comb.count,
      comb_area_um2: comb.area_um2,
      comb_pct_of_std: comb.pct_of_std,
      comb_pct_of_total_cell: comb.pct_of_total_cell,
      comb_pct_of_die: comb.pct_of_die,
      ff_count: ff.count,
      ff_area_um2: ff.area_um2,
      ff_pct_of_std: ff.pct_of_std,
      ff_pct_of_total_cell: ff.pct_of_total_cell,
      ff_pct_of_die: ff.pct_of_die,
      lat_count: lat.count,
      lat_area_um2: lat.area_um2,
      lat_pct_of_std: lat.pct_of_std,
      clk_count: clk.count,
      clk_area_um2: clk.area_um2,
      clk_pct_of_std: clk.pct_of_std,
      seq_area_um2: seq.area_um2,
      seq_pct_of_std: seq.pct_of_std,
      seq_pct_of_total_cell: seq.pct_of_total_cell,
      seq_pct_of_die: seq.pct_of_die,
      ...(comb.vth?.lvt_all_pct !== undefined ? { comb_lvt_pct: comb.vth.lvt_all_pct } : {}),
      ...(ff.vth?.lvt_all_pct !== undefined ? { ff_lvt_pct: ff.vth.lvt_all_pct } : {}),
      ...(comb.drive?.d4_plus_pct !== undefined ? { comb_d4_plus_pct: comb.drive.d4_plus_pct } : {}),
      ...(ff.drive?.d4_plus_pct !== undefined ? { ff_d4_plus_pct: ff.drive.d4_plus_pct } : {}),
    },
    ...sliced.map(m => ({
      row_kind: 'module',
      path: m.path,
      depth: m.depth,
      cell_area_um2: m.cell_area_um2,
      comb_area_um2: m.comb_area_um2,
      comb_area_pct: m.comb_area_pct,
      ff_area_um2: m.ff_area_um2,
      ff_area_pct: m.ff_area_pct,
      ff_count: m.ff_count,
      clk_area_um2: m.clk_area_um2,
      share_of_block_std_pct: m.share_of_block_std_pct,
      share_of_block_ff_pct: m.share_of_block_ff_pct,
      ...(m.comb_lvt_pct !== undefined ? { comb_lvt_pct: m.comb_lvt_pct } : {}),
      ...(m.ff_lvt_pct !== undefined ? { ff_lvt_pct: m.ff_lvt_pct } : {}),
    })),
  ]

  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = []
  if (paneId && cellPackStore) {
    for (const m of sliced.slice(0, 8)) {
      const bbox = cellPackStore.anchorForPath(m.path)?.bbox
      if (bbox) {
        focusTargets.push({
          label: `${m.name} (F/F ${m.ff_area_pct !== null ? `${m.ff_area_pct.toFixed(1)}%` : '—'})`,
          bbox,
          paneId,
        })
      }
    }
  }

  return {
    queryType: 'query.cell_composition',
    title: i18n.t('Combi · F/F 면적 구성 (F/F STD {{pctOfStd}} · 전체셀 {{pctOfTotalCell}} · Die {{pctOfDie}})', { pctOfStd: fmtPct(ff.pct_of_std), pctOfTotalCell: fmtPct(ff.pct_of_total_cell), pctOfDie: fmtPct(ff.pct_of_die) }),
    summary: summaryParts.join(' | '),
    rows,
    ...(focusTargets.length ? { focusTargets } : {}),
    rawData: comp,
  }
}

export function runFloorplanQuery(host: FloorplanCommandHost, query: FloorplanQuery): QueryResultEntry {
  switch (query.type) {
    case 'get_cells':
      return runGetCellsSyncFallback(host, query)

    case 'get_nets':
      return runGetNetsSyncFallback(host, query)

    case 'get_pins':
      return runGetPinsSyncFallback(host, query)

    case 'query.context': {
      const digest = buildFloorplanContextDigest(host)
      const bytes = new TextEncoder().encode(JSON.stringify(digest)).length
      return {
        queryType: query.type,
        title: i18n.t('현재 Floorplan 컨텍스트 다이제스트'),
        summary: i18n.t('직렬화 크기 {{bytes}} KB ({{bytes2}} B) — Phase 2 OA AI 플래너 입력 페이로드', { bytes: (bytes / 1024).toFixed(1), bytes2: bytes.toLocaleString() }),
        rows: [
          {
            project: host.projectName,
            block: host.blockName,
            step: host.detail?.fp_version?.design_stage || host.detail?.fp_version?.fp_ver || '-',
            panes: host.panes.length,
            bytes,
          },
        ],
        rawData: digest,
      }
    }

    case 'query.macros': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      if (!pane?.scene) {
        return { queryType: query.type, title: i18n.t('Hard Macro 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
      }
      const limit = query.limit ?? 15
      let macros = getEffectiveMacrosForPane(host, pane)
      if (query.pattern) {
        const m = compileWildcardMatcher(query.pattern)
        macros = macros.filter(x => m(x.inst_name) || m(x.master))
      }
      if (query.master) {
        const m = compileWildcardMatcher(query.master)
        macros = macros.filter(x => m(x.master))
      }
      if (query.kind) {
        const rawK = query.kind.toLowerCase()
        const k = rawK === 'ip' || rawK === 'hard_ip' ? 'macro' : rawK
        macros = macros.filter(x => x.kind.toLowerCase() === k)
      }
      if (query.bistGroup) {
        const b = compileWildcardMatcher(query.bistGroup)
        macros = macros.filter(x => Boolean(x.bist_group) && b(x.bist_group!))
      }
      if (query.side && pane.scene.die_bbox) {
        macros = macros.filter(x => {
          const b = macroBoundsOf(x)
          return pointMatchesSpatialSide((b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5, pane.scene!.die_bbox, query.side!)
        })
      }
      if (query.bbox) {
        const box = query.bbox
        const byCenter = macros.filter(x => {
          const b = macroBoundsOf(x)
          return pointInBbox((b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5, box)
        })
        macros = byCenter.length > 0 ? byCenter : macros.filter(x => bboxIntersects(macroBoundsOf(x), box))
      }
      if (query.sortBy === 'name') {
        macros.sort((a, b) => a.inst_name.localeCompare(b.inst_name))
      } else {
        macros.sort((a, b) => b.width * b.height - a.width * a.height)
      }
      const sliced = macros.slice(0, limit)
      return {
        queryType: query.type,
        title: i18n.t('Hard Macro 조회 ({{macroCount}}건 중 상위 {{slicedCount}}건)', { macroCount: macros.length, slicedCount: sliced.length }),
        summary: i18n.t('총 {{count}}개 매크로 일치', { count: macros.length }),
        rows: sliced.map(m => {
          const bbox = macroBoundsOf(m)
          const ow = Number((bbox[2] - bbox[0]).toFixed(1))
          const oh = Number((bbox[3] - bbox[1]).toFixed(1))
          return {
            inst_name: m.inst_name,
            master: m.master,
            kind: m.kind,
            orient: m.orient,
            width_um: ow,
            height_um: oh,
            halo_um: m.halo_um.map(v => Number(v.toFixed(1))),
            hier_prefix: m.hier_prefix || '',
            area_um2: Math.round(m.width * m.height),
            bist_group: m.bist_group || '-',
            locked: m.locked,
            unplaced: m.unplaced,
            bbox: bbox.map(v => Number(v.toFixed(1))),
          }
        }),
        focusTargets: sliced.slice(0, 8).map(m => ({
          label: m.inst_name,
          bbox: macroBoundsOf(m),
          paneId: pane.paneId,
        })),
      }
    }

    case 'query.modules': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      if (!pane?.scene) {
        return { queryType: query.type, title: i18n.t('모듈 계층 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
      }
      const limit = query.limit ?? 15
      const pat = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const parentPrefix = query.parentPath ? `${query.parentPath.replace(/\/+$/, '')}/` : ''

      interface ModRow {
        path: string
        depth: number
        cells: number
        area_um2: number
        bbox?: [number, number, number, number]
      }
      const items: ModRow[] = []
      const ht = pane.cellNamePackStore?.hierTree

      if (ht) {
        const sortMode = query.sortBy === 'name' ? 'name' : 'cells'
        const res = ht.searchNodes(query.pattern || '', {
          maxDepth: query.maxDepth,
          parentPath: query.parentPath,
          limit: query.sortBy === 'area' ? Math.max(limit * 4, 200) : limit,
          sortBy: query.pattern ? 'score' : sortMode,
        })
        for (const h of res.items) {
          const cp = pane.cellPackStore?.treeByPath.get(h.path)
          items.push({
            path: h.path,
            depth: h.depth,
            cells: h.cellCount,
            area_um2: cp ? Number(cp.subtreeAreaUm2.toFixed(1)) : 0,
            bbox: cp ? (pane.cellPackStore?.anchorForPath(h.path)?.bbox ?? h.bbox) : h.bbox,
          })
        }
        if (query.sortBy === 'cell_count') items.sort((a, b) => b.cells - a.cells)
        else if (query.sortBy === 'name') items.sort((a, b) => a.path.localeCompare(b.path))
        else if (query.sortBy === 'area') items.sort((a, b) => (b.area_um2 - a.area_um2) || (b.cells - a.cells))
        const sliced = items.slice(0, limit)
        return {
          queryType: query.type,
          title: i18n.t('모듈 계층 조회 ({{totalMatches}}건 중 상위 {{slicedCount}}건 · 최대 depth {{maxDepth}})', { totalMatches: res.totalMatches.toLocaleString(), slicedCount: sliced.length, maxDepth: ht.maxDepth }),
          summary: i18n.t('총 {{count}}개 모듈 일치', { count: res.totalMatches.toLocaleString() }),
          rows: sliced.map(r => ({
            path: r.path,
            depth: r.depth,
            cells: r.cells,
            ...(r.area_um2 > 0 ? { area_um2: r.area_um2 } : {}),
          })),
          focusTargets: sliced
            .filter(r => Boolean(r.bbox))
            .slice(0, 8)
            .map(r => ({ label: r.path, bbox: r.bbox, paneId: pane.paneId })),
        }
      }

      if (pane.cellPackStore) {
        for (const [path, entry] of pane.cellPackStore.treeByPath.entries()) {
          if (query.maxDepth !== undefined && entry.node.depth > query.maxDepth) continue
          if (parentPrefix && !path.startsWith(parentPrefix)) continue
          if (pat && !pat(path) && !pat(entry.node.name)) continue
          items.push({
            path,
            depth: entry.node.depth,
            cells: entry.subtreeCellCount,
            area_um2: Number(entry.subtreeAreaUm2.toFixed(1)),
          })
        }
      } else {
        for (const mr of pane.scene.module_regions || []) {
          const depth = mr.hier_path.split('/').filter(Boolean).length
          if (query.maxDepth !== undefined && depth > query.maxDepth) continue
          if (parentPrefix && !mr.hier_path.startsWith(parentPrefix)) continue
          if (pat && !pat(mr.hier_path)) continue
          items.push({
            path: mr.hier_path,
            depth,
            cells: mr.cell_count,
            area_um2: Number(mr.area_um2.toFixed(1)),
            bbox: [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y],
          })
        }
      }

      if (query.sortBy === 'cell_count') items.sort((a, b) => b.cells - a.cells)
      else if (query.sortBy === 'name') items.sort((a, b) => a.path.localeCompare(b.path))
      else items.sort((a, b) => b.area_um2 - a.area_um2)

      const sliced = items.slice(0, limit).map(r => ({
        ...r,
        bbox: r.bbox ?? pane.cellPackStore?.anchorForPath(r.path)?.bbox,
      }))
      return {
        queryType: query.type,
        title: i18n.t('모듈 계층 조회 ({{itemCount}}건 중 상위 {{slicedCount}}건)', { itemCount: items.length, slicedCount: sliced.length }),
        summary: i18n.t('총 {{count}}개 모듈 일치', { count: items.length }),
        rows: sliced.map(r => ({
          path: r.path,
          depth: r.depth,
          cells: r.cells,
          area_um2: r.area_um2,
        })),
        focusTargets: sliced
          .filter(r => Boolean(r.bbox))
          .slice(0, 8)
          .map(r => ({ label: r.path, bbox: r.bbox, paneId: pane.paneId })),
      }
    }

    case 'query.pmk': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const summary = pane?.pmkPackSummary ?? null
      const store = pane?.pmkPackStore ?? null
      if (!summary && !store) {
        return {
          queryType: query.type,
          title: i18n.t('PMK 셀 조회'),
          summary: i18n.t('현재 버전에 PMK 셀 팩(DAFPPMK1)이 없습니다.'),
          rows: [],
        }
      }
      const typeSummaries = store?.index.type_summaries ?? summary?.type_summaries ?? []
      const filteredTypes = query.types && query.types.length > 0
        ? typeSummaries.filter(ts => query.types!.includes(ts.kind))
        : typeSummaries
      const summaryLine = filteredTypes.length > 0
        ? filteredTypes.map(ts => i18n.t('{{kind}} {{count}}개 ({{areaUm2}} µm²)', { kind: ts.kind.toUpperCase(), count: ts.count.toLocaleString(), areaUm2: ts.area_um2.toFixed(1) })).join(' · ')
        : i18n.t('전체 {{count}}개', { count: (summary?.cell_count ?? store?.index.totals.cell_count ?? 0).toLocaleString() })

      if (!store) {
        pane?.requestPmkPack?.()
        return {
          queryType: query.type,
          title: i18n.t('PMK 셀 요약 ({{count}}개)', { count: (summary?.cell_count ?? 0).toLocaleString() }),
          summary: i18n.t('{{summaryLine}} (세부 인스턴스 팩 백그라운드 로드 요청됨)', { summaryLine }),
          rows: filteredTypes.map(ts => ({
            kind: ts.kind,
            count: ts.count,
            area_um2: ts.area_um2,
            bbox_um: ts.bbox_um ?? null,
          })),
        }
      }

      const res = store.queryCells({
        types: query.types,
        pattern: query.pattern,
        bbox: query.bbox,
        limit: query.limit ?? 30,
      })
      return {
        queryType: query.type,
        title: i18n.t('PMK 셀 조회 ({{count}}개 일치)', { count: res.totalMatched.toLocaleString() }),
        summary: summaryLine,
        rows: res.items.map(it => ({
          name: it.name,
          kind: it.kind,
          x: Number(it.x.toFixed(2)),
          y: Number(it.y.toFixed(2)),
          w: Number(it.w.toFixed(2)),
          h: Number(it.h.toFixed(2)),
        })),
        focusTargets: res.items.slice(0, 8).map(it => ({
          label: `${it.kind.toUpperCase()}: ${it.name}`,
          x: it.x + it.w * 0.5,
          y: it.y + it.h * 0.5,
          paneId: pane.paneId,
        })),
      }
    }

    case 'query.cts_clocks': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.ctsPackStore
      if (!store) {
        return { queryType: query.type, title: i18n.t('CTS Clock 조회'), summary: i18n.t('CTS 팩이 로드되지 않았습니다.'), rows: [] }
      }
      const limit = query.limit ?? 20
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const clocks = store.getOrderedClockSummaries().filter(c => !matcher || matcher(c.name))
      const sliced = clocks.slice(0, limit)
      return {
        queryType: query.type,
        title: i18n.t('CTS Clock 도메인 ({{count}}건)', { count: clocks.length }),
        summary: i18n.t('전체 {{clockCount}}개 클럭 · 고유 Sink {{uniqueSinkCount}}개', { clockCount: store.index.clocks.length, uniqueSinkCount: store.uniqueSinkCount.toLocaleString() }),
        rows: sliced.map(c => ({
          id: c.id,
          name: c.name,
          sinks: c.sink_count,
          max_depth: c.max_depth,
          max_latency_ps: c.max_latency_ps,
          skew_ps: c.global_skew_ps,
          oob: c.out_of_bound_sinks,
        })),
      }
    }

    case 'query.cts_sinks': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.ctsPackStore
      if (!store) {
        return { queryType: query.type, title: i18n.t('CTS Sink 조회'), summary: i18n.t('CTS 팩이 로드되지 않았습니다.'), rows: [] }
      }
      const limit = query.limit ?? 10
      const sortBy = query.sortBy ?? 'skew_abs'
      const status = query.status ?? 'all'
      const targetClkId = resolveClockId(store, query.clock)
      const allowedClockIds = targetClkId !== null ? store.collectActiveRawClockIds(targetClkId, true) : null
      const nameMatcher = query.pattern ? compileWildcardMatcher(query.pattern) : null

      const { sinks } = store
      const picked: { idx: number; score: number }[] = []
      for (let i = 0; i < sinks.count; i++) {
        if (allowedClockIds && !allowedClockIds.has(sinks.clockId[i])) continue
        const fl = sinks.flags[i]
        if (status === 'oob' && (fl & CTS_SINK_FLAG_OUT_OF_BOUND) === 0) continue
        if (status === 'skew_outlier' && (fl & CTS_SINK_FLAG_SKEW_OUTLIER) === 0) continue
        if (status === 'slew_viol' && (fl & CTS_SINK_FLAG_SLEW_VIOL) === 0) continue
        if (status === 'macro' && (fl & CTS_SINK_FLAG_MACRO_CLK) === 0) continue
        if (status === 'ff' && (fl & (CTS_SINK_FLAG_MACRO_CLK | CTS_SINK_FLAG_LATCH)) !== 0) continue
        if (nameMatcher && !nameMatcher(store.getSinkLabel(i))) continue

        let score = 0
        if (sortBy === 'arrival') score = Number.isFinite(sinks.arrivalPs[i]) ? sinks.arrivalPs[i] : -1e9
        else if (sortBy === 'skew_abs') score = Number.isFinite(sinks.skewPs[i]) ? Math.abs(sinks.skewPs[i]) : -1e9
        else if (sortBy === 'depth') score = sinks.depth[i]
        else score = Number.isFinite(sinks.slewPs[i]) ? sinks.slewPs[i] : -1e9

        // Maintain bounded top-K list cheaply for large 100K+ sink arrays
        if (picked.length < limit) {
          picked.push({ idx: i, score })
          if (picked.length === limit) picked.sort((a, b) => b.score - a.score)
        } else if (score > picked[picked.length - 1].score) {
          picked[picked.length - 1] = { idx: i, score }
          picked.sort((a, b) => b.score - a.score)
        }
      }
      picked.sort((a, b) => b.score - a.score)

      const records = picked
        .map(p => store.getSinkRecord(p.idx))
        .filter((r): r is NonNullable<typeof r> => Boolean(r))

      return {
        queryType: query.type,
        title: i18n.t('CTS Sink 상위 {{count}}건 ({{sortBy}}, 필터: {{status}})', { count: records.length, sortBy, status }),
        summary: records.length
          ? i18n.t('1위: {{label}} ({{clockName}}, skew={{skewPs}}ps, lat={{arrivalPs}}ps)', { label: records[0].label, clockName: records[0].clockName, skewPs: records[0].skewPs ?? '-', arrivalPs: records[0].arrivalPs ?? '-' })
          : i18n.t('조건에 맞는 Sink가 없습니다.'),
        rows: records.map(r => ({
          sinkIdx: r.sinkIdx,
          label: r.label,
          clock: r.clockName,
          depth: r.depth,
          arrival_ps: r.arrivalPs,
          skew_ps: r.skewPs,
          slew_ps: r.slewPs,
          oob: r.outOfBound,
          x: Number(r.xUm.toFixed(1)),
          y: Number(r.yUm.toFixed(1)),
        })),
        focusTargets: records.slice(0, 8).map(r => ({
          label: `${r.label} (${r.skewPs !== null ? `${r.skewPs}ps` : `L${r.depth}`})`,
          point: [r.xUm, r.yUm],
          paneId: pane.paneId,
        })),
      }
    }

    case 'query.hotspots': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      if (!pane?.scene) {
        return { queryType: query.type, title: i18n.t('핫스팟 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
      }
      const topN = query.topN ?? 5

      if (query.mode === 'routing_density') {
        const rStore = pane.routingPackStore
        if (!rStore) {
          return { queryType: query.type, title: i18n.t('Routing 핫스팟 조회'), summary: i18n.t('Routing 팩이 로드되지 않았습니다.'), rows: [] }
        }
        const layerId = resolveRoutingLayerId(rStore, query.routingLayer)
        const layer = layerId !== null ? rStore.layerById.get(layerId) : null
        const grid = layer ? rStore.getGrid(layer.id) : null
        if (!layer || !grid) {
          return { queryType: query.type, title: i18n.t('Routing 핫스팟 조회'), summary: i18n.t('요청한 메탈 레이어({{routingLayer}})를 찾지 못했습니다.', { routingLayer: String(query.routingLayer) }), rows: [] }
        }
        const regions = findGridHotspots(grid, rStore.overviewCols, rStore.overviewRows, rStore.index.die_bbox_um, {
          thresholdPct: query.thresholdPct ?? 85,
          topN,
          layerName: layer.name,
        })
        return {
          queryType: query.type,
          title: i18n.t('Routing {{name}} 혼잡 핫스팟 상위 {{count}}개', { name: layer.name, count: regions.length }),
          summary: regions.length
            ? i18n.t('최대 {{peakPct}}% @ [{{bbox}}]', { peakPct: regions[0].peakPct, bbox: regions[0].bbox.map(v => Math.round(v)).join(', ') })
            : i18n.t('{{name}} 레이어에서 혼잡 핫스팟을 찾지 못했습니다.', { name: layer.name }),
          rows: regions.map(r => ({
            rank: r.rank,
            layer: r.layerName,
            peak_pct: r.peakPct,
            mean_pct: r.meanPct,
            bins: r.binCount,
            bbox: r.bbox,
          })),
          focusTargets: regions.map(r => ({
            label: `#${r.rank} ${layer.name} ${r.peakPct}%`,
            bbox: r.bbox,
            paneId: pane.paneId,
          })),
          rawData: { layerId: layer.id, layerName: layer.name, regions },
        }
      }

      if (query.mode === 'density_delta') {
        const cmpScene = host.detail?.compare_scene || null
        if (!cmpScene) {
          return { queryType: query.type, title: i18n.t('밀도 Δ 핫스팟 조회'), summary: i18n.t('비교 대상 버전이 선택되지 않았습니다.'), rows: [] }
        }
        const curIds = pane.cellPackStore ? Array.from(pane.cellPackStore.coverageMetaByNode.keys()) : []
        const cmpIds = host.compareCellPackStore ? Array.from(host.compareCellPackStore.coverageMetaByNode.keys()) : []
        const deltaMap = computeDensityDeltaMap(pane.scene, pane.cellPackStore, curIds, cmpScene, host.compareCellPackStore, cmpIds)
        if (!deltaMap) {
          return { queryType: query.type, title: i18n.t('밀도 Δ 핫스팟 조회'), summary: i18n.t('밀도 Δ 그리드를 계산할 수 없습니다.'), rows: [] }
        }
        // Convert fractional delta to positive %p increase
        const pctGrid = new Float32Array(deltaMap.deltaGrid.length)
        for (let i = 0; i < deltaMap.deltaGrid.length; i++) {
          pctGrid[i] = Math.max(0, deltaMap.deltaGrid[i] * 100)
        }
        const regions = findGridHotspots(pctGrid, deltaMap.cols, deltaMap.rows, pane.scene.die_bbox, {
          thresholdPct: query.thresholdPct ?? 10,
          topN,
        })
        return {
          queryType: query.type,
          title: i18n.t('밀도 증가(Δ) 핫스팟 상위 {{count}}개', { count: regions.length }),
          summary: regions.length
            ? i18n.t('최대 +{{peakPct}}%p @ [{{bbox}}]', { peakPct: regions[0].peakPct, bbox: regions[0].bbox.map(v => Math.round(v)).join(', ') })
            : i18n.t('유의미한 밀도 증가 핫스팟이 없습니다.'),
          rows: regions.map(r => ({
            rank: r.rank,
            delta_peak_pp: r.peakPct,
            delta_mean_pp: r.meanPct,
            bins: r.binCount,
            bbox: r.bbox,
          })),
          focusTargets: regions.map(r => ({
            label: `#${r.rank} +${r.peakPct}%p`,
            bbox: r.bbox,
            paneId: pane.paneId,
          })),
          rawData: { regions },
        }
      }

      // cell_fc, vt_ratio, or drive_strength
      const allIds = pane.cellPackStore ? Array.from(pane.cellPackStore.coverageMetaByNode.keys()) : []
      const auxDrive = pane.canvasHandle?.getCanvasAuxState()
      const mapRes = computeDensityMap(
        query.mode,
        pane.scene,
        pane.cellPackStore,
        allIds,
        pane.metrics,
        'all',
        undefined,
        false,
        'all',
        query.mode === 'drive_strength' ? (auxDrive?.driveFocusBucket ?? 'all') : 'all',
        query.mode === 'drive_strength' ? (auxDrive?.driveMinPct ?? 0) : 0,
        host.ppaContext ?? undefined,
        query.mode === 'drive_strength' ? (auxDrive?.driveRelativeScale ?? true) : true,
        query.mode === 'drive_strength' ? (auxDrive?.driveExcludeClock ?? false) : false,
        host.detail?.compare_scene ?? null,
      )
      if (!mapRes) {
        return { queryType: query.type, title: i18n.t('밀도/Vth/Drive 핫스팟 조회'), summary: i18n.t('히트맵 데이터가 없습니다.'), rows: [] }
      }
      if (query.mode === 'drive_strength' && mapRes.driveBreakdown) {
        const drv = mapRes.driveBreakdown
        const hs = drv.hotspots.slice(0, topN)
        const modSort = query.sortBy ?? (drv.hasPowerData ? 'impact' : 'impact')
        const sortedModules = sortDriveModuleRankings(drv.moduleRankings, modSort).slice(0, Math.max(topN, 6))
        const topMod = sortedModules[0]
        return {
          queryType: query.type,
          title: i18n.t('고구동 전력 분석 (핫스팟 {{count}} · 범인 모듈 {{sortedModuleCount}})', { count: hs.length, sortedModuleCount: sortedModules.length }),
          summary: `${drv.summaryLine}${topMod ? ` ${i18n.t('· 최상위 모듈 {{shortName}}(기여 {{d4SharePct}}% · D4+ {{d4PlusPct}}%{{powerMw}} · {{verdictLabel}})', { shortName: topMod.shortName, d4SharePct: topMod.d4SharePct, d4PlusPct: topMod.d4PlusPct, powerMw: topMod.powerMw !== null ? ` · ${topMod.powerMw}mW` : '', verdictLabel: topMod.verdictLabel })}` : ''}`,
          rows: hs.map(h => ({
            rank: h.rank,
            module: h.modulePath || '',
            score: h.scoreLabel,
            d4_area_density_pct: h.d4AreaDensityPct,
            cell_util_pct: h.cellUtilPct,
            mean_x: h.meanX,
            d4_plus_pct: h.d4PlusPct,
            d8_plus_pct: h.d8PlusPct,
            lvt_pct: h.lvtPct,
            module_power_mw: h.modulePowerMw,
            delta_d4_pct: h.deltaD4Pct,
            ratio_to_mean: h.ratioToMean,
            reason: h.reasonTag,
            action_hint: h.actionHint,
            bbox: h.bboxUm,
          })),
          focusTargets: hs.length > 0
            ? hs.map(h => ({
                label: `#${h.rank} ${h.modulePath ? h.modulePath.split('/').pop() : 'Drive'} ${h.scoreLabel}`,
                bbox: h.bboxUm,
                paneId: pane.paneId,
              }))
            : sortedModules
                .filter(m => m.bboxUm !== null)
                .slice(0, topN)
                .map((m, idx) => ({
                  label: i18n.t('#{{idx}} {{shortName}} (기여 {{d4SharePct}}%)', { idx: idx + 1, shortName: m.shortName, d4SharePct: m.d4SharePct }),
                  bbox: m.bboxUm!,
                  paneId: pane.paneId,
                })),
          rawData: {
            sourceDetail: drv.sourceDetail,
            summaryLine: drv.summaryLine,
            meanDriveX: drv.meanDriveX,
            meanD4PlusPct: drv.meanD4PlusPct,
            meanD8PlusPct: drv.meanD8PlusPct,
            meanD4AreaDensityPct: drv.meanD4AreaDensityPct,
            peakD4AreaDensityPct: drv.peakD4AreaDensityPct,
            clockBreakdown: drv.hasClockSplit
              ? {
                  meanAllD4PlusPct: drv.meanAllD4PlusPct,
                  meanLogicD4PlusPct: drv.meanLogicD4PlusPct,
                  clockD4ImpactPct: drv.clockD4ImpactPct,
                }
              : null,
            powerSummary: drv.hasPowerData
              ? {
                  totalPowerMw: drv.totalPowerMw,
                  dynamicPowerMw: drv.dynamicPowerMw,
                  leakagePowerMw: drv.leakagePowerMw,
                }
              : null,
            top3D4SharePct: drv.top3D4SharePct,
            crossCounts: drv.crossCounts,
            hotspots: hs,
            moduleRankings: sortedModules,
          },
        }
      }
      const sourceGrid = query.mode === 'vt_ratio' && mapRes.vtBreakdown
        ? mapRes.vtBreakdown.lvtGrid
        : mapRes.grid
      const pctGrid = new Float32Array(sourceGrid.length)
      for (let i = 0; i < sourceGrid.length; i++) pctGrid[i] = sourceGrid[i] * 100
      const defaultTh = query.mode === 'vt_ratio' ? 45 : query.mode === 'drive_strength' ? 40 : 80
      const regions = findGridHotspots(pctGrid, mapRes.cols, mapRes.rows, pane.scene.die_bbox, {
        thresholdPct: query.thresholdPct ?? defaultTh,
        topN,
      })
      const label = query.mode === 'vt_ratio'
        ? i18n.t('LVT 밀집')
        : query.mode === 'drive_strength'
          ? i18n.t('고드라이브(D4+)')
          : 'Cell Density'
      return {
        queryType: query.type,
        title: i18n.t('{{label}} 핫스팟 상위 {{count}}개', { label, count: regions.length }),
        summary: regions.length
          ? i18n.t('최대 {{peakPct}}% @ [{{bbox}}]', { peakPct: regions[0].peakPct, bbox: regions[0].bbox.map(v => Math.round(v)).join(', ') })
          : i18n.t('{{label}} 핫스팟을 찾지 못했습니다.', { label }),
        rows: regions.map(r => ({
          rank: r.rank,
          peak_pct: r.peakPct,
          mean_pct: r.meanPct,
          bins: r.binCount,
          bbox: r.bbox,
        })),
        focusTargets: regions.map(r => ({
          label: `#${r.rank} ${label} ${r.peakPct}%`,
          bbox: r.bbox,
          paneId: pane.paneId,
        })),
        rawData: { regions },
      }
    }

    case 'query.bounds_oob': {
      const limit = query.limit ?? 20
      const rows = host.userBounds.slice(0, limit).map(ub => {
        const an = host.boundAnalyses.get(ub.id)
        const su = host.boundStdUtils?.get(ub.id)
        return {
          name: ub.name,
          type: ub.bound_type,
          ff_only: Boolean(ub.ff_only),
          inside_pct: an?.insidePct ?? null,
          outside_cells: an?.estimatedOutsideCells ?? 0,
          outside_macros: an?.outsideMacros?.length ?? 0,
          std_util_pct: su?.effectiveUtilPct !== null && su?.effectiveUtilPct !== undefined ? Number(su.effectiveUtilPct.toFixed(1)) : null,
          gross_util_pct: su?.grossUtilPct !== null && su?.grossUtilPct !== undefined ? Number(su.grossUtilPct.toFixed(1)) : null,
          status: an?.status ?? 'unmatched',
        }
      })
      return {
        queryType: query.type,
        title: i18n.t('CMU Bound 이탈 현황 ({{count}}개)', { count: host.userBounds.length }),
        summary: host.userBounds.length
          ? i18n.t('이탈(fail/warn) {{count}}개', { count: rows.filter(r => r.status === 'fail' || r.status === 'warn').length })
          : i18n.t('등록된 사용자 Bound가 없습니다.'),
        rows,
        focusTargets: host.userBounds.slice(0, 8).map(ub => ({
          label: ub.name,
          bbox: boundBbox(ub),
          paneId: PRIMARY_PANE_ID,
        })),
      }
    }

    case 'query.region_utilization': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        return { queryType: query.type, title: i18n.t('영역 STD Utilization 조회'), summary: i18n.t('로드된 Floorplan 도면이 없습니다.'), rows: [] }
      }
      const ctx = host.stdUtilContext ?? buildStdUtilContext({
        scene: primary.scene,
        cellPackStore: primary.cellPackStore,
        effectiveMacros: getEffectiveMacrosForPane(host, primary),
        effectiveBlockages: resolveEffectiveBlockages(primary.scene.regions, host.userBlockages || []).active,
      })
      const topN = query.topN ?? 5

      if (query.points?.length || query.bbox) {
        const pts = query.points?.length
          ? query.points
          : rectToPolygon(query.bbox![0], query.bbox![1], query.bbox![2], query.bbox![3])
        const res = computeRegionStdUtilization(ctx, [pts], { cellPackStore: primary.cellPackStore, topN, computePeak: true })
        const effStr = res.effectiveUtilPct !== null ? `${res.effectiveUtilPct.toFixed(1)}%` : i18n.t('배치불가')
        const grsStr = res.grossUtilPct !== null ? `${res.grossUtilPct.toFixed(1)}%` : '—'
        return {
          queryType: query.type,
          title: i18n.t('지정 영역 STD Utilization'),
          summary: i18n.t('Effective STD Util {{effStr}} · Gross {{grsStr}}{{peakLocalUtilPct}} (배치가능 {{placeableAreaUm2}} µm² / STD {{stdCellAreaUm2}} µm²)', { effStr, grsStr, peakLocalUtilPct: res.peakLocalUtilPct !== null ? ` · Local Peak ${res.peakLocalUtilPct.toFixed(1)}%` : '', placeableAreaUm2: Math.round(res.placeableAreaUm2).toLocaleString(), stdCellAreaUm2: Math.round(res.stdCellAreaUm2).toLocaleString() }),
          rows: [
            {
              shape: query.points?.length ? `polygon(${pts.length})` : 'rect',
              effective_util_pct: res.effectiveUtilPct !== null ? Number(res.effectiveUtilPct.toFixed(1)) : null,
              gross_util_pct: res.grossUtilPct !== null ? Number(res.grossUtilPct.toFixed(1)) : null,
              peak_local_util_pct: res.peakLocalUtilPct,
              std_area_um2: Number(res.stdCellAreaUm2.toFixed(1)),
              placeable_area_um2: Number(res.placeableAreaUm2.toFixed(1)),
              gross_area_um2: Number(res.inDieAreaUm2.toFixed(1)),
              macro_halo_area_um2: Number((res.macroAreaUm2 + res.haloAreaUm2).toFixed(1)),
              hard_blockage_area_um2: Number(res.hardBlockageAreaUm2.toFixed(1)),
              ...kindUtilFields(res.kindBreakdown),
              top_instances: res.topInstances.map(t => `${t.name}:${t.utilPct.toFixed(1)}%(${t.sharePct.toFixed(0)}%)`).join(', '),
            },
          ],
          focusTargets: [{ label: i18n.t('지정 영역'), bbox: pointsBbox(pts), paneId: PRIMARY_PANE_ID }],
          rawData: res,
        }
      }

      if (query.boundName) {
        const q = query.boundName.toLowerCase()
        const ub = host.userBounds.find(b => b.name.toLowerCase() === q || b.name.toLowerCase().includes(q) || b.id === query.boundName)
        if (!ub) {
          return { queryType: query.type, title: i18n.t('Bound STD Utilization 조회'), summary: i18n.t('\'{{boundName}}\' Bound를 찾지 못했습니다.', { boundName: query.boundName }), rows: [] }
        }
        const res = computeRegionStdUtilization(ctx, allBoundPolygons(ub), { cellPackStore: primary.cellPackStore, topN, computePeak: true })
        return {
          queryType: query.type,
          title: `Bound '${ub.name}' STD Utilization`,
          summary: `Effective STD Util ${res.effectiveUtilPct !== null ? `${res.effectiveUtilPct.toFixed(1)}%` : i18n.t('배치불가')} · Gross ${res.grossUtilPct !== null ? `${res.grossUtilPct.toFixed(1)}%` : '—'}`,
          rows: [
            {
              bound: ub.name,
              effective_util_pct: res.effectiveUtilPct !== null ? Number(res.effectiveUtilPct.toFixed(1)) : null,
              gross_util_pct: res.grossUtilPct !== null ? Number(res.grossUtilPct.toFixed(1)) : null,
              peak_local_util_pct: res.peakLocalUtilPct,
              std_area_um2: Number(res.stdCellAreaUm2.toFixed(1)),
              placeable_area_um2: Number(res.placeableAreaUm2.toFixed(1)),
              blocked_area_um2: Number(res.blockedAreaUm2.toFixed(1)),
              ...kindUtilFields(res.kindBreakdown),
              top_instances: res.topInstances.map(t => `${t.name}:${t.utilPct.toFixed(1)}%`).join(', '),
            },
          ],
          focusTargets: [{ label: ub.name, bbox: boundBbox(ub), paneId: PRIMARY_PANE_ID }],
          rawData: res,
        }
      }

      const probes = host.utilProbes || []
      const selectedProbes = query.probeId
        ? probes.filter(p => p.id === query.probeId || p.label.toLowerCase() === query.probeId!.toLowerCase())
        : probes
      if (selectedProbes.length > 0) {
        const rows = selectedProbes.map(p => {
          const r = host.utilProbeResults?.get(p.id) ?? computeRegionStdUtilization(ctx, [p.points], { cellPackStore: primary.cellPackStore, topN })
          return {
            id: p.id,
            label: p.label,
            shape: p.shape,
            effective_util_pct: r.effectiveUtilPct !== null ? Number(r.effectiveUtilPct.toFixed(1)) : null,
            gross_util_pct: r.grossUtilPct !== null ? Number(r.grossUtilPct.toFixed(1)) : null,
            peak_local_util_pct: r.peakLocalUtilPct,
            std_area_um2: Number(r.stdCellAreaUm2.toFixed(1)),
            placeable_area_um2: Number(r.placeableAreaUm2.toFixed(1)),
            ...kindUtilFields(r.kindBreakdown),
            top_instances: r.topInstances.map(t => `${t.name}:${t.utilPct.toFixed(1)}%`).join(', '),
          }
        })
        return {
          queryType: query.type,
          title: i18n.t('등록된 ROI STD Utilization ({{count}}개)', { count: rows.length }),
          summary: rows.map(r => `${r.label} ${r.effective_util_pct ?? '—'}%`).join(' · '),
          rows,
          focusTargets: selectedProbes.slice(0, 8).map(p => ({ label: p.label, bbox: pointsBbox(p.points), paneId: PRIMARY_PANE_ID })),
        }
      }

      // Default fallback: entire Die placeable STD utilization
      const [dx0, dy0, dx1, dy1] = primary.scene.die_bbox
      const diePoly = primary.scene.die_polygon.length >= 3 ? primary.scene.die_polygon : rectToPolygon(dx0, dy0, dx1, dy1)
      const dieRes = computeRegionStdUtilization(ctx, [diePoly], { cellPackStore: primary.cellPackStore, topN, computePeak: true })
      return {
        queryType: query.type,
        title: i18n.t('전체 Die STD Utilization'),
        summary: `Effective STD Util ${dieRes.effectiveUtilPct !== null ? `${dieRes.effectiveUtilPct.toFixed(1)}%` : '—'} · Gross ${dieRes.grossUtilPct !== null ? `${dieRes.grossUtilPct.toFixed(1)}%` : '—'}`,
        rows: [
          {
            region: 'DIE',
            effective_util_pct: dieRes.effectiveUtilPct !== null ? Number(dieRes.effectiveUtilPct.toFixed(1)) : null,
            gross_util_pct: dieRes.grossUtilPct !== null ? Number(dieRes.grossUtilPct.toFixed(1)) : null,
            peak_local_util_pct: dieRes.peakLocalUtilPct,
            std_area_um2: Number(dieRes.stdCellAreaUm2.toFixed(1)),
            placeable_area_um2: Number(dieRes.placeableAreaUm2.toFixed(1)),
            blocked_area_um2: Number(dieRes.blockedAreaUm2.toFixed(1)),
            ...kindUtilFields(dieRes.kindBreakdown),
          },
        ],
        rawData: dieRes,
      }
    }

    case 'query.instance_utilization': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        return { queryType: query.type, title: i18n.t('Instance 영역 STD Utilization 조회'), summary: i18n.t('로드된 Floorplan 도면이 없습니다.'), rows: [] }
      }
      const ctx = host.stdUtilContext ?? buildStdUtilContext({
        scene: primary.scene,
        cellPackStore: primary.cellPackStore,
        effectiveMacros: getEffectiveMacrosForPane(host, primary),
        effectiveBlockages: resolveEffectiveBlockages(primary.scene.regions, host.userBlockages || []).active,
      })
      const baseOpts = host.instanceUtilOptions || DEFAULT_INSTANCE_UTIL_OPTIONS
      const opts = {
        ...baseOpts,
        ...(query.territoryMode !== undefined ? { territoryMode: query.territoryMode } : {}),
        ...(query.mergeRadiusUm !== undefined ? { mergeRadiusUm: query.mergeRadiusUm } : {}),
        ...(query.outlierMaxSharePct !== undefined ? { outlierMaxSharePct: query.outlierMaxSharePct } : {}),
        ...(query.outlierMaxCells !== undefined ? { outlierMaxCells: query.outlierMaxCells } : {}),
        ...(query.includeOutliers !== undefined ? { includeOutliers: query.includeOutliers } : {}),
      }

      const targetQuery = query.path || query.pattern || host.instanceUtilPath
      if (targetQuery) {
        const res = computeInstanceStdUtilization({
          ctx,
          scene: primary.scene,
          path: targetQuery,
          cellPackStore: primary.cellPackStore,
          options: opts,
        })
        if (!res) {
          return {
            queryType: query.type,
            title: i18n.t('Instance 영역 STD Utilization'),
            summary: i18n.t('\'{{targetQuery}}\'에 해당하는 Instance를 찾지 못했습니다.', { targetQuery }),
            rows: [],
          }
        }
        const s = res.summary
        const rows = res.clusters.slice(0, query.limit ?? 12).map(cl => ({
          cluster: `#${cl.rank}`,
          share_pct: Number(cl.sharePct.toFixed(1)),
          effective_total_util_pct: cl.effectiveTotalUtilPct !== null ? Number(cl.effectiveTotalUtilPct.toFixed(1)) : null,
          effective_self_util_pct: cl.effectiveSelfUtilPct !== null ? Number(cl.effectiveSelfUtilPct.toFixed(1)) : null,
          effective_other_util_pct: cl.effectiveOtherUtilPct !== null ? Number(cl.effectiveOtherUtilPct.toFixed(1)) : null,
          gross_total_util_pct: cl.grossTotalUtilPct !== null ? Number(cl.grossTotalUtilPct.toFixed(1)) : null,
          self_purity_pct: cl.selfPurityPct !== null ? Number(cl.selfPurityPct.toFixed(1)) : null,
          placeable_area_um2: Number(cl.placeableAreaUm2.toFixed(1)),
          est_cells: cl.estimatedSelfCells,
        }))
        return {
          queryType: query.type,
          title: i18n.t('Instance \'{{name}}\' 영역 STD Utilization ({{territoryMode}})', { name: res.name, territoryMode: opts.territoryMode === 'bbox' ? i18n.t('사각 박스') : i18n.t('실제 윤곽') }),
          summary: i18n.t('Effective STD {{effectiveTotalUtilPct}} (자체 {{effectiveSelfUtilPct}} + 타 인스턴스 {{effectiveOtherUtilPct}}{{combUtilPct}} · Gross {{grossTotalUtilPct}}) · 구역 {{clusterCount}}개 · 떨어진 셀 {{outlierCount}}곳({{outlierSharePct}}%)', { effectiveTotalUtilPct: s.effectiveTotalUtilPct !== null ? `${s.effectiveTotalUtilPct.toFixed(1)}%` : '—', effectiveSelfUtilPct: s.effectiveSelfUtilPct !== null ? `${s.effectiveSelfUtilPct.toFixed(1)}%` : '—', effectiveOtherUtilPct: s.effectiveOtherUtilPct !== null ? `${s.effectiveOtherUtilPct.toFixed(1)}%` : '—', combUtilPct: s.kindBreakdown ? ` ${i18n.t('· Combi {{combUtilPct}}% / F/F {{ffUtilPct}}% (F/F 비중 {{ffAreaSharePct}}%)', { combUtilPct: s.kindBreakdown.combUtilPct?.toFixed(1) ?? '—', ffUtilPct: s.kindBreakdown.ffUtilPct?.toFixed(1) ?? '—', ffAreaSharePct: s.kindBreakdown.ffAreaSharePct?.toFixed(1) ?? '—' })}` : '', grossTotalUtilPct: s.grossTotalUtilPct !== null ? `${s.grossTotalUtilPct.toFixed(1)}%` : '—', clusterCount: res.clusters.length, outlierCount: res.outliers.length, outlierSharePct: res.outlierSharePct.toFixed(1) }),
          rows,
          focusTargets: res.clusters.slice(0, 8).map(cl => ({
            label: `${res.name} #${cl.rank} (${cl.sharePct.toFixed(0)}%)`,
            bbox: cl.bbox,
            paneId: PRIMARY_PANE_ID,
          })),
          rawData: {
            path: res.path,
            summary: res.summary,
            clusterCount: res.clusters.length,
            outlierCount: res.outliers.length,
            outlierCellCount: res.outlierCellCount,
            outlierSharePct: Number(res.outlierSharePct.toFixed(2)),
            outliers: res.outliers.slice(0, 12),
          },
        }
      }

      // No target specified: summarize top-level instances
      const roots = primary.cellPackStore
        ? (primary.cellPackStore.treeRoots.length === 1 && primary.cellPackStore.treeRoots[0].children.length > 0
            ? primary.cellPackStore.treeRoots[0].children
            : primary.cellPackStore.treeRoots
          ).slice(0, Math.min(query.limit ?? 8, 12)).map(t => t.node.path)
        : primary.scene.module_regions.slice(0, Math.min(query.limit ?? 8, 12)).map(mr => mr.hier_path)
      const rows: Record<string, unknown>[] = []
      const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = []
      for (const p of roots) {
        const res = computeInstanceStdUtilization({ ctx, scene: primary.scene, path: p, cellPackStore: primary.cellPackStore, options: opts })
        if (!res || !res.clusters.length) continue
        rows.push({
          path: res.path,
          effective_total_util_pct: res.summary.effectiveTotalUtilPct !== null ? Number(res.summary.effectiveTotalUtilPct.toFixed(1)) : null,
          effective_self_util_pct: res.summary.effectiveSelfUtilPct !== null ? Number(res.summary.effectiveSelfUtilPct.toFixed(1)) : null,
          gross_total_util_pct: res.summary.grossTotalUtilPct !== null ? Number(res.summary.grossTotalUtilPct.toFixed(1)) : null,
          clusters: res.clusters.length,
          outliers: res.outliers.length,
          placeable_area_um2: Number(res.summary.placeableAreaUm2.toFixed(1)),
          ...kindUtilFields(res.summary.kindBreakdown),
        })
        focusTargets.push({ label: res.name, bbox: res.summary.bbox, paneId: PRIMARY_PANE_ID })
      }
      return {
        queryType: query.type,
        title: i18n.t('상위 Instance 영역 STD Utilization ({{count}}개)', { count: rows.length }),
        summary: rows.length ? i18n.t('상위 {{count}}개 Instance의 군집 영역 STD Utilization 요약', { count: rows.length }) : i18n.t('분석 가능한 Instance가 없습니다.'),
        rows,
        focusTargets: focusTargets.slice(0, 8),
      }
    }

    case 'query.cell_composition': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      if (!pane?.scene) {
        return { queryType: query.type, title: i18n.t('Combi · F/F 셀 면적 구성'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
      }
      const comp = pane.cellComposition ?? extractSceneCellComposition(pane.scene, pane.fpId || host.selectedFpId)
      return formatCellCompositionQueryResult(comp, query, pane.paneId, pane.cellPackStore)
    }

    case 'query.metrics': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const metrics = pane?.metrics
      if (!metrics) {
        return { queryType: query.type, title: i18n.t('Area·LVT 지표 조회'), summary: i18n.t('연결된 Area/Power 업로드 지표가 없습니다.'), rows: [] }
      }
      const limit = query.limit ?? 15
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const matched = (metrics.instances || [])
        .filter(inst => !matcher || matcher(inst.path))
        .slice(0, limit)
      const sumVt = (vth: Record<string, string | number | null | undefined> | undefined, base: 'lvt' | 'rvt' | 'hvt'): number | null => {
        if (!vth) return null
        const reg = vth[`vt_${base}_pct`] ?? vth[`${base}_pct`]
        const llp = vth[`vt_${base}_llp_pct`]
        if (reg == null && llp == null) return null
        const v = (Number(reg ?? 0) || 0) + (Number(llp ?? 0) || 0)
        return Math.round(v * 10) / 10
      }
      const rootArea = Number(metrics.root.area.total_area ?? 0)
      const rootLvt = sumVt(metrics.root.vth, 'lvt') ?? 0
      const rootPower = metrics.root.power?.total_mw != null ? Number(metrics.root.power.total_mw) : null
      return {
        queryType: query.type,
        title: i18n.t('Area · Power · LVT 지표 ({{count}}건)', { count: matched.length }),
        summary: `Root Area ${Math.round(rootArea).toLocaleString()} µm² · LVT ${rootLvt.toFixed(1)}%${rootPower != null && Number.isFinite(rootPower) ? ` · Power ${rootPower.toFixed(2)} mW` : ''}`,
        rows: matched.map(m => ({
          path: m.path,
          total_area: Math.round(Number(m.area.total_area ?? 0)),
          logic_area: Math.round(Number(m.area.logic_area ?? 0)),
          power_total_mw: m.power?.total_mw != null ? Number(m.power.total_mw) : null,
          power_leakage_mw: m.power?.leakage_mw != null ? Number(m.power.leakage_mw) : null,
          lvt_pct: sumVt(m.vth, 'lvt'),
          rvt_pct: sumVt(m.vth, 'rvt'),
          hvt_pct: sumVt(m.vth, 'hvt'),
        })),
      }
    }

    case 'query.ppa_deltas': {
      const ppa = host.ppaContext
      if (!ppa?.has_comparison || !ppa.per_hier_deltas.length) {
        return { queryType: query.type, title: i18n.t('PPA 증감 델타 조회'), summary: i18n.t('연결된 프로젝트 비교(Comparison) 결과가 없습니다.'), rows: [] }
      }
      const limit = query.limit ?? 20
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const metric = query.metric || 'power'
      const rows = ppa.per_hier_deltas
        .filter(d => !matcher || matcher(d.path))
        .sort((a, b) => {
          if (metric === 'area') return Math.abs(b.area_delta ?? 0) - Math.abs(a.area_delta ?? 0)
          return Math.abs(b.power_delta_mw ?? 0) - Math.abs(a.power_delta_mw ?? 0)
        })
        .slice(0, limit)
      return {
        queryType: query.type,
        title: i18n.t('PPA 증감 상위 모듈 ({{count}}건)', { count: rows.length }),
        summary: ppa.root_delta
          ? `Root Logic Area ${ppa.root_delta.logic_area_delta_pct ?? '-'}% · Power ${ppa.root_delta.power_delta_mw ?? '-'} mW (${ppa.root_delta.power_delta_pct ?? '-'}%)`
          : i18n.t('{{count}}건 조회됨', { count: rows.length }),
        rows: rows.map(r => ({
          path: r.path,
          depth: r.depth,
          area_delta: r.area_delta ?? null,
          area_delta_pct: r.area_delta_pct ?? null,
          power_current_mw: r.power_current_mw ?? null,
          power_delta_mw: r.power_delta_mw ?? null,
          power_delta_pct: r.power_delta_pct ?? null,
        })),
      }
    }

    case 'query.ppa_triage': {
      const triage = host.ppaContext?.triage
      if (!triage) {
        return { queryType: query.type, title: i18n.t('PPA AI 이상치 조회'), summary: i18n.t('연결된 PPA AI 이상치 분석 결과가 없습니다.'), rows: [] }
      }
      const limit = query.limit ?? 25
      const filterVerdict = query.verdict || 'all'
      const matched = triage.findings
        .filter(f => filterVerdict === 'all' || f.verdict === filterVerdict)
        .slice(0, limit)
      return {
        queryType: query.type,
        title: i18n.t('PPA AI 이상치 ({{count}}건)', { count: matched.length }),
        summary: i18n.t('이상 {{unexpected}}건 · 확인 필요 {{needsReview}}건 · 설명됨 {{expected}}건', { unexpected: triage.counts.unexpected ?? 0, needsReview: triage.counts.needs_review ?? 0, expected: triage.counts.expected ?? 0 }),
        rows: matched.map(f => ({
          path: f.current_path || f.baseline_path || '',
          verdict: f.verdict,
          cause: f.cause,
          area_delta_pct: f.area_delta_pct ?? null,
          power_delta_mw: f.power_delta_mw ?? null,
          power_delta_pct: f.power_delta_pct ?? null,
          explanation: f.explanation,
        })),
      }
    }

    case 'query.ppa_tracking': {
      const tr = host.ppaContext?.tracking
      if (!tr) {
        return { queryType: query.type, title: i18n.t('PPA NET_VER 추적 현황'), summary: i18n.t('이 블록에 활성화된 NET_VER 자동 추적 현황이 없습니다.'), rows: [] }
      }
      return {
        queryType: query.type,
        title: i18n.t('NET_VER 추적 ({{netVer}})', { netVer: tr.net_ver || '-' }),
        summary: i18n.t('완료 {{completedSlots}}/{{slotCount}} · 이상 {{unexpected}} · 확인 필요 {{needsReview}} · 설명됨 {{expected}}', { completedSlots: tr.completed_slots, slotCount: tr.slot_count, unexpected: tr.counts.unexpected ?? 0, needsReview: tr.counts.needs_review ?? 0, expected: tr.counts.expected ?? 0 }),
        rows: [{
          net_ver: tr.net_ver ?? null,
          deadline_date: tr.deadline_date ?? null,
          completed_slots: tr.completed_slots,
          slot_count: tr.slot_count,
          needs_attention: tr.needs_attention,
          ...tr.counts,
        }],
      }
    }

    case 'query.steps': {
      const steps = host.detail?.sibling_steps || []
      return {
        queryType: query.type,
        title: i18n.t('PnR / ECO 스텝 목록 ({{count}}개)', { count: steps.length }),
        summary: steps.length
          ? steps.map(s => (s.step || s.fp_ver).toUpperCase()).join(' → ')
          : i18n.t('형제 스텝 정보가 없습니다.'),
        rows: steps.map(s => ({
          step: (s.step || s.fp_ver).toUpperCase(),
          fp_id: s.id,
          active: s.id === host.selectedFpId,
          verdict: s.overall_verdict || '-',
          std_cells: s.step_kpi?.std_cell_count ?? null,
          peak_density_pct: s.step_kpi?.density_peak_pct ?? null,
          worst_skew_ps: s.step_kpi?.cts_worst_skew_ps ?? null,
        })),
      }
    }

    case 'query.versions': {
      const limit = query.limit ?? 20
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const matched = host.versions.filter(v => {
        if (!matcher) return true
        const stage = resolveVersionStage(v) || v.design_stage || v.step || ''
        const eco = v.eco_num || v.linked_eco_num || ''
        return matcher(v.fp_ver) || matcher(stage) || matcher(eco) || matcher(v.title || '') || matcher(v.revision || '')
      })
      const sliced = matched.slice(0, limit)
      return {
        queryType: query.type,
        title: i18n.t('Floorplan DB 버전 목록 ({{matchedCount}}건 중 {{slicedCount}}건)', { matchedCount: matched.length, slicedCount: sliced.length }),
        summary: sliced.length
          ? sliced.map(v => `${formatVersionLabel(v)}(${v.fp_ver})`).slice(0, 8).join(', ')
          : i18n.t('일치하는 Floorplan DB 버전이 없습니다.'),
        rows: sliced.map(v => ({
          fp_id: v.id,
          fp_ver: v.fp_ver,
          step: formatVersionLabel(v),
          eco_num: v.eco_num || v.linked_eco_num || '-',
          net_ver: v.net_ver || v.linked_net_ver || '-',
          revision: v.revision || v.linked_revision || '-',
          active: v.id === host.selectedFpId,
          has_cts: Boolean(v.has_cts_pack),
          has_routing: Boolean(v.has_routing_pack),
        })),
      }
    }

    case 'query.checklist_views': {
      const matcher = query.itemQuery ? compileWildcardMatcher(query.itemQuery) : null
      const items = host.checklistItems.filter(it => !matcher || matcher(it.title) || matcher(it.id))
      const rows: Record<string, unknown>[] = []
      for (const it of items) {
        const verdict = host.checklistVerdicts.find(v => v.item_id === it.id)?.verdict || 'PENDING'
        for (let vi = 0; vi < it.views.length; vi++) {
          const vw = it.views[vi]
          rows.push({
            kind: 'checklist',
            step: it.number,
            item_id: it.id,
            item_title: it.title,
            verdict,
            view_index: vi + 1,
            view_id: vw.id,
            caption: vw.caption,
            active: host.activeChecklistView?.itemId === it.id && host.activeChecklistView?.viewId === vw.id,
            density_map: vw.densityMap,
            cts_enabled: vw.ctsEnabled,
            modules: vw.moduleCount,
          })
        }
      }
      if (!matcher || matcher('custom') || matcher(i18n.t('추가')) || matcher(i18n.t('요약'))) {
        for (let ci = 0; ci < host.customViews.length; ci++) {
          const cv = host.customViews[ci]
          rows.push({
            kind: 'custom',
            step: 'summary',
            item_id: 'custom',
            item_title: i18n.t('Confluence 추가 뷰'),
            verdict: '-',
            view_index: ci + 1,
            view_id: cv.id,
            caption: cv.caption,
            active: host.activeCustomViewId === cv.id,
            density_map: normalizeDensityMapMode(cv.densityMap),
            cts_enabled: Boolean(cv.cts?.enabled),
            modules: cv.moduleLayers?.length || 0,
          })
        }
      }
      const totalChkViews = items.reduce((acc, it) => acc + it.views.length, 0)
      return {
        queryType: query.type,
        title: i18n.t('체크리스트 뷰 현황 (항목 {{itemCount}}개 · 뷰 {{totalChkViews}}개 · 추가 뷰 {{customViewCount}}개)', { itemCount: items.length, totalChkViews, customViewCount: host.customViews.length }),
        summary: host.activeChecklistView
          ? i18n.t('현재 활성: 체크리스트 #{{itemNumber}} ({{itemTitle}})', { itemNumber: host.activeChecklistView.itemNumber, itemTitle: host.activeChecklistView.itemTitle })
          : host.activeCustomViewId
            ? i18n.t('현재 활성: 추가 뷰 \'{{caption}}\'', { caption: host.customViews.find(v => v.id === host.activeCustomViewId)?.caption || host.activeCustomViewId })
            : i18n.t('체크리스트 항목 {{itemCount}}개 · 요약 추가 뷰 {{customViewCount}}개', { itemCount: items.length, customViewCount: host.customViews.length }),
        rows,
      }
    }

    case 'query.blockages': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        return { queryType: query.type, title: i18n.t('Placement Blockage 조회'), summary: i18n.t('도면이 로드되지 않았습니다.'), rows: [] }
      }
      const resolved = resolveEffectiveBlockages(primary.scene.regions, host.userBlockages)
      let list = query.includeDeleted ? [...resolved.active, ...resolved.deletedDef] : resolved.active
      if (query.kind) list = list.filter(b => b.kind === query.kind)
      const limited = list.slice(0, query.limit ?? 50)
      return {
        queryType: query.type,
        title: i18n.t('Placement Blockage {{count}}개 (활성 {{activeCount}} · 삭제DEF {{deletedDefCount}})', { count: limited.length, activeCount: resolved.active.length, deletedDefCount: resolved.deletedDef.length }),
        summary: i18n.t('총 {{listCount}}개 · 수정/추가 {{modifiedCount}}개', { listCount: list.length, modifiedCount: resolved.modifiedCount }),
        rows: limited.map(b => {
          const bb = blockageBbox(b.points)
          return {
            id: b.id,
            name: b.name,
            kind: b.kind,
            max_density_pct: b.max_density_pct ?? null,
            bbox: bb.map(v => Number(v.toFixed(1))),
            deleted: Boolean(b.deleted),
            source: b.source_key ? 'DEF' : 'USER',
            note: b.note || '',
          }
        }),
        focusTargets: limited.filter(b => !b.deleted).slice(0, 12).map(b => ({
          label: `${b.name} (${b.kind})`,
          bbox: blockageBbox(b.points),
          paneId: primary.paneId,
        })),
      }
    }

    case 'query.scan_summary': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.scanPackStore
      if (!pane || !store) {
        return { queryType: query.type, title: i18n.t('Scan/OCC 요약'), summary: i18n.t('Scan 팩(DAFPSCAN)이 로드되지 않았습니다.'), rows: [] }
      }
      const occRes = store.getOccAnalysis(pane.scanView?.occClusterThresholdUm)
      const t = store.index.totals
      return {
        queryType: query.type,
        title: i18n.t('Scan / OCC 요약 ({{sourceTool}})', { sourceTool: store.index.source_tool.toUpperCase() }),
        summary: i18n.t('OCC {{occCount}}개 (군집 {{clusterCount}}개, {{clusteredOccCount}}개 뭉침, 임계 {{defaultThresholdUm}}μm), Scan Chain {{chainCount}}개 (평균 Detour {{meanDetourRatio}}x, Macro 횡단 {{totalCrossMacroHops}}, 장거리 {{totalLongHops}})', { occCount: occRes.summary.occ_count, clusterCount: occRes.summary.cluster_count, clusteredOccCount: occRes.summary.clustered_occ_count, defaultThresholdUm: occRes.summary.default_threshold_um, chainCount: t.chain_count, meanDetourRatio: t.mean_detour_ratio, totalCrossMacroHops: t.total_cross_macro_hops, totalLongHops: t.total_long_hops }),
        rows: [
          {
            source_tool: store.index.source_tool,
            has_scan_def: store.index.has_scan_def,
            occ_count: occRes.summary.occ_count,
            occ_cluster_count: occRes.summary.cluster_count,
            occ_clustered_count: occRes.summary.clustered_occ_count,
            occ_threshold_um: occRes.summary.default_threshold_um,
            occ_min_pair_um: occRes.summary.min_pair_um,
            occ_median_nnd_um: occRes.summary.median_nnd_um,
            occ_spread_area_ratio: occRes.summary.spread_area_ratio,
            chain_count: t.chain_count,
            partition_count: t.partition_count,
            total_scan_bits: t.total_scan_bits,
            min_chain_bits: t.min_chain_bits,
            max_chain_bits: t.max_chain_bits,
            imbalance_pct: t.imbalance_pct,
            total_wirelength_um: t.total_wirelength_um,
            mean_detour_ratio: t.mean_detour_ratio,
            max_hop_um: t.max_hop_um,
            total_long_hops: t.total_long_hops,
            total_cross_macro_hops: t.total_cross_macro_hops,
            edt_count: t.edt_count,
            wbr_count: t.wbr_count,
            lockup_count: t.lockup_count,
            sib_count: t.sib_count,
            pse_count: t.pse_count,
            scan_coverage_pct: t.scan_coverage_pct,
            non_scan_ff_count: t.non_scan_ff_count,
          },
        ],
      }
    }

    case 'query.scan_occ_clusters': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.scanPackStore
      if (!pane || !store) {
        return { queryType: query.type, title: i18n.t('OCC 군집 분석'), summary: i18n.t('Scan 팩(DAFPSCAN)이 로드되지 않았습니다.'), rows: [] }
      }
      const th = query.thresholdUm ?? pane.scanView?.occClusterThresholdUm ?? null
      const occRes = store.getOccAnalysis(th)
      const lim = query.limit ?? 50
      const clusterRows = occRes.summary.clusters.slice(0, lim).map(cl => ({
        row_kind: 'cluster',
        cluster_id: cl.cluster_id,
        size: cl.size,
        span_um: cl.span_um,
        min_pair_um: cl.min_pair_um,
        mean_pair_um: cl.mean_pair_um,
        cx_um: cl.cx_um,
        cy_um: cl.cy_um,
        bbox_um: cl.bbox_um,
        clock_domains: cl.clock_domains,
        occ_names: cl.occ_ids.map(id => store.occById.get(id)?.name || `OCC#${id}`),
      }))
      const occRows = store.index.occ_elements
        .filter(o => !query.onlyClustered || occRes.clusterByOccId.has(o.id))
        .slice()
        .sort((a, b) => (a.nearest_peer_um ?? 1e9) - (b.nearest_peer_um ?? 1e9))
        .slice(0, lim)
        .map(o => ({
          row_kind: 'occ',
          id: o.id,
          name: o.name,
          hier_path: o.hier_path,
          clock_domain: o.clock_domain,
          cluster_id: occRes.clusterByOccId.get(o.id) ?? null,
          nearest_peer_um: o.nearest_peer_um,
          intra_span_um: o.intra_span_um,
          cts_dist_um: o.cts_dist_um,
          cx_um: o.cx_um,
          cy_um: o.cy_um,
        }))
      return {
        queryType: query.type,
        title: i18n.t('OCC 군집 {{count}}개 (임계 {{defaultThresholdUm}}μm)', { count: occRes.summary.cluster_count, defaultThresholdUm: occRes.summary.default_threshold_um }),
        summary: i18n.t('총 OCC {{occCount}}개 중 {{clusteredOccCount}}개가 {{clusterCount}}개 군집에 뭉침 (최소 간격 {{minPairUm}}μm, 면적비 {{spreadAreaRatio}}%)', { occCount: occRes.summary.occ_count, clusteredOccCount: occRes.summary.clustered_occ_count, clusterCount: occRes.summary.cluster_count, minPairUm: occRes.summary.min_pair_um ?? '-', spreadAreaRatio: (occRes.summary.spread_area_ratio * 100).toFixed(1) }),
        rows: [...clusterRows, ...occRows].slice(0, lim),
        focusTargets: occRes.summary.clusters.slice(0, 12).map(cl => ({
          label: i18n.t('OCC Cluster #{{clusterId}} ({{count}}개, {{spanUm}}μm)', { clusterId: cl.cluster_id + 1, count: cl.size, spanUm: cl.span_um }),
          bbox: cl.bbox_um,
          paneId: pane.paneId,
        })),
      }
    }

    case 'query.scan_chains': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.scanPackStore
      if (!pane || !store) {
        return { queryType: query.type, title: i18n.t('Scan 체인 조회'), summary: i18n.t('Scan 팩(DAFPSCAN)이 로드되지 않았습니다.'), rows: [] }
      }
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      let rows = store.index.chains.filter(c => {
        if (query.partition && (c.partition || 'default') !== query.partition) return false
        if (query.crossMacroOnly && c.cross_macro_hop_count <= 0) return false
        if (query.minDetour !== undefined && c.detour_ratio < query.minDetour) return false
        if (matcher && !matcher(c.name)) return false
        return true
      })
      const sb = query.sortBy || 'cross_macro_desc'
      rows = rows.slice().sort((a, b) => {
        if (sb === 'wl_desc') return b.total_wl_um - a.total_wl_um
        if (sb === 'detour_desc') return b.detour_ratio - a.detour_ratio
        if (sb === 'long_hops_desc') return b.long_hop_count - a.long_hop_count
        if (sb === 'bits_desc') return b.bit_count - a.bit_count
        if (sb === 'bits_asc') return a.bit_count - b.bit_count
        return (b.cross_macro_hop_count - a.cross_macro_hop_count) || (b.total_wl_um - a.total_wl_um)
      })
      const lim = query.limit ?? 40
      const limited = rows.slice(0, lim)
      const hopRows = query.includeLongHops !== false
        ? store.index.long_hops
            .filter(h => (!query.crossMacroOnly || h.crosses_macro) && (!matcher || matcher(h.chain_name)))
            .slice(0, 15)
            .map(h => ({
              row_kind: 'long_hop',
              chain_id: h.chain_id,
              chain_name: h.chain_name,
              hop_index: h.hop_index,
              manhattan_um: h.manhattan_um,
              crosses_macro: h.crosses_macro,
              crossed_macro_name: h.crossed_macro_name,
              bbox_um: [Math.min(h.x0_um, h.x1_um), Math.min(h.y0_um, h.y1_um), Math.max(h.x0_um, h.x1_um), Math.max(h.y0_um, h.y1_um)],
            }))
        : []
      return {
        queryType: query.type,
        title: `Scan Chains (${limited.length}/${rows.length})`,
        summary: i18n.t('총 {{rowCount}}개 체인 매칭 · 평균 Detour {{meanDetourRatio}}x · Macro 횡단 {{totalCrossMacroHops}}건', { rowCount: rows.length, meanDetourRatio: store.index.totals.mean_detour_ratio, totalCrossMacroHops: store.index.totals.total_cross_macro_hops }),
        rows: [
          ...limited.map(c => ({
            row_kind: 'chain',
            id: c.id,
            name: c.name,
            partition: c.partition,
            bit_count: c.bit_count,
            total_wl_um: c.total_wl_um,
            detour_ratio: c.detour_ratio,
            max_hop_um: c.max_hop_um,
            long_hop_count: c.long_hop_count,
            cross_macro_hop_count: c.cross_macro_hop_count,
          })),
          ...hopRows,
        ],
        focusTargets: limited
          .filter(c => c.bbox_um !== null)
          .slice(0, 10)
          .map(c => ({ label: i18n.t('{{name}} ({{detourRatio}}x, 횡단 {{crossMacroHopCount}})', { name: c.name, detourRatio: c.detour_ratio, crossMacroHopCount: c.cross_macro_hop_count }), bbox: c.bbox_um!, paneId: pane.paneId })),
      }
    }

    case 'query.scan_elements': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.scanPackStore
      if (!pane || !store) {
        return { queryType: query.type, title: i18n.t('DFT 요소 조회'), summary: i18n.t('Scan 팩(DAFPSCAN)이 로드되지 않았습니다.'), rows: [] }
      }
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const ek = query.kind || 'all'
      const pool = ek === 'occ'
        ? store.index.occ_elements
        : ek === 'all'
          ? [...store.index.occ_elements, ...store.index.dft_elements]
          : store.index.dft_elements.filter(el => (ek === 'edt' ? (el.kind === 'edt' || el.kind === 'edt_decomp' || el.kind === 'edt_comp') : el.kind === ek))
      let rows = pool.filter(el => {
        if (query.inMacroChannelOnly && !el.in_macro_channel) return false
        if (matcher && !matcher(el.name) && !matcher(el.hier_path)) return false
        return true
      })
      const sb = query.sortBy || 'pin_dist_desc'
      rows = rows.slice().sort((a, b) => {
        if (sb === 'cts_dist_desc') return (b.cts_dist_um ?? -1) - (a.cts_dist_um ?? -1)
        if (sb === 'intra_span_desc') return b.intra_span_um - a.intra_span_um
        if (sb === 'nnd_asc') return (a.nearest_peer_um ?? 1e9) - (b.nearest_peer_um ?? 1e9)
        if (sb === 'name') return a.name.localeCompare(b.name)
        return (b.nearest_pin_um ?? -1) - (a.nearest_pin_um ?? -1)
      })
      const lim = query.limit ?? 50
      const limited = rows.slice(0, lim)
      return {
        queryType: query.type,
        title: i18n.t('DFT 요소 {{limitedCount}}/{{rowCount}}', { limitedCount: limited.length, rowCount: rows.length }),
        summary: i18n.t('종류={{value}}, 매칭 {{count}}개', { value: ek, count: rows.length }),
        rows: limited.map(el => ({
          id: el.id,
          kind: el.kind,
          name: el.name,
          hier_path: el.hier_path,
          cell_count: el.cell_count,
          intra_span_um: el.intra_span_um,
          nearest_pin_name: el.nearest_pin_name,
          nearest_pin_um: el.nearest_pin_um,
          cts_dist_um: el.cts_dist_um,
          nearest_peer_um: el.nearest_peer_um,
          in_macro_channel: el.in_macro_channel,
          cx_um: el.cx_um,
          cy_um: el.cy_um,
        })),
        focusTargets: limited.slice(0, 12).map(el => ({
          label: `[${el.kind.toUpperCase()}] ${el.name}`,
          bbox: el.bbox_um,
          paneId: pane.paneId,
        })),
      }
    }

    case 'query.cts_details': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.ctsPackStore
      if (!pane || !store) {
        return { queryType: query.type, title: i18n.t('CTS 상세 조회'), summary: i18n.t('CTS 팩이 로드되지 않았습니다.'), rows: [] }
      }
      const section = query.section || 'summary'
      const limit = query.limit ?? 30
      if (section === 'bounds') {
        const bounds = (store.index.bounds || []).slice(0, limit)
        const computeBoundBbox = (polys: [number, number][][]): [number, number, number, number] | undefined => {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
          for (const poly of polys || []) {
            for (const [x, y] of poly) {
              if (x < x0) x0 = x
              if (y < y0) y0 = y
              if (x > x1) x1 = x
              if (y > y1) y1 = y
            }
          }
          return Number.isFinite(x0) ? [x0, y0, x1, y1] : undefined
        }
        return {
          queryType: query.type,
          title: i18n.t('CTS Bounds {{count}}개', { count: bounds.length }),
          summary: i18n.t('총 {{count}}개 CTS Bound', { count: store.index.bounds?.length || 0 }),
          rows: bounds.map(b => ({
            id: b.id,
            name: b.name,
            bound_type: b.bound_type,
            sink_count: b.sink_count,
            violation_sinks: b.violation_sink_count,
            bbox: computeBoundBbox(b.polygons) ?? null,
          })),
          focusTargets: bounds.slice(0, 10).flatMap(b => {
            const bb = computeBoundBbox(b.polygons)
            return bb ? [{ label: b.name, bbox: bb, paneId: pane.paneId }] : []
          }),
        }
      }
      if (section === 'longest_paths') {
        const targetClockIds = pane.ctsView.longestPathClockIds?.length
          ? pane.ctsView.longestPathClockIds
          : store.index.clocks.slice(0, Math.min(limit, 8)).map(c => c.id)
        const paths = computeClockLongestPaths(store, targetClockIds, false).slice(0, limit)
        return {
          queryType: query.type,
          title: i18n.t('CTS 최장 경로 {{count}}개', { count: paths.length }),
          summary: paths.length
            ? i18n.t('최장 {{clockName}}: wire {{totalManhattanUm}} µm · depth {{depth}}', { clockName: paths[0].clockName, totalManhattanUm: paths[0].totalManhattanUm.toFixed(1), depth: paths[0].depth })
            : i18n.t('계산된 최장 경로가 없습니다.'),
          rows: paths.map(lp => ({
            clock_id: lp.clockId,
            clock_name: lp.clockName,
            total_wire_um: Number(lp.totalManhattanUm.toFixed(1)),
            depth: lp.depth,
            arrival_ps: lp.arrivalPs,
            skew_ps: lp.skewPs,
            sink_count: lp.sinkCount,
            macro_sink_count: lp.macroSinkCount,
            sink_label: lp.sinkLabel,
            bbox: lp.bbox.map(v => Number(v.toFixed(1))),
          })),
          focusTargets: paths.slice(0, 10).map(lp => ({
            label: `${lp.clockName} (${lp.totalManhattanUm.toFixed(0)}µm)`,
            bbox: lp.bbox,
            paneId: pane.paneId,
          })),
        }
      }
      if (section === 'skew_groups') {
        const groups = (store.index.skew_groups || []).slice(0, limit)
        return {
          queryType: query.type,
          title: i18n.t('CTS Skew Group {{count}}개', { count: groups.length }),
          summary: i18n.t('총 {{count}}개 Skew Group', { count: store.index.skew_groups?.length || 0 }),
          rows: groups.map((g, idx) => ({
            index: idx + 1,
            name: g,
          })),
        }
      }
      const clocks = store.index.clocks.slice(0, limit)
      return {
        queryType: query.type,
        title: i18n.t('CTS 요약 (클럭 {{clockCount}}개 · Sink {{count}}개)', { clockCount: store.index.clocks.length, count: store.sinks.count.toLocaleString() }),
        summary: i18n.t('Bounds {{boundCount}}개 · Skew Groups {{skewGroupCount}}개', { boundCount: store.index.bounds?.length || 0, skewGroupCount: store.index.skew_groups?.length || 0 }),
        rows: clocks.map(c => ({
          id: c.id,
          name: c.name,
          sinks: c.sink_count,
          max_depth: c.max_depth,
          skew_ps: c.global_skew_ps,
          oob: c.out_of_bound_sinks,
        })),
      }
    }

    case 'query.net_routes_diff': {
      return {
        queryType: query.type,
        title: 'Net Routes ECO Diff',
        summary: i18n.t('비동기 ECO Diff 쿼리(runFloorplanQueryAsync)로 실행하세요.'),
        rows: [],
      }
    }

    case 'query.net_route_info': {
      return {
        queryType: query.type,
        title: i18n.t('배선 넷 상세'),
        summary: i18n.t('비동기 배선 넷 조회(runFloorplanQueryAsync)로 실행하세요.'),
        rows: [],
      }
    }

    case 'query.flylines': {
      return {
        queryType: query.type,
        title: i18n.t('Data Flyline 연결 조회'),
        summary: i18n.t('비동기 Flyline 조회(runFloorplanQueryAsync)로 실행하세요.'),
        rows: [],
      }
    }

    case 'query.schematic_cone': {
      return {
        queryType: query.type,
        title: i18n.t('Schematic 연결 콘 조회'),
        summary: i18n.t('비동기 Schematic 콘 조회(runFloorplanQueryAsync)로 실행하세요.'),
        rows: [],
      }
    }

    case 'query.route_matched_pins': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const items = pane?.canvasHandle?.getMatchedNetPins() || []
      let filtered = items
      if (query.direction) {
        filtered = filtered.filter(p => (p.direction || '').toUpperCase() === query.direction)
      }
      const limited = filtered.slice(0, query.limit ?? 40)
      return {
        queryType: query.type,
        title: i18n.t('활성 배선 매칭 핀 {{limitedCount}}개 (전체 {{filteredCount}}개)', { limitedCount: limited.length, filteredCount: filtered.length }),
        summary: limited.length
          ? i18n.t('{{instLabel}}/{{pinName}} 외 {{count}}개', { instLabel: limited[0].instLabel, pinName: limited[0].pinName, count: Math.max(0, filtered.length - 1) })
          : i18n.t('현재 표시 중인 Data Routes와 매칭된 물리 핀이 없습니다.'),
        rows: limited.map((p, idx) => ({
          index: idx,
          id: p.id,
          inst: p.instLabel,
          pin: p.pinName,
          layer: p.layer,
          direction: p.direction,
          kind: p.kind,
          x: Number(p.cx.toFixed(2)),
          y: Number(p.cy.toFixed(2)),
        })),
        focusTargets: limited.slice(0, 12).map(p => ({
          label: `${p.instLabel}/${p.pinName}`,
          point: [p.cx, p.cy],
          paneId: pane?.paneId,
        })),
      }
    }

    case 'query.pt_paths': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const paths = pane?.canvasHandle?.getPtPaths() || []
      const aux = pane?.canvasHandle?.getCanvasAuxState()
      const limited = paths.slice(0, query.limit ?? 30)
      const staInfo = aux?.hasDbSta
        ? ` ${i18n.t('· DB STA({{staScenarioCount}}시나리오, S WNS {{staSetupWnsNs}}ns / H WNS {{staHoldWnsNs}}ns, 히트맵:{{staHeatmapMetric}})', { staScenarioCount: aux.staScenarioCount, staSetupWnsNs: aux.staSetupWnsPs !== null ? formatPsAsNsCompact(aux.staSetupWnsPs, { unit: false }) : '—', staHoldWnsNs: aux.staHoldWnsPs !== null ? formatPsAsNsCompact(aux.staHoldWnsPs, { unit: false }) : '—', staHeatmapMetric: aux.staHeatmapMetric })}`
        : ''
      return {
        queryType: query.type,
        title: i18n.t('STA / PT 타이밍 경로 {{limitedCount}}개 (전체 {{pathCount}}개)', { limitedCount: limited.length, pathCount: paths.length }),
        summary: limited.length
          ? i18n.t('해석 완료 {{pathCount}}/{{pathCount2}} · 위반 {{count}}개{{staInfo}}', { pathCount: paths.filter(p => p.resolved).length, pathCount2: paths.length, count: paths.filter(p => p.path.status === 'VIOLATED').length, staInfo })
          : (aux?.hasDbSta
            ? i18n.t('DB STA({{staScenarioCount}}시나리오)가 연결되어 있습니다. pt.control{action:"load_db"}로 로드할 수 있습니다.{{staInfo}}', { staScenarioCount: aux.staScenarioCount, staInfo })
            : i18n.t('임포트된 PrimeTime 타이밍 경로가 없습니다.')),
        rows: limited.map(rp => ({
          index: rp.path.index + 1,
          id: rp.path.id,
          scenario: rp.path.scenario || '',
          path_type: rp.path.pathType || '',
          path_group: rp.path.pathGroup || '',
          startpoint: rp.path.startpoint,
          endpoint: rp.path.endpoint,
          slack_ns: rp.path.slack,
          skew_ns: rp.path.skewPs !== undefined ? psToNs(rp.path.skewPs) : null,
          status: rp.path.status,
          resolved: rp.resolved,
          manhattan_um: rp.manhattanUm !== null ? Number(rp.manhattanUm.toFixed(1)) : null,
          detour_ratio: rp.detourRatio,
          stages: rp.stages.length,
          launch_clock_stages: rp.launchClockWaypoints.length,
          capture_clock_stages: rp.captureClockWaypoints.length,
          has_common_point: Boolean(rp.commonClockPoint),
        })),
        focusTargets: limited.filter(rp => rp.resolved && rp.start.x !== null && rp.start.y !== null && rp.end.x !== null && rp.end.y !== null).slice(0, 10).map(rp => ({
          label: `PT #${rp.path.index + 1} (${rp.path.status})`,
          bbox: [
            Math.min(rp.start.x!, rp.end.x!),
            Math.min(rp.start.y!, rp.end.y!),
            Math.max(rp.start.x!, rp.end.x!),
            Math.max(rp.start.y!, rp.end.y!),
          ],
          paneId: pane?.paneId,
        })),
      }
    }

    case 'query.review_items': {
      const sec = query.section || 'all'
      const primary = host.panes.find(p => p.isPrimary)
      const blkCount = resolveEffectiveBlockages(primary?.scene?.regions, host.userBlockages).active.length
      if (sec === 'pins') {
        return {
          queryType: query.type,
          title: i18n.t('리뷰 핀 {{count}}개', { count: host.reviewPins.length }),
          summary: i18n.t('미해결 {{reviewPinCount}}개 · 해결 {{reviewPinCount2}}개', { reviewPinCount: host.reviewPins.filter(p => !p.resolved).length, reviewPinCount2: host.reviewPins.filter(p => p.resolved).length }),
          rows: host.reviewPins.map(p => ({
            number: p.number,
            id: p.id,
            title: p.title,
            severity: p.severity,
            resolved: p.resolved,
            x: p.x,
            y: p.y,
            comment: p.comment,
          })),
          focusTargets: host.reviewPins.slice(0, 12).map(p => ({
            label: i18n.t('핀 #{{number}} {{title}}', { number: p.number, title: p.title }),
            point: [p.x, p.y],
            paneId: primary?.paneId,
          })),
        }
      }
      if (sec === 'ahb') {
        const list = host.ahbSramList || []
        return {
          queryType: query.type,
          title: i18n.t('AHB SRAM 목록 {{count}}개', { count: list.length }),
          summary: i18n.t('등록된 AHB Access SRAM {{count}}개 (강조 {{highlightAhbOnCanvas}})', { count: list.length, highlightAhbOnCanvas: host.highlightAhbOnCanvas ? 'ON' : 'OFF' }),
          rows: list.map(a => ({ inst_name: a.inst_name, master: a.master || '', note: a.note || '' })),
        }
      }
      if (sec === 'datapaths') {
        const list = host.datapaths || []
        return {
          queryType: query.type,
          title: i18n.t('Data-path 화살표 {{count}}개', { count: list.length }),
          summary: i18n.t('등록된 Data-path {{count}}개', { count: list.length }),
          rows: list.map(d => ({
            id: d.id,
            name: d.name,
            color: d.color,
            waypoint_count: d.waypoints.length,
            note: d.note,
          })),
        }
      }
      if (sec === 'verdicts') {
        return {
          queryType: query.type,
          title: i18n.t('체크리스트 판정 {{count}}개 (종합 {{overallVerdict}})', { count: host.checklistVerdicts.length, overallVerdict: host.overallVerdict }),
          summary: `PASS ${host.checklistVerdicts.filter(v => v.verdict === 'PASS').length} · WARN ${host.checklistVerdicts.filter(v => v.verdict === 'WARN').length} · ACTION ${host.checklistVerdicts.filter(v => v.verdict === 'ACTION').length}`,
          rows: host.checklistVerdicts.map((v, i) => ({
            step: i + 1,
            item_id: v.item_id,
            title: v.title,
            verdict: v.verdict,
            include_in_export: v.include_in_export !== false,
            comment: v.comment,
          })),
        }
      }
      if (sec === 'blockages') {
        return runFloorplanQuery(host, { type: 'query.blockages' })
      }
      return {
        queryType: query.type,
        title: i18n.t('리뷰 항목 요약 (종합 {{overallVerdict}})', { overallVerdict: host.overallVerdict }),
        summary: i18n.t('핀 {{reviewPinCount}} · AHB {{ahbSramListCount}} · Datapath {{datapathCount}} · Mermaid 경로 {{flowEdgeCount}} · Blockage {{blkCount}} · Bound {{userBoundCount}}', { reviewPinCount: host.reviewPins.length, ahbSramListCount: host.ahbSramList?.length || 0, datapathCount: host.datapaths?.length || 0, flowEdgeCount: host.flowEdges?.length || 0, blkCount, userBoundCount: host.userBounds.length }),
        rows: [
          {
            overall_verdict: host.overallVerdict,
            review_pins: host.reviewPins.length,
            unresolved_pins: host.reviewPins.filter(p => !p.resolved).length,
            ahb_srams: host.ahbSramList?.length || 0,
            datapaths: host.datapaths?.length || 0,
            mermaid_flow_edges: host.flowEdges?.length || 0,
            active_blockages: blkCount,
            user_bounds: host.userBounds.length,
            checklist_pass: host.checklistVerdicts.filter(v => v.verdict === 'PASS').length,
            checklist_warn: host.checklistVerdicts.filter(v => v.verdict === 'WARN').length,
            checklist_action: host.checklistVerdicts.filter(v => v.verdict === 'ACTION').length,
          },
        ],
      }
    }

    case 'query.datapath_flow': {
      const primary = host.panes.find(p => p.isPrimary) || host.panes[0]
      const flowEdges = host.flowEdges || []
      const mermaidSource = (host.mermaidSource || '').trim()
      if (!flowEdges.length && !mermaidSource) {
        return {
          queryType: query.type,
          title: i18n.t('Mermaid Data-path 분석'),
          summary: i18n.t('현재 적용된 Mermaid Data-path가 없습니다.'),
          rows: [],
        }
      }
      const sc = primary?.scene || null
      const macros = primary ? getEffectiveMacrosForPane(host, primary) : []
      const regionByPath = new Map((sc?.module_regions || []).map(mr => [mr.hier_path, mr]))
      const legendItems = primary
        ? computeCellLegendItems({
            cellPackStore: primary.cellPackStore,
            cellNamePackStore: primary.cellNamePackStore ?? null,
            moduleLayers: primary.moduleLayers,
            effectiveMacros: macros,
            pins: sc?.pins,
            regionByPath,
          })
        : []
      const anchorMap = groupAnchorsOf(legendItems)
      const analysis = analyzeDataFlowPlacement(flowEdges, anchorMap)
      const places = detourPlaces(analysis.detours)
      const parsedRes = mermaidSource && sc
        ? resolveMermaidToFloorplan(mermaidSource, {
            scene: sc,
            cellPackStore: primary?.cellPackStore ?? null,
            cellNamePackStore: primary?.cellNamePackStore ?? null,
            macros,
          })
        : null
      const placedGids = new Set((primary?.moduleLayers || []).map(l => l.groupId).filter((x): x is string => Boolean(x)))
      const unmapped = parsedRes
        ? parsedRes.nodes
            .filter(rn => !placedGids.has(rn.node.groupId) && !rn.node.virtual)
            .map(rn => ({ id: rn.node.id, label: rn.node.label, kind: rn.node.kind, patterns: rn.node.patterns }))
        : []
      const guessed = (parsedRes?.guessedNodes || [])
        .filter(rn => placedGids.has(rn.node.groupId))
        .map(rn => ({ id: rn.node.id, label: rn.node.label, blocks: rn.layers.slice(0, 4).map(l => l.path), block_count: rn.layers.length }))

      const stepMode = host.flowStepMode ?? DEFAULT_FLOW_STEP_MODE
      const stepUnit = host.flowStepUnit ?? 'stage'
      const curVw = currentFlowView(flowEdges, host.flowView)
      const nameByGroupId = new Map<string, string>()
      for (const it of legendItems) {
        if (it.layer.groupId && !nameByGroupId.has(it.layer.groupId)) {
          nameByGroupId.set(it.layer.groupId, it.groupName || it.layer.groupName || it.layer.path)
        }
      }
      const stepPlan = buildDataFlowStepPlan(curVw?.edges || [], {
        unit: stepUnit,
        allEdges: flowEdges,
        allGroupIds: Array.from(nameByGroupId.keys()),
        nameByGroupId,
        anchorByGroupId: anchorMap,
        detourEdgeIds: analysis.detourEdgeIds,
      })
      const activeStepIdx = clampFlowStep(host.flowStep, stepPlan.steps.length)
      const currentStepObj = activeStepIdx > 0 ? stepPlan.steps[activeStepIdx - 1] : null

      const limit = query.limit ?? 50
      const onlyDetours = Boolean(query.onlyDetours)
      const includeEdges = query.includeEdges !== false
      const rows: Record<string, unknown>[] = []

      if (onlyDetours) {
        for (const dt of analysis.detours.slice(0, limit)) {
          rows.push({
            kind: 'detour',
            from: dt.fromName,
            via: dt.viaName,
            to: dt.toName,
            total_manhattan_um: dt.totalManhattanUm,
            direct_manhattan_um: dt.directManhattanUm,
            extra_um: dt.extraUm,
            detour_ratio: dt.detourRatio,
            turn_angle_deg: dt.turnAngleDeg,
          })
        }
      } else {
        rows.push({
          kind: 'summary',
          node_count: parsedRes?.parsed.nodes.length ?? anchorMap.size,
          mapped_node_count: anchorMap.size,
          guessed_nodes: guessed,
          unmapped_nodes: unmapped,
          virtual_nodes: (parsedRes?.virtualNodes || []).map(rn => rn.node.id),
          undeclared_nodes: (parsedRes?.parsed.nodes || []).filter(n => n.undeclared).map(n => n.id),
          edge_count: analysis.totalEdges,
          resolved_edge_count: analysis.resolvedEdges,
          total_manhattan_um: analysis.totalManhattanUm,
          critical_manhattan_um: analysis.criticalManhattanUm,
          max_edge_um: analysis.maxEdgeUm,
          detour_count: analysis.detours.length,
          detour_places: places.slice(0, 12).map(p => ({ via: p.viaName, path_count: p.paths.length, max_extra_um: p.paths[0].extraUm })),
          flow_view: curVw?.view ?? null,
          flow_step_mode: stepMode,
          flow_step_unit: stepUnit,
          flow_step: stepMode === 'all' ? null : (activeStepIdx || null),
          flow_step_count: stepPlan.steps.length,
          current_step_title: stepMode === 'all' ? null : (currentStepObj?.title ?? null),
          steps: stepPlan.steps.slice(0, 32).map(st => ({
            step: st.index,
            title: st.title,
            kind: st.kind,
            edge_count: st.edges.length,
            total_manhattan_um: st.totalManhattanUm,
            has_detour: st.hasDetour,
          })),
        })
        for (const dt of analysis.detours.slice(0, 12)) {
          rows.push({
            kind: 'detour',
            from: dt.fromName,
            via: dt.viaName,
            to: dt.toName,
            total_manhattan_um: dt.totalManhattanUm,
            direct_manhattan_um: dt.directManhattanUm,
            extra_um: dt.extraUm,
            detour_ratio: dt.detourRatio,
            turn_angle_deg: dt.turnAngleDeg,
          })
        }
        if (includeEdges) {
          for (const ea of analysis.edges.slice(0, limit)) {
            rows.push({
              kind: 'edge',
              step_index: stepPlan.edgeStepIndex.get(ea.edge.id) ?? null,
              from: ea.fromName,
              to: ea.toName,
              label: ea.edge.label || '',
              style: ea.edge.style,
              bidirectional: Boolean(ea.edge.bidirectional),
              bit_width: ea.edge.bitWidth ?? null,
              resolved: ea.resolved,
              manhattan_um: ea.manhattanUm,
              weighted_score: ea.weightedScore,
              is_detour: analysis.detourEdgeIds.has(ea.edge.id),
            })
          }
        }
      }

      const focusTargets = places
        .slice(0, 5)
        .map(p => {
          const via = anchorMap.get(p.viaGroupId)
          return via ? { label: i18n.t('{{viaName}} (역행 +{{extraUm}}µm)', { viaName: p.viaName, extraUm: p.paths[0].extraUm.toLocaleString() }), x: via.x, y: via.y, paneId: PRIMARY_PANE_ID } : null
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))

      return {
        queryType: query.type,
        title: i18n.t('Mermaid Data-path 분석 ({{resolvedEdges}}/{{totalEdges}} 경로)', { resolvedEdges: analysis.resolvedEdges, totalEdges: analysis.totalEdges }),
        summary: i18n.t('총 {{totalManhattanUm}} µm · 핵심 {{criticalManhattanUm}} µm · 역행 {{count}}곳{{guessedCount}}{{unmappedCount}}', { totalManhattanUm: analysis.totalManhattanUm.toLocaleString(), criticalManhattanUm: analysis.criticalManhattanUm.toLocaleString(), count: places.length, guessedCount: guessed.length ? ` ${i18n.t('· 추정 {{guessedCount}}노드', { guessedCount: guessed.length })}` : '', unmappedCount: unmapped.length ? ` ${i18n.t('· 미매핑 {{unmappedCount}}노드', { unmappedCount: unmapped.length })}` : '' }),
        rows,
        focusTargets,
      }
    }

    case 'query.workspace_catalog': {
      const sec = query.section || 'all'
      if (sec === 'projects') {
        return {
          queryType: query.type,
          title: i18n.t('프로젝트 카탈로그 {{count}}개', { count: host.projects.length }),
          summary: i18n.t('현재: {{projectName}} / {{blockName}}', { projectName: host.projectName, blockName: host.blockName }),
          rows: host.projects.map(p => {
            const expTop = (p.top_block_id || '').trim()
            const topBlk = expTop
              ? p.blocks.find(b => b.nativeId === expTop || b.id === expTop)
              : p.blocks.find(b => b.name.trim() === p.name.trim())
            return {
              id: p.id,
              name: p.name,
              top_block: topBlk?.name || null,
              top_block_explicit: Boolean(expTop),
              blocks: p.blocks.map(b => b.name).join(', '),
            }
          }),
        }
      }
      if (sec === 'presets') {
        return {
          queryType: query.type,
          title: i18n.t('뷰어 프리셋 {{count}}개', { count: host.viewerPresets.length }),
          summary: i18n.t('개인 {{viewerPresetCount}} · 팀 표준 {{viewerPresetCount2}}', { viewerPresetCount: host.viewerPresets.filter(p => p.scope === 'personal').length, viewerPresetCount2: host.viewerPresets.filter(p => p.scope === 'shared').length }),
          rows: host.viewerPresets.map(p => ({
            id: p.id,
            name: p.name,
            scope: p.scope,
            kind: p.preset_kind,
            views: p.views.length,
          })),
        }
      }
      if (sec === 'uploads') {
        const ups = host.availableUploads || []
        return {
          queryType: query.type,
          title: i18n.t('Area Metrics 업로드 {{count}}개', { count: ups.length }),
          summary: host.selectedUploadId ? i18n.t('현재 선택: {{selectedUploadId}}', { selectedUploadId: host.selectedUploadId }) : i18n.t('사용 가능 {{count}}개', { count: ups.length }),
          rows: ups.map(u => ({
            id: u.id,
            filename: u.original_filename,
            process: u.process_label,
            step: u.step || u.design_stage || '',
            active: u.id === host.selectedUploadId,
          })),
        }
      }
      return {
        queryType: query.type,
        title: i18n.t('워크스페이스 카탈로그 요약'),
        summary: i18n.t('프로젝트 {{projectCount}}개 · 버전 그룹 {{versionGroupCount}}개 · 프리셋 {{viewerPresetCount}}개 · 업로드 {{availableUploadCount}}개', { projectCount: host.projects.length, versionGroupCount: host.versionGroups?.length || 0, viewerPresetCount: host.viewerPresets.length, availableUploadCount: host.availableUploads?.length || 0 }),
        rows: [
          {
            current_project: host.projectName,
            current_block: host.blockName,
            projects: host.projects.length,
            version_groups: host.versionGroups?.length || 0,
            viewer_presets: host.viewerPresets.length,
            area_uploads: host.availableUploads?.length || 0,
          },
        ],
      }
    }

    case 'query.sandbox_drc': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        return { queryType: query.type, title: i18n.t('Sandbox DRC 점검'), summary: i18n.t('도면이 로드되지 않았습니다.'), rows: [] }
      }
      const res = evaluateSandboxState(primary.scene, host.overrides)
      return {
        queryType: query.type,
        title: i18n.t('Sandbox 배치 DRC 점검'),
        summary: i18n.t('수정 {{changedCount}}개 · 미배치(Unplaced) {{unplacedCount}}개 · 겹침 {{overlappingCount}}개 · Die 이탈 {{outOfBoundCount}}개', { changedCount: res.changedCount, unplacedCount: res.unplacedCount, overlappingCount: res.overlapping.size, outOfBoundCount: res.outOfBounds.size }),
        rows: [
          {
            modified_macros: res.changedCount,
            unplaced_macros: res.unplacedCount,
            overlapping_macros: res.overlapping.size,
            out_of_die: res.outOfBounds.size,
            bist_groups: res.liveBist.length,
            overlap_pairs: res.overlapPairs.slice(0, 20).map(([a, b]) => `${a} <-> ${b}`),
            out_of_die_list: Array.from(res.outOfBounds).slice(0, 20),
            unplaced_list: Array.from(res.unplaced).slice(0, 20),
          },
        ],
      }
    }

    case 'query.placement_brief': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        return { queryType: query.type, title: i18n.t('배치 설계 브리프'), summary: i18n.t('도면이 로드되지 않았습니다.'), rows: [] }
      }
      const brief = buildPlacementBrief(primary.scene, host.overrides, {
        pinPackStore: primary.pinPackStore,
        routingPackStore: primary.routingPackStore,
        userBlockages: host.userBlockages,
      })
      const pinSummary = brief.current_qor.pinFacingPct !== null ? ` ${i18n.t('· 핀일치 {{pinFacingPct}}%', { pinFacingPct: brief.current_qor.pinFacingPct })}` : ''
      return {
        queryType: query.type,
        title: i18n.t('매크로 배치 설계 브리프 (클러스터 {{count}}개 · QoR {{overallScore}}/100)', { count: brief.clusters.length, overallScore: brief.current_qor.overallScore }),
        summary: i18n.t('Die {{widthUm}}×{{heightUm}}µm{{hasNotch}} · 매크로 {{count}}개(미배치 {{unplaced}} / 잠금 {{locked}}) · 코어 {{coreOpenPct}}%{{pinSummary}}', { widthUm: brief.die.width_um, heightUm: brief.die.height_um, hasNotch: brief.die.has_notch ? i18n.t('(노치)') : '', count: brief.macro_summary.total, unplaced: brief.macro_summary.unplaced, locked: brief.macro_summary.locked, coreOpenPct: brief.current_qor.coreOpenPct, pinSummary }),
        rows: [brief as unknown as Record<string, unknown>],
      }
    }

    case 'query.auto_place_status': {
      const job = host.autoPlacementJob
      if (!job) {
        return {
          queryType: query.type,
          title: i18n.t('자동 배치 작업 현황'),
          summary: i18n.t('현재 버전에서 실행된 자동 배치 작업이 없습니다.'),
          rows: [],
        }
      }
      const cands = job.result?.candidates ?? []
      return {
        queryType: query.type,
        title: i18n.t('자동 배치 현황 ({{mode}} · {{status}})', { mode: job.mode, status: job.status }),
        summary: i18n.t('후보 {{count}}개 · 추천={{recommendedCandidateId}} · 선택={{selectedAutoPlacementCandidateId}}', { count: cands.length, recommendedCandidateId: job.result?.llm_review_summary?.recommended_candidate_id || cands[0]?.candidate_id || i18n.t('없음'), selectedAutoPlacementCandidateId: host.selectedAutoPlacementCandidateId || i18n.t('없음') }),
        rows: cands.map(c => ({
          candidate_id: c.candidate_id,
          label: c.label,
          legality_pass: c.legality_check.passed,
          composite_score: c.human_likeness_scores.composite_score,
          notch_score: c.human_likeness_scores.notch_score,
          whitespace_score: c.human_likeness_scores.whitespace_score,
          pocket_score: c.human_likeness_scores.pocket_score,
          alignment_score: c.human_likeness_scores.alignment_score,
          weighted_hpwl_um: c.proxy_metrics.weighted_hpwl_um,
          core_open_pct: c.proxy_metrics.core_open_pct,
          recommended: Boolean(c.llm_review?.recommended),
        })),
      }
    }

    case 'query.auto_place_golden_pool': {
      const gp = host.goldenPoolSummary
      if (!gp) {
        return {
          queryType: query.type,
          title: i18n.t('Golden FP 풀 현황'),
          summary: i18n.t('Golden FP 풀 정보가 아직 로드되지 않았습니다 (자동 배치 패널의 Golden·LOO 탭을 열거나 다시 조회하세요).'),
          rows: [],
        }
      }
      const items = gp.golden_fps || []
      return {
        queryType: query.type,
        title: i18n.t('Golden FP 풀 ({{count}}개)', { count: items.length }),
        summary: i18n.t('Golden {{count}}개 · Playbook={{ruleCount}} · LOO={{totalCases}}', { count: items.length, ruleCount: gp.playbook ? i18n.t('규칙 {{count}}개', { count: gp.playbook.rules.length }) : i18n.t('미생성'), totalCases: gp.loo_report ? i18n.t('{{count}}건 (Legality {{legalPassRatePct}}%)', { count: gp.loo_report.total_cases, legalPassRatePct: gp.loo_report.legal_pass_rate_pct.toFixed(0) }) : i18n.t('미실행') }),
        rows: items.slice(0, 30).map(item => ({
          golden_id: item.golden_id,
          fp_version_id: item.fp_version_id,
          design_name: item.design_name,
          analog_ip_count: item.analog_ip_count,
          sram_count: item.sram_count,
          bank_count: item.bank_count,
          quality_score: item.quality_score,
        })),
      }
    }

    case 'query.mini_drc_report': {
      const rep = host.miniDrcReport
      if (!rep) {
        return {
          queryType: query.type,
          title: i18n.t('브라우저 간이 DRC 점검'),
          summary: i18n.t('간이 DRC 보고서가 아직 계산되지 않았습니다 (Sandbox 또는 DRC 패널을 여세요).'),
          rows: [],
        }
      }
      return {
        queryType: query.type,
        title: i18n.t('브라우저 간이 DRC ({{legalityPass}} · 오류 {{errorCount}} / 경고 {{warningCount}})', { legalityPass: rep.legalityPass ? 'PASS' : 'FAIL', errorCount: rep.errorCount, warningCount: rep.warningCount }),
        summary: i18n.t('Notch={{notchScore}} · Whitespace={{whitespaceScore}} · Pocket={{pocketScore}} · Alignment={{alignmentScore}} · 코어 여백={{coreOpenPct}}%', { notchScore: rep.scores.notchScore, whitespaceScore: rep.scores.whitespaceScore, pocketScore: rep.scores.pocketScore, alignmentScore: rep.scores.alignmentScore, coreOpenPct: rep.scores.coreOpenPct }),
        rows: [
          {
            legality_pass: rep.legalityPass,
            error_count: rep.errorCount,
            warning_count: rep.warningCount,
            counts_by_rule: rep.countsByRule,
            scores: rep.scores,
            top_violations: rep.violations.slice(0, 15).map(v => ({
              rule: v.rule,
              severity: v.severity,
              message: drcMessage(v.message),
              targets: v.targets,
            })),
          },
        ],
      }
    }
  }
}
