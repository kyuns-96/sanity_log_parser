import { useEffect, useRef, useState, type RefObject } from 'react'
import { z } from 'zod'
import { request, type Auth, type Upload } from '../api'
import type { AtlasVersion } from '@/features/atlas/atlasContext'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

const countField = z.union([z.string(), z.number()]).transform(Number).refine(v => Number.isSafeInteger(v) && v >= 0)

export const multiCompareUploadMetaSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  block_id: z.string(),
  version_id: z.string(),
  snapshot_id: z.string().nullish(),
  has_power: z.boolean(),
  conditions_complete: z.boolean(),
  condition_key: z.string(),
  hierarchy_separator: z.string(),
  design_stage: z.string().nullish(),
  area_unit: z.string().nullish(),
  area_basis: z.string().nullish(),
  library: z.string().nullish(),
  classification: z.unknown().nullish(),
  constraint_context: z.unknown().nullish(),
  floorplan_source: z.string().nullish(),
}).passthrough()

export const multiCompareWarningsSchema = z.object({
  power_available: z.boolean(),
  some_area_only: z.boolean(),
  power_conditions_complete: z.boolean(),
  power_conditions_differ: z.boolean(),
  library_or_classification_differs: z.boolean(),
  structural_metadata_differs: z.boolean(),
  floorplan_source_differs: z.boolean(),
}).passthrough()

export const multiCompareRowSchema = z.object({
  node_id: z.string(),
  path: z.string(),
  parent_id: z.string().nullable(),
  depth: countField,
  child_count: countField,
  hidden_child_count: countField.optional(),
  present: z.array(z.boolean()),
  values: z.record(z.string(), z.array(z.unknown())),
})

export const multiCompareResponseSchema = z.object({
  uploads: z.array(multiCompareUploadMetaSchema),
  warnings: multiCompareWarningsSchema,
  hierarchy_separator: z.string(),
  metrics: z.array(z.string()),
  min_area: z.unknown().nullable().optional(),
  parent: z.string().nullable().optional(),
  search: z.string(),
  offset: countField,
  limit: countField,
  total_paths: countField,
  hidden_paths: countField,
  items: z.array(multiCompareRowSchema),
})

export type MultiCompareUploadMeta = z.infer<typeof multiCompareUploadMetaSchema>
export type MultiCompareWarnings = z.infer<typeof multiCompareWarningsSchema>
export type MultiCompareRow = z.infer<typeof multiCompareRowSchema>
export type MultiCompareResponse = z.infer<typeof multiCompareResponseSchema>

export type MultiChildState = {
  rows: MultiCompareRow[]
  total: number
  hidden: number
  loading: boolean
  error: string
}

export interface VersionColumnMeta {
  slotIndex: number
  defaultTag: string
  tag: string
  customTag?: string
  shortLabel: string
  fullLabel: string
  cornerLabel: string
  isPor: boolean
  upload: Upload
  version?: AtlasVersion
  meta?: MultiCompareUploadMeta
  color: string
}

const VERSION_TAGS_KEY = 'designAtlas.multiCompare.versionTags'
export const MAX_CUSTOM_VERSION_TAG_LEN = 32

export function versionTagKey(
  version: Pick<AtlasVersion, 'id'> | undefined,
  upload?: Pick<Upload, 'id' | 'version_id'>,
): string {
  return version?.id || upload?.version_id || upload?.id || ''
}

export function loadCustomVersionTags(): Record<string, string> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(VERSION_TAGS_KEY) || 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof k !== 'string' || !k || typeof v !== 'string') continue
      const trimmed = v.trim().slice(0, MAX_CUSTOM_VERSION_TAG_LEN)
      if (trimmed) out[k] = trimmed
    }
    return out
  } catch {
    return {}
  }
}

export function saveCustomVersionTags(tags: Record<string, string>) {
  try {
    const cleaned: Record<string, string> = {}
    for (const [k, v] of Object.entries(tags)) {
      const trimmed = v.trim().slice(0, MAX_CUSTOM_VERSION_TAG_LEN)
      if (k && trimmed) cleaned[k] = trimmed
    }
    if (Object.keys(cleaned).length === 0) window.localStorage.removeItem(VERSION_TAGS_KEY)
    else window.localStorage.setItem(VERSION_TAGS_KEY, JSON.stringify(cleaned))
  } catch {
    /* display preference only */
  }
}

