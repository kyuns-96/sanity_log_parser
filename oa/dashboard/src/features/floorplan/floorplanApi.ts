import { normalizeDensityMapMode } from './densityMap'
import {
  isFlowStepMode,
  isFlowStepUnit,
  isFlowView,
  MERMAID_MAX_SOURCE_LEN,
  normalizeDataFlowEdges,
} from './mermaidDataPath'
import type {
  ChecklistViewConfig,
  FloorplanCellCompositionData,
  FloorplanScene,
  FloorplanVersionDetail,
} from './api/types'

export * from './api/types'
export * from './api/detectors'
export * from './api/geometry'

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function normalizeScene(raw: FloorplanScene | null | undefined): FloorplanScene | null {
  if (!raw) return null
  const db = Array.isArray(raw.die_bbox) && raw.die_bbox.length >= 4
    ? [toNum(raw.die_bbox[0]), toNum(raw.die_bbox[1]), toNum(raw.die_bbox[2]), toNum(raw.die_bbox[3])] as [number, number, number, number]
    : [0, 0, 1000, 1000] as [number, number, number, number]
  return {
    ...raw,
    schema_version: toNum(raw.schema_version, 1),
    die_bbox: db,
    die_polygon: (raw.die_polygon || []).map(pt => [toNum(pt[0]), toNum(pt[1])] as [number, number]),
    macros: (raw.macros || []).map(m => {
      const h = Array.isArray(m.halo_um) && m.halo_um.length >= 4 ? m.halo_um : [0, 0, 0, 0]
      const poly = Array.isArray(m.polygon) && m.polygon.length >= 3
        ? m.polygon.map(pt => [toNum(pt[0]), toNum(pt[1])] as [number, number])
        : null
      return {
        ...m,
        llx: toNum(m.llx),
        lly: toNum(m.lly),
        width: toNum(m.width, 40),
        height: toNum(m.height, 40),
        halo_um: [toNum(h[0]), toNum(h[1]), toNum(h[2]), toNum(h[3])] as [number, number, number, number],
        polygon: poly,
      }
    }),
    pins: (raw.pins || []).map(p => ({ ...p, x: toNum(p.x), y: toNum(p.y) })),
    regions: (raw.regions || []).map(r => ({
      ...r,
      points: (r.points || []).map(pt => [toNum(pt[0]), toNum(pt[1])] as [number, number]),
    })),
    density_grid_size: toNum(raw.density_grid_size, 64),
    density_grid: (raw.density_grid || []).map(v => toNum(v)),
    vt_density_grids: (() => {
      const src = raw.vt_density_grids
      if (!src || typeof src !== 'object') return undefined
      const out: Partial<Record<'lvt' | 'rvt' | 'hvt' | 'lvt_llp' | 'rvt_llp' | 'hvt_llp', number[]>> = {}
      for (const k of ['lvt', 'rvt', 'hvt', 'lvt_llp', 'rvt_llp', 'hvt_llp'] as const) {
        const arr = (src as Record<string, unknown>)[k]
        if (Array.isArray(arr) && arr.length > 0) {
          out[k] = arr.map(v => Math.max(0, Math.min(100, toNum(v))))
        }
      }
      return Object.keys(out).length > 0 ? out : undefined
    })(),
    drive_density_grids: (() => {
      const src = raw.drive_density_grids
      if (!src || typeof src !== 'object') return undefined
      const out: Partial<Record<'sub1x' | 'd1_d3' | 'd4_plus' | 'd8_plus' | 'mean_x10' | 'logic_d4_plus' | 'logic_d8_plus', number[]>> = {}
      for (const k of ['sub1x', 'd1_d3', 'd4_plus', 'd8_plus', 'mean_x10', 'logic_d4_plus', 'logic_d8_plus'] as const) {
        const arr = (src as Record<string, unknown>)[k]
        if (Array.isArray(arr) && arr.length > 0) {
          const upper = k === 'mean_x10' ? 480 : 100
          out[k] = arr.map(v => Math.max(0, Math.min(upper, toNum(v))))
        }
      }
      return Object.keys(out).length > 0 ? out : undefined
    })(),
    module_regions: (raw.module_regions || []).map(mr => ({
      ...mr,
      cell_count: toNum(mr.cell_count),
      area_um2: toNum(mr.area_um2),
      cx: toNum(mr.cx),
      cy: toNum(mr.cy),
      p10_x: toNum(mr.p10_x),
      p10_y: toNum(mr.p10_y),
      p90_x: toNum(mr.p90_x),
      p90_y: toNum(mr.p90_y),
      bins: (mr.bins || []).map(b => [toNum(b[0]), toNum(b[1]), toNum(b[2])] as [number, number, number]),
      bins_grid_size: toNum(mr.bins_grid_size, 32),
      bin_metric: mr.bin_metric === 'occ_permille' ? 'occ_permille' : 'rel_pct',
      sample_points_b64: typeof mr.sample_points_b64 === 'string' ? mr.sample_points_b64 : null,
      sample_point_count: toNum(mr.sample_point_count, 0),
    })),
    bist_summary: (raw.bist_summary || []).map(b => ({
      ...b,
      member_count: toNum(b.member_count),
      bbox_um: [toNum(b.bbox_um?.[0]), toNum(b.bbox_um?.[1]), toNum(b.bbox_um?.[2]), toNum(b.bbox_um?.[3])] as [number, number, number, number],
      max_manhattan_span_um: toNum(b.max_manhattan_span_um),
    })),
  }
}

