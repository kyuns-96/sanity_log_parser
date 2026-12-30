/** Async local/server EDA query runner (`get_cells`, `get_nets`, `get_pins`, `query.net_routes_diff`, `query.net_route_info`). */
import { type CellKindFilter, type ResolvedCellNameEntry } from '../cellNamePack'
import { CTS_SINK_FLAG_MACRO_CLK } from '../ctsPack'
import { resolveLegacyCtsSinkNames } from '../ctsLegacySinkNames'
import { computeClockLongestPaths } from '../canvas/ctsLongestPath'
import { fetchNetRouteDiffBinary, fetchNetRouteInfo } from '../netRoutePack'
import { fetchConnectivityFlylines } from '../flylinePack'
import { fetchFloorplanSchematicCone } from '../schematicTraceApi'
import { fetchGoldenPoolSummary } from '../autoPlacementApi'
import { fetchVersionCellComposition } from '../floorplanApi'
import { MAX_QUERY_LIMIT, type FloorplanQuery } from '../floorplanCommandSchema'
import { type FloorplanCommandHost, type PaneCommandAccessor, type QueryResultEntry, compileWildcardMatcher, getEffectiveMacrosForPane, bboxIntersects, macroBoundsOf, pointInBbox, pointMatchesSpatialSide, resolveClockId, resolveSpatialSideBbox, resolveTargetPanes } from './engineTypesAndMatchers'
import { formatCellCompositionQueryResult, runFloorplanQuery } from './queryRunnerSync'
import i18n from '@/lib/i18n'

/* -------------------------------------------------------------------------- */
/* Unified EDA Queries: get_cells / get_nets / get_pins (Sync + Async)        */
/* -------------------------------------------------------------------------- */

function collectMatchingMacrosForGetCells(
  host: FloorplanCommandHost,
  pane: PaneCommandAccessor,
  query: Extract<FloorplanQuery, { type: 'get_cells' }>,
): { row: Record<string, unknown>; bbox: [number, number, number, number]; dist: number }[] {
  const cellType = query.cellType ?? 'all'
  if (cellType !== 'all' && cellType !== 'macro' && cellType !== 'sram') {
    return []
  }
  let macros = getEffectiveMacrosForPane(host, pane)
  if (cellType === 'sram') macros = macros.filter(m => m.kind === 'sram')
  if (query.pattern && query.pattern !== '*') {
    const matcher = compileWildcardMatcher(query.pattern)
    macros = macros.filter(m => matcher(m.inst_name) || matcher(m.master))
  }
  if (query.module) {
    const modNorm = query.module.replace(/^\/+|\/+$/g, '').toLowerCase()
    macros = macros.filter(m => {
      const instL = m.inst_name.toLowerCase()
      const prefL = (m.hier_prefix || '').toLowerCase()
      return instL === modNorm || instL.startsWith(`${modNorm}/`) || prefL === modNorm || prefL.startsWith(`${modNorm}/`)
    })
  }
  if (query.master) {
    const mm = compileWildcardMatcher(query.master)
    macros = macros.filter(m => mm(m.master))
  }
  if (query.bistGroup) {
    const bm = compileWildcardMatcher(query.bistGroup)
    macros = macros.filter(m => Boolean(m.bist_group) && bm(m.bist_group!))
  }
  const near = query.near
  const radius = query.radiusUm ?? 80
  const results: { row: Record<string, unknown>; bbox: [number, number, number, number]; dist: number }[] = []
  for (const m of macros) {
    const bbox = macroBoundsOf(m)
    const cx = (bbox[0] + bbox[2]) * 0.5
    const cy = (bbox[1] + bbox[3]) * 0.5
    if (query.side && pane.scene?.die_bbox && !pointMatchesSpatialSide(cx, cy, pane.scene.die_bbox, query.side)) continue
    if (query.bbox && !pointInBbox(cx, cy, query.bbox) && !bboxIntersects(bbox, query.bbox)) continue
    let dist = 0
    if (near) {
      dist = Math.hypot(cx - near[0], cy - near[1])
      if (dist > radius) continue
    }
    const slashIdx = m.inst_name.lastIndexOf('/')
    const modPath = m.hier_prefix || (slashIdx > 0 ? m.inst_name.slice(0, slashIdx) : '-')
    results.push({
      bbox,
      dist,
      row: {
        name: m.inst_name,
        cell_type: 'macro',
        x: Number(cx.toFixed(2)),
        y: Number(cy.toFixed(2)),
        sub_kind: m.kind,
        module: modPath,
        master: m.master,
        orient: m.orient,
        bbox: bbox.map(v => Number(v.toFixed(1))),
        ...(m.bist_group ? { bist_group: m.bist_group } : {}),
        ...(near ? { dist_um: Number(dist.toFixed(1)) } : {}),
      },
    })
  }
  if (near) {
    results.sort((a, b) => a.dist - b.dist)
  } else {
    results.sort((a, b) => String(a.row.name).localeCompare(String(b.row.name)))
  }
  return results
}

export function runGetCellsSyncFallback(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_cells' }>,
): QueryResultEntry {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_cells', title: i18n.t('get_cells 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
  }
  const limit = query.limit ?? 20
  const macroMatches = collectMatchingMacrosForGetCells(host, pane, query)
  const sliced = macroMatches.slice(0, limit)
  return {
    queryType: 'get_cells',
    title: i18n.t('get_cells ({{slicedCount}}건 · 매크로 {{macroMatcheCount}}건)', { slicedCount: sliced.length, macroMatcheCount: macroMatches.length }),
    summary: i18n.t('매크로 {{count}}건 일치 (동기 모드: std-cell은 비동기 조회 필요)', { count: macroMatches.length }),
    rows: sliced.map(m => m.row),
    focusTargets: sliced.slice(0, 8).map(m => ({
      label: String(m.row.name),
      bbox: m.bbox,
      paneId: pane.paneId,
    })),
  }
}

