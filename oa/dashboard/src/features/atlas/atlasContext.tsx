import type { ProcessDefinition } from '@/features/access/accessApi'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, ReactNode, SetStateAction } from 'react'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { appUrl } from '@/lib/appUrl'
import { hasPendingPostLoginRestore } from '@/lib/postLoginReturn'
import i18n from '@/lib/i18n'
export { findProjectTopBlock, isExplicitTopBlock, isProjectTopBlock, sortProjectBlocks } from './topBlock'

export type AtlasScope = { projectId: string; blockId: string; versionId: string }
export type AtlasPor = { revision: number; version_id: string | null; assigned_by?: { id?: string; name?: string } | null; assigned_at?: string | null }
export type AtlasVersion = { id: string; project_id: string; block_id: string; source_namespace: string; net_ver: string; revision: string; layout: 'PRE' | 'POST'; eco_num?: string | null; ecos: (string | null)[]; declared_ecos?: (string | null)[]; source_pre_id: string | null; previous_version_id?: string | null; area_id?: string | null }
export type AtlasBlock = { id: string; name: string; versions: AtlasVersion[]; area_id?: string | null; por?: AtlasPor }
export type AtlasProject = { id: string; process?: string | null; status?: 'active' | 'completed'; name: string; description?: string; top_block_id?: string | null; hidden?: boolean; hidden_reason?: string; can_write: boolean; blocks: AtlasBlock[]; area_id?: string | null }
export type AtlasFavoriteBlock = { project_id: string; block_id: string }
export type AtlasProjectPreferences = {
  favorite_project_ids: string[]
  favorite_blocks: AtlasFavoriteBlock[]
  default_project_id: string | null
  revision: number
  updated_at?: string | null
}
export type UnboundArea = { id: string; project_id?: string | null; block_id?: string | null; payload?: Record<string, unknown>; name?: string }
export type AtlasCatalog = {
  processes?: ProcessDefinition[]
  product: string
  local_mode: boolean
  can_manage_catalog: boolean
  area_enabled: boolean
  area_status?: string
  area_error?: string
  projects: AtlasProject[]
  project_preferences?: AtlasProjectPreferences
  unbound_area?: { projects: UnboundArea[]; blocks: UnboundArea[]; versions: UnboundArea[] }
  bindable_area?: { projects: UnboundArea[]; blocks: UnboundArea[]; versions: UnboundArea[] }
}
export type AreaScope = { project_id: string; block_id: string | null; version_id: string | null; area_project_id: string; area_block_id: string | null; area_version_id: string | null }
export type AtlasContextValue = {
  catalog: AtlasCatalog | null
  scope: AtlasScope
  routeSearch: string
  loading: boolean
  error: string
  includeHidden: boolean
  setIncludeHidden: (value: boolean) => void
  project?: AtlasProject
  block?: AtlasBlock
  version?: AtlasVersion
  netVer: string
  areaScope: AreaScope | null
  projectPreferences: AtlasProjectPreferences
  favoriteProjectIds: string[]
  defaultProjectId: string | null
  savingProjectPreferences: boolean
  saveProjectPreferences: (next: { favoriteProjectIds: string[]; defaultProjectId: string | null; favoriteBlocks?: AtlasFavoriteBlock[] }) => Promise<AtlasProjectPreferences>
  toggleFavoriteProject: (projectId: string) => Promise<{ starred: boolean; isDefault: boolean }>
  setDefaultFocusProject: (projectId: string | null) => Promise<void>
  setFavorite: (projectId: string, blockId: string | null, favorite: boolean) => Promise<void>
  reload: () => Promise<void>
  selectScope: (scope: AtlasScope) => Promise<void>
  selectNetVer: (netVer: string) => Promise<void>
  href: (path: string) => string
  replaceRoute: (href: string) => void
}

export const EMPTY_PROJECT_PREFERENCES: AtlasProjectPreferences = {
  favorite_project_ids: [],
  favorite_blocks: [],
  default_project_id: null,
  revision: 0,
  updated_at: null,
}

