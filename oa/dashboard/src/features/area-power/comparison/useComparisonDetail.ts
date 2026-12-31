import { useEffect, useRef, useState, type RefObject } from 'react'
import { detailSchema, request, type Auth, type ComparisonDetail } from '../api'
import type { ChildState } from '../HierarchyBrowser'
import { referenceRows } from './hierarchyUtils'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export function useComparisonDetail(auth: Auth, refreshVersion: number, observed: string, alive: RefObject<boolean>) {
  const { t } = useTranslation()
  const [comparisonId, setComparisonId] = useState('')
  const [detail, setDetail] = useState<ComparisonDetail | null>(null)
  const [designRoots, setDesignRoots] = useState<ReturnType<typeof referenceRows>>([])
  const [detailError, setDetailError] = useState('')
  const [detailRefresh, setDetailRefresh] = useState(0)
  const [detailLoading, setDetailLoading] = useState(false)
  const [resultSearch, setResultSearch] = useState('')
  const [resultQuery, setResultQuery] = useState({ offset: 0, search: '' })
  const [children, setChildren] = useState<Map<string, ChildState>>(() => new Map())
  const treeEpoch = useRef(0)
  const childAbort = useRef<AbortController | null>(null)
  const completedIdRef = useRef('')

  useEffect(() => {
    treeEpoch.current += 1
    childAbort.current?.abort()
    childAbort.current = new AbortController()
    setChildren(new Map())
  }, [comparisonId, detailRefresh, refreshVersion, resultQuery, observed])

  useEffect(() => {
    if (!comparisonId) {
      completedIdRef.current = ''
      setDetail(null)
      setDesignRoots([])
      setDetailError('')
      setDetailLoading(false)
      return
    }
    const controller = new AbortController()
    let timer: number | undefined
    const load = async () => {
      setDetailLoading(true)
      try {
        const path = `/comparisons/${encodeURIComponent(comparisonId)}`
        let running = false
        let value: ComparisonDetail | null = null
        // Skip redundant ?view=summary once an immutable comparison is confirmed completed.
        if (completedIdRef.current !== comparisonId) {
          value = await request(auth, `${path}?view=summary`, detailSchema, undefined, controller.signal)
          running = ['queued', 'pending', 'running'].includes(value.comparison.state)
          if (!running && value.comparison.state === 'completed') {
            completedIdRef.current = comparisonId
          }
        }
        if (!running) {
          const params = new URLSearchParams(observed)
          for (const [key, entry] of Object.entries({ view: 'hierarchy', offset: String(resultQuery.offset), limit: '200', search: resultQuery.search })) {
            params.set(key, entry)
          }
          if (!resultQuery.search) params.set('parent', '')
          value = await request(auth, `${path}?${params}`, detailSchema, undefined, controller.signal)
        }
        if (controller.signal.aborted || !value) return
        setDetail(value)
        if (!resultQuery.search && value.comparison.payload.result_format === 'hierarchy-reference-v1') {
          setDesignRoots(referenceRows(value))
        }
        setDetailError('')
        if (['queued', 'pending', 'running'].includes(value.comparison.state)) {
          timer = window.setTimeout(() => void load(), 2500)
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setDetail(null)
          setDetailError(cause instanceof Error ? cause.message : i18n.t('비교 결과를 조회하지 못했습니다.'))
        }
      } finally {
        if (!controller.signal.aborted) setDetailLoading(false)
      }
    }
    void load()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [auth, comparisonId, detailRefresh, refreshVersion, resultQuery, observed])

  async function loadChildren(key: string, offset: number) {
    const epoch = treeEpoch.current
    const id = comparisonId
    const signal = childAbort.current?.signal
    const update = (change: (state: ChildState) => ChildState) => setChildren(map => {
      if (epoch !== treeEpoch.current) return map
      const state = map.get(key) || { rows: [], total: 0, loading: false, error: '' }
      return new Map(map).set(key, change(state))
    })
    update(state => ({ ...state, loading: true, error: '' }))
    try {
      const params = new URLSearchParams(observed)
      for (const [name, value] of Object.entries({ view: 'hierarchy', parent: key, offset: String(offset), limit: '500' })) {
        params.set(name, value)
      }
      const value = await request(auth, `/comparisons/${encodeURIComponent(id)}?${params}`, detailSchema, undefined, signal)
      if (!alive.current || signal?.aborted) return
      update(state => ({
        rows: [...state.rows.slice(0, offset), ...referenceRows(value)],
        total: value.result_page?.total_groups ?? 0,
        hidden: value.result_page?.hidden_groups ?? 0,
        loading: false,
        error: '',
      }))
    } catch (cause) {
      if (alive.current && !signal?.aborted) {
        update(state => ({ ...state, loading: false, error: cause instanceof Error ? cause.message : t('하위 instance를 조회하지 못했습니다.') }))
      }
    }
  }

  function openComparison(id: string) {
    completedIdRef.current = ''
    setDetail(null)
    setDesignRoots([])
    setDetailError('')
    setResultSearch('')
    setResultQuery({ offset: 0, search: '' })
    setComparisonId(id)
    setDetailRefresh(value => value + 1)
  }

  function closeComparison() {
    completedIdRef.current = ''
    setComparisonId('')
    setDetail(null)
    setDesignRoots([])
    setDetailError('')
  }

  return {
    comparisonId,
    detail,
    designRoots,
    detailError,
    detailLoading,
    detailRefresh,
    setDetailRefresh,
    resultSearch,
    setResultSearch,
    resultQuery,
    setResultQuery,
    children,
    loadChildren,
    openComparison,
    closeComparison,
  }
}