export const VERSION_SLOT_COLORS = [
  '#2563eb',
  '#0d9488',
  '#7c3aed',
  '#d97706',
  '#e11d48',
  '#0284c7',
  '#65a30d',
  '#c026d3',
  '#ea580c',
  '#4f46e5',
  '#059669',
  '#64748b',
]

export const MAX_MULTI_VERSIONS = 12
export const MAX_OBSERVED_METRICS = 16

export const multiComparePresetScopeSchema = z.enum(['personal', 'shared'])
export type MultiComparePresetScope = z.infer<typeof multiComparePresetScopeSchema>

export const stackCardOptionSchema = z.object({
  scale_mode: z.enum(['primary', 'secondary']).default('primary'),
  disabled_ids: z.array(z.string()).default([]),
})

export const multiComparePresetStateSchema = z.object({
  block_id: z.string().default(''),
  block_name: z.string().default(''),
  corner_filter: z.string().default(''),
  selected_upload_ids: z.array(z.string()),
  baseline_index: countField.default(0),
  custom_tags: z.record(z.string(), z.string()).default({}),
  tags_preview: z.array(z.string()).default([]),
  gate_count: z.boolean().default(false),
  selector_collapsed: z.boolean().default(false),
  chart_collapsed: z.boolean().default(false),
  chart_view_mode: z.enum(['both', 'line', 'stack']).default('both'),
  active_stack_presets: z.array(z.string()).default([]),
  stack_card_options: z.record(z.string(), stackCardOptionSchema).default({}),
  focused_path: z.string().default(''),
  columns: z.array(z.string()).default([]),
  min_area: z.string().default(''),
  ref_mode: z.enum(['baseline', 'step']).default('baseline'),
  change_mode: z.enum(['eff', 'pct', 'abs', 'none']).default('eff'),
  changed_only: z.boolean().default(false),
  sort_key: z.string().default('size'),
  sort_desc: z.boolean().default(true),
  search: z.string().default(''),
}).passthrough()

export const multiComparePresetSummarySchema = z.object({
  block_name: z.string().default(''),
  version_count: countField.default(0),
  tags_preview: z.array(z.string()).default([]),
  gate_count: z.boolean().default(false),
  chart_view_mode: z.string().default('both'),
  stack_count: countField.default(0),
  column_count: countField.default(0),
  has_focus: z.boolean().default(false),
  has_search: z.boolean().default(false),
}).passthrough()

export const multiComparePresetSchema = z.object({
  id: z.string(),
  scope: multiComparePresetScopeSchema,
  name: z.string(),
  description: z.string().default(''),
  state: multiComparePresetStateSchema,
  summary: multiComparePresetSummarySchema,
  created_by: z.string().default(''),
  updated_by: z.string().default(''),
  created_at: z.string().default(''),
  updated_at: z.string().default(''),
}).passthrough()

export const multiComparePresetListSchema = z.object({
  personal: z.array(multiComparePresetSchema),
  shared: z.array(multiComparePresetSchema),
  can_manage_shared: z.boolean().default(false),
  personal_revision: countField.default(0),
  shared_revision: countField.default(0),
}).passthrough()

export const multiComparePresetSaveSchema = z.object({
  preset: multiComparePresetSchema,
  revision: countField.default(0),
}).passthrough()

export const multiComparePresetDeleteSchema = z.object({
  deleted: z.boolean(),
  preset_id: z.string(),
  revision: countField.default(0),
}).passthrough()

export type MultiComparePresetState = z.infer<typeof multiComparePresetStateSchema>
export type MultiComparePreset = z.infer<typeof multiComparePresetSchema>
export type MultiComparePresetListResponse = z.infer<typeof multiComparePresetListSchema>

export function listMultiComparePresets(
  auth: Auth,
  areaProjectId: string,
  signal?: AbortSignal,
): Promise<MultiComparePresetListResponse> {
  return request(
    auth,
    `/projects/${encodeURIComponent(areaProjectId)}/multi-presets`,
    multiComparePresetListSchema,
    undefined,
    signal,
  )
}

export function saveMultiComparePreset(
  auth: Auth,
  areaProjectId: string,
  input: {
    name: string
    description?: string
    scope: MultiComparePresetScope
    preset_id?: string
    state: MultiComparePresetState
  },
) {
  return request(
    auth,
    `/projects/${encodeURIComponent(areaProjectId)}/multi-presets`,
    multiComparePresetSaveSchema,
    {
      name: input.name,
      description: input.description || '',
      scope: input.scope,
      preset_id: input.preset_id || null,
      state: input.state,
    },
  )
}