export function normalizeProjectPreferences(
  prefs?: Partial<AtlasProjectPreferences> | null,
  validProjectIds?: Set<string> | null,
): AtlasProjectPreferences {
  const seen = new Set<string>()
  const favs: string[] = []
  for (const rawId of prefs?.favorite_project_ids || []) {
    if (!rawId || seen.has(rawId)) continue
    if (validProjectIds && !validProjectIds.has(rawId)) continue
    seen.add(rawId)
    favs.push(rawId)
  }
  let defaultId = prefs?.default_project_id || null
  if (defaultId && validProjectIds && !validProjectIds.has(defaultId)) {
    defaultId = null
  }
  if (defaultId && !seen.has(defaultId)) {
    favs.push(defaultId)
  }
  return {
    favorite_project_ids: favs,
    default_project_id: defaultId,
    favorite_blocks: (prefs?.favorite_blocks || []).filter(row => !validProjectIds || validProjectIds.has(row.project_id)),
    revision: typeof prefs?.revision === 'number' ? prefs.revision : 0,
    updated_at: prefs?.updated_at ?? null,
  }
}

export function sortProjectsByPreferences<T extends { id: string }>(
  projects: readonly T[],
  prefs?: Pick<AtlasProjectPreferences, 'favorite_project_ids' | 'default_project_id'> | null,
): T[] {
  if (!projects.length || !prefs) return [...projects]
  const defaultId = prefs.default_project_id || null
  const favRank = new Map<string, number>()
  for (const id of prefs.favorite_project_ids || []) {
    if (!favRank.has(id)) favRank.set(id, favRank.size)
  }
  if (!defaultId && favRank.size === 0) return [...projects]
  return projects
    .map((project, index) => ({ project, index }))
    .sort((a, b) => {
      const aDefault = defaultId !== null && a.project.id === defaultId
      const bDefault = defaultId !== null && b.project.id === defaultId
      if (aDefault !== bDefault) return aDefault ? -1 : 1
      const aFav = favRank.get(a.project.id)
      const bFav = favRank.get(b.project.id)
      if (aFav !== undefined && bFav !== undefined) return aFav - bFav
      if (aFav !== undefined) return -1
      if (bFav !== undefined) return 1
      return a.index - b.index
    })
    .map(entry => entry.project)
}

export function formatProjectOptionLabel(
  project: { id: string; name: string },
  prefs?: Pick<AtlasProjectPreferences, 'favorite_project_ids' | 'default_project_id'> | null,
): string {
  if (prefs?.default_project_id === project.id) return i18n.t('★ {{name}} (기본)', { name: project.name })
  if (prefs?.favorite_project_ids?.includes(project.id)) return `★ ${project.name}`
  return project.name
}

const AtlasContext = createContext<AtlasContextValue | null>(null)
export const useAtlas = () => useContext(AtlasContext)

const EMPTY_PROJECTS: AtlasProject[] = []

export function useAtlasScopedProject() {
  const atlas = useAtlas()!
  const projects = atlas.catalog?.projects || EMPTY_PROJECTS
  const scopedValidId = atlas.scope.projectId && projects.some(p => p.id === atlas.scope.projectId) ? atlas.scope.projectId : ''
  const fallbackId = scopedValidId || atlas.defaultProjectId || projects[0]?.id || ''
  const [projectId, setLocalProjectId] = useState(() => atlas.scope.projectId || fallbackId)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  useEffect(() => {
    if (atlas.scope.projectId && projects.some(p => p.id === atlas.scope.projectId)) {
      setLocalProjectId(atlas.scope.projectId)
    }
  }, [atlas.scope.projectId, projects])
  useEffect(() => {
    if ((!projectId || (projects.length > 0 && !projects.some(p => p.id === projectId))) && fallbackId) {
      setLocalProjectId(fallbackId)
    }
  }, [fallbackId, projects, projectId])
  const setProjectId = useCallback<Dispatch<SetStateAction<string>>>(
    next => {
      const resolved = typeof next === 'function' ? next(projectIdRef.current) : next
      projectIdRef.current = resolved
      setLocalProjectId(resolved)
      if (resolved && resolved !== atlas.scope.projectId) {
        void atlas.selectScope({ projectId: resolved, blockId: '', versionId: '' }).catch(() => undefined)
      }
    },
    [atlas.scope.projectId, atlas.selectScope],
  )
  const project = projects.find(p => p.id === projectId)
  const areaProjectId = project?.area_id || ''
  return { atlas, projects, projectId, setProjectId, project, areaProjectId }
}

