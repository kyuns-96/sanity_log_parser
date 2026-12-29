import { useEffect, useRef, useState } from 'react'
import type { EditableBlockage, FloorplanScene, MacroOverride } from '../api/types'
import { runBrowserMiniDrc, type MiniDrcConfig, type MiniDrcReport } from './miniDrcEngine'

export const DEFAULT_MINI_DRC_CONFIG: MiniDrcConfig = {
  minChannelUm: 15,
  minBoundaryGapUm: 10,
  minHaloUm: 2,
  ioKeepoutUm: 10,
  respectBlockages: false,
  pdn: null,
}

export function useMiniDrcWorker(
  scene: FloorplanScene | null,
  overrides: Map<string, MacroOverride>,
  userBlockages: readonly EditableBlockage[],
  config: MiniDrcConfig,
  enabled = true,
): { report: MiniDrcReport | null; running: boolean } {
  const [report, setReport] = useState<MiniDrcReport | null>(null)
  const [running, setRunning] = useState(false)
  const workerRef = useRef<Worker | null>(null)
  const seqRef = useRef(0)

  useEffect(() => {
    if (typeof Worker === 'undefined') return
    try {
      const w = new Worker(new URL('./miniDrcWorker.ts', import.meta.url), { type: 'module' })
      workerRef.current = w
      w.onmessage = (ev: MessageEvent<{ seq: number; report: MiniDrcReport }>) => {
        if (ev.data.seq === seqRef.current) {
          setReport(ev.data.report)
          setRunning(false)
        }
      }
      return () => {
        w.terminate()
        workerRef.current = null
      }
    } catch {
      workerRef.current = null
      return undefined
    }
  }, [])

  useEffect(() => {
    if (!enabled || !scene) {
      setReport(null)
      setRunning(false)
      return
    }
    const seq = ++seqRef.current
    setRunning(true)
    const timer = window.setTimeout(() => {
      const payload = {
        scene,
        overrides: Array.from(overrides.values()),
        userBlockages: [...userBlockages],
        config,
      }
      if (workerRef.current) {
        workerRef.current.postMessage({ seq, payload })
      } else {
        const res = runBrowserMiniDrc(payload)
        if (seq === seqRef.current) {
          setReport(res)
          setRunning(false)
        }
      }
    }, 90)
    return () => window.clearTimeout(timer)
  }, [scene, overrides, userBlockages, config, enabled])

  return { report, running }
}