export function deleteMultiComparePreset(
  auth: Auth,
  areaProjectId: string,
  presetId: string,
  scope: MultiComparePresetScope,
) {
  return request(
    auth,
    `/projects/${encodeURIComponent(areaProjectId)}/multi-presets/${encodeURIComponent(presetId)}/delete`,
    multiComparePresetDeleteSchema,
    { scope },
  )
}

export function useExtraRowMetrics(
  auth: Auth,
  uploadIds: string[],
  row: MultiCompareRow | null,
  requestedMetricIds: string[],
  cacheEpoch: number,
  alive: RefObject<boolean>,
): { extraValues: Record<string, unknown[]>; loadingExtra: boolean } {
  const cacheRef = useRef<Map<string, Record<string, unknown[]>>>(new Map())
  const [tick, setTick] = useState(0)
  const [loadingExtra, setLoadingExtra] = useState(false)

  const uploadIdsKey = uploadIds.join(',')
  const metricKey = requestedMetricIds.join(',')
  const nodeId = row?.node_id || ''
  const rowPath = row?.path || ''
  const parentId = row?.parent_id ?? null

  useEffect(() => {
    cacheRef.current.clear()
    setTick(v => v + 1)
  }, [uploadIdsKey, cacheEpoch])

  const cacheKey = nodeId ? `${uploadIdsKey}|${cacheEpoch}|${nodeId}` : ''
  const cached = cacheKey ? (cacheRef.current.get(cacheKey) || {}) : {}

  const missingKey = row && uploadIds.length >= 2
    ? requestedMetricIds.filter(m => !(m in row.values) && !(m in cached)).join(',')
    : ''

  useEffect(() => {
    if (!missingKey || !nodeId || uploadIds.length < 2) {
      setLoadingExtra(false)
      return
    }
    const missing = missingKey.split(',').filter(Boolean)
    const chunks: string[][] = []
    for (let i = 0; i < missing.length; i += MAX_OBSERVED_METRICS) {
      chunks.push(missing.slice(i, i + MAX_OBSERVED_METRICS))
    }

    const controller = new AbortController()
    setLoadingExtra(true)

    const fetchChunk = async (chunk: string[]): Promise<MultiCompareRow | null> => {
      const makeParams = (useParent: boolean) => {
        const params = new URLSearchParams()
        params.set('upload_ids', uploadIdsKey)
        params.set('metrics', chunk.join(','))
        params.set('offset', '0')
        if (parentId === null) {
          params.set('parent', '')
          params.set('limit', '200')
          params.set('search', '')
        } else if (useParent || rowPath.length > 1000) {
          params.set('parent', parentId)
          params.set('limit', '500')
          params.set('search', '')
        } else {
          params.set('limit', '200')
          params.set('search', rowPath)
        }
        return params
      }

      const first = await request(auth, `/multi-compare?${makeParams(false)}`, multiCompareResponseSchema, undefined, controller.signal)
      const hit = first.items.find(item => item.node_id === nodeId)
      if (hit || parentId === null || rowPath.length > 1000) return hit || null
      const fallback = await request(auth, `/multi-compare?${makeParams(true)}`, multiCompareResponseSchema, undefined, controller.signal)
      return fallback.items.find(item => item.node_id === nodeId) || null
    }

    Promise.all(chunks.map(fetchChunk))
      .then(results => {
        if (controller.signal.aborted || !alive.current) return
        const prev = cacheRef.current.get(cacheKey) || {}
        const merged: Record<string, unknown[]> = { ...prev }
        for (const item of results) {
          if (!item) continue
          for (const [k, v] of Object.entries(item.values)) {
            merged[k] = v
          }
        }
        // Mark any requested metrics that were not returned (e.g. absent row) as empty arrays
        // so we do not repeatedly refetch on re-render.
        for (const m of missing) {
          if (!(m in merged)) merged[m] = []
        }
        cacheRef.current.set(cacheKey, merged)
        setTick(v => v + 1)
      })
      .catch(() => {
        /* ignore transient/aborted extra chart metric fetches; table remains unaffected */
      })
      .finally(() => {
        if (!controller.signal.aborted && alive.current) setLoadingExtra(false)
      })

    return () => controller.abort()
  }, [auth, uploadIdsKey, uploadIds.length, nodeId, rowPath, parentId, missingKey, cacheKey, metricKey, alive])

  // Reading tick ensures consumers receive the updated cache reference after async resolution.
  void tick
  return {
    extraValues: cacheKey ? (cacheRef.current.get(cacheKey) || {}) : {},
    loadingExtra,
  }
}