async function runGetCellsQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_cells' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_cells', title: i18n.t('get_cells 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const cellType = query.cellType ?? 'all'
  const macroMatches = collectMatchingMacrosForGetCells(host, pane, query)

  const wantStd = (cellType === 'all' || cellType === 'ff' || cellType === 'lat' || cellType === 'seq' || cellType === 'normal')
    && !query.master
    && !query.bistGroup

  const stdItems: { entry: ResolvedCellNameEntry; dist: number }[] = []
  let stdModules: NonNullable<Awaited<ReturnType<NonNullable<typeof pane.cellNamePackStore>['searchCells']>>['modules']> = []
  let stdTotalMatches = 0
  let stdPackMissing = false
  let stdTruncated = false
  let stdFailedBlocks = 0
  let stdStrippedPin: string | null = null

  if (wantStd) {
    const store = pane.cellNamePackStore
    if (!store) {
      stdPackMissing = true
    } else {
      const kindFilter: CellKindFilter =
        cellType === 'ff' ? 'ff'
          : cellType === 'lat' ? 'lat'
            : cellType === 'seq' ? 'seq'
              : cellType === 'normal' ? 'std'
                : 'all'
      const near = query.near
      const radius = query.radiusUm ?? 60
      const sideBox: [number, number, number, number] | null = query.side && pane.scene?.die_bbox
        ? resolveSpatialSideBbox(pane.scene.die_bbox, query.side)
        : null
      const spatialBox: [number, number, number, number] | null = query.bbox
        ? query.bbox
        : sideBox
          ? sideBox
          : near
            ? [near[0] - radius, near[1] - radius, near[0] + radius, near[1] + radius]
            : null
      const fetchLimit = near ? Math.min(120, Math.max(limit * 4, 60)) : limit
      const res = spatialBox
        ? await store.searchCellsInBbox(
            spatialBox,
            {
              query: query.pattern,
              kindFilter,
              scopePrefix: query.module,
              limit: fetchLimit,
            },
            signal,
          )
        : await store.searchCells(
            query.pattern || '*',
            {
              kindFilter,
              scopePrefix: query.module,
              limit: fetchLimit,
              allowEmptyQuery: true,
            },
            signal,
          )
      stdTruncated = res.truncated
      stdTotalMatches = res.totalMatches ?? res.items.length
      stdFailedBlocks = res.failedBlocks ?? 0
      stdStrippedPin = res.strippedPinSuffix ?? null
      stdModules = res.modules ?? []
      for (const item of res.items) {
        if (query.side && pane.scene?.die_bbox && !pointMatchesSpatialSide(item.x, item.y, pane.scene.die_bbox, query.side)) continue
        if (query.bbox && !pointInBbox(item.x, item.y, query.bbox)) continue
        let dist = 0
        if (near) {
          dist = Math.hypot(item.x - near[0], item.y - near[1])
          if (dist > radius) continue
        }
        stdItems.push({ entry: item, dist })
      }
      if (near) {
        stdItems.sort((a, b) => a.dist - b.dist)
      }
    }
  }

  // Merge macro + std-cell rows up to `limit` with fair balance when cellType === 'all'
  let macroTake = macroMatches.length
  let stdTake = stdItems.length
  if (macroTake + stdTake > limit) {
    if (macroTake > 0 && stdTake > 0) {
      const half = Math.max(4, Math.floor(limit / 2))
      if (macroTake > half && stdTake > limit - half) {
        macroTake = half
        stdTake = limit - half
      } else if (macroTake <= half) {
        stdTake = limit - macroTake
      } else {
        macroTake = limit - stdTake
      }
    } else if (macroTake > limit) {
      macroTake = limit
    } else {
      stdTake = limit
    }
  }

  const chosenMacros = macroMatches.slice(0, macroTake)
  const chosenStd = stdItems.slice(0, stdTake)

  const rows: Record<string, unknown>[] = []
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = []
  let ffCount = 0
  let latCount = 0
  let normalCount = 0

  for (const m of chosenMacros) {
    rows.push(m.row)
    if (focusTargets.length < 10) {
      focusTargets.push({
        label: `[macro] ${String(m.row.name)}`,
        bbox: m.bbox,
        paneId: pane.paneId,
      })
    }
  }
  for (const s of chosenStd) {
    const ct = s.entry.kind === 'ff' ? 'ff' : s.entry.kind === 'lat' ? 'lat' : 'normal'
    if (ct === 'ff') ffCount++
    else if (ct === 'lat') latCount++
    else normalCount++
    rows.push({
      name: s.entry.fullPath,
      cell_type: ct,
      x: Number(s.entry.x.toFixed(2)),
      y: Number(s.entry.y.toFixed(2)),
      sub_kind: s.entry.kind,
      module: s.entry.parentPath || '-',
      ...(query.near ? { dist_um: Number(s.dist.toFixed(1)) } : {}),
    })
    if (focusTargets.length < 10) {
      focusTargets.push({
        label: `[${ct}] ${s.entry.leafName}`,
        point: [s.entry.x, s.entry.y],
        paneId: pane.paneId,
        cell: s.entry,
      })
    }
  }

  for (const mod of stdModules.slice(0, 3)) {
    if (focusTargets.length < 10) {
      focusTargets.push({
        label: `[mod] ${mod.path} (${mod.cellCount.toLocaleString()})`,
        bbox: mod.bbox,
        paneId: pane.paneId,
      })
    }
  }

  const parts: string[] = []
  if (chosenMacros.length > 0) parts.push(`macro ${chosenMacros.length}`)
  if (ffCount > 0) parts.push(`ff ${ffCount}`)
  if (latCount > 0) parts.push(`lat ${latCount}`)
  if (normalCount > 0) parts.push(`normal ${normalCount}`)
  const breakdown = parts.length ? ` (${parts.join(' · ')})` : ''
  const notes: string[] = []
  if (macroMatches.length > chosenMacros.length) {
    notes.push(i18n.t('전체 일치 매크로 {{macroMatcheCount}}건 중 {{chosenMacroCount}}건 표시', { macroMatcheCount: macroMatches.length, chosenMacroCount: chosenMacros.length }))
  }
  if (stdTotalMatches > chosenStd.length) {
    notes.push(i18n.t('전체 일치 std-cell {{stdTotalMatches}}건 중 상위 {{chosenStdCount}}건 표시', { stdTotalMatches: stdTotalMatches.toLocaleString(), chosenStdCount: chosenStd.length }))
  }
  if (stdModules.length > 0) {
    notes.push(i18n.t('깊은 계층 모듈 {{count}}개 매칭', { count: stdModules.length }))
  }
  if (stdStrippedPin) {
    notes.push(i18n.t('핀 접미사(/{{stdStrippedPin}}) 제외 후 셀 매칭', { stdStrippedPin }))
  }
  if (stdFailedBlocks > 0) {
    notes.push(i18n.t('{{count}}개 블록 조회 실패', { count: stdFailedBlocks }))
  }
  if (stdPackMissing) notes.push(i18n.t('개별 std-cell 이름 팩(DAFPNAME) 미로드'))
  if (stdTruncated && stdTotalMatches <= chosenStd.length) notes.push(i18n.t('일부 결과 생략됨 — module/pattern/bbox 조건 추가 권장'))

  return {
    queryType: 'get_cells',
    title: i18n.t('get_cells ({{count}}건{{breakdown}})', { count: rows.length, breakdown }),
    summary: rows.length > 0
      ? i18n.t('총 {{count}}개 셀 반환{{breakdown}}{{notes}}', { count: rows.length, breakdown, notes: notes.length ? ` · ${notes.join('; ')}` : '' })
      : i18n.t('조건에 일치하는 셀이 없습니다.{{notes}}', { notes: notes.length ? ` (${notes.join('; ')})` : '' }),
    rows,
    focusTargets,
  }
}

