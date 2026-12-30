import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { ArrowRight, Check, Maximize, Move, Undo2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { pointInPolygon } from './floorplanApi'
import { DrawingShapes, shapePath } from './canvas/DrawingShapes'
import {
  DRAWING_ROLES,
  DRAWING_ROLE_LABEL,
  acceptGuesses,
  dieContentCount,
  dieFromOutline,
  isSameDrawing,
  oneLine,
  sameLook,
  setDie,
  setRole,
  showHidden,
  snapDie,
  unionBox,
  type DrawingBox,
  type DrawingLook,
  type DrawingRole,
  type DrawingShape,
} from './topDrawing'
import type { TopFloorplanPlan } from './topFloorplan'
import type { TopDrawingSession } from './useTopDrawing'
import { Trans, useTranslation } from 'react-i18next'

const ROLE_KEY: Record<DrawingRole | 'die', string> = { die: 'D', macro: 'M', pad: 'P', block: 'B', hide: 'H' }

interface TopDrawingViewProps {
  session: TopDrawingSession
  plan: TopFloorplanPlan
  onApply: (keepBlocks: boolean) => void
  onClose: () => void
}

interface Camera { k: number; tx: number; ty: number }
type Drag =
  | { kind: 'pan'; x: number; y: number; from: Camera }
  | { kind: 'die'; x: number; y: number }
  | { kind: 'box'; x: number; y: number; add: boolean }

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && Boolean(t.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"], [role="dialog"]'))

/**
 * Sorting screen for a Visio page: the page on the left exactly as drawn, what is left to name on
 * the right. People pick shapes and say what they are; only named shapes go into the TOP plan.
 */
export function TopDrawingView({ session, plan, onApply, onClose }: TopDrawingViewProps) {
  const { t } = useTranslation()
  const { drawing, state, change, undo, canUndo } = session
  const { index, die, box, looks, scale } = state
  const H = drawing.height

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [hovered, setHovered] = useState<readonly string[]>([])
  const [movingDie, setMovingDie] = useState(false)
  const [dieShift, setDieShift] = useState<[number, number]>([0, 0])
  const [keepBlocks, setKeepBlocks] = useState(false)

  // -- camera ---------------------------------------------------------------
  const stageRef = useRef<HTMLDivElement | null>(null)
  const [cam, setCam] = useState<Camera | null>(null)
  const everything = useMemo<DrawingBox>(
    () => unionBox(drawing.shapes.filter(s => !s.hidden).map(s => index.boxes.get(s.id)!)) ?? [0, 0, drawing.width, H],
    [drawing.shapes, drawing.width, H, index],
  )
  const fit = useCallback((target: DrawingBox) => {
    const el = stageRef.current
    if (!el) return
    const { width, height } = el.getBoundingClientRect()
    const [w, h] = [Math.max(1e-3, target[2] - target[0]), Math.max(1e-3, target[3] - target[1])]
    const k = Math.min(width / w, height / h) * 0.92
    setCam({ k, tx: (width - w * k) / 2 - target[0] * k, ty: (height - h * k) / 2 - (H - target[3]) * k })
  }, [H])
  useLayoutEffect(() => fit(everything), [fit, everything])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      const [mx, my] = [e.clientX - r.left, e.clientY - r.top]
      setCam(c => {
        if (!c) return c
        const k = Math.min(400, Math.max(0.05, c.k * Math.exp(-e.deltaY * 0.0015)))
        return { k, tx: mx - ((mx - c.tx) * k) / c.k, ty: my - ((my - c.ty) * k) / c.k }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const toPage = (clientX: number, clientY: number): [number, number] => {
    const r = stageRef.current!.getBoundingClientRect()
    return [(clientX - r.left - cam!.tx) / cam!.k, H - (clientY - r.top - cam!.ty) / cam!.k]
  }

  // -- picking --------------------------------------------------------------
  const visible = useMemo(
    () => drawing.shapes.filter(s => !s.hidden && drawing.roles[s.id] !== 'hide' && drawing.roles[index.owners.get(s.id) ?? ''] !== 'hide'),
    [drawing.shapes, drawing.roles, index],
  )
  /** A text box stands for the shape it names; notes lying on the bare die stand for themselves. */
  const namedBy = (id: string) => {
    const owner = index.owners.get(id)
    return owner && !die?.ids.includes(owner) ? owner : id
  }
  /** Thin things first, then the smallest shape under the pointer. A shape that frames others is picked on its edge. */
  const pick = (x: number, y: number): string => {
    const tol = 5 / cam!.k
    let best = ''
    let bestSize = Infinity
    for (const s of visible) {
      const b = index.boxes.get(s.id)!
      if (x < b[0] - tol || x > b[2] + tol || y < b[1] - tol || y > b[3] + tol) continue
      const edge = nearPath(s.paths, x, y, tol)
      const frame = die?.ids.includes(s.id) || (!s.fill && s.kind === 'area')
      const inside = s.kind === 'text' || s.kind === 'picture'
        || (s.kind === 'area' && !frame && s.paths.some(p => pointInPolygon(x, y, toPoints(p))))
      const size = s.kind === 'line' ? 0 : (b[2] - b[0]) * (b[3] - b[1])
      if ((edge || inside) && size < bestSize) {
        best = s.id
        bestSize = size
      }
    }
    if (best) return namedBy(best)
    // Unfilled boxes are still pickable inside, just after everything drawn on top of them.
    return index.areas
      .filter(s => !die?.ids.includes(s.id) && drawing.roles[s.id] !== 'hide' && s.paths.some(p => pointInPolygon(x, y, toPoints(p))))
      .sort((a, b) => sizeOf(index.boxes.get(a.id)!) - sizeOf(index.boxes.get(b.id)!))[0]?.id ?? ''
  }

  const dragRef = useRef<Drag | null>(null)
  const spaceRef = useRef(false)
  const [marquee, setMarquee] = useState<[number, number, number, number] | null>(null)

  const onPointerDown = (e: ReactPointerEvent) => {
    if (!cam) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const at = { x: e.clientX, y: e.clientY }
    if (e.button !== 0 || spaceRef.current) dragRef.current = { kind: 'pan', ...at, from: cam }
    else if (movingDie) dragRef.current = { kind: 'die', ...at }
    else dragRef.current = { kind: 'box', ...at, add: e.shiftKey || e.ctrlKey || e.metaKey }
  }
  const onPointerMove = (e: ReactPointerEvent) => {
    if (!cam) return
    const d = dragRef.current
    if (!d) {
      const id = movingDie ? '' : pick(...toPage(e.clientX, e.clientY))
      setHovered(prev => (prev.length === (id ? 1 : 0) && prev[0] === (id || undefined) ? prev : id ? [id] : []))
      return
    }
    const [dx, dy] = [e.clientX - d.x, e.clientY - d.y]
    if (d.kind === 'pan') setCam({ ...d.from, tx: d.from.tx + dx, ty: d.from.ty + dy })
    else if (d.kind === 'die' && die) {
      const to = snapDie(index, { ...die, dx: die.dx + dx / cam.k, dy: die.dy - dy / cam.k }, 7 / cam.k)
      setDieShift([to.dx - die.dx, to.dy - die.dy])
    }
    else if (Math.hypot(dx, dy) > 4) {
      const r = stageRef.current!.getBoundingClientRect()
      setMarquee([Math.min(d.x, e.clientX) - r.left, Math.min(d.y, e.clientY) - r.top, Math.abs(dx), Math.abs(dy)])
    }
  }
  const onPointerUp = (e: ReactPointerEvent) => {
    const d = dragRef.current
    dragRef.current = null
    setMarquee(null)
    if (!d || !cam) return
    if (d.kind === 'die' && die) {
      change(setDie(drawing, { ...die, dx: die.dx + dieShift[0], dy: die.dy + dieShift[1] }))
      setDieShift([0, 0])
      return
    }
    if (d.kind !== 'box') return
    const [ax, ay] = toPage(d.x, d.y)
    const [bx, by] = toPage(e.clientX, e.clientY)
    const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4
    const hits = moved
      ? visible.filter(s => {
          const b = index.boxes.get(s.id)!
          return b[0] >= Math.min(ax, bx) && b[2] <= Math.max(ax, bx) && b[1] >= Math.min(ay, by) && b[3] <= Math.max(ay, by)
        }).map(s => s.id).filter((id, _, all) => namedBy(id) === id || !all.includes(namedBy(id)))
      : [pick(bx, by)].filter(Boolean)
    setSelected(prev => {
      if (!d.add) return new Set(hits)
      const next = new Set(prev)
      const drop = !moved && hits.every(id => next.has(id))
      for (const id of hits) drop ? next.delete(id) : next.add(id)
      return next
    })
  }

  // -- what is selected -----------------------------------------------------
  const picked = useMemo(() => index.areas.filter(s => selected.has(s.id)), [index, selected])
  const first = picked[0]
  const alike = useMemo(() => {
    if (!first) return null
    const pool = box ? index.areas.filter(s => inBox(box, index.boxes.get(s.id)!) && !die?.ids.includes(s.id)) : index.areas
    const look = sameLook(index, first.id, pool)
    const colour = pool.filter(s => s.fill === first.fill).map(s => s.id)
    return { look, colour }
  }, [index, first, box, die])
  const pickedRole = picked.length > 0 && picked.every(s => drawing.roles[s.id] === drawing.roles[picked[0].id])
    ? drawing.roles[picked[0].id]
    : undefined

  /** An outline is a closed shape, or the lines it is drawn with. */
  const outlines = picked.length > 0 ? picked.map(s => s.id) : [...selected].filter(id => index.byId.get(id)?.kind === 'line')

  const assign = (role: DrawingRole) => {
    const ids = role === 'hide' ? [...selected] : picked.map(s => s.id)
    if (ids.length === 0) return
    change(setRole(drawing, ids, ids.every(id => drawing.roles[id] === role) ? null : role))
    setSelected(new Set())
  }
  const assignDie = () => {
    if (outlines.length === 0) return
    change(setDie(drawing, dieFromOutline(index, outlines)))
    setSelected(new Set())
  }

  const keys = useRef<(e: KeyboardEvent) => void>(() => {})
  keys.current = e => {
    if (isTyping(e.target)) return
    if (e.code === 'Space') {
      spaceRef.current = true
      e.preventDefault()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      undo()
    } else if (e.ctrlKey || e.metaKey || e.altKey) {
      return
    } else if (e.key === 'Escape') {
      setMovingDie(false)
      setSelected(new Set())
    } else if (e.key.toLowerCase() === 'f') fit(everything)
    else if (e.key.toLowerCase() === 'd') assignDie()
    else {
      const role = DRAWING_ROLES.find(r => ROLE_KEY[r] === e.key.toUpperCase()) ?? (e.key === 'Delete' ? 'hide' : undefined)
      if (role) assign(role)
    }
  }
  useEffect(() => {
    const down = (e: KeyboardEvent) => keys.current(e)
    const up = (e: KeyboardEvent) => { if (e.code === 'Space') spaceRef.current = false }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [])

  // -- drawing layers -------------------------------------------------------
  const [plain, aside] = useMemo(() => {
    const inside: DrawingShape[] = []
    const outside: DrawingShape[] = []
    for (const s of visible) {
      const role = drawing.roles[s.id]
      if (box && !role && !inBox(box, index.boxes.get(s.id)!)) outside.push(s)
      else inside.push(role ? { ...s, fill: undefined, line: undefined } : s)
    }
    return [inside, outside]
  }, [visible, drawing.roles, box, index])
  const named = visible.filter(s => drawing.roles[s.id])
  const guessed = looks.filter(l => l.guess)
  const shownDie: DrawingBox | null = box && [box[0] + dieShift[0], box[1] + dieShift[1], box[2] + dieShift[0], box[3] + dieShift[1]]

  const sizeText = (w: number, h: number) =>
    scale ? `${fmt(w * scale[0])} × ${fmt(h * scale[1])} µm` : `${w.toFixed(1)} × ${h.toFixed(1)} mm`
  const describe = (id: string) => {
    const s = index.byId.get(id)
    const b = index.boxes.get(id)
    if (!s || !b) return ''
    const text = oneLine(index.labels.get(id) ?? s.text ?? '').slice(0, 60)
    return [text, s.kind !== 'text' && sizeText(b[2] - b[0], b[3] - b[1]), s.layer].filter(Boolean).join(' · ')
  }

  return (
    <>
      <section className="fp-top-canvas-shell fp-drw" aria-label={t('Visio 도면')}>
        <div className="fp-drw-bar" role="toolbar" aria-label={t('선택한 도형')}>
          {movingDie ? (
            <>
              <span className="fp-drw-hint">{t('Die 외곽을 끌어 배치 위에 맞추세요')}</span>
              <button type="button" className="fp-top-mini-btn is-accent" onClick={() => setMovingDie(false)}><Check size={12} />{t('맞춤 끝')}</button>
            </>
          ) : selected.size > 0 ? (
            <>
              <strong>{t('{{count}}개 선택', { count: selected.size })}</strong>
              {alike && alike.look.length > 1 && !alike.look.every(id => selected.has(id)) && (
                <button type="button" className="fp-top-mini-btn" onClick={() => setSelected(new Set(alike.look))}>{t('같은 모양 {{count}}개 모두', { count: alike.look.length })}</button>
              )}
              {alike && alike.colour.length > alike.look.length && !alike.colour.every(id => selected.has(id)) && (
                <button type="button" className="fp-top-mini-btn" onClick={() => setSelected(new Set(alike.colour))}>{t('같은 색 {{count}}개 모두', { count: alike.colour.length })}</button>
              )}
              <span className="fp-drw-roles" role="group" aria-label={t('무엇인지 지정')}>
                <button type="button" data-role="die" title={t('단축키 D')} disabled={outlines.length === 0} onClick={assignDie}><i />{t('Die 외곽')}<kbd>D</kbd></button>
                {DRAWING_ROLES.map(role => (
                  <button
                    key={role}
                    type="button"
                    data-role={role}
                    title={t('단축키 {{roleKey}}', { roleKey: ROLE_KEY[role] })}
                    aria-pressed={pickedRole === role}
                    disabled={role !== 'hide' && picked.length === 0}
                    onClick={() => assign(role)}
                  >
                    <i />{DRAWING_ROLE_LABEL[role]}<kbd>{ROLE_KEY[role]}</kbd>
                  </button>
                ))}
              </span>
            </>
          ) : (
            <span className="fp-drw-hint">{t('도형을 누르거나 끌어서 고르세요 · Shift로 더 고르기 · 오른쪽 버튼으로 화면 이동')}</span>
          )}
          <span className="fp-drw-info">{hovered.length === 1 ? describe(hovered[0]) : ''}</span>
          <button type="button" className="fp-top-mini-btn" onClick={undo} disabled={!canUndo} title={t('되돌리기 (Ctrl+Z)')} aria-label={t('되돌리기')}><Undo2 size={13} /></button>
          <button type="button" className="fp-top-mini-btn" onClick={() => fit(everything)} title={t('전체 보기 (F)')} aria-label={t('전체 보기')}><Maximize size={13} /></button>
        </div>
        <div
          ref={stageRef}
          className={`fp-drw-stage${movingDie ? ' is-moving' : ''}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => { dragRef.current = null; setMarquee(null); setDieShift([0, 0]) }}
          onPointerLeave={() => setHovered([])}
          onContextMenu={e => e.preventDefault()}
        >
          <svg width="100%" height="100%">
            {cam && (
              <g transform={`translate(${cam.tx} ${cam.ty}) scale(${cam.k})`}>
                <g className="fp-drw-aside"><DrawingShapes shapes={aside} pageHeight={H} /></g>
                <DrawingShapes shapes={plain} pageHeight={H} />
                <g className="fp-drw-marks" pointerEvents="none">
                  {guessed.map(l => l.ids.map(id => (
                    <path key={id} data-role={l.guess} className="is-guess" d={shapePath(index.byId.get(id)!, H)} vectorEffect="non-scaling-stroke" />
                  )))}
                  {named.map(s => (
                    <path key={s.id} data-role={drawing.roles[s.id]} d={shapePath(s, H)} vectorEffect="non-scaling-stroke" />
                  ))}
                  {shownDie && die && (
                    <g transform={`translate(${die.dx + dieShift[0]} ${-(die.dy + dieShift[1])})`}>
                      {die.ids.map(id => index.byId.get(id)).map(s => s && (
                        <path key={s.id} data-role="die" className={state.dieGuessed ? 'is-guess' : undefined} d={shapePath(s, H)} vectorEffect="non-scaling-stroke" />
                      ))}
                    </g>
                  )}
                  {hovered.map(id => index.byId.get(id)).map(s => s && (
                    <path key={s.id} className="is-hovered" d={shapePath(s, H)} vectorEffect="non-scaling-stroke" />
                  ))}
                  {[...selected].map(id => index.byId.get(id)).map(s => s && (
                    <path key={s.id} className="is-selected" d={shapePath(s, H)} vectorEffect="non-scaling-stroke" />
                  ))}
                </g>
              </g>
            )}
          </svg>
          {marquee && <div className="fp-marquee" style={{ left: marquee[0], top: marquee[1], width: marquee[2], height: marquee[3] }} />}
        </div>
      </section>

      <div aria-hidden="true" />

      <aside className="fp-drw-panel" aria-label={t('도면 정리')}>
        <header>
          <div>
            <h2>{t('도면 정리')}</h2>
            <p title={drawing.source}>{drawing.source}</p>
          </div>
          <button type="button" className="fp-top-mini-btn" onClick={onClose}><X size={12} />{t('닫기')}</button>
        </header>
        {session.upload && session.upload.pages.length > 1 && (
          <select
            className="fp-drw-page"
            aria-label={t('페이지')}
            value={session.upload.page_index}
            disabled={session.readingPage}
            onChange={e => session.changePage(Number(e.target.value))}
          >
            {session.upload.pages.map(p => <option key={p.index} value={p.index}>{t('{{name}} · 도형 {{count}}개', { name: p.name, count: p.shape_count })}</option>)}
          </select>
        )}

        <DieCard
          session={session}
          selectedShape={picked.length === 1 ? picked[0].id : null}
          movingDie={movingDie}
          onMoveDie={() => setMovingDie(v => !v)}
          name={id => oneLine(index.labels.get(id) ?? '') || t('선택한 도형')}
        />

        <section>
          <div className="fp-drw-head">
            <h3>{t('남은 모양')} {looks.length > 0 && <span>{looks.length}</span>}</h3>
            {guessed.length > 0 && (
              <button type="button" className="fp-top-mini-btn is-accent" onClick={() => change(acceptGuesses(drawing, state))}>
                <Check size={12} />{t('추정 {{count}}건 모두 맞음', { count: guessed.length })}
              </button>
            )}
          </div>
          {!die ? (
            <p className="fp-drw-note">{t('Die를 정하면 그 안의 도형을 같은 모양끼리 묶어 보여 줍니다.')}</p>
          ) : looks.length === 0 ? (
            <p className="fp-drw-note is-done"><Check size={13} />{t('Die 안의 도형을 모두 정리했습니다.')}</p>
          ) : (
            <ul className="fp-drw-looks">
              {looks.map(look => (
                <LookRow
                  key={look.id}
                  look={look}
                  size={sizeText(look.width, look.height)}
                  active={look.ids.every(id => selected.has(id))}
                  onPick={() => setSelected(new Set(look.ids))}
                  onHover={on => setHovered(on ? look.ids : [])}
                  onAccept={role => { change(setRole(drawing, look.ids, role)); setHovered([]) }}
                />
              ))}
            </ul>
          )}
        </section>

        {DRAWING_ROLES.some(r => state.counts[r] > 0) && (
          <section>
            <div className="fp-drw-head"><h3>{t('정리한 도형')}</h3></div>
            <div className="fp-drw-counts">
              {DRAWING_ROLES.filter(r => state.counts[r] > 0).map(role => (
                <button
                  key={role}
                  type="button"
                  data-role={role}
                  title={t('눌러서 다시 고르기')}
                  onClick={() => setSelected(new Set(Object.keys(drawing.roles).filter(id => drawing.roles[id] === role)))}
                >
                  <i />{DRAWING_ROLE_LABEL[role]} <b>{state.counts[role]}</b>
                </button>
              ))}
            </div>
          </section>
        )}

        <Leftovers session={session} />

        <footer>
          {!isSameDrawing(plan, drawing) && plan.subblocks.length > 0 && (
            <label className="fp-top-check-row">
              <input type="checkbox" checked={keepBlocks} onChange={e => setKeepBlocks(e.target.checked)} />
              {t('지금 계획의 블록 {{count}}개도 남기기', { count: plan.subblocks.length })}
            </label>
          )}
          {guessed.length > 0 && <p className="fp-drw-note">{t('추정 {{count}}건은 확인 전이라 계획에 넣지 않습니다.', { count: guessed.length })}</p>}
          <Button data-testid="top-drawing-apply" disabled={!die || !scale} onClick={() => onApply(keepBlocks)}>
            {!die ? t('Die 외곽을 정해 주세요') : !scale ? t('Die 실제 크기를 입력해 주세요') : <>{t('TOP 계획에 적용')}<ArrowRight size={14} /></>}
          </Button>
        </footer>
      </aside>
    </>
  )
}

function DieCard({ session, selectedShape, movingDie, onMoveDie, name }: {
  session: TopDrawingSession
  selectedShape: string | null
  movingDie: boolean
  onMoveDie: () => void
  name: (id: string) => string
}) {
  const { t } = useTranslation()
  const { drawing, state, change } = session
  const { die, box, size, scale, index } = state
  const refId = drawing.scale?.ref ?? null
  const refBox = refId ? index.boxes.get(refId) : box
  const [w, setW] = useState('')
  const [h, setH] = useState('')
  const given = size ? `${size.width_um}x${size.height_um}` : ''
  useEffect(() => {
    const [gw, gh] = given.split('x')
    setW(gw ? fmt(Number(gw)) : '')
    setH(gh ? fmt(Number(gh)) : '')
  }, [given])

  if (!die || !box || !refBox) {
    return (
      <section>
        <div className="fp-drw-head"><h3>Die</h3></div>
        <p className="fp-drw-note"><Trans t={t} i18nKey="칩 외곽을 누른 뒤 <kbd>D</kbd>를 누르세요. 외곽만 따로 그려져 있으면 배치 위로 옮겨 맞춥니다." components={{ kbd: <kbd /> }} /></p>
      </section>
    )
  }
  const ratio = (refBox[3] - refBox[1]) / (refBox[2] - refBox[0])
  const save = (nextW: string, nextH: string) => {
    const [nw, nh] = [toNumber(nextW), toNumber(nextH) || toNumber(nextW) * ratio]
    if (nw > 0 && nh > 0 && (nw !== size?.width_um || nh !== size.height_um || !drawing.scale)) {
      change({ ...drawing, die, scale: { ref: refId, width_um: nw, height_um: Math.round(nh * 100) / 100 } })
    }
  }
  const skew = size ? Math.abs(size.height_um / size.width_um / ratio - 1) : 0
  const empty = dieContentCount(index, die) === 0
  const shifted = die.dx !== 0 || die.dy !== 0
  const measure = selectedShape && selectedShape !== refId ? index.boxes.get(selectedShape) : null

  return (
    <section>
      <div className="fp-drw-head">
        <h3>{refId ? t('크기 기준: {{refId}}', { refId: name(refId) }) : t('Die 실제 크기')}</h3>
        {refId ? (
          <button type="button" className="fp-top-mini-btn" onClick={() => scale && change({ ...drawing, scale: { width_um: round1((box[2] - box[0]) * scale[0]), height_um: round1((box[3] - box[1]) * scale[1]) } })}>{t('Die 기준으로')}</button>
        ) : (
          <button type="button" className={`fp-top-mini-btn${movingDie ? ' is-accent' : ''}`} aria-pressed={movingDie} onClick={onMoveDie}><Move size={12} />{t('위치 맞추기')}</button>
        )}
      </div>
      <div className="fp-drw-size">
        <input
          aria-label={t('폭 (µm)')}
          inputMode="decimal"
          placeholder={t('폭')}
          value={w}
          onChange={e => {
            setW(e.target.value)
            const nw = toNumber(e.target.value)
            if (nw > 0 && !drawing.scale) setH(fmt(nw * ratio))
          }}
          onBlur={() => save(w, h)}
          onKeyDown={e => e.key === 'Enter' && save(w, h)}
        />
        <span>×</span>
        <input aria-label={t('높이 (µm)')} inputMode="decimal" placeholder={t('높이')} value={h} onChange={e => setH(e.target.value)} onBlur={() => save(w, h)} onKeyDown={e => e.key === 'Enter' && save(w, h)} />
        <span>µm</span>
      </div>
      {state.dieGuessed && <p className="fp-drw-note"><Trans t={t} i18nKey="점선이 추정한 Die입니다. 다르면 맞는 외곽을 누르고 <kbd>D</kbd>를 누르세요." components={{ kbd: <kbd /> }} /></p>}
      {shifted && !movingDie && <p className="fp-drw-note">{t('따로 그려진 외곽을 배치 위로 옮겼습니다. 어긋나면 위치 맞추기로 끌어 주세요.')}</p>}
      {empty && <p className="fp-drw-note is-warn">{t('이 외곽 안에 도형이 없습니다. 위치 맞추기로 배치 위에 옮겨 주세요.')}</p>}
      {state.sizeFrom === 'text' && <p className="fp-drw-note">{t('크기는 도면 글자에서 읽었습니다.')}</p>}
      {state.sizeFrom === 'def' && <p className="fp-drw-note">{t('크기는 지금 열린 DEF의 Die입니다.')}</p>}
      {skew > 0.03 && <p className="fp-drw-note is-warn">{t('그림의 가로세로 비율과 {{skew}}% 다릅니다. 입력한 크기에 맞춰 늘립니다.', { skew: Math.round(skew * 100) })}</p>}
      {measure && (
        <button
          type="button"
          className="fp-drw-link"
          onClick={() => change({
            ...drawing,
            die,
            scale: {
              ref: selectedShape,
              width_um: round1((measure[2] - measure[0]) * (scale?.[0] ?? 1000)),
              height_um: round1((measure[3] - measure[1]) * (scale?.[1] ?? 1000)),
            },
          })}
        >
          {t('Die 대신 선택한 도형의 실제 크기로 맞추기')}
        </button>
      )}
    </section>
  )
}

function LookRow({ look, size, active, onPick, onHover, onAccept }: {
  look: DrawingLook
  size: string
  active: boolean
  onPick: () => void
  onHover: (on: boolean) => void
  onAccept: (role: DrawingRole) => void
}) {
  const { t } = useTranslation()
  const long = Math.max(look.width, look.height)
  return (
    <li className={active ? 'is-active' : undefined} onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}>
      <button type="button" className="fp-drw-look" onClick={onPick}>
        <svg width={22} height={22} aria-hidden="true">
          <rect
            x={11 - Math.max(3, (look.width / long) * 10)}
            y={11 - Math.max(3, (look.height / long) * 10)}
            width={Math.max(6, (look.width / long) * 20)}
            height={Math.max(6, (look.height / long) * 20)}
            fill={look.fill ?? 'none'}
          />
        </svg>
        <span>
          <strong>{look.labels.length > 0 ? look.labels.slice(0, 3).join(', ') : t('글자 없음')}</strong>
          <small>{size}</small>
        </span>
        <b>{t('{{count}}개', { count: look.ids.length })}</b>
      </button>
      {look.guess && (
        <button type="button" className="fp-drw-guess" data-role={look.guess} title={t('추정이 맞으면 누르세요')} onClick={() => onAccept(look.guess!)}>
          <i />{DRAWING_ROLE_LABEL[look.guess]}<Check size={12} />
        </button>
      )}
    </li>
  )
}

/** Things that are not lost but need a word: other figures, switched-off layers, pasted pictures. */
function Leftovers({ session }: { session: TopDrawingSession }) {
  const { t } = useTranslation()
  const { drawing, state, upload, change } = session
  const off = drawing.shapes.filter(s => s.hidden).length
  const pictures = drawing.shapes.filter(s => s.kind === 'picture').length
  const cut = upload?.unread.over_limit ?? 0
  if (off + pictures + cut + state.outside === 0) return null
  return (
    <section className="fp-drw-left">
      {state.outside > 0 && <p className="fp-drw-note">{t('Die 밖의 도형 {{count}}개는 쓰지 않습니다.', { count: state.outside })}</p>}
      {off > 0 && (
        <p className="fp-drw-note">
          {t('Visio에서 꺼 둔 레이어에 도형 {{count}}개가 있습니다.', { count: off })}
          <button type="button" className="fp-drw-link" onClick={() => change(showHidden(drawing))}>{t('보이기')}</button>
        </p>
      )}
      {pictures > 0 && <p className="fp-drw-note is-warn">{t('붙여 넣은 그림 {{count}}개는 안의 도형을 읽을 수 없습니다.', { count: pictures })}</p>}
      {cut > 0 && <p className="fp-drw-note is-warn">{t('도형이 너무 많아 {{count}}개를 읽지 못했습니다.', { count: cut })}</p>}
    </section>
  )
}

const sizeOf = (b: DrawingBox) => (b[2] - b[0]) * (b[3] - b[1])
const inBox = (outer: DrawingBox, b: DrawingBox) => {
  const [x, y] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]
  return x >= outer[0] && x <= outer[2] && y >= outer[1] && y <= outer[3]
}
const round1 = (v: number) => Math.round(v * 10) / 10
const fmt = (v: number) => round1(v).toLocaleString('en-US', { maximumFractionDigits: v < 100 ? 1 : 0 })
const toNumber = (v: string) => Number(v.replaceAll(',', '')) || 0

function toPoints(path: number[]): [number, number][] {
  const out: [number, number][] = []
  for (let i = 0; i < path.length; i += 2) out.push([path[i], path[i + 1]])
  return out
}

function nearPath(paths: number[][], x: number, y: number, tol: number): boolean {
  for (const p of paths) {
    for (let i = 0; i + 3 < p.length; i += 2) {
      const [ax, ay, bx, by] = [p[i], p[i + 1], p[i + 2], p[i + 3]]
      const len = (bx - ax) ** 2 + (by - ay) ** 2
      const t = len > 0 ? Math.min(1, Math.max(0, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / len)) : 0
      if (Math.hypot(ax + t * (bx - ax) - x, ay + t * (by - ay) - y) <= tol) return true
    }
  }
  return false
}
