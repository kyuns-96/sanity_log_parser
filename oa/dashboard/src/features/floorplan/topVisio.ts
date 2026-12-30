import { downloadBlob } from '@/lib/download'
import type { ResponseFormat } from '@/lib/fetchJson'
import { round1 } from '@/lib/math'
import type { Orient, PinMarker } from './floorplanApi'
import { routeTopBusesInFreeSpace } from './topBusRouter'
import type { TopDrawingUpload } from './topDrawing'
import {
  TOP_IO_INST,
  TOP_SUBBLOCK_PALETTE,
  matchTopCatalogBlock,
  resizeBusLinksForSubblock,
  type ResolvedTopBusGeometry,
  type SubblockMacroLayoutResult,
  type TopBusLink,
  type TopBusProtocol,
  type TopCatalogData,
  type TopFloorplanPlan,
  type TopPad,
  type TopSubblockEntry,
} from './topFloorplan'
import i18n from '@/lib/i18n'

export type TopVisioPageSize = 'A3' | 'A4' | 'LETTER' | 'CUSTOM'
export type TopVisioOrientation = 'landscape' | 'portrait'
export type TopVisioScaleMode = 'paper_fit' | 'visio_mm' | 'visio_um'
export type TopVisioApplyMode = 'replace' | 'merge'
export type TopVisioBusApplyMode = 'keep' | 'merge' | 'replace'

export interface TopVisioExportOptions {
  pageSize: TopVisioPageSize
  orientation: TopVisioOrientation
  scaleMode: TopVisioScaleMode
  includeBuses: boolean
  includeInternalMacros: boolean
  includeHalo: boolean
  includeTopPins: boolean
  includeKpiBox: boolean
  leafNamesOnly: boolean
}

export const DEFAULT_TOP_VISIO_EXPORT_OPTIONS: TopVisioExportOptions = {
  pageSize: 'A3',
  orientation: 'landscape',
  scaleMode: 'paper_fit',
  includeBuses: true,
  includeInternalMacros: true,
  includeHalo: false,
  includeTopPins: true,
  includeKpiBox: true,
  leafNamesOnly: true,
}

export interface TopVisioPageSummary {
  index: number
  id: string
  name: string
  is_design_atlas: boolean
  shape_count: number
  page_width_in: number
  page_height_in: number
  drawing_unit: string
}

export interface TopVisioDieCandidate {
  shape_id: string
  label: string
  enclosed_count: number
  is_roundtrip_die: boolean
  width_in: number
  height_in: number
}

export interface TopVisioParsedSubblock extends TopSubblockEntry {
  _visio_shape_id: string
  _included: boolean
  _exclude_reason: string
  _raw_text: string
  _is_roundtrip: boolean
  _is_polygon: boolean
}

export interface TopVisioParsedBusLink extends TopBusLink {
  _visio_shape_id: string
  _matched_by: 'glued' | 'roundtrip' | 'spatial' | string
}

export interface TopVisioParseResult {
  is_design_atlas_roundtrip: boolean
  pages: TopVisioPageSummary[]
  selected_page_index: number
  scale_info: {
    um_per_in_x: number
    um_per_in_y: number
    um_per_mm_x: number
    um_per_mm_y: number
    page_scale_in: number
    drawing_scale_in: number
    drawing_unit: string
    source: string
    label: string
  }
  die_candidates: TopVisioDieCandidate[]
  selected_die_shape_id: string | null
  plan_meta: {
    title: string
    note: string
    die_width_um: number
    die_height_um: number
    die_polygon: [number, number][] | null
    target_util_pct: number
    base_fp_version_id: string | null
  }
  subblocks: TopVisioParsedSubblock[]
  bus_links: TopVisioParsedBusLink[]
  top_pins: PinMarker[]
  pads: TopPad[]
  warnings: string[]
  stats: {
    total_shapes: number
    block_count: number
    excluded_count: number
    polygon_count: number
    bus_count: number
    pin_count: number
  }
}

/** Pages exported by Design Atlas come back parsed; any other page comes back as plain shapes. */
export type TopVisioFileResult = (TopVisioParseResult & { drawing?: undefined }) | { drawing: TopDrawingUpload }