export function runGetNetsSyncFallback(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_nets' }>,
): QueryResultEntry {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_nets', title: i18n.t('get_nets 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const netType = query.netType ?? 'all'
  const matcher = query.pattern && query.pattern !== '*' ? compileWildcardMatcher(query.pattern) : null
  const rows: Record<string, unknown>[] = []
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = []

  if ((netType === 'all' || netType === 'clock') && pane.ctsPackStore && !query.layer) {
    for (const c of pane.ctsPackStore.index.clocks) {
      if (matcher && !matcher(c.name) && !(c.root_pin && matcher(c.root_pin))) continue
      const rx = Number.isFinite(c.root_x) ? c.root_x : null
      const ry = Number.isFinite(c.root_y) ? c.root_y : null
      if (query.bbox && rx !== null && ry !== null && !pointInBbox(rx, ry, query.bbox)) continue
      rows.push({
        name: c.name,
        net_type: 'clock',
        root_pin: c.root_pin || '-',
        sinks: c.sink_count,
        skew_ps: c.global_skew_ps,
        ...(rx !== null && ry !== null ? { center: [Number(rx.toFixed(1)), Number(ry.toFixed(1))] } : {}),
      })
      if (rx !== null && ry !== null && focusTargets.length < 8) {
        focusTargets.push({ label: `[clk] ${c.name}`, point: [rx, ry], paneId: pane.paneId })
      }
      if (rows.length >= limit) break
    }
  }

  if ((netType === 'all' || netType === 'bus') && pane.scene.top_bus_links?.length && rows.length < limit && !query.layer) {
    for (const b of pane.scene.top_bus_links) {
      if (matcher && !matcher(b.bus_name) && !matcher(b.src_inst) && !matcher(b.dst_inst)) continue
      rows.push({
        name: b.bus_name,
        net_type: 'bus',
        protocol: b.protocol,
        bit_width: b.bit_width,
        src: b.src_inst,
        dst: b.dst_inst,
      })
      if (rows.length >= limit) break
    }
  }

  return {
    queryType: 'get_nets',
    title: i18n.t('get_nets ({{count}}건)', { count: rows.length }),
    summary: rows.length > 0 ? i18n.t('클럭/버스 넷 {{count}}건 일치', { count: rows.length }) : i18n.t('일치하는 클럭/버스 넷이 없습니다.'),
    rows,
    focusTargets,
  }
}

async function runGetNetsQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_nets' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_nets', title: i18n.t('get_nets 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const netType = query.netType ?? 'all'
  const matcher = query.pattern && query.pattern !== '*' ? compileWildcardMatcher(query.pattern) : null
  const baseSync = runGetNetsSyncFallback(host, query)
  const rows: Record<string, unknown>[] = [...baseSync.rows]
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = [...(baseSync.focusTargets || [])]
  let signalPackMissing = false
  let signalCount = 0

  if ((netType === 'all' || netType === 'signal') && rows.length < limit) {
    const remaining = limit - rows.length
    if (!pane.hasNetRoutePack) {
      signalPackMissing = true
    } else if (host.authRequest && pane.fpId) {
      try {
        const rawPat = (query.pattern || '').trim()
        const hasWildcard = rawPat.includes('*') || rawPat.includes('?')
        const literalPrefix = hasWildcard ? rawPat.slice(0, rawPat.search(/[*?]/)).trim() : rawPat
        const body: Record<string, unknown> = {
          include_vias: true,
          max_nets: Math.min(40, remaining * 2),
          max_segments: 4000,
        }
        if (literalPrefix) body.net_prefix = literalPrefix
        if (query.bbox) body.bbox_um = query.bbox
        if (query.layer) body.layers = [query.layer.toUpperCase()]
        const resp = await host.authRequest<{
          nets?: {
            name: string
            ndr_name?: string | null
            segments?: { layer: string; x0: number; y0: number; x1: number; y1: number }[]
            vias?: unknown[]
          }[]
        }>(
          `/api/floorplan/versions/${encodeURIComponent(pane.fpId)}/nets/routes`,
          body,
          undefined,
          signal,
        )
        const netList = Array.isArray(resp?.nets) ? resp.nets : []
        for (const nr of netList) {
          if (matcher && !matcher(nr.name)) continue
          const segs = Array.isArray(nr.segments) ? nr.segments : []
          const layerSet = new Set<string>()
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
          let totalLen = 0
          for (const s of segs) {
            if (s.layer) layerSet.add(s.layer)
            minX = Math.min(minX, s.x0, s.x1)
            minY = Math.min(minY, s.y0, s.y1)
            maxX = Math.max(maxX, s.x0, s.x1)
            maxY = Math.max(maxY, s.y0, s.y1)
            totalLen += Math.abs(s.x1 - s.x0) + Math.abs(s.y1 - s.y0)
          }
          const hasBox = Number.isFinite(minX) && Number.isFinite(minY)
          const bbox: [number, number, number, number] | undefined = hasBox
            ? [Number(minX.toFixed(1)), Number(minY.toFixed(1)), Number(maxX.toFixed(1)), Number(maxY.toFixed(1))]
            : undefined
          const center: [number, number] | undefined = bbox
            ? [Number(((bbox[0] + bbox[2]) * 0.5).toFixed(1)), Number(((bbox[1] + bbox[3]) * 0.5).toFixed(1))]
            : undefined
          signalCount++
          rows.push({
            name: nr.name,
            net_type: 'signal',
            layers: [...layerSet].join(',') || '-',
            length_um: Number(totalLen.toFixed(1)),
            segments: segs.length,
            vias: Array.isArray(nr.vias) ? nr.vias.length : 0,
            ...(nr.ndr_name ? { ndr: nr.ndr_name } : {}),
            ...(center ? { center } : {}),
            ...(bbox ? { bbox } : {}),
          })
          if (bbox && focusTargets.length < 8) {
            focusTargets.push({ label: nr.name, bbox, paneId: pane.paneId })
          }
          if (rows.length >= limit) break
        }
      } catch {
        // Keep clock/bus results cleanly even if route API fails
      }
    }
  }

  const clockCount = baseSync.rows.filter(r => r.net_type === 'clock').length
  const busCount = baseSync.rows.filter(r => r.net_type === 'bus').length
  const parts: string[] = []
  if (signalCount > 0) parts.push(`signal ${signalCount}`)
  if (clockCount > 0) parts.push(`clock ${clockCount}`)
  if (busCount > 0) parts.push(`bus ${busCount}`)
  const breakdown = parts.length ? ` (${parts.join(' · ')})` : ''
  const note = signalPackMissing ? ` ${i18n.t('· 신호 넷 팩(DAFPNET1) 미로드')}` : ''

  return {
    queryType: 'get_nets',
    title: i18n.t('get_nets ({{count}}건{{breakdown}})', { count: rows.length, breakdown }),
    summary: rows.length > 0
      ? i18n.t('총 {{count}}개 넷 반환{{breakdown}}{{note}}', { count: rows.length, breakdown, note })
      : i18n.t('일치하는 넷이 없습니다.{{note}}', { note }),
    rows,
    focusTargets,
  }
}