export function normalizeOffsetMap(raw: unknown): Record<string, [number, number]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, [number, number]> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !Array.isArray(val) || val.length < 2) continue
    const dx = Number(val[0])
    const dy = Number(val[1])
    if (Number.isFinite(dx) && Number.isFinite(dy)) {
      out[key] = [dx, dy]
    }
  }
  return out
}

function normalizeViewConfig(raw: ChecklistViewConfig & { showControlFlowEdges?: boolean }): ChecklistViewConfig {
  const cellLabelMode = raw.cellLabelMode === 'number' || raw.cellLabelMode === 'focus' || raw.cellLabelMode === 'off'
    ? raw.cellLabelMode
    : 'auto'
  return {
    ...raw,
    layers: raw.layers && typeof raw.layers === 'object' ? { ...raw.layers } : {},
    ...(raw.densityMap !== undefined ? { densityMap: normalizeDensityMapMode(raw.densityMap) } : {}),
    moduleLayers: Array.isArray(raw.moduleLayers) ? raw.moduleLayers.map(l => ({ ...l })) : [],
    ...(typeof raw.mermaidSource === 'string' && raw.mermaidSource.trim()
      ? { mermaidSource: raw.mermaidSource.slice(0, MERMAID_MAX_SOURCE_LEN) }
      : {}),
    ...(Array.isArray(raw.flowEdges) && raw.flowEdges.length > 0
      ? { flowEdges: normalizeDataFlowEdges(raw.flowEdges) }
      : {}),
    // Views saved before the arrow switch only recorded that control arrows were hidden.
    flowView: isFlowView(raw.flowView) ? raw.flowView : raw.showControlFlowEdges === false ? 'data' : undefined,
    ...(isFlowStepMode(raw.flowStepMode) ? { flowStepMode: raw.flowStepMode } : {}),
    ...(isFlowStepUnit(raw.flowStepUnit) ? { flowStepUnit: raw.flowStepUnit } : {}),
    ...(typeof raw.flowStep === 'number' && Number.isFinite(raw.flowStep) && raw.flowStep >= 1
      ? { flowStep: Math.trunc(raw.flowStep) }
      : {}),
    highlightAhb: Boolean(raw.highlightAhb),
    zoom: toNum(raw.zoom, 1),
    panX: toNum(raw.panX, 0),
    panY: toNum(raw.panY, 0),
    cellOpacity: 1.0,
    cellBlurStrength: 1.0,
    cellLabelMode,
    groupPillOffsets: normalizeOffsetMap(raw.groupPillOffsets),
    groupFlowArcOffsets: normalizeOffsetMap(raw.groupFlowArcOffsets),
  }
}

