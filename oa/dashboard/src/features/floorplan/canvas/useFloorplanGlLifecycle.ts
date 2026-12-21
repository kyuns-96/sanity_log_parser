import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

/**
 * Release active WebGL2 contexts and GPU VRAM buffers when a Floorplan tab sits
 * hidden, frozen (Edge Sleeping Tabs), or unattended, and recover cleanly from OS GPU
 * resets (`webglcontextlost`) or React `<Activity mode="hidden">` remounts.
 *
 * Avoids synchronous `WEBGL_lose_context.loseContext()` inside `beforeunload` /
 * non-persisted `pagehide` so browser teardown never stalls the shared GPU process.
 */

const HIDDEN_GPU_HIBERNATE_MS = 2 * 60 * 1000 // 2 minutes hidden
const IDLE_GPU_HIBERNATE_MS = 20 * 60 * 1000 // 20 minutes without user activity
const IDLE_CHECK_INTERVAL_MS = 60 * 1000 // 1 minute lightweight check while visible
const ACTIVITY_THROTTLE_MS = 5_000

export interface UseFloorplanGlLifecycleParams {
  isOffscreenCapture: boolean
  hasCellPack: boolean
  disposeAllGlRenderers: () => void
  cellGlCanvasRef: RefObject<HTMLCanvasElement | null>
  cellPaintCanvasRef?: RefObject<HTMLCanvasElement | null>
  pinGlCanvasRef: RefObject<HTMLCanvasElement | null>
  ctsGlCanvasRef: RefObject<HTMLCanvasElement | null>
  netRouteGlCanvasRef: RefObject<HTMLCanvasElement | null>
}

export interface FloorplanGlLifecycleState {
  glHibernated: boolean
  glCanvasEpoch: number
  wakeGlIfHibernated: () => Promise<void>
}