export function runGetPinsSyncFallback(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_pins' }>,
): QueryResultEntry {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_pins', title: i18n.t('get_pins 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const scope = query.pinScope ?? 'all'
  const matcher = query.pattern && query.pattern !== '*' ? compileWildcardMatcher(query.pattern) : null
  const layerUpper = query.layer ? query.layer.trim().toUpperCase() : ''
  const rows: Record<string, unknown>[] = []
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = []
  let portCount = 0
  let macroPinCount = 0

  // 1) Top / Block Port Pins (`scene.pins`)
  if ((scope === 'all' || scope === 'port') && !query.cell) {
    for (const p of pane.scene.pins || []) {
      if (matcher && !matcher(p.name)) continue
      if (query.direction && p.direction !== query.direction) continue
      if (query.side && p.side !== query.side) continue
      if (layerUpper && (p.layer || '').toUpperCase() !== layerUpper) continue
      if (query.bbox && !pointInBbox(p.x, p.y, query.bbox)) continue
      portCount++
      rows.push({
        name: p.name,
        pin_scope: 'port',
        direction: p.direction,
        x: Number(p.x.toFixed(2)),
        y: Number(p.y.toFixed(2)),
        side: p.side,
        layer: p.layer || '-',
      })
      if (focusTargets.length < 10) {
        focusTargets.push({ label: `[port] ${p.name}`, point: [p.x, p.y], paneId: pane.paneId })
      }
      if (rows.length >= limit) break
    }
  }

  // 2) Hard Macro Physical Pins (`pinPackStore.getMacroPinInfo`)
  const wantMacroPins = (scope === 'macro' || (scope === 'all' && (Boolean(query.cell) || Boolean(query.bbox) || Boolean(matcher) || rows.length < limit)))
  if (wantMacroPins && pane.pinPackStore && rows.length < limit && !query.side) {
    const cellMatcher = query.cell ? compileWildcardMatcher(query.cell) : null
    const effMacros = getEffectiveMacrosForPane(host, pane)
    for (let mi = 0; mi < effMacros.length && rows.length < limit; mi++) {
      const m = effMacros[mi]
      if (cellMatcher && !cellMatcher(m.inst_name) && !cellMatcher(m.master)) continue
      const mBox = macroBoundsOf(m)
      if (query.bbox && !bboxIntersects(mBox, query.bbox)) continue
      const info = pane.pinPackStore.getMacroPinInfo(mi, m)
      if (!info) continue
      for (const pin of info.pins) {
        const fullName = `${m.inst_name}/${pin.name}`
        if (matcher && !matcher(pin.name) && !matcher(fullName)) continue
        if (query.direction && pin.direction !== query.direction) continue
        if (layerUpper && !pin.layers.some(l => l.toUpperCase() === layerUpper)) continue
        if (query.bbox && !pointInBbox(pin.cx, pin.cy, query.bbox)) continue
        macroPinCount++
        rows.push({
          name: fullName,
          pin_scope: 'macro',
          direction: pin.direction,
          x: Number(pin.cx.toFixed(2)),
          y: Number(pin.cy.toFixed(2)),
          layer: pin.layers.join(',') || '-',
          use: pin.use,
          cell: m.inst_name,
        })
        if (focusTargets.length < 10) {
          focusTargets.push({ label: `[pin] ${pin.name} (${m.inst_name.split('/').pop()})`, point: [pin.cx, pin.cy], paneId: pane.paneId })
        }
        if (rows.length >= limit) break
      }
    }
  }

  const parts: string[] = []
  if (portCount > 0) parts.push(`port ${portCount}`)
  if (macroPinCount > 0) parts.push(`macro ${macroPinCount}`)
  const breakdown = parts.length ? ` (${parts.join(' · ')})` : ''
  return {
    queryType: 'get_pins',
    title: i18n.t('get_pins ({{count}}건{{breakdown}})', { count: rows.length, breakdown }),
    summary: rows.length > 0 ? i18n.t('총 {{count}}개 핀 반환{{breakdown}}', { count: rows.length, breakdown }) : i18n.t('조건에 일치하는 핀이 없습니다.'),
    rows,
    focusTargets,
  }
}