export type AuthRequestFn = <T>(
  path: string,
  body?: Record<string, unknown> | string,
  plain?: ResponseFormat,
  signal?: AbortSignal,
) => Promise<T>

export function buildCleanTopPlanPayload(plan: TopFloorplanPlan, fallbackProjectName = 'SOC_TOP'): Record<string, unknown> {
  return {
    plan_id: null,
    base_fp_version_id: plan.base_fp_version_id || null,
    title: (plan.title || '').trim() || `${fallbackProjectName} TOP Plan`,
    note: plan.note ?? '',
    die_width_um: plan.die_width_um,
    die_height_um: plan.die_height_um,
    die_polygon: plan.die_polygon || null,
    target_util_pct: plan.target_util_pct,
    subblocks: plan.subblocks.map(sb => ({
      id: sb.id || sb.inst_name,
      inst_name: sb.inst_name,
      master: sb.master || '',
      kind: sb.kind === 'macro' ? 'macro' : 'subblock',
      mode: sb.mode === 'real_db' ? 'real_db' : 'blackbox',
      llx: sb.llx,
      lly: sb.lly,
      width: sb.width,
      height: sb.height,
      orient: sb.orient || 'N',
      halo_um: sb.halo_um || [0, 0, 0, 0],
      core_margin_um: sb.core_margin_um || 0,
      polygon: sb.polygon || null,
      color: sb.color || '',
      locked: Boolean(sb.locked),
      bound_block_id: sb.bound_block_id ?? null,
      bound_block_name: sb.bound_block_name ?? null,
      bound_fp_version_id: sb.bound_fp_version_id ?? null,
      bound_fp_ver: sb.bound_fp_ver ?? null,
      bound_area_upload_id: sb.bound_area_upload_id ?? null,
      orig_db_width: sb.orig_db_width ?? null,
      orig_db_height: sb.orig_db_height ?? null,
      est_std_area_um2: sb.est_std_area_um2 || 0,
      est_macro_area_um2: sb.est_macro_area_um2 || 0,
      area_source: sb.area_source || 'manual',
      target_util_pct: sb.target_util_pct ?? null,
      custom_pins: sb.custom_pins || [],
      note: sb.note || '',
    })),
    bus_links: plan.bus_links,
    top_pins: plan.top_pins || [],
    pads: plan.pads || [],
  }
}