export async function floorplanRequest<T>(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  path: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const res = await authRequest<T>(`/api/floorplan${path}`, body, false, signal)
  // Defensively coerce all numeric CAD coordinates so stringified numbers never concatenate in SVG math
  if (res && typeof res === 'object' && 'die_bbox' in (res as Record<string, unknown>) && 'macros' in (res as Record<string, unknown>) && !('scene' in (res as Record<string, unknown>))) {
    const b = res as unknown as {
      die_bbox?: unknown[]
      die_polygon?: unknown[][]
      macros?: Array<Record<string, unknown>>
      pins?: Array<Record<string, unknown>>
    }
    if (Array.isArray(b.die_bbox) && b.die_bbox.length >= 4) {
      b.die_bbox = [toNum(b.die_bbox[0]), toNum(b.die_bbox[1]), toNum(b.die_bbox[2]), toNum(b.die_bbox[3])]
    }
    if (Array.isArray(b.die_polygon)) {
      b.die_polygon = b.die_polygon.map(pt => [toNum(pt[0]), toNum(pt[1])])
    }
    if (Array.isArray(b.macros)) {
      b.macros = b.macros.map(m => {
        const h = Array.isArray(m.halo_um) && m.halo_um.length >= 4 ? m.halo_um : [0, 0, 0, 0]
        const poly = Array.isArray(m.polygon) && m.polygon.length >= 3
          ? m.polygon.map((pt: unknown) => [toNum((pt as unknown[])[0]), toNum((pt as unknown[])[1])])
          : null
        return {
          ...m,
          llx: toNum(m.llx),
          lly: toNum(m.lly),
          width: toNum(m.width, 40),
          height: toNum(m.height, 40),
          halo_um: [toNum(h[0]), toNum(h[1]), toNum(h[2]), toNum(h[3])],
          polygon: poly,
        }
      })
    }
    if (Array.isArray(b.pins)) {
      b.pins = b.pins.map(p => ({ ...p, x: toNum(p.x), y: toNum(p.y) }))
    }
  }
  if (res && typeof res === 'object' && 'scene' in (res as Record<string, unknown>)) {
    const det = res as unknown as FloorplanVersionDetail
    det.scene = normalizeScene(det.scene)
    det.compare_scene = normalizeScene(det.compare_scene)
    if (det.cell_pack) {
      det.cell_pack = {
        ...det.cell_pack,
        format_version: toNum(det.cell_pack.format_version, 1),
        cell_count: toNum(det.cell_pack.cell_count, 0),
        ff_count: toNum(det.cell_pack.ff_count, 0),
        lat_count: toNum(det.cell_pack.lat_count, 0),
        total_bytes: toNum(det.cell_pack.total_bytes, 0),
        hier_depth: toNum(det.cell_pack.hier_depth, 2),
        parts: (det.cell_pack.parts || []).map(p => ({
          ...p,
          part_no: toNum(p.part_no, 0),
          byte_length: toNum(p.byte_length, 0),
        })),
      }
    }
    if (det.cell_name_pack) {
      det.cell_name_pack = {
        ...det.cell_name_pack,
        format_version: toNum(det.cell_name_pack.format_version, 1),
        cell_count: toNum(det.cell_name_pack.cell_count, 0),
        ff_count: toNum(det.cell_name_pack.ff_count, 0),
        lat_count: toNum(det.cell_name_pack.lat_count, 0),
        std_count: toNum(det.cell_name_pack.std_count, 0),
        parent_count: toNum(det.cell_name_pack.parent_count, 0),
        block_count: toNum(det.cell_name_pack.block_count, 0),
        total_bytes: toNum(det.cell_name_pack.total_bytes, 0),
        parts: (det.cell_name_pack.parts || []).map(p => ({
          ...p,
          part_no: toNum(p.part_no, 0),
          byte_length: toNum(p.byte_length, 0),
        })),
      }
    }
    if (det.pin_pack) {
      det.pin_pack = {
        ...det.pin_pack,
        format_version: toNum(det.pin_pack.format_version, 1),
        template_count: toNum(det.pin_pack.template_count, 0),
        pin_count: toNum(det.pin_pack.pin_count, 0),
        rect_count: toNum(det.pin_pack.rect_count, 0),
        poly_count: toNum(det.pin_pack.poly_count, 0),
        std_cell_count: toNum(det.pin_pack.std_cell_count, 0),
        mapped_cell_count: toNum(det.pin_pack.mapped_cell_count, 0),
        macro_count: toNum(det.pin_pack.macro_count, 0),
        mapped_macro_count: toNum(det.pin_pack.mapped_macro_count, 0),
        total_bytes: toNum(det.pin_pack.total_bytes, 0),
        pin_layers: Array.isArray(det.pin_pack.pin_layers) ? det.pin_pack.pin_layers.map(String) : [],
        parts: (det.pin_pack.parts || []).map(p => ({
          ...p,
          part_no: toNum(p.part_no, 0),
          byte_length: toNum(p.byte_length, 0),
        })),
      }
    }
    if (det.pmk_pack) {
      det.pmk_pack = {
        ...det.pmk_pack,
        format_version: toNum(det.pmk_pack.format_version, 1),
        cell_count: toNum(det.pmk_pack.cell_count, 0),
        area_um2: toNum(det.pmk_pack.area_um2, 0),
        block_count: toNum(det.pmk_pack.block_count, 0),
        total_bytes: toNum(det.pmk_pack.total_bytes, 0),
        type_counts: det.pmk_pack.type_counts && typeof det.pmk_pack.type_counts === 'object' ? det.pmk_pack.type_counts : {},
        type_summaries: Array.isArray(det.pmk_pack.type_summaries)
          ? det.pmk_pack.type_summaries.map(ts => ({
              ...ts,
              count: toNum(ts.count, 0),
              area_um2: toNum(ts.area_um2, 0),
            }))
          : [],
        parts: (det.pmk_pack.parts || []).map(p => ({
          ...p,
          part_no: toNum(p.part_no, 0),
          byte_length: toNum(p.byte_length, 0),
        })),
      }
    }
    if (det.review) {
      det.review.review_pins = (det.review.review_pins || []).map(p => ({ ...p, number: toNum(p.number, 1), x: toNum(p.x), y: toNum(p.y) }))
      det.review.datapaths = (det.review.datapaths || []).map(dp => ({
        ...dp,
        waypoints: (dp.waypoints || []).map(wp => ({ ...wp, x: toNum(wp.x), y: toNum(wp.y) })),
      }))
      if (det.review.checklist_views && typeof det.review.checklist_views === 'object') {
        const normalizedViews: Record<string, ChecklistViewConfig[]> = {}
        for (const [itemId, list] of Object.entries(det.review.checklist_views)) {
          if (Array.isArray(list)) {
            normalizedViews[itemId] = list.map(normalizeViewConfig)
          }
        }
        det.review.checklist_views = normalizedViews
      }
      if (Array.isArray(det.review.custom_views)) {
        det.review.custom_views = det.review.custom_views.map(normalizeViewConfig)
      }
    }
    if (det.proposals) {
      det.proposals = det.proposals.map(prop => ({
        ...prop,
        changed_count: toNum(prop.changed_count),
        out_of_bounds_count: toNum(prop.out_of_bounds_count),
        overlap_count: toNum(prop.overlap_count),
        overrides: (prop.overrides || []).map(ov => ({
          ...ov,
          llx: toNum(ov.llx),
          lly: toNum(ov.lly),
          halo_um: ov.halo_um ? [toNum(ov.halo_um[0]), toNum(ov.halo_um[1]), toNum(ov.halo_um[2]), toNum(ov.halo_um[3])] : ov.halo_um,
        })),
      }))
    }
  }
  return res
}