async function runGetPinsQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_pins' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_pins', title: i18n.t('get_pins 조회'), summary: i18n.t('로드된 도면이 없습니다.'), rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const scope = query.pinScope ?? 'all'
  const syncRes = runGetPinsSyncFallback(host, query)
  const rows: Record<string, unknown>[] = [...syncRes.rows]
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = [...(syncRes.focusTargets || [])]

  // 3) Std-Cell Physical Pins when a specific cell is requested
  let cellPinCount = 0
  let cellHint = ''
  if ((scope === 'cell' || (scope === 'all' && Boolean(query.cell))) && rows.length < limit && pane.cellNamePackStore) {
    const targetCellQuery = query.cell || (query.pattern && query.pattern.includes('/') ? query.pattern.slice(0, query.pattern.lastIndexOf('/')) : '')
    const pinMatcher = query.pattern && query.pattern !== '*' ? compileWildcardMatcher(query.pattern.includes('/') ? query.pattern.slice(query.pattern.lastIndexOf('/') + 1) : query.pattern) : null
    const layerUpper = query.layer ? query.layer.trim().toUpperCase() : ''
    if (targetCellQuery) {
      const exactMap = await pane.cellNamePackStore.lookupExactBatch([targetCellQuery], signal)
      let matchedCells: ResolvedCellNameEntry[] = [...exactMap.values()]
      if (!matchedCells.length) {
        const searchRes = await pane.cellNamePackStore.searchCells(targetCellQuery, { limit: 5 }, signal)
        matchedCells = searchRes.items
      }
      if (matchedCells.length && pane.cellPackStore && pane.pinPackStore) {
        for (const cEntry of matchedCells) {
          if (rows.length >= limit) break
          const found = pane.cellPackStore.findCellByOrigin(cEntry.x, cEntry.y, {
            preferredPath: cEntry.parentPath,
            kind: cEntry.kind,
          })
          const hit = found.hit
          if (!hit) {
            cellHint = i18n.t('{{fullPath}} ({{cEntry}}, {{cEntry2}}) 셀 청크 미캐시 — 해당 셀로 확대하면 물리 핀이 로드됩니다.', { fullPath: cEntry.fullPath, cEntry: cEntry.x.toFixed(1), cEntry2: cEntry.y.toFixed(1) })
            continue
          }
          const pinInfo = pane.pinPackStore.getCellPinInfo(hit)
          if (!pinInfo) {
            cellHint = i18n.t('{{fullPath}} ({{cEntry}}, {{cEntry2}})의 핀 청크 미캐시 — 해당 셀로 확대하면 물리 핀이 자동 로드됩니다.', { fullPath: cEntry.fullPath, cEntry: cEntry.x.toFixed(1), cEntry2: cEntry.y.toFixed(1) })
            continue
          }
          for (const pin of pinInfo.pins) {
            if (pinMatcher && !pinMatcher(pin.name)) continue
            if (query.direction && pin.direction !== query.direction) continue
            if (layerUpper && !pin.layers.some(l => l.toUpperCase() === layerUpper)) continue
            cellPinCount++
            rows.push({
              name: `${cEntry.fullPath}/${pin.name}`,
              pin_scope: 'cell',
              direction: pin.direction,
              x: Number(pin.cx.toFixed(2)),
              y: Number(pin.cy.toFixed(2)),
              layer: pin.layers.join(',') || '-',
              use: pin.use,
              cell: cEntry.fullPath,
            })
            if (focusTargets.length < 10) {
              focusTargets.push({ label: `[cell pin] ${pin.name}`, point: [pin.cx, pin.cy], paneId: pane.paneId, cell: cEntry })
            }
            if (rows.length >= limit) break
          }
        }
      } else if (matchedCells.length && !pane.pinPackStore) {
        cellHint = i18n.t('물리 핀 팩(DAFPPIN1)이 로드되지 않았습니다.')
      }
    }
  }

  const note = cellHint ? ` · ${cellHint}` : ''
  const titleSuffix = cellPinCount > 0 ? ` (cell pin +${cellPinCount})` : ''
  return {
    queryType: 'get_pins',
    title: i18n.t('get_pins ({{count}}건){{titleSuffix}}', { count: rows.length, titleSuffix }),
    summary: rows.length > 0
      ? i18n.t('총 {{count}}개 핀 반환{{breakdown}}', { count: rows.length, breakdown: note })
      : i18n.t('조건에 일치하는 핀이 없습니다.{{note}}', { note }),
    rows,
    focusTargets,
  }
}

async function runNetRoutesDiffQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.net_routes_diff' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: query.type, title: 'Net Routes ECO Diff', summary: i18n.t('도면이 로드되지 않았습니다.'), rows: [] }
  }
  const fpId = pane.fpId || host.selectedFpId
  const cmpId = host.compareFpId
  if (!fpId || !cmpId || !host.authRequest) {
    return {
      queryType: query.type,
      title: 'Net Routes ECO Diff',
      summary: i18n.t('비교 버전(compareFpId)이 선택되어 있지 않거나 인증 클라이언트가 없습니다.'),
      rows: [],
    }
  }
  try {
    const buf = await fetchNetRouteDiffBinary(
      host.authRequest,
      fpId,
      cmpId,
      { maxChangedNets: 500, maxSegments: 60_000, includeVias: false },
      signal,
    )
    let nets = buf.meta.changed_nets || []
    if (query.statusFilter && query.statusFilter !== 'all') {
      nets = nets.filter(n => n.status === query.statusFilter)
    }
    if (query.pattern) {
      const m = compileWildcardMatcher(query.pattern)
      nets = nets.filter(n => m(n.name))
    }
    const limited = nets.slice(0, query.limit ?? 40)
    return {
      queryType: query.type,
      title: i18n.t('Net Routes ECO Diff 변경 넷 {{limitedCount}}개 (전체 {{netCount}}개)', { limitedCount: limited.length, netCount: nets.length }),
      summary: i18n.t('추가 {{netCount}} · 수정 {{netCount2}} · 삭제 {{netCount3}}', { netCount: nets.filter(n => n.status === 'added').length, netCount2: nets.filter(n => n.status === 'modified').length, netCount3: nets.filter(n => n.status === 'removed').length }),
      rows: limited.map(n => ({
        name: n.name,
        status: n.status,
        before_segments: n.before_segments,
        after_segments: n.after_segments,
        bbox: n.bbox_um ?? null,
      })),
      focusTargets: limited.filter(n => Array.isArray(n.bbox_um) && n.bbox_um.length === 4).slice(0, 12).map(n => ({
        label: `${n.name} (${n.status})`,
        bbox: n.bbox_um as [number, number, number, number],
        paneId: pane.paneId,
      })),
    }
  } catch (err) {
    return {
      queryType: query.type,
      title: 'Net Routes ECO Diff',
      summary: err instanceof Error ? err.message : i18n.t('ECO Diff 조회 실패'),
      rows: [],
    }
  }
}

