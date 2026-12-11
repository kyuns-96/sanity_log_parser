import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

/**
 * Release active WebGL2 contexts and GPU VRAM buffers when a Floorplan tab sits
 * hidden or unattended (e.g., left open overnight before corporate browser
 * auto-close), on page unload/freeze, and recover cleanly from OS GPU resets
 * (`webglcontextlost`) or React `<Activity mode="hidden">` remounts.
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
  const lastActivityTsRef = useRef(Date.now())

  const enterHibernation = useCallback(() => {
    if (isOffscreenCapture || hibernatedRef.current) return
    hibernatedRef.current = true
    disposeRef.current()
    setGlHibernated(true)
  }, [isOffscreenCapture])

  const wakeFromHibernation = useCallback(() => {
    lastActivityTsRef.current = Date.now()
    if (!hibernatedRef.current) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !isOffscreenCapture) {
      return
    }
    hibernatedRef.current = false
    disposeRef.current()
    setGlCanvasEpoch(prev => prev + 1)
    setGlHibernated(false)
  }, [isOffscreenCapture])

  const wakeGlIfHibernated = useCallback(async () => {
    lastActivityTsRef.current = Date.now()
    if (!hibernatedRef.current) return
    hibernatedRef.current = false
    disposeRef.current()
    setGlCanvasEpoch(prev => prev + 1)
    setGlHibernated(false)
    await new Promise<void>(resolve => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      } else {
        setTimeout(resolve, 16)
      }
    })
  }, [])

  // Unmount / React <Activity mode="hidden"> cleanup & remount epoch bump
  useEffect(() => {
    if (hadEffectCleanupRef.current) {
      hadEffectCleanupRef.current = false
      disposeRef.current()
      setGlCanvasEpoch(prev => prev + 1)
    }
    return () => {
      hadEffectCleanupRef.current = true
      disposeRef.current()
    }
  }, [])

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

    const onUnloadLike = () => {
      clearHiddenTimer()
      disposeRef.current()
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
    document.addEventListener('freeze', onUnloadLike, { passive: true })
    window.addEventListener('pagehide', onUnloadLike, { passive: true })
    window.addEventListener('beforeunload', onUnloadLike, { passive: true })
    window.addEventListener('pointerdown', onUserActivity, { passive: true })
    window.addEventListener('pointermove', onUserActivity, { passive: true })
    window.addEventListener('wheel', onUserActivity, { passive: true })
    window.addEventListener('keydown', onUserActivity, { passive: true })
    window.addEventListener('focus', onUserActivity, { passive: true })

    return () => {
      clearHiddenTimer()
      clearInterval(idleInterval)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('freeze', onUnloadLike)
      window.removeEventListener('pagehide', onUnloadLike)
      window.removeEventListener('beforeunload', onUnloadLike)
      window.removeEventListener('pointerdown', onUserActivity)
      window.removeEventListener('pointermove', onUserActivity)
      window.removeEventListener('wheel', onUserActivity)
      window.removeEventListener('keydown', onUserActivity)
      window.removeEventListener('focus', onUserActivity)
    }
  }, [isOffscreenCapture, enterHibernation, wakeFromHibernation])

  // Recover cleanly from OS / GPU driver resets (D3D11 TDR, overnight sleep/wake, RDP/VDI reconnect)
  useEffect(() => {
    if (glHibernated || typeof window === 'undefined') return
    const canvases = [
      cellGlCanvasRef.current,
      pinGlCanvasRef.current,
      ctsGlCanvasRef.current,
      netRouteGlCanvasRef.current,
    ].filter((c): c is HTMLCanvasElement => c !== null)
    if (!canvases.length) return

    let restoreTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleRemount = (delayMs: number) => {
      if (restoreTimer !== null) clearTimeout(restoreTimer)
      restoreTimer = setTimeout(() => {
        restoreTimer = null
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !isOffscreenCapture) {
          enterHibernation()
          return
        }
        disposeRef.current()
        setGlCanvasEpoch(prev => prev + 1)
      }, delayMs)
    }

    const onContextLost = (event: Event) => {
      event.preventDefault()
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !isOffscreenCapture) {
        enterHibernation()
        return
      }
      // Fallback remount in case the browser replaces the GPU process without firing webglcontextrestored
      scheduleRemount(350)
    }

    const onContextRestored = () => {
      scheduleRemount(32)
    }

    for (const c of canvases) {
      c.addEventListener('webglcontextlost', onContextLost)
      c.addEventListener('webglcontextrestored', onContextRestored)
    }
    return () => {
      if (restoreTimer !== null) clearTimeout(restoreTimer)
      for (const c of canvases) {
        c.removeEventListener('webglcontextlost', onContextLost)
        c.removeEventListener('webglcontextrestored', onContextRestored)
      }
    }
  }, [glHibernated, glCanvasEpoch, hasCellPack, isOffscreenCapture, enterHibernation, cellGlCanvasRef, pinGlCanvasRef, ctsGlCanvasRef, netRouteGlCanvasRef])

  return { glHibernated, glCanvasEpoch, wakeGlIfHibernated }
}
