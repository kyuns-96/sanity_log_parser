import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CircuitSearchItem, SchematicCone, SchematicNode } from './schematicTypes'

export interface UseSchematicConeControlsOptions<TDir extends string> {
  initialTarget?: string
  initialDirection: TDir
  initialLoading?: boolean
  searchEnabled?: boolean
  debounceMs?: number
  searchFn?: (query: string, signal: AbortSignal) => Promise<CircuitSearchItem[]>
}

export function expandExistingConeNodeIds(
  cone: SchematicCone | null,
  includeCollapsedMembers = true,
): string[] {
  if (!cone) return []
  const ids: string[] = []
  for (const n of cone.nodes) {
    if (n.id.startsWith('C:')) {
      if (includeCollapsedMembers && n.collapsed_members?.length) {
        for (const m of n.collapsed_members) ids.push(m.id)
      }
    } else {
      ids.push(n.id)
    }
  }
  return ids
}

export function useSchematicConeControls<TDir extends string>(
  opts: UseSchematicConeControlsOptions<TDir>,
) {
  const {
    initialTarget = '',
    initialDirection,
    initialLoading = false,
    searchEnabled = true,
    debounceMs = 175,
    searchFn,
  } = opts

  const [targetInput, setTargetInput] = useState(initialTarget)
  const [direction, setDirection] = useState<TDir>(initialDirection)
  const [collapseBuffers, setCollapseBuffers] = useState(true)
  const [foldModules, setFoldModules] = useState(true)
  const [cone, setCone] = useState<SchematicCone | null>(null)
  const [loading, setLoading] = useState(initialLoading)
  const [error, setError] = useState('')
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; tick: number } | null>(null)
  const [searchHits, setSearchHits] = useState<CircuitSearchItem[]>([])
  const [showSearchHits, setShowSearchHits] = useState(false)

  const blurTimerRef = useRef<number | null>(null)
  const searchFnRef = useRef(searchFn)
  searchFnRef.current = searchFn

  const requestFocusNode = useCallback((nodeId: string) => {
    setFocusRequest(prev => ({ nodeId, tick: (prev?.tick || 0) + 1 }))
  }, [])

  const openSearchHits = useCallback(() => {
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current)
      blurTimerRef.current = null
    }
    setShowSearchHits(true)
  }, [])

  const closeSearchHitsSoon = useCallback(() => {
    if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current)
    blurTimerRef.current = window.setTimeout(() => {
      blurTimerRef.current = null
      setShowSearchHits(false)
    }, 180)
  }, [])

  useEffect(() => {
    return () => {
      if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const q = targetInput.trim()
    if (!showSearchHits || !searchEnabled || q.length < 2 || !searchFnRef.current) {
      setSearchHits([])
      return
    }
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => {
      const fn = searchFnRef.current
      if (!fn) return
      fn(q, ctrl.signal)
        .then(items => {
          if (!ctrl.signal.aborted) setSearchHits(items || [])
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setSearchHits([])
        })
    }, debounceMs)
    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [targetInput, showSearchHits, searchEnabled, debounceMs])

  const selectedNode = useMemo<SchematicNode | null>(
    () => cone?.nodes.find(n => n.id === selectedNodeId) ?? null,
    [cone, selectedNodeId],
  )

  return {
    targetInput,
    setTargetInput,
    direction,
    setDirection,
    collapseBuffers,
    setCollapseBuffers,
    foldModules,
    setFoldModules,
    cone,
    setCone,
    loading,
    setLoading,
    error,
    setError,
    selectedNodeId,
    setSelectedNodeId,
    selectedNode,
    focusRequest,
    requestFocusNode,
    searchHits,
    setSearchHits,
    showSearchHits,
    setShowSearchHits,
    openSearchHits,
    closeSearchHitsSoon,
  }
}