export function useMultiCompare(
  auth: Auth,
  uploadIds: string[],
  refreshVersion: number,
  observed: string,
  alive: RefObject<boolean>,
) {
  const { t } = useTranslation()
  const [response, setResponse] = useState<MultiCompareResponse | null>(null)
  const [designRoots, setDesignRoots] = useState<MultiCompareRow[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [resultSearch, setResultSearch] = useState('')
  const [resultQuery, setResultQuery] = useState({ offset: 0, search: '' })
  const [children, setChildren] = useState<Map<string, MultiChildState>>(() => new Map())
  const treeEpoch = useRef(0)
  const childAbort = useRef<AbortController | null>(null)
  const nextSearchOnIdsChangeRef = useRef<string | null>(null)
  const uploadIdsKey = uploadIds.join(',')

  useEffect(() => {
    const nextSearch = nextSearchOnIdsChangeRef.current ?? ''
    nextSearchOnIdsChangeRef.current = null
    setResultSearch(nextSearch)
    setResultQuery({ offset: 0, search: nextSearch })
  }, [uploadIdsKey])

  const applySearchWithNextSelection = (search: string, idsWillChange: boolean) => {
    if (idsWillChange) {
      nextSearchOnIdsChangeRef.current = search
    } else {
      setResultSearch(search)
      setResultQuery({ offset: 0, search })
    }
  }

  useEffect(() => {
    treeEpoch.current += 1
    childAbort.current?.abort()
    childAbort.current = new AbortController()
    setChildren(new Map())
  }, [uploadIdsKey, reloadNonce, refreshVersion, resultQuery, observed])

  useEffect(() => {
    if (uploadIds.length < 2) {
      setResponse(null)
      setDesignRoots([])
      setError('')
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    const params = new URLSearchParams(observed)
    params.set('upload_ids', uploadIdsKey)
    params.set('offset', String(resultQuery.offset))
    params.set('limit', '200')
    params.set('search', resultQuery.search)
    if (!resultQuery.search) params.set('parent', '')

    request(auth, `/multi-compare?${params}`, multiCompareResponseSchema, undefined, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return
        setResponse(value)
        if (!resultQuery.search) {
          setDesignRoots(value.items)
        }
        setError('')
      })
      .catch(cause => {
        if (!controller.signal.aborted) {
          setResponse(null)
          setError(cause instanceof Error ? cause.message : i18n.t('여러 버전 비교 데이터를 조회하지 못했습니다.'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
  }, [auth, uploadIdsKey, uploadIds.length, reloadNonce, refreshVersion, resultQuery, observed])

  async function loadChildren(nodeId: string, offset: number) {
    if (uploadIds.length < 2) return
    const epoch = treeEpoch.current
    const signal = childAbort.current?.signal
    const update = (change: (state: MultiChildState) => MultiChildState) => setChildren(map => {
      if (epoch !== treeEpoch.current) return map
      const state = map.get(nodeId) || { rows: [], total: 0, hidden: 0, loading: false, error: '' }
      return new Map(map).set(nodeId, change(state))
    })
    update(state => ({ ...state, loading: true, error: '' }))
    try {
      const params = new URLSearchParams(observed)
      params.set('upload_ids', uploadIdsKey)
      params.set('parent', nodeId)
      params.set('offset', String(offset))
      params.set('limit', '500')
      const value = await request(auth, `/multi-compare?${params}`, multiCompareResponseSchema, undefined, signal)
      if (!alive.current || signal?.aborted) return
      update(state => ({
        rows: [...state.rows.slice(0, offset), ...value.items],
        total: value.total_paths,
        hidden: value.hidden_paths,
        loading: false,
        error: '',
      }))
    } catch (cause) {
      if (alive.current && !signal?.aborted) {
        update(state => ({
          ...state,
          loading: false,
          error: cause instanceof Error ? cause.message : t('하위 instance를 조회하지 못했습니다.'),
        }))
      }
    }
  }

  return {
    response,
    designRoots,
    error,
    loading,
    reloadNonce,
    reload: () => setReloadNonce(v => v + 1),
    resultSearch,
    setResultSearch,
    resultQuery,
    setResultQuery,
    applySearchWithNextSelection,
    children,
    loadChildren,
  }
}
