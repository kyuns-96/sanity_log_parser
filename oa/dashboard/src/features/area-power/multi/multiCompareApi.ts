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
  tag: string
  shortLabel: string
  fullLabel: string
  originalLabel: string
  customName?: string
  cornerLabel: string
  isPor: boolean
  upload: Upload
  version?: AtlasVersion
  meta?: MultiCompareUploadMeta
  color: string
}

const VERSION_NAMES_KEY = 'designAtlas.multiCompare.versionNames'
export const MAX_CUSTOM_VERSION_NAME_LEN = 120

export function versionNameKey(
  version: Pick<AtlasVersion, 'id'> | undefined,
  upload?: Pick<Upload, 'id' | 'version_id'>,
): string {
  return version?.id || upload?.version_id || upload?.id || ''
}

export function loadCustomVersionNames(): Record<string, string> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(VERSION_NAMES_KEY) || 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof k !== 'string' || !k || typeof v !== 'string') continue
      const trimmed = v.trim().slice(0, MAX_CUSTOM_VERSION_NAME_LEN)
      if (trimmed) out[k] = trimmed
    }
    return out
  } catch {
    return {}
  }
}

export function saveCustomVersionNames(names: Record<string, string>) {
  try {
    const cleaned: Record<string, string> = {}
    for (const [k, v] of Object.entries(names)) {
      const trimmed = v.trim().slice(0, MAX_CUSTOM_VERSION_NAME_LEN)
      if (k && trimmed) cleaned[k] = trimmed
    }
    if (Object.keys(cleaned).length === 0) window.localStorage.removeItem(VERSION_NAMES_KEY)
    else window.localStorage.setItem(VERSION_NAMES_KEY, JSON.stringify(cleaned))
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
  const uploadIdsKey = uploadIds.join(',')

  useEffect(() => {
    setResultSearch('')
    setResultQuery({ offset: 0, search: '' })
  }, [uploadIdsKey])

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
    reload: () => setReloadNonce(v => v + 1),
    resultSearch,
    setResultSearch,
    resultQuery,
    setResultQuery,
    children,
    loadChildren,
  }
}