export function AtlasProvider({ routeSearch, replaceRoute, children }: { routeSearch: string; replaceRoute: (href: string) => void; children: ReactNode }) {
  const auth = useDashboardAuth(true)
  const navigate = useDashboardNavigation()
  const [rawCatalog, setRawCatalog] = useState<AtlasCatalog | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [includeHidden, setIncludeHidden] = useState(false)
  const [netSelection, setNetSelection] = useState({ projectId: '', blockId: '', netVer: '' })
  const [savingProjectPreferences, setSavingProjectPreferences] = useState(false)
  const catalogRequest = useRef<AbortController | null>(null)
  const userClearedScopeRef = useRef(false)
  const prefsQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const prefsSeqRef = useRef(0)
  const prefsInFlightRef = useRef(0)
  const latestPrefsRef = useRef<AtlasProjectPreferences>(EMPTY_PROJECT_PREFERENCES)
  const lastConfirmedPrefsRef = useRef<AtlasProjectPreferences>(EMPTY_PROJECT_PREFERENCES)
  const sessionKey = auth.session && (auth.session.auth_method === 'local_token' || auth.session.authorization_ready === true)
    ? `${auth.session.auth_method}:${auth.session.user_id}` : ''

  useEffect(() => {
    userClearedScopeRef.current = false
    prefsSeqRef.current += 1
    latestPrefsRef.current = EMPTY_PROJECT_PREFERENCES
    lastConfirmedPrefsRef.current = EMPTY_PROJECT_PREFERENCES
  }, [sessionKey])

  const reload = useCallback(async () => {
    catalogRequest.current?.abort()
    if (!sessionKey) {
      setRawCatalog(null)
      setLoading(false)
      setError('')
      latestPrefsRef.current = EMPTY_PROJECT_PREFERENCES
      lastConfirmedPrefsRef.current = EMPTY_PROJECT_PREFERENCES
      return
    }
    const controller = new AbortController()
    catalogRequest.current = controller
    setLoading(true)
    try {
      const path = includeHidden ? '/api/atlas/catalog?include_hidden=true' : '/api/atlas/catalog'
      const value = await auth.request<AtlasCatalog>(path, undefined, false, controller.signal)
      if (!controller.signal.aborted) {
        const validIds = new Set(value.projects.map(item => item.id))
        const normalized = normalizeProjectPreferences(value.project_preferences, validIds)
        lastConfirmedPrefsRef.current = normalized
        if (prefsInFlightRef.current === 0) {
          latestPrefsRef.current = normalized
          setRawCatalog({ ...value, project_preferences: normalized })
        } else {
          setRawCatalog({ ...value, project_preferences: normalizeProjectPreferences(latestPrefsRef.current, validIds) })
        }
        setError('')
      }
    } catch (cause) {
      if (!controller.signal.aborted) { setRawCatalog(null); setError(cause instanceof Error ? cause.message : i18n.t('공통 카탈로그를 불러오지 못했습니다.')); throw cause }
    } finally { if (!controller.signal.aborted) setLoading(false) }
  }, [auth.request, sessionKey, includeHidden])

  useEffect(() => {
    setRawCatalog(null)
    void reload().catch(() => undefined)
    return () => catalogRequest.current?.abort()
  }, [reload])

  const projectPreferences = useMemo<AtlasProjectPreferences>(() => {
    if (!rawCatalog) return EMPTY_PROJECT_PREFERENCES
    const validIds = new Set(rawCatalog.projects.map(item => item.id))
    return normalizeProjectPreferences(rawCatalog.project_preferences, validIds)
  }, [rawCatalog])

  const catalog = useMemo<AtlasCatalog | null>(() => {
    if (!rawCatalog) return null
    return {
      ...rawCatalog,
      projects: sortProjectsByPreferences(rawCatalog.projects, projectPreferences),
      project_preferences: projectPreferences,
    }
  }, [rawCatalog, projectPreferences])

  const favoriteProjectIds = projectPreferences.favorite_project_ids
  const defaultProjectId = projectPreferences.default_project_id

  const params = new URLSearchParams(routeSearch)
  const scope = { projectId: params.get('project') || '', blockId: params.get('block') || '', versionId: params.get('version') || '' }
  const project = catalog?.projects.find(item => item.id === scope.projectId)
  const block = project?.blocks.find(item => item.id === scope.blockId)
  const version = block?.versions.find(item => item.id === scope.versionId)
  const netVer = version?.net_ver ?? (netSelection.projectId === scope.projectId && netSelection.blockId === scope.blockId && block?.versions.some(item => item.net_ver === netSelection.netVer) ? netSelection.netVer : '')

  useEffect(() => {
    if (!catalog || scope.projectId || !defaultProjectId || userClearedScopeRef.current) return
    const currentParams = new URLSearchParams(routeSearch)
    if (currentParams.get('page') === 'admin') return
    if (currentParams.has('share') || hasPendingPostLoginRestore()) return
    if (!catalog.projects.some(item => item.id === defaultProjectId)) return
    const target = new URL(location.href)
    if (target.searchParams.get('project') || target.searchParams.has('share')) return
    target.searchParams.set('project', defaultProjectId)
    try {
      replaceRoute(target.pathname + target.search)
    } catch {
      // Ignore if a route transition is already in flight.
    }
  }, [catalog, scope.projectId, defaultProjectId, routeSearch, replaceRoute])

  useEffect(() => {
    if (version) setNetSelection({ projectId: scope.projectId, blockId: scope.blockId, netVer: version.net_ver })
  }, [scope.projectId, scope.blockId, version?.id, version?.net_ver])

  const areaScope = useMemo<AreaScope | null>(() => {
    if (!project?.area_id || scope.blockId && !block?.area_id || scope.versionId && !version?.area_id) return null
    return { project_id: project.id, block_id: block?.id || null, version_id: version?.id || null, area_project_id: project.area_id, area_block_id: block?.area_id || null, area_version_id: version?.area_id || null }
  }, [project, block, version, scope.blockId, scope.versionId])

  const href = useCallback((path: string) => {
    const target = new URL(appUrl(path), location.origin)
    for (const [key, value] of Object.entries({ project: scope.projectId, block: scope.blockId, version: scope.versionId })) {
      if (value) target.searchParams.set(key, value); else target.searchParams.delete(key)
    }
    return target.pathname + target.search
  }, [scope.projectId, scope.blockId, scope.versionId])

  const selectScope = useCallback(async (next: AtlasScope) => {
    userClearedScopeRef.current = !next.projectId
    if (next.projectId !== scope.projectId || next.blockId !== scope.blockId) setNetSelection({ projectId: '', blockId: '', netVer: '' })
    const target = new URL(location.href)
    for (const [key, value] of Object.entries({ project: next.projectId, block: next.blockId, version: next.versionId })) {
      if (value) target.searchParams.set(key, value); else target.searchParams.delete(key)
    }
    for (const key of ['review', 'item', 'eco', 'snapshot']) target.searchParams.delete(key)
    if (!next.blockId) target.searchParams.delete('tab')
    if (next.projectId !== scope.projectId) target.searchParams.delete('tracking_mail')
    await navigate(target.pathname + target.search, auth.session?.user_id)
  }, [navigate, auth.session?.user_id, scope.projectId, scope.blockId])

  const selectNetVer = useCallback(async (next: string) => {
    setNetSelection({ projectId: scope.projectId, blockId: scope.blockId, netVer: next })
    await selectScope({ projectId: scope.projectId, blockId: scope.blockId, versionId: '' })
  }, [selectScope, scope.projectId, scope.blockId])

  const saveProjectPreferences = useCallback((next: { favoriteProjectIds: string[]; defaultProjectId: string | null; favoriteBlocks?: AtlasFavoriteBlock[] }) => {
    const validIds = rawCatalog ? new Set(rawCatalog.projects.map(item => item.id)) : null
    const optimistic = normalizeProjectPreferences(
      {
        favorite_project_ids: next.favoriteProjectIds,
        default_project_id: next.defaultProjectId,
        favorite_blocks: next.favoriteBlocks ?? latestPrefsRef.current.favorite_blocks,
        revision: latestPrefsRef.current.revision,
        updated_at: latestPrefsRef.current.updated_at,
      },
      validIds,
    )
    if (optimistic.default_project_id) {
      userClearedScopeRef.current = false
    }
    const seq = ++prefsSeqRef.current
    latestPrefsRef.current = optimistic
    setRawCatalog(prev => (prev ? { ...prev, project_preferences: optimistic } : prev))
    prefsInFlightRef.current += 1
    setSavingProjectPreferences(true)

    const run = prefsQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          const saved = await auth.request<AtlasProjectPreferences>('/api/atlas/preferences/projects', {
            favorite_project_ids: optimistic.favorite_project_ids,
            default_project_id: optimistic.default_project_id,
            favorite_blocks: optimistic.favorite_blocks,
          })
          lastConfirmedPrefsRef.current = saved
          if (seq === prefsSeqRef.current) {
            latestPrefsRef.current = saved
            setRawCatalog(prev => {
              if (!prev) return prev
              const ids = new Set(prev.projects.map(item => item.id))
              return { ...prev, project_preferences: normalizeProjectPreferences(saved, ids) }
            })
          }
          return saved
        } catch (cause) {
          if (seq === prefsSeqRef.current) {
            const rollback = lastConfirmedPrefsRef.current
            latestPrefsRef.current = rollback
            setRawCatalog(prev => {
              if (!prev) return prev
              const ids = new Set(prev.projects.map(item => item.id))
              return { ...prev, project_preferences: normalizeProjectPreferences(rollback, ids) }
            })
          }
          throw cause
        } finally {
          prefsInFlightRef.current = Math.max(0, prefsInFlightRef.current - 1)
          if (prefsInFlightRef.current === 0) setSavingProjectPreferences(false)
        }
      })
    prefsQueueRef.current = run
    return run
  }, [auth.request, rawCatalog])

  const toggleFavoriteProject = useCallback(async (projectId: string) => {
    const current = latestPrefsRef.current
    const isStarred = current.favorite_project_ids.includes(projectId)
    let nextFavorites: string[]
    let nextDefault: string | null
    if (isStarred) {
      nextFavorites = current.favorite_project_ids.filter(id => id !== projectId)
      nextDefault = current.default_project_id === projectId ? null : current.default_project_id
    } else {
      nextFavorites = [...current.favorite_project_ids, projectId]
      nextDefault = current.default_project_id ?? projectId
    }
    const saved = await saveProjectPreferences({
      favoriteProjectIds: nextFavorites,
      defaultProjectId: nextDefault,
    })
    return {
      starred: saved.favorite_project_ids.includes(projectId),
      isDefault: saved.default_project_id === projectId,
    }
  }, [saveProjectPreferences])

  const setDefaultFocusProject = useCallback(async (projectId: string | null) => {
    const current = latestPrefsRef.current
    const nextFavorites = projectId && !current.favorite_project_ids.includes(projectId)
      ? [...current.favorite_project_ids, projectId]
      : current.favorite_project_ids
    await saveProjectPreferences({
      favoriteProjectIds: nextFavorites,
      defaultProjectId: projectId,
    })
  }, [saveProjectPreferences])

  // Idempotent: a block when blockId is given, otherwise the project.
  const setFavorite = useCallback(async (projectId: string, blockId: string | null, favorite: boolean) => {
    const current = latestPrefsRef.current
    if (!blockId) {
      if (current.favorite_project_ids.includes(projectId) !== favorite) await toggleFavoriteProject(projectId)
      return
    }
    const others = current.favorite_blocks.filter(row => row.project_id !== projectId || row.block_id !== blockId)
    if ((others.length < current.favorite_blocks.length) === favorite) return
    await saveProjectPreferences({
      favoriteProjectIds: current.favorite_project_ids,
      defaultProjectId: current.default_project_id,
      favoriteBlocks: favorite ? [...others, { project_id: projectId, block_id: blockId }] : others,
    })
  }, [saveProjectPreferences, toggleFavoriteProject])

  return (
    <AtlasContext
      value={{
        catalog,
        scope,
        routeSearch,
        includeHidden,
        setIncludeHidden,
        project,
        block,
        version,
        netVer,
        areaScope,
        projectPreferences,
        favoriteProjectIds,
        defaultProjectId,
        savingProjectPreferences,
        saveProjectPreferences,
        toggleFavoriteProject,
        setDefaultFocusProject,
        setFavorite,
        loading,
        error,
        reload,
        selectScope,
        selectNetVer,
        href,
        replaceRoute,
      }}
    >
      {children}
    </AtlasContext>
  )
}