async function runNetRouteInfoQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.net_route_info' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: query.type, title: i18n.t('배선 넷 상세'), summary: i18n.t('도면이 로드되지 않았습니다.'), rows: [] }
  }
  const fpId = pane.fpId || host.selectedFpId
  if (!pane.hasNetRoutePack || !fpId || !host.authRequest) {
    return {
      queryType: query.type,
      title: i18n.t('배선 넷 상세'),
      summary: i18n.t('현재 버전에 Data Routes 팩(DAFPNET1)이 없거나 인증 클라이언트가 없습니다.'),
      rows: [],
    }
  }
  try {
    const res = await fetchNetRouteInfo(
      host.authRequest,
      fpId,
      {
        ...(query.netName ? { net_name: query.netName } : {}),
        ...(query.xUm !== undefined && query.yUm !== undefined ? { x_um: query.xUm, y_um: query.yUm } : {}),
        ...(query.radiusUm !== undefined ? { radius_um: query.radiusUm } : {}),
        ...(query.layers?.length ? { layers: query.layers } : {}),
      },
      signal,
    )
    if (!res.found || !res.net) {
      return {
        queryType: query.type,
        title: i18n.t('배선 넷 상세'),
        summary: query.netName
          ? i18n.t('넷 \'{{netName}}\'의 배선을 찾지 못했습니다.', { netName: query.netName })
          : i18n.t('좌표 ({{xUm}}, {{yUm}}) µm 인근에서 배선을 찾지 못했습니다.', { xUm: query.xUm, yUm: query.yUm }),
        rows: [],
      }
    }
    const net = res.net
    return {
      queryType: query.type,
      title: i18n.t('배선 넷 상세: {{name}}', { name: net.name }),
      summary: i18n.t('총 {{totalLengthUm}} µm · {{segmentCount}} seg · {{viaCount}} via{{ndrName}}', { totalLengthUm: net.total_length_um.toFixed(2), segmentCount: net.segment_count, viaCount: net.via_count, ndrName: net.ndr_name ? ` · NDR ${net.ndr_name}` : '' }),
      rows: [
        {
          name: net.name,
          ndr_name: net.ndr_name,
          total_length_um: net.total_length_um,
          segment_count: net.segment_count,
          via_count: net.via_count,
          layers: net.layers,
          bbox_um: net.bbox_um,
          hit: res.hit,
        },
      ],
      focusTargets: net.bbox_um
        ? [{ label: net.name, bbox: net.bbox_um, paneId: pane.paneId }]
        : undefined,
    }
  } catch (err) {
    return {
      queryType: query.type,
      title: i18n.t('배선 넷 상세'),
      summary: err instanceof Error ? err.message : i18n.t('배선 넷 상세 조회 실패'),
      rows: [],
    }
  }
}

async function runCtsSinksQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.cts_sinks' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  const store = pane?.ctsPackStore
  if (!store || store.hasSinkNames || !pane?.cellNamePackStore) {
    return runFloorplanQuery(host, query)
  }
  if (query.pattern) {
    try {
      const searchRes = await pane.cellNamePackStore.searchCells(
        query.pattern,
        {
          kindFilter: query.status === 'ff' ? 'ff' : 'seq',
          limit: Math.max(20, (query.limit ?? 10) * 3),
        },
        signal,
      )
      if (!signal?.aborted && searchRes.items.length > 0) {
        const targetClkId = resolveClockId(store, query.clock)
        const allowedClockIds = targetClkId !== null ? store.collectActiveRawClockIds(targetClkId, true) : null
        const [dx0, dy0, dx1, dy1] = pane.cellNamePackStore.index.die_bbox_um
        const qStep = Math.hypot((dx1 - dx0) / 65535, (dy1 - dy0) / 65535)
        const maxD2 = Math.pow(Math.min(12.0, Math.max(4.5, qStep * 8.0)), 2)
        const s = store.sinks
        let anySet = false
        for (const item of searchRes.items) {
          let bestIdx = -1
          let bestD2 = maxD2
          for (let i = 0; i < s.count; i++) {
            if ((s.flags[i] & CTS_SINK_FLAG_MACRO_CLK) !== 0) continue
            if (allowedClockIds && !allowedClockIds.has(s.clockId[i])) continue
            const dx = s.xUm[i] - item.x
            const dy = s.yUm[i] - item.y
            const d2 = dx * dx + dy * dy
            if (d2 <= bestD2) {
              bestD2 = d2
              bestIdx = i
            }
          }
          if (bestIdx >= 0 && store.setFallbackSinkName(bestIdx, item.fullPath)) {
            anySet = true
          }
        }
        if (anySet) store.notifyFallbackSinkNamesChanged()
      }
    } catch {
      // Fall back cleanly to standard sync query
    }
    return runFloorplanQuery(host, query)
  }

  const initial = runFloorplanQuery(host, query)
  const sinkIdxs = initial.rows
    .map(r => (typeof r.sinkIdx === 'number' ? r.sinkIdx : -1))
    .filter(i => i >= 0)
  if (sinkIdxs.length > 0) {
    const changed = await resolveLegacyCtsSinkNames(store, pane.cellNamePackStore, pane.cellPackStore, sinkIdxs, {
      maxBatch: Math.max(10, query.limit ?? 10),
      signal,
    })
    if (changed && !signal?.aborted) {
      return runFloorplanQuery(host, query)
    }
  }
  return initial
}

async function runCtsDetailsQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.cts_details' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  const store = pane?.ctsPackStore
  const sec = query.section ?? 'summary'
  if (store && !store.hasSinkNames && pane?.cellNamePackStore && sec === 'longest_paths') {
    const lpClockIds = pane.ctsView.longestPathClockIds
    const activeIds = lpClockIds && lpClockIds.length > 0
      ? lpClockIds
      : store.getOrderedClockSummaries().slice(0, query.limit ?? 12).map(c => c.id)
    const lps = computeClockLongestPaths(store, activeIds, false)
    const idxs = lps.map(lp => lp.sinkIdx).filter((i): i is number => i !== null)
    if (idxs.length > 0) {
      await resolveLegacyCtsSinkNames(store, pane.cellNamePackStore, pane.cellPackStore, idxs, {
        maxBatch: Math.max(12, query.limit ?? 12),
        signal,
      })
    }
  }
  return runFloorplanQuery(host, query)
}

