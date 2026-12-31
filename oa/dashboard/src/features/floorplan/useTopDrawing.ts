import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { floorplanRequest } from './floorplanApi'
import {
  describeDrawing,
  drawingDigest,
  editDrawing,
  indexDrawing,
  startDrawing,
  type DrawingCommand,
  type DrawingState,
  type TopDrawing,
  type TopDrawingUpload,
} from './topDrawing'
import type { TopFloorplanPlan } from './topFloorplan'
import { parseTopVisioFile, type AuthRequestFn } from './topVisio'
import i18n from '@/lib/i18n'

const MAX_UNDO = 60

export interface TopDrawingSession {
  drawing: TopDrawing
  state: DrawingState
  /** File details, known only right after an import. */
  upload: TopDrawingUpload | null
  canUndo: boolean
  readingPage: boolean
  change: (next: TopDrawing) => void
  undo: () => void
  changePage: (index: number) => void
}

/** The drawing being sorted. It stays here when the view closes, until another file or plan is opened. */
export function useTopDrawing({ plan, authRequest, areaProjectId, onPlanDrawing, onError }: {
  plan: TopFloorplanPlan | null
  authRequest: AuthRequestFn
  areaProjectId: string
  onPlanDrawing: (planId: string, drawing: TopDrawing | null) => void
  onError?: (msg: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [drawing, setDrawing] = useState<TopDrawing | null>(null)
  const [upload, setUpload] = useState<TopDrawingUpload | null>(null)
  const [past, setPast] = useState<TopDrawing[]>([])
  const [readingPage, setReadingPage] = useState(false)
  const fileRef = useRef('')
  /** Always the newest drawing, so several AI commands in one go build on each other. */
  const drawingRef = useRef<TopDrawing | null>(null)
  const show = useCallback((next: TopDrawing | null) => {
    drawingRef.current = next
    setDrawing(next)
  }, [])

  const start = useCallback((next: TopDrawingUpload, fileBase64: string) => {
    fileRef.current = fileBase64
    setUpload(next)
    show(startDrawing(next))
    setPast([])
    setOpen(true)
  }, [show])

  const change = useCallback((next: TopDrawing) => {
    const before = drawingRef.current
    if (before) setPast(p => [...p.slice(-(MAX_UNDO - 1)), before])
    show(next)
  }, [show])

  const undo = useCallback(() => {
    if (past.length === 0) return
    show(past[past.length - 1])
    setPast(past.slice(0, -1))
  }, [past, show])

  const changePage = useCallback(async (index: number) => {
    if (!upload) return false
    setReadingPage(true)
    try {
      const res = await parseTopVisioFile({ authRequest, areaProjectId, filename: upload.source, contentBase64: fileRef.current, pageIndex: index })
      if (res.drawing) {
        start(res.drawing, fileRef.current)
        return true
      }
      onError?.(i18n.t('이 페이지는 Design Atlas가 내보낸 도면입니다. Visio 가져오기에서 다시 열어 주세요.'))
    } catch (err) {
      onError?.(err instanceof Error ? err.message : i18n.t('페이지를 읽지 못했습니다.'))
    } finally {
      setReadingPage(false)
    }
    return false
  }, [upload, authRequest, areaProjectId, start, onError])

  // Saved plans arrive without their drawing; load it once the plan is on the screen.
  const waiting = plan?.id && plan.has_drawing && !plan.drawing ? plan.id : null
  useEffect(() => {
    if (!waiting) return
    const ctrl = new AbortController()
    floorplanRequest<{ drawing: TopDrawing | null }>(authRequest, `/top-plans/${encodeURIComponent(waiting)}/drawing`, undefined, ctrl.signal)
      .then(res => { if (!ctrl.signal.aborted) onPlanDrawing(waiting, res.drawing) })
      .catch(err => { if (!ctrl.signal.aborted) onError?.(err instanceof Error ? err.message : i18n.t('원본 도면을 불러오지 못했습니다.')) })
    return () => ctrl.abort()
  }, [waiting, authRequest, onPlanDrawing, onError])

  // Another saved plan brings its own drawing.
  const planKey = plan?.entity_id ?? plan?.id
  useEffect(() => {
    setOpen(false)
    show(null)
    setUpload(null)
    setPast([])
  }, [planKey, show])

  const planDrawing = plan?.drawing ?? null
  const reopen = useCallback(() => {
    if (!drawingRef.current) show(planDrawing)
    setOpen(Boolean(drawingRef.current))
  }, [planDrawing, show])

  const shapes = drawing?.shapes
  const index = useMemo(() => (shapes ? indexDrawing(shapes) : null), [shapes])
  const defSize = plan?.base_fp_version_id ? `${plan.die_width_um}x${plan.die_height_um}` : ''
  const known = useMemo(() => {
    const [w, h] = defSize.split('x').map(Number)
    return defSize ? { width_um: w, height_um: h } : null
  }, [defSize])
  const session = useMemo<TopDrawingSession | null>(() => {
    if (!drawing || !index) return null
    return {
      drawing,
      state: describeDrawing(drawing, index, known),
      upload,
      canUndo: past.length > 0,
      readingPage,
      change,
      undo,
      changePage: i => void changePage(i),
    }
  }, [drawing, index, known, upload, past.length, readingPage, change, undo, changePage])

  const latest = useCallback(() => {
    const now = drawingRef.current
    return now && { drawing: now, state: describeDrawing(now, indexDrawing(now.shapes), known) }
  }, [known])

  const digest = useCallback(() => {
    const now = latest()
    return now && drawingDigest(now.drawing, now.state, open, upload?.pages.map(p => p.name) ?? [now.drawing.page])
  }, [latest, open, upload])

  /** Everything the screen can do except `apply`, for AI commands. */
  const run = useCallback(async (cmd: DrawingCommand): Promise<{ ok: boolean; detail: string }> => {
    if (cmd.op === 'close') {
      setOpen(false)
      return { ok: true, detail: i18n.t('도면 정리 화면을 닫았습니다.') }
    }
    if (!drawingRef.current) show(planDrawing)
    const now = latest()
    if (!now) return { ok: false, detail: i18n.t('가져온 Visio 도면이 없습니다. Visio 가져오기에서 파일을 먼저 골라 주세요.') }
    setOpen(true)
    if (cmd.op === 'open') return { ok: true, detail: now.drawing.source }
    if (cmd.op === 'undo') {
      if (past.length === 0) return { ok: false, detail: i18n.t('되돌릴 도면 정리가 없습니다.') }
      undo()
      return { ok: true, detail: i18n.t('직전 도면 정리를 되돌렸습니다.') }
    }
    if (cmd.op === 'page') {
      const target = upload?.pages[(cmd.page ?? 0) - 1]
      if (!target) return { ok: false, detail: upload ? i18n.t('이 파일은 {{pageCount}}쪽입니다.', { pageCount: upload.pages.length }) : i18n.t('저장된 도면은 쪽을 바꿀 수 없습니다. 파일을 다시 가져와 주세요.') }
      return { ok: await changePage(target.index), detail: target.name }
    }
    const res = editDrawing(now.drawing, now.state, cmd)
    if ('error' in res) return { ok: false, detail: res.error }
    change(res.drawing)
    return { ok: true, detail: res.detail }
  }, [show, planDrawing, latest, past.length, undo, upload, changePage, change])

  return {
    open: open && Boolean(session),
    session,
    available: Boolean(drawing ?? planDrawing),
    start,
    reopen,
    close: useCallback(() => setOpen(false), []),
    latest,
    digest,
    run,
    /** After applying, the screen continues from what the plan now holds. */
    settle: show,
  }
}