export function useFloorplanGlLifecycle({
  isOffscreenCapture,
  hasCellPack,
  disposeAllGlRenderers,
  cellGlCanvasRef,
  cellPaintCanvasRef,
  pinGlCanvasRef,
  ctsGlCanvasRef,
  netRouteGlCanvasRef,
}: UseFloorplanGlLifecycleParams): FloorplanGlLifecycleState {
  const [glHibernated, setGlHibernated] = useState<boolean>(
    () => !isOffscreenCapture && typeof document !== 'undefined' && document.visibilityState === 'hidden',
  )
  const [glCanvasEpoch, setGlCanvasEpoch] = useState(0)

  const hibernatedRef = useRef(glHibernated)
  hibernatedRef.current = glHibernated
  const disposeRef = useRef(disposeAllGlRenderers)
  disposeRef.current = disposeAllGlRenderers
  const hadEffectCleanupRef = useRef(false)
  const intentionalDisposeRef = useRef(false)
  const lastActivityTsRef = useRef(Date.now())

  const runDisposeSafely = useCallback(() => {
    intentionalDisposeRef.current = true
    try {
      disposeRef.current()
    } finally {
      setTimeout(() => { intentionalDisposeRef.current = false }, 0)
    }
  }, [])

  const enterHibernation = useCallback(() => {
    if (isOffscreenCapture || hibernatedRef.current) return
    hibernatedRef.current = true
    runDisposeSafely()
    setGlHibernated(true)
  }, [isOffscreenCapture, runDisposeSafely])

  const wakeFromHibernation = useCallback(() => {
    lastActivityTsRef.current = Date.now()
    if (!hibernatedRef.current) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !isOffscreenCapture) {
      return
    }
    hibernatedRef.current = false
    runDisposeSafely()
    setGlCanvasEpoch(prev => prev + 1)
    setGlHibernated(false)
  }, [isOffscreenCapture, runDisposeSafely])

  const wakeGlIfHibernated = useCallback(async () => {
    lastActivityTsRef.current = Date.now()
    if (!hibernatedRef.current) return
    hibernatedRef.current = false
    runDisposeSafely()
    setGlCanvasEpoch(prev => prev + 1)
    setGlHibernated(false)
    await new Promise<void>(resolve => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      } else {
        setTimeout(resolve, 16)
      }
    })
  }, [runDisposeSafely])

  // Unmount / React <Activity mode="hidden"> cleanup & remount epoch bump
  useEffect(() => {
    if (hadEffectCleanupRef.current) {
      hadEffectCleanupRef.current = false
      runDisposeSafely()
      setGlCanvasEpoch(prev => prev + 1)
    }
    return () => {
      hadEffectCleanupRef.current = true
      runDisposeSafely()
    }
  }, [runDisposeSafely])

  // Visibility, unattended-desktop idle timer, and browser shutdown/unload GPU release
  useEffect(() => {
    if (isOffscreenCapture || typeof window === 'undefined') return

    let hiddenTimer: ReturnType<typeof setTimeout> | null = null
    const clearHiddenTimer = () => {
      if (hiddenTimer !== null) {
        clearTimeout(hiddenTimer)
        hiddenTimer = null
      }
    }

    const scheduleHiddenHibernate = () => {
      clearHiddenTimer()
      if (hibernatedRef.current) return
      hiddenTimer = setTimeout(() => {
        hiddenTimer = null
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          enterHibernation()
        }
      }, HIDDEN_GPU_HIBERNATE_MS)
    }

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return
      if (document.visibilityState === 'hidden') {
        scheduleHiddenHibernate()
      } else {
        clearHiddenTimer()
        wakeFromHibernation()
      }
    }

    const onUserActivity = () => {
      const now = Date.now()
      if (hibernatedRef.current) {
        wakeFromHibernation()
        return
      }
      if (now - lastActivityTsRef.current >= ACTIVITY_THROTTLE_MS) {
        lastActivityTsRef.current = now
      }
    }

    const onFreeze = () => {
      clearHiddenTimer()
      enterHibernation()
    }

    const onPageHide = (event: PageTransitionEvent) => {
      clearHiddenTimer()
      if (event.persisted) {
        enterHibernation()
      }
    }

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      scheduleHiddenHibernate()
    }

    const idleInterval = setInterval(() => {
      if (hibernatedRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (Date.now() - lastActivityTsRef.current >= IDLE_GPU_HIBERNATE_MS) {
        enterHibernation()
      }
    }, IDLE_CHECK_INTERVAL_MS)

    document.addEventListener('visibilitychange', onVisibilityChange, { passive: true })
    document.addEventListener('freeze', onFreeze, { passive: true })
    window.addEventListener('pagehide', onPageHide, { passive: true })
    window.addEventListener('pointerdown', onUserActivity, { passive: true })
    window.addEventListener('pointermove', onUserActivity, { passive: true })
    window.addEventListener('wheel', onUserActivity, { passive: true })
    window.addEventListener('keydown', onUserActivity, { passive: true })
    window.addEventListener('focus', onUserActivity, { passive: true })

    return () => {
      clearHiddenTimer()
      clearInterval(idleInterval)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('freeze', onFreeze)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pointerdown', onUserActivity)
      window.removeEventListener('pointermove', onUserActivity)
      window.removeEventListener('wheel', onUserActivity)
      window.removeEventListener('keydown', onUserActivity)
      window.removeEventListener('focus', onUserActivity)
    }
  }, [isOffscreenCapture, enterHibernation, wakeFromHibernation])

  // Recover cleanly from OS / GPU driver resets (D3D11 TDR, overnight sleep/wake, RDP/VDI reconnect),
  // including overlay canvases (pin / cts / netRoute) mounted conditionally on demand.
  const attachedCanvasesRef = useRef<Set<HTMLCanvasElement>>(new Set())
  const prevCanvasTupleRef = useRef<[
    HTMLCanvasElement | null,
    HTMLCanvasElement | null,
    HTMLCanvasElement | null,
    HTMLCanvasElement | null,
    HTMLCanvasElement | null,
  ]>([null, null, null, null, null])
  const contextHandlersRef = useRef<{
    onContextLost: (event: Event) => void
    onContextRestored: (event: Event) => void
  } | null>(null)

  useEffect(() => {
    if (glHibernated || typeof window === 'undefined') {
      contextHandlersRef.current = null
      return
    }

    let restoreTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleRemount = (delayMs: number) => {
      if (restoreTimer !== null) clearTimeout(restoreTimer)
      restoreTimer = setTimeout(() => {
        restoreTimer = null
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !isOffscreenCapture) {
          enterHibernation()
          return
        }
        runDisposeSafely()
        setGlCanvasEpoch(prev => prev + 1)
      }, delayMs)
    }

    const isActiveCanvas = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLCanvasElement) || !target.isConnected) return false
      return (
        target === cellGlCanvasRef.current
        || (Boolean(cellPaintCanvasRef) && target === cellPaintCanvasRef?.current)
        || target === pinGlCanvasRef.current
        || target === ctsGlCanvasRef.current
        || target === netRouteGlCanvasRef.current
      )
    }

    const onContextLost = (event: Event) => {
      if (intentionalDisposeRef.current || !isActiveCanvas(event.currentTarget)) return
      event.preventDefault()
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !isOffscreenCapture) {
        enterHibernation()
        return
      }
      // Fallback remount in case the browser replaces the GPU process without firing webglcontextrestored
      scheduleRemount(350)
    }

    const onContextRestored = (event: Event) => {
      if (!isActiveCanvas(event.currentTarget)) return
      scheduleRemount(32)
    }

    contextHandlersRef.current = { onContextLost, onContextRestored }
    const attached = attachedCanvasesRef.current
    const c0 = cellGlCanvasRef.current
    const c1 = cellPaintCanvasRef?.current ?? null
    const c2 = pinGlCanvasRef.current
    const c3 = ctsGlCanvasRef.current
    const c4 = netRouteGlCanvasRef.current
    prevCanvasTupleRef.current = [c0, c1, c2, c3, c4]
    const current = [c0, c1, c2, c3, c4].filter((c): c is HTMLCanvasElement => c !== null)
    for (const c of current) {
      c.addEventListener('webglcontextlost', onContextLost)
      c.addEventListener('webglcontextrestored', onContextRestored)
      attached.add(c)
    }

    return () => {
      if (restoreTimer !== null) clearTimeout(restoreTimer)
      for (const c of attached) {
        c.removeEventListener('webglcontextlost', onContextLost)
        c.removeEventListener('webglcontextrestored', onContextRestored)
      }
      attached.clear()
      prevCanvasTupleRef.current = [null, null, null, null, null]
      contextHandlersRef.current = null
    }
  }, [glHibernated, glCanvasEpoch, hasCellPack, isOffscreenCapture, enterHibernation, runDisposeSafely, cellGlCanvasRef, cellPaintCanvasRef, pinGlCanvasRef, ctsGlCanvasRef, netRouteGlCanvasRef])

  // Keep context-loss listeners synced when conditional overlay canvases mount or unmount.
  // Fast 5-pointer equality guard avoids any Set/Array allocation during 60-120Hz pan/zoom frames.
  useEffect(() => {
    const handlers = contextHandlersRef.current
    if (!handlers || glHibernated) return
    const c0 = cellGlCanvasRef.current
    const c1 = cellPaintCanvasRef?.current ?? null
    const c2 = pinGlCanvasRef.current
    const c3 = ctsGlCanvasRef.current
    const c4 = netRouteGlCanvasRef.current
    const prev = prevCanvasTupleRef.current
    if (prev[0] === c0 && prev[1] === c1 && prev[2] === c2 && prev[3] === c3 && prev[4] === c4) {
      return
    }
    prevCanvasTupleRef.current = [c0, c1, c2, c3, c4]
    const attached = attachedCanvasesRef.current
    const currentSet = new Set<HTMLCanvasElement>()
    for (const c of prevCanvasTupleRef.current) {
      if (!c) continue
      currentSet.add(c)
      if (!attached.has(c)) {
        c.addEventListener('webglcontextlost', handlers.onContextLost)
        c.addEventListener('webglcontextrestored', handlers.onContextRestored)
        attached.add(c)
      }
    }
    for (const c of Array.from(attached)) {
      if (!currentSet.has(c)) {
        c.removeEventListener('webglcontextlost', handlers.onContextLost)
        c.removeEventListener('webglcontextrestored', handlers.onContextRestored)
        attached.delete(c)
      }
    }
  })

  return { glHibernated, glCanvasEpoch, wakeGlIfHibernated }
}