/** Async query runner supporting on-demand `DAFPNAME` / `DAFPPIN1` / `DAFPNET1` packs. */
export async function runFloorplanQueryAsync(
  host: FloorplanCommandHost,
  query: FloorplanQuery,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  if (query.type === 'get_cells') return runGetCellsQueryAsync(host, query, signal)
  if (query.type === 'get_nets') return runGetNetsQueryAsync(host, query, signal)
  if (query.type === 'get_pins') return runGetPinsQueryAsync(host, query, signal)
  if (query.type === 'query.net_routes_diff') return runNetRoutesDiffQueryAsync(host, query, signal)
  if (query.type === 'query.net_route_info') return runNetRouteInfoQueryAsync(host, query, signal)
  if (query.type === 'query.flylines') return runFlylinesQueryAsync(host, query, signal)
  if (query.type === 'query.schematic_cone') return runSchematicConeQueryAsync(host, query, signal)
  if (query.type === 'query.cts_sinks') return runCtsSinksQueryAsync(host, query, signal)
  if (query.type === 'query.cts_details') return runCtsDetailsQueryAsync(host, query, signal)
  if (query.type === 'query.cell_composition') return runCellCompositionQueryAsync(host, query, signal)
  if (query.type === 'query.auto_place_golden_pool') return runGoldenPoolQueryAsync(host, query)
  return runFloorplanQuery(host, query)
}

async function runCellCompositionQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.cell_composition' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  const fpId = pane?.fpId || host.selectedFpId
  if (!pane?.scene || !fpId || !host.authRequest) {
    return runFloorplanQuery(host, query)
  }
  try {
    const comp = await fetchVersionCellComposition(
      host.authRequest,
      fpId,
      {
        ...(query.pattern ? { pattern: query.pattern } : {}),
        ...(query.sortBy ? { sortBy: query.sortBy } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.maxDepth !== undefined ? { maxDepth: query.maxDepth } : {}),
      },
      signal,
    )
    return formatCellCompositionQueryResult(comp, query, pane.paneId, pane.cellPackStore)
  } catch {
    return runFloorplanQuery(host, query)
  }
}

async function runGoldenPoolQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.auto_place_golden_pool' }>,
): Promise<QueryResultEntry> {
  if (!host.authRequest) {
    return runFloorplanQuery(host, query)
  }
  try {
    const res = await fetchGoldenPoolSummary(host.authRequest, {
      projectFilter: query.projectFilter || null,
      preferProjectId: host.projectId || null,
    })
    const items = res.golden_fps || []
    const pb = res.playbook
    const loo = res.loo_report
    const looSummary = loo
      ? i18n.t('LOO {{count}}건 (Legality {{legalPassRatePct}}% · B2B {{avgB2bRegularity}}% · Open-Pin {{avgPinOpenPct}}%)', { count: loo.total_cases, legalPassRatePct: loo.legal_pass_rate_pct.toFixed(0), avgB2bRegularity: (loo.avg_b2b_regularity * 100).toFixed(0), avgPinOpenPct: loo.avg_pin_open_pct.toFixed(0) })
      : i18n.t('LOO 미실행')
    return {
      queryType: query.type,
      title: i18n.t('Golden FP 풀 ({{count}}개{{projectFilter}})', { count: items.length, projectFilter: query.projectFilter ? ` · ${query.projectFilter}` : '' }),
      summary: i18n.t('Golden {{count}}개 · Playbook={{ruleCount}} · {{looSummary}}', { count: items.length, ruleCount: pb ? i18n.t('규칙 {{count}}개', { count: pb.rules.length }) : i18n.t('미생성'), looSummary }),
      rows: [
        ...items.slice(0, 30).map(item => ({
          row_kind: 'golden_fp',
          golden_id: item.golden_id,
          fp_version_id: item.fp_version_id,
          project_id: item.project_id,
          block_id: item.block_id,
          design_name: item.design_name,
          analog_ip_count: item.analog_ip_count,
          sram_count: item.sram_count,
          bank_count: item.bank_count,
          quality_score: item.quality_score,
          congestion_peak_pct: item.congestion_peak_pct,
          note: item.note || '',
        })),
        ...(pb ? [{
          row_kind: 'team_playbook',
          golden_count: pb.golden_count,
          vlm_induced: pb.vlm_induced,
          rules: pb.rules,
          summary_ko: pb.summary_ko,
        }] : []),
        ...(loo ? [{
          row_kind: 'loo_summary',
          total_cases: loo.total_cases,
          legal_pass_count: loo.legal_pass_count,
          legal_pass_rate_pct: loo.legal_pass_rate_pct,
          avg_b2b_regularity: loo.avg_b2b_regularity,
          avg_pin_open_pct: loo.avg_pin_open_pct,
          avg_zone_match_pct: loo.avg_zone_match_pct,
          avg_composite_score: loo.avg_composite_score,
        }] : []),
      ],
    }
  } catch (err) {
    return {
      queryType: query.type,
      title: i18n.t('Golden FP 풀 조회'),
      summary: i18n.t('Golden FP 풀 조회 실패: {{message}}', { message: err instanceof Error ? err.message : String(err) }),
      rows: [],
    }
  }
}