export function extractSceneCellComposition(
  scene: FloorplanScene | null | undefined,
  fpVersionId = '',
): FloorplanCellCompositionData | null {
  if (!scene?.stats) return null
  const raw = (scene.stats as unknown as Record<string, unknown>).cell_composition
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const den = obj.denominators as FloorplanCellCompositionData['denominators'] | undefined
  if (!den || !obj.ff || !obj.comb || !obj.all) return null
  return {
    fp_version_id: fpVersionId,
    source: 'scene_stats',
    has_area_breakdown: true,
    has_clock_split: Boolean(obj.has_clock_split),
    has_attr_breakdown: Boolean(obj.has_attr_breakdown),
    denominators: den,
    totals: {
      comb: obj.comb as FloorplanCellCompositionData['totals']['comb'],
      ff: obj.ff as FloorplanCellCompositionData['totals']['ff'],
      lat: obj.lat as FloorplanCellCompositionData['totals']['lat'],
      clk: obj.clk as FloorplanCellCompositionData['totals']['clk'],
      seq: obj.seq as FloorplanCellCompositionData['totals']['seq'],
      all: obj.all as FloorplanCellCompositionData['totals']['all'],
    },
    modules: [],
    hier_depth: 0,
  }
}

export async function fetchVersionCellComposition(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  fpVersionId: string,
  opts?: {
    pattern?: string
    sortBy?: 'ff_area' | 'ff_area_pct' | 'comb_area' | 'total_area' | 'ff_count'
    limit?: number
    maxDepth?: number
  },
  signal?: AbortSignal,
): Promise<FloorplanCellCompositionData> {
  const qs = new URLSearchParams()
  if (opts?.pattern) qs.set('pattern', opts.pattern)
  if (opts?.sortBy) qs.set('sort_by', opts.sortBy)
  if (opts?.limit !== undefined) qs.set('limit', String(opts.limit))
  if (opts?.maxDepth !== undefined) qs.set('max_depth', String(opts.maxDepth))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return floorplanRequest<FloorplanCellCompositionData>(
    authRequest,
    `/versions/${encodeURIComponent(fpVersionId)}/cell-composition${suffix}`,
    undefined,
    signal,
  )
}