export async function exportTopPlanToVisio(params: {
  authRequest: AuthRequestFn
  areaProjectId: string
  projectName: string
  plan: TopFloorplanPlan
  resolvedBuses: ResolvedTopBusGeometry[]
  macroLayoutsByInst: Record<string, SubblockMacroLayoutResult>
  options: TopVisioExportOptions
}): Promise<string> {
  const { authRequest, areaProjectId, projectName, plan, resolvedBuses, macroLayoutsByInst, options } = params

  const routedBuses: Record<string, unknown>[] = []
  if (options.includeBuses && resolvedBuses.length > 0) {
    const routedMap = routeTopBusesInFreeSpace({
      dieW: plan.die_width_um,
      dieH: plan.die_height_um,
      diePolygon: plan.die_polygon,
      subblocks: plan.subblocks,
      buses: resolvedBuses,
    })
    for (const rb of resolvedBuses) {
      const route = routedMap.get(rb.link.id)
      routedBuses.push({
        bus_id: rb.link.id,
        points_world: route?.pointsWorld?.length ? route.pointsWorld : [rb.srcWorld, rb.dstWorld],
        color: rb.color,
        facing: rb.facing,
        manhattan_um: rb.manhattanUm,
      })
    }
  }

  const internalMacros: Record<string, Record<string, unknown>[]> = {}
  if (options.includeInternalMacros) {
    for (const sb of plan.subblocks) {
      if (sb.mode !== 'real_db') continue
      const lay = macroLayoutsByInst[sb.inst_name]
      if (!lay || lay.macros.length === 0) continue
      internalMacros[sb.inst_name] = lay.macros.slice(0, 320).map(pm => ({
        inst_name: pm.macro.inst_name,
        master: pm.macro.master,
        kind: pm.macro.kind,
        lx: pm.lx,
        ly: pm.ly,
        width: pm.width,
        height: pm.height,
        local_polygon: pm.localPolygon,
      }))
    }
  }

  const body = {
    plan: buildCleanTopPlanPayload(plan, projectName),
    options: {
      page_size: options.pageSize,
      orientation: options.orientation,
      scale_mode: options.scaleMode,
      include_buses: options.includeBuses,
      include_internal_macros: options.includeInternalMacros,
      include_halo: options.includeHalo,
      include_top_pins: options.includeTopPins,
      include_kpi_box: options.includeKpiBox,
      leaf_names_only: options.leafNamesOnly,
    },
    routed_buses: routedBuses,
    internal_macros: internalMacros,
  }

  const blob = await authRequest<Blob>(
    `/api/floorplan/projects/${encodeURIComponent(areaProjectId)}/top-visio/export`,
    body,
    'blob',
  )

  const safeBase = (plan.title || projectName || 'top_floorplan')
    .replace(/[^A-Za-z0-9가-힣._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'top_floorplan'
  const filename = `${safeBase}.vsdx`
  downloadBlob(blob, filename)
  return filename
}

export async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return btoa(chunks.join(''))
}

export async function parseTopVisioFile(params: {
  authRequest: AuthRequestFn
  areaProjectId: string
  filename: string
  contentBase64: string
  pageIndex?: number | null
  dieShapeId?: string | null
  scaleOverrideUmPerIn?: number | null
  targetDieWidthUm?: number | null
  targetDieHeightUm?: number | null
  snapGridUm?: number
  signal?: AbortSignal
}): Promise<TopVisioFileResult> {
  const body: Record<string, unknown> = {
    filename: params.filename,
    content_base64: params.contentBase64,
    snap_grid_um: params.snapGridUm ?? 0,
  }
  if (params.pageIndex !== undefined && params.pageIndex !== null) body.page_index = params.pageIndex
  if (params.dieShapeId) body.die_shape_id = params.dieShapeId
  if (params.scaleOverrideUmPerIn && params.scaleOverrideUmPerIn > 0) body.scale_override_um_per_in = params.scaleOverrideUmPerIn
  if (params.targetDieWidthUm && params.targetDieWidthUm > 10) body.target_die_width_um = params.targetDieWidthUm
  if (params.targetDieHeightUm && params.targetDieHeightUm > 10) body.target_die_height_um = params.targetDieHeightUm

  return params.authRequest<TopVisioFileResult>(
    `/api/floorplan/projects/${encodeURIComponent(params.areaProjectId)}/top-visio/parse`,
    body,
    false,
    params.signal,
  )
}

function normBlockKey(name: string): string {
  const leaf = (name || '').trim().split('/').pop() || ''
  return leaf.toLowerCase().replace(/^(?:u|i)_+/, '')
}

export function matchVisioBlockToExisting(
  visioId: string,
  visioInstName: string,
  existing: readonly TopSubblockEntry[],
): TopSubblockEntry | undefined {
  const idLow = (visioId || '').trim().toLowerCase()
  const instLow = (visioInstName || '').trim().toLowerCase()
  if (idLow) {
    const byId = existing.find(sb => (sb.id || '').trim().toLowerCase() === idLow)
    if (byId) return byId
  }
  if (instLow) {
    const byExact = existing.find(sb => sb.inst_name.trim().toLowerCase() === instLow)
    if (byExact) return byExact
  }
  const key = normBlockKey(visioInstName)
  if (key.length >= 2) {
    const byNorm = existing.find(
      sb => normBlockKey(sb.inst_name) === key || (sb.bound_block_name && normBlockKey(sb.bound_block_name) === key),
    )
    if (byNorm) return byNorm
  }
  return undefined
}

export interface VisioBlockEditOverride {
  included: boolean
  instName: string
  kind: 'subblock' | 'macro'
}

export interface VisioApplyConfig {
  mode: TopVisioApplyMode
  title: string
  autoMatchCatalog: boolean
  mergeAddUnmatched: boolean
  mergeUpdateDie: boolean
  mergeRemoveMissing: boolean
  mergeBusMode: TopVisioBusApplyMode
  includeTopPins: boolean
}

export interface VisioMergePreviewStats {
  updateCount: number
  addCount: number
  keepCount: number
  removeCount: number
  busCount: number
  matchStatusByShapeId: Record<string, { status: 'update' | 'add' | 'excluded'; matchedInst?: string }>
}

export function computeVisioMergePreview(
  currentPlan: TopFloorplanPlan,
  parsedBlocks: readonly TopVisioParsedSubblock[],
  overrides: Record<string, VisioBlockEditOverride>,
  includedBusCount: number,
  config: Pick<VisioApplyConfig, 'mergeAddUnmatched' | 'mergeRemoveMissing'>,
): VisioMergePreviewStats {
  const matchedExisting = new Set<string>()
  const matchStatusByShapeId: VisioMergePreviewStats['matchStatusByShapeId'] = {}
  let updateCount = 0
  let addCount = 0

  for (const sb of parsedBlocks) {
    const ov = overrides[sb._visio_shape_id]
    const included = ov ? ov.included : sb._included
    const instName = (ov ? ov.instName : sb.inst_name).trim() || sb.inst_name
    if (!included) {
      matchStatusByShapeId[sb._visio_shape_id] = { status: 'excluded' }
      continue
    }
    const existing = matchVisioBlockToExisting(sb.id, instName, currentPlan.subblocks)
    if (existing && !matchedExisting.has(existing.inst_name)) {
      matchedExisting.add(existing.inst_name)
      updateCount += 1
      matchStatusByShapeId[sb._visio_shape_id] = { status: 'update', matchedInst: existing.inst_name }
    } else {
      if (config.mergeAddUnmatched) addCount += 1
      matchStatusByShapeId[sb._visio_shape_id] = { status: config.mergeAddUnmatched ? 'add' : 'excluded' }
    }
  }

  const unmatchedExisting = currentPlan.subblocks.length - matchedExisting.size
  return {
    updateCount,
    addCount,
    keepCount: config.mergeRemoveMissing ? 0 : unmatchedExisting,
    removeCount: config.mergeRemoveMissing ? unmatchedExisting : 0,
    busCount: includedBusCount,
    matchStatusByShapeId,
  }
}

function stripParsedBlock(
  sb: TopVisioParsedSubblock,
  instName: string,
  kind: 'subblock' | 'macro',
  idx: number,
): TopSubblockEntry {
  return {
    id: sb._is_roundtrip ? (sb.id || instName) : instName,
    inst_name: instName,
    master: sb._is_roundtrip ? (sb.master || instName) : instName,
    kind,
    mode: kind === 'macro' ? 'blackbox' : sb.mode,
    llx: sb.llx,
    lly: sb.lly,
    width: sb.width,
    height: sb.height,
    orient: (sb.orient || 'N') as Orient,
    halo_um: sb.halo_um && sb.halo_um.length === 4 ? [...sb.halo_um] as [number, number, number, number] : [0, 0, 0, 0],
    core_margin_um: sb.core_margin_um || 0,
    polygon: sb.polygon ? sb.polygon.map(([u, v]) => [u, v] as [number, number]) : null,
    color: sb.color || TOP_SUBBLOCK_PALETTE[idx % TOP_SUBBLOCK_PALETTE.length],
    locked: Boolean(sb.locked),
    bound_block_id: sb.bound_block_id ?? null,
    bound_block_name: sb.bound_block_name ?? null,
    bound_fp_version_id: sb.bound_fp_version_id ?? null,
    bound_fp_ver: sb.bound_fp_ver ?? null,
    bound_area_upload_id: sb.bound_area_upload_id ?? null,
    orig_db_width: sb.orig_db_width ?? null,
    orig_db_height: sb.orig_db_height ?? null,
    est_std_area_um2: sb.est_std_area_um2 || 0,
    est_macro_area_um2: sb.est_macro_area_um2 || 0,
    area_source: sb.area_source || 'manual',
    target_util_pct: sb.target_util_pct ?? null,
    custom_pins: sb.custom_pins ? [...sb.custom_pins] : [],
    note: sb.note || '',
  }
}

function attachCatalogDefaults(entry: TopSubblockEntry, catalog: TopCatalogData | null): TopSubblockEntry {
  if (!catalog || entry.kind !== 'subblock' || entry.bound_fp_version_id) return entry
  const matchedBlk = matchTopCatalogBlock(entry.inst_name, entry.master, catalog.blocks)
  if (!matchedBlk) return entry
  const latestFp = matchedBlk.fp_versions?.[0]
  const latestArea = matchedBlk.area_uploads?.[0]
  const hasRealDb = Boolean(latestFp)
  const estStd = Number(latestFp?.stats?.std_cell_area_um2 || latestArea?.logic_area || entry.est_std_area_um2 || 0)
  const estMac = Number(latestFp?.stats?.macro_area_um2 ?? latestArea?.sram_area ?? entry.est_macro_area_um2 ?? 0)
  return {
    ...entry,
    mode: hasRealDb ? 'real_db' : entry.mode,
    master: (hasRealDb && latestFp?.design_name) ? latestFp.design_name : matchedBlk.block_name || entry.master,
    bound_block_id: matchedBlk.block_id,
    bound_block_name: matchedBlk.block_name,
    bound_fp_version_id: hasRealDb ? latestFp!.id : null,
    bound_fp_ver: hasRealDb ? latestFp!.fp_ver : null,
    bound_area_upload_id: latestArea?.id ?? null,
    orig_db_width: hasRealDb && latestFp?.stats?.die_width_um ? round1(latestFp.stats.die_width_um) : entry.orig_db_width,
    orig_db_height: hasRealDb && latestFp?.stats?.die_height_um ? round1(latestFp.stats.die_height_um) : entry.orig_db_height,
    est_std_area_um2: estStd,
    est_macro_area_um2: estMac,
    area_source: latestFp?.stats?.std_cell_area_um2 ? 'fp_db' : latestArea?.logic_area ? 'area_db' : entry.area_source,
  }
}

function stripParsedBus(
  b: TopVisioParsedBusLink,
  srcInst: string,
  dstInst: string,
): TopBusLink {
  return {
    id: b.id,
    bus_name: b.bus_name,
    protocol: (b.protocol || 'OTHER') as TopBusProtocol,
    src_inst: srcInst,
    dst_inst: dstInst,
    bit_width: Math.max(1, Math.round(b.bit_width || 32)),
    src_local_xy: b.src_local_xy ?? null,
    dst_local_xy: b.dst_local_xy ?? null,
    src_span: b.src_span ?? null,
    dst_span: b.dst_span ?? null,
    src_side: b.src_side ?? null,
    dst_side: b.dst_side ?? null,
    src_pins: b.src_pins || [],
    dst_pins: b.dst_pins || [],
    source: b.source || 'manual',
    color: b.color ?? null,
    note: b.note || '',
  }
}

export function applyVisioImportToPlan(params: {
  currentPlan: TopFloorplanPlan
  parsed: TopVisioParseResult
  blockOverrides: Record<string, VisioBlockEditOverride>
  includedBusIds: Set<string>
  config: VisioApplyConfig
  catalog: TopCatalogData | null
}): { nextPlan: TopFloorplanPlan; summary: string } {
  const { currentPlan, parsed, blockOverrides, includedBusIds, config, catalog } = params

  // Collect enabled blocks with unique inst_name mapping from original parsed inst_name -> final inst_name
  const usedNames = new Set<string>()
  const allocUnique = (raw: string): string => {
    const base = raw.trim() || 'u_blk'
    let cand = base
    let n = 2
    while (usedNames.has(cand.toLowerCase())) {
      cand = `${base}_${n}`
      n += 1
    }
    usedNames.add(cand.toLowerCase())
    return cand
  }

  if (config.mode === 'replace') {
    const renameMap = new Map<string, string>()
    const nextSubblocks: TopSubblockEntry[] = []

    parsed.subblocks.forEach((sb, idx) => {
      const ov = blockOverrides[sb._visio_shape_id]
      const included = ov ? ov.included : sb._included
      if (!included) return
      const finalName = allocUnique((ov ? ov.instName : sb.inst_name) || sb.inst_name)
      const finalKind = ov ? ov.kind : sb.kind
      renameMap.set(sb.inst_name, finalName)
      let entry = stripParsedBlock(sb, finalName, finalKind, idx)
      if (config.autoMatchCatalog && !sb._is_roundtrip) {
        entry = attachCatalogDefaults(entry, catalog)
      }
      nextSubblocks.push(entry)
    })

    const validInsts = new Set(nextSubblocks.map(s => s.inst_name))
    validInsts.add(TOP_IO_INST)
    const nextBuses: TopBusLink[] = []
    for (const b of parsed.bus_links) {
      if (!includedBusIds.has(b._visio_shape_id)) continue
      const src = b.src_inst === TOP_IO_INST ? TOP_IO_INST : (renameMap.get(b.src_inst) ?? b.src_inst)
      const dst = b.dst_inst === TOP_IO_INST ? TOP_IO_INST : (renameMap.get(b.dst_inst) ?? b.dst_inst)
      if (!validInsts.has(src) || !validInsts.has(dst) || src === dst) continue
      nextBuses.push(stripParsedBus(b, src, dst))
    }

    const nextPlan: TopFloorplanPlan = {
      base_fp_version_id: parsed.plan_meta.base_fp_version_id || currentPlan.base_fp_version_id || null,
      title: config.title.trim() || parsed.plan_meta.title || 'Visio Imported TOP Plan',
      note: parsed.plan_meta.note || '',
      die_width_um: parsed.plan_meta.die_width_um,
      die_height_um: parsed.plan_meta.die_height_um,
      die_polygon: parsed.plan_meta.die_polygon || [
        [0, 0],
        [parsed.plan_meta.die_width_um, 0],
        [parsed.plan_meta.die_width_um, parsed.plan_meta.die_height_um],
        [0, parsed.plan_meta.die_height_um],
      ],
      target_util_pct: parsed.plan_meta.target_util_pct || currentPlan.target_util_pct || 70,
      subblocks: nextSubblocks,
      bus_links: nextBuses,
      top_pins: config.includeTopPins ? [...parsed.top_pins] : [],
      pads: config.includeTopPins ? parsed.pads : [],
    }
    return {
      nextPlan,
      summary: i18n.t('Visio에서 새 TOP 초안을 불러왔습니다 ({{nextSubblockCount}}블록 · {{nextBuseCount}}버스 · Die {{dieWidthUm}}×{{dieHeightUm}} µm).', { nextSubblockCount: nextSubblocks.length, nextBuseCount: nextBuses.length, dieWidthUm: Math.round(nextPlan.die_width_um), dieHeightUm: Math.round(nextPlan.die_height_um) }),
    }
  }

  // Merge mode: update matched existing blocks in-place preserving DB bindings & area data
  const updatedByInst = new Map<string, TopSubblockEntry>()
  const addedBlocks: TopSubblockEntry[] = []
  const renameMap = new Map<string, string>()
  let workingBuses: TopBusLink[] = [...currentPlan.bus_links]

  for (const sb of currentPlan.subblocks) {
    usedNames.add(sb.inst_name.toLowerCase())
  }

  let updatedCount = 0
  let addedCount = 0

  parsed.subblocks.forEach((sb, idx) => {
    const ov = blockOverrides[sb._visio_shape_id]
    const included = ov ? ov.included : sb._included
    if (!included) return
    const desiredName = (ov ? ov.instName : sb.inst_name).trim() || sb.inst_name
    const desiredKind = ov ? ov.kind : sb.kind
    const existing = matchVisioBlockToExisting(sb.id, desiredName, currentPlan.subblocks)

    if (existing && !updatedByInst.has(existing.inst_name)) {
      renameMap.set(sb.inst_name, existing.inst_name)
      const oldW = existing.width
      const oldH = existing.height
      const nextW = existing.kind === 'macro' ? existing.width : sb.width
      const nextH = existing.kind === 'macro' ? existing.height : sb.height
      const merged: TopSubblockEntry = {
        ...existing,
        llx: sb.llx,
        lly: sb.lly,
        width: nextW,
        height: nextH,
        orient: sb._is_roundtrip ? (sb.orient as Orient) : existing.orient,
        polygon: existing.kind === 'macro'
          ? existing.polygon
          : (sb.polygon ? sb.polygon.map(([u, v]) => [u, v] as [number, number]) : null),
      }
      updatedByInst.set(existing.inst_name, merged)
      workingBuses = resizeBusLinksForSubblock(workingBuses, existing.inst_name, oldW, oldH, nextW, nextH)
      updatedCount += 1
    } else if (config.mergeAddUnmatched) {
      const uniqueName = allocUnique(desiredName)
      renameMap.set(sb.inst_name, uniqueName)
      let entry = stripParsedBlock(sb, uniqueName, desiredKind, currentPlan.subblocks.length + idx)
      if (config.autoMatchCatalog && !sb._is_roundtrip) {
        entry = attachCatalogDefaults(entry, catalog)
      }
      addedBlocks.push(entry)
      addedCount += 1
    }
  })

  const nextSubblocks: TopSubblockEntry[] = []
  let removedCount = 0
  for (const existing of currentPlan.subblocks) {
    const upd = updatedByInst.get(existing.inst_name)
    if (upd) {
      nextSubblocks.push(upd)
    } else if (!config.mergeRemoveMissing) {
      nextSubblocks.push(existing)
    } else {
      removedCount += 1
    }
  }
  nextSubblocks.push(...addedBlocks)

  const validInsts = new Set(nextSubblocks.map(s => s.inst_name))
  validInsts.add(TOP_IO_INST)
  const parsedValidBuses: TopBusLink[] = []
  for (const b of parsed.bus_links) {
    if (!includedBusIds.has(b._visio_shape_id)) continue
    const src = b.src_inst === TOP_IO_INST ? TOP_IO_INST : (renameMap.get(b.src_inst) ?? b.src_inst)
    const dst = b.dst_inst === TOP_IO_INST ? TOP_IO_INST : (renameMap.get(b.dst_inst) ?? b.dst_inst)
    if (!validInsts.has(src) || !validInsts.has(dst) || src === dst) continue
    parsedValidBuses.push(stripParsedBus(b, src, dst))
  }

  let finalBuses: TopBusLink[]
  if (config.mergeBusMode === 'replace') {
    finalBuses = parsedValidBuses
  } else if (config.mergeBusMode === 'merge') {
    const filteredExisting = workingBuses.filter(b => validInsts.has(b.src_inst) && validInsts.has(b.dst_inst))
    const byId = new Map(filteredExisting.map(b => [b.id, b]))
    const byKey = new Set(filteredExisting.map(b => `${b.bus_name.toLowerCase()}|${b.src_inst}|${b.dst_inst}`))
    for (const pb of parsedValidBuses) {
      if (byId.has(pb.id)) {
        byId.set(pb.id, { ...byId.get(pb.id)!, ...pb })
      } else {
        const k = `${pb.bus_name.toLowerCase()}|${pb.src_inst}|${pb.dst_inst}`
        if (!byKey.has(k)) {
          byKey.add(k)
          byId.set(pb.id, pb)
        }
      }
    }
    finalBuses = Array.from(byId.values())
  } else {
    finalBuses = workingBuses.filter(b => validInsts.has(b.src_inst) && validInsts.has(b.dst_inst))
  }

  const nextPlan: TopFloorplanPlan = {
    ...currentPlan,
    die_width_um: config.mergeUpdateDie ? parsed.plan_meta.die_width_um : currentPlan.die_width_um,
    die_height_um: config.mergeUpdateDie ? parsed.plan_meta.die_height_um : currentPlan.die_height_um,
    die_polygon: config.mergeUpdateDie
      ? (parsed.plan_meta.die_polygon || [
          [0, 0],
          [parsed.plan_meta.die_width_um, 0],
          [parsed.plan_meta.die_width_um, parsed.plan_meta.die_height_um],
          [0, parsed.plan_meta.die_height_um],
        ])
      : currentPlan.die_polygon,
    subblocks: nextSubblocks,
    bus_links: finalBuses,
    top_pins: config.includeTopPins && parsed.top_pins.length > 0 ? [...parsed.top_pins] : currentPlan.top_pins,
    pads: config.includeTopPins && parsed.pads.length > 0 ? parsed.pads : currentPlan.pads,
  }

  const parts = [i18n.t('업데이트 {{count}}개', { count: updatedCount })]
  if (addedCount > 0) parts.push(i18n.t('신규 {{count}}개', { count: addedCount }))
  if (removedCount > 0) parts.push(i18n.t('삭제 {{count}}개', { count: removedCount }))
  return {
    nextPlan,
    summary: i18n.t('Visio 레이아웃을 현재 TOP 계획에 병합했습니다 ({{parts}} · 버스 {{count}}개).', { parts: parts.join(' · '), count: finalBuses.length }),
  }
}