async function runFlylinesQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.flylines' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: query.type, title: i18n.t('Data Flyline 연결'), summary: i18n.t('도면이 로드되지 않았습니다.'), rows: [] }
  }
  const fpId = pane.fpId || host.selectedFpId
  if (!pane.hasConnectivityPack || !fpId || !host.authRequest) {
    return {
      queryType: query.type,
      title: i18n.t('Data Flyline 연결'),
      summary: i18n.t('현재 버전에 통합 Netlist 팩(DAFPNETL)이 업로드되지 않았습니다.'),
      rows: [],
    }
  }
  const targets = query.targets?.length
    ? query.targets
    : (host.selectedSet.size > 0
      ? [...host.selectedSet]
      : (pane.selectedInst ? [pane.selectedInst] : []))
  if (!targets.length) {
    return {
      queryType: query.type,
      title: i18n.t('Data Flyline 연결'),
      summary: i18n.t('조회할 대상(Memory/FF/Combi/Port)을 지정하거나 먼저 선택하세요.'),
      rows: [],
    }
  }
  try {
    const res = await fetchConnectivityFlylines(
      host.authRequest,
      fpId,
      {
        targets: targets.slice(0, 200),
        mode: query.mode ?? 'through_combi',
        direction: query.direction ?? 'both',
        max_fanout: query.maxFanout ?? 512,
        max_depth: query.maxDepth ?? 16,
        max_lines: Math.min(600, Math.max(20, (query.limit ?? 30) * 2)),
        bundle_by_module: query.bundleByModule ?? false,
        min_distance_um: query.minDistanceUm ?? 0,
      },
      signal,
    )
    const limit = Math.min(200, query.limit ?? 30)
    return {
      queryType: query.type,
      title: `Data Flyline (${res.mode} · ${res.direction})`,
      summary: i18n.t('대상 {{count}}개 · Fanin {{totalFanin}} ({{uniqueFaninEndpoints}} ep) · Fanout {{totalFanout}} ({{uniqueFanoutEndpoints}} ep) · 최대 {{maxDistanceUm}}µm / 평균 {{avgDistanceUm}}µm', { count: res.resolved_targets.length, totalFanin: res.stats.total_fanin, uniqueFaninEndpoints: res.stats.unique_fanin_endpoints, totalFanout: res.stats.total_fanout, uniqueFanoutEndpoints: res.stats.unique_fanout_endpoints, maxDistanceUm: res.stats.max_distance_um.toFixed(1), avgDistanceUm: res.stats.avg_distance_um.toFixed(1) }),
      rows: res.lines.slice(0, limit).map(ln => ({
        direction: ln.direction,
        src_name: ln.src_name,
        src_kind: ln.src_kind,
        src_pin: ln.src_pin,
        dst_name: ln.dst_name,
        dst_kind: ln.dst_kind,
        dst_pin: ln.dst_pin,
        hops: ln.hops,
        net_name: ln.net_name,
        distance_um: ln.distance_um,
        weight: ln.weight,
      })),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { queryType: query.type, title: i18n.t('Data Flyline 연결'), summary: i18n.t('Flyline 조회 실패: {{msg}}', { msg }), rows: [] }
  }
}

async function runSchematicConeQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.schematic_cone' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: query.type, title: i18n.t('Schematic 연결 콘'), summary: i18n.t('도면이 로드되지 않았습니다.'), rows: [] }
  }
  const fpId = pane.fpId || host.selectedFpId
  if (!pane.hasConnectivityPack || !fpId || !host.authRequest) {
    return {
      queryType: query.type,
      title: i18n.t('Schematic 연결 콘'),
      summary: i18n.t('현재 버전에 통합 Netlist 팩(DAFPNETL)이 업로드되지 않았습니다.'),
      rows: [],
    }
  }
  const target = (query.target || pane.selectedInst || [...host.selectedSet][0] || '').trim()
  if (!target) {
    return {
      queryType: query.type,
      title: i18n.t('Schematic 연결 콘'),
      summary: i18n.t('추적할 대상(매크로·셀·넷·포트)을 지정하거나 먼저 선택하세요.'),
      rows: [],
    }
  }
  const dir = query.direction ?? 'both'
  const depth = query.depth ?? 0
  try {
    const res = await fetchFloorplanSchematicCone(
      host.authRequest,
      fpId,
      {
        target,
        direction: dir,
        fanin_depth: dir === 'fanout' ? 0 : depth,
        fanout_depth: dir === 'fanin' ? 0 : depth,
        max_nodes: Math.min(140, Math.max(24, query.limit ?? 60)),
        max_pins_per_node: 24,
        collapse_buffers: query.collapseBuffers ?? true,
        stop_at_seq: query.stopAtSeq ?? true,
        pull_control_hops: 0,
      },
      signal,
    )
    if (!res.found) {
      return {
        queryType: query.type,
        title: i18n.t('Schematic 콘 ({{target}})', { target }),
        summary: res.message || i18n.t('대상 \'{{target}}\'을(를) 넷리스트에서 찾지 못했습니다.', { target }),
        rows: [],
      }
    }
    const nodeById = new Map(res.nodes.map(n => [n.id, n]))
    let maxEdgeDistUm = 0
    for (const e of res.edges) {
      const a = nodeById.get(e.source)
      const b = nodeById.get(e.target)
      if (a && b && typeof a.x_um === 'number' && typeof a.y_um === 'number' && typeof b.x_um === 'number' && typeof b.y_um === 'number') {
        const d = Math.hypot(b.x_um - a.x_um, b.y_um - a.y_um)
        if (d > maxEdgeDistUm) maxEdgeDistUm = d
      }
    }
    const limit = Math.min(140, query.limit ?? 50)
    return {
      queryType: query.type,
      title: i18n.t('Schematic 콘: {{target}} ({{dir}} · {{depth}}-hop)', { target, dir, depth }),
      summary: i18n.t('{{nodeCount}} nodes · {{edgeCount}} edges · 최장 홉 {{maxEdgeDistUm}}µm{{collapsedBufferCount}}', { nodeCount: res.nodes.length, edgeCount: res.edges.length, maxEdgeDistUm: maxEdgeDistUm.toFixed(1), collapsedBufferCount: res.collapsed_buffer_count ? ` ${i18n.t('· 버퍼 {{collapsedBufferCount}}단 축약', { collapsedBufferCount: res.collapsed_buffer_count })}` : '' }),
      rows: res.nodes.slice(0, limit).map(nd => ({
        id: nd.id,
        name: nd.name,
        logic_kind: nd.logic_kind,
        master: nd.master,
        x_um: nd.x_um ?? null,
        y_um: nd.y_um ?? null,
        can_expand_fanin: nd.can_expand_fanin,
        can_expand_fanout: nd.can_expand_fanout,
        collapsed_count: nd.collapsed_count ?? 0,
      })),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { queryType: query.type, title: i18n.t('Schematic 연결 콘'), summary: i18n.t('Schematic 콘 조회 실패: {{msg}}', { msg }), rows: [] }
  }
}
