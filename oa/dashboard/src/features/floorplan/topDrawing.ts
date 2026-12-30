/**
 * A Visio page laid under a TOP plan.
 *
 * The page arrives as plain shapes in page millimetres (origin bottom-left). Nothing in it is a
 * block, macro or pad until a person says so; guesses are kept apart in `DrawingState` and only
 * become roles when accepted. `applyDrawing` turns the roles into plan entries in µm.
 */
import {
  TOP_IO_INST,
  TOP_SUBBLOCK_PALETTE,
  type TopFloorplanPlan,
  type TopPad,
  type TopSubblockEntry,
} from './topFloorplan'
import i18n from '@/lib/i18n'

export type DrawingRole = 'macro' | 'pad' | 'block' | 'hide'
export type DrawingBox = [number, number, number, number]

export interface DrawingShape {
  id: string
  kind: 'area' | 'line' | 'text' | 'picture'
  /** Polylines as flat [x, y, x, y, …] in page mm. */
  paths: number[][]
  fill?: string
  line?: string
  text?: string
  /** Text height in mm. */
  font?: number
  /** Text rotation in degrees, counter-clockwise. */
  turn?: number
  layer?: string
  /** On a layer switched off in Visio. */
  hidden?: boolean
}

export interface DrawingDie {
  /** Outline shape(s); several shapes mean their common bounding box. */
  ids: string[]
  /** The outline is often drawn apart from the placement: shift it onto the placement by this many mm. */
  dx: number
  dy: number
}

export interface DrawingScale {
  /** Shape whose real size was given; the die when empty. */
  ref?: string | null
  width_um: number
  height_um: number
}

export interface TopDrawing {
  v: 1
  source: string
  page: string
  width: number
  height: number
  shapes: DrawingShape[]
  roles: Record<string, DrawingRole>
  die: DrawingDie | null
  scale: DrawingScale | null
}

/** Reader output: the shapes plus what the file still holds. */
export interface TopDrawingUpload extends Omit<TopDrawing, 'roles' | 'die' | 'scale'> {
  page_index: number
  pages: { index: number; name: string; shape_count: number }[]
  unread: { pictures: number; over_limit: number }
}

export const DRAWING_ROLES: DrawingRole[] = ['macro', 'pad', 'block', 'hide']
export const DRAWING_ROLE_LABEL: Record<DrawingRole, string> = {
  get macro() { return i18n.t('Macro·메모리') },
  get pad() { return i18n.t('Pad·핀') },
  get block() { return i18n.t('블록') },
  get hide() { return i18n.t('숨김') },
}
export const MAX_PLAN_BLOCKS = 500
export const MAX_PLAN_PADS = 2000

// ---------------------------------------------------------------------------
// Index: boxes and labels
// ---------------------------------------------------------------------------

export interface DrawingIndex {
  byId: Map<string, DrawingShape>
  boxes: Map<string, DrawingBox>
  /** Closed shapes that can become something, in drawing order. */
  areas: DrawingShape[]
  /** Text of an area: its own, or that of the text boxes lying on it. */
  labels: Map<string, string>
  /** Text box → the area it lies on. */
  owners: Map<string, string>
}

const boxW = (b: DrawingBox) => b[2] - b[0]
const boxH = (b: DrawingBox) => b[3] - b[1]
const boxArea = (b: DrawingBox) => boxW(b) * boxH(b)
const contains = (b: DrawingBox, x: number, y: number) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]
const centreIn = (outer: DrawingBox, b: DrawingBox) => contains(outer, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2)

export function unionBox(boxes: Iterable<DrawingBox>): DrawingBox | null {
  let out: DrawingBox | null = null
  for (const b of boxes) {
    out = out
      ? [Math.min(out[0], b[0]), Math.min(out[1], b[1]), Math.max(out[2], b[2]), Math.max(out[3], b[3])]
      : [...b]
  }
  return out
}

function pathsBox(paths: number[][]): DrawingBox {
  const b: DrawingBox = [Infinity, Infinity, -Infinity, -Infinity]
  for (const p of paths) {
    for (let i = 0; i < p.length; i += 2) {
      b[0] = Math.min(b[0], p[i])
      b[1] = Math.min(b[1], p[i + 1])
      b[2] = Math.max(b[2], p[i])
      b[3] = Math.max(b[3], p[i + 1])
    }
  }
  return b
}

export function indexDrawing(shapes: DrawingShape[]): DrawingIndex {
  const byId = new Map(shapes.map(s => [s.id, s]))
  const boxes = new Map(shapes.map(s => [s.id, pathsBox(s.paths)]))
  const areas = shapes.filter(s => s.kind === 'area' && !s.hidden && boxArea(boxes.get(s.id)!) > 0)
  const labels = new Map<string, string>()
  const owners = new Map<string, string>()
  for (const s of areas) if (s.text) labels.set(s.id, s.text)

  const smallestFirst = [...areas].sort((a, b) => boxArea(boxes.get(a.id)!) - boxArea(boxes.get(b.id)!))
  for (const s of shapes) {
    if (!s.text || s.hidden || s.kind === 'area') continue
    const box = boxes.get(s.id)!
    const owner = smallestFirst.find(a => centreIn(boxes.get(a.id)!, box))
    if (owner) owners.set(s.id, owner.id)
    if (owner && !owner.text) {
      const before = labels.get(owner.id)
      labels.set(owner.id, before ? `${before}\n${s.text}` : s.text)
    }
  }
  return { byId, boxes, areas, labels, owners }
}

export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

// ---------------------------------------------------------------------------
// Die
// ---------------------------------------------------------------------------

export function dieBox(index: DrawingIndex, die: DrawingDie | null): DrawingBox | null {
  if (!die) return null
  const b = unionBox(die.ids.map(id => index.boxes.get(id)).filter(box => box !== undefined))
  return b && [b[0] + die.dx, b[1] + die.dy, b[2] + die.dx, b[3] + die.dy]
}

function areasInside(index: DrawingIndex, box: DrawingBox, except: readonly string[]): DrawingShape[] {
  return index.areas.filter(s => {
    const b = index.boxes.get(s.id)!
    return !except.includes(s.id) && boxArea(b) < boxArea(box) * 0.9 && centreIn(box, b)
  })
}

/** Number of shapes lying inside the die. */
export function dieContentCount(index: DrawingIndex, die: DrawingDie): number {
  const box = dieBox(index, die)
  return box ? areasInside(index, box, die.ids).length : 0
}

/**
 * Where an empty outline fits over the placement drawn elsewhere on the page: the window of the
 * outline's size that covers the most shapes, centred on them. Null when nothing is out there.
 */
export function shiftDieOntoPlacement(index: DrawingIndex, ids: string[]): DrawingDie | null {
  const home = dieBox(index, { ids, dx: 0, dy: 0 })
  if (!home) return null
  const [w, h] = [boxW(home), boxH(home)]
  const slack = Math.min(w, h) * 0.02
  const others = index.areas
    .filter(s => !ids.includes(s.id))
    .map(s => index.boxes.get(s.id)!)
    .filter(b => !centreIn(home, b) && boxW(b) < w * 0.9 && boxH(b) < h * 0.9)
  const round = (v: number) => Math.round(v)
  const lefts = [...new Set(others.map(b => round(b[0])))].slice(0, 200)
  const lows = [...new Set(others.map(b => round(b[1])))].slice(0, 200)
  let best: DrawingBox[] = []
  for (const x of lefts) {
    const column = others.filter(b => b[0] >= x - 1 && b[2] <= x + w + slack)
    if (column.length <= best.length) continue
    for (const y of lows) {
      const inside = column.filter(b => b[1] >= y - 1 && b[3] <= y + h + slack)
      if (inside.length > best.length) best = inside
    }
  }
  const target = best.length >= 3 ? unionBox(best) : null
  if (!target) return null
  return {
    ids,
    dx: (target[0] + target[2] - home[0] - home[2]) / 2,
    dy: (target[1] + target[3] - home[1] - home[3]) / 2,
  }
}

/** Pull a dragged die onto the nearest edges of the shapes around it, in x and y separately. */
export function snapDie(index: DrawingIndex, die: DrawingDie, tol: number): DrawingDie {
  const box = dieBox(index, die)
  if (!box) return die
  const pull = (axis: 0 | 1) => {
    let best = 0
    let distance = tol
    for (const s of index.areas) {
      if (die.ids.includes(s.id)) continue
      const b = index.boxes.get(s.id)!
      for (const mine of [box[axis], box[axis + 2]]) {
        for (const edge of [b[axis], b[axis + 2]]) {
          if (Math.abs(edge - mine) < distance) {
            distance = Math.abs(edge - mine)
            best = edge - mine
          }
        }
      }
    }
    return best
  }
  return { ...die, dx: die.dx + pull(0), dy: die.dy + pull(1) }
}

/** The die for a chosen outline: where it is drawn, or shifted when it is empty and the placement is elsewhere. */
export function dieFromOutline(index: DrawingIndex, ids: string[]): DrawingDie {
  const here: DrawingDie = { ids, dx: 0, dy: 0 }
  return dieContentCount(index, here) >= 3 ? here : (shiftDieOntoPlacement(index, ids) ?? here)
}

function guessDie(index: DrawingIndex, roles: TopDrawing['roles']): DrawingDie | null {
  const holders = index.areas.filter(s => !roles[s.id]).map(s => {
    const box = index.boxes.get(s.id)!
    return { id: s.id, area: boxArea(box), count: areasInside(index, box, [s.id]).length }
  })
  const most = Math.max(0, ...holders.map(h => h.count))
  if (most >= 3) {
    // A page frame also holds everything, so take the tightest outline with most of the shapes.
    const tight = holders.filter(h => h.count >= most * 0.6).sort((a, b) => a.area - b.area)[0]
    return { ids: [tight.id], dx: 0, dy: 0 }
  }
  const empty = holders.filter(h => !index.labels.get(h.id) || h.count === 0).sort((a, b) => b.area - a.area)[0]
  return empty ? shiftDieOntoPlacement(index, [empty.id]) : null
}

const SIZE_TEXT = /(\d[\d,]*(?:\.\d+)?)\s*(mm|um|µm|μm|㎛)?\s*[x×*]\s*(\d[\d,]*(?:\.\d+)?)\s*(mm|um|µm|μm|㎛)?/gi

export interface DieSize {
  width_um: number
  height_um: number
}

/** A "5100 x 4500 um" note anywhere on the page, or the known die, when the proportions match the outline. */
function guessSize(shapes: DrawingShape[], box: DrawingBox, known: DieSize | null): (DieSize & { from: 'text' | 'def' }) | null {
  const fits = (w: number, h: number) => Math.abs(w / h / (boxW(box) / boxH(box)) - 1) < 0.03
  for (const s of shapes) {
    for (const m of (s.text ?? '').matchAll(SIZE_TEXT)) {
      const unit = (m[4] ?? m[2] ?? '').toLowerCase()
      const [w, h] = [m[1], m[3]].map(v => Number(v.replaceAll(',', '')) * (unit === 'mm' ? 1000 : 1))
      if (w < 50 || h < 50 || w > 1_000_000 || h > 1_000_000) continue
      if (fits(w, h)) return { width_um: w, height_um: h, from: 'text' }
    }
  }
  return known && fits(known.width_um, known.height_um) ? { ...known, from: 'def' } : null
}

// ---------------------------------------------------------------------------
// Looks: shapes of the same size and colour, handled together
// ---------------------------------------------------------------------------

export interface DrawingLook {
  /** Id of the first shape; stable while the drawing is the same. */
  id: string
  ids: string[]
  width: number
  height: number
  fill?: string
  labels: string[]
  guess: DrawingRole | null
}

const MEMORY_WORDS = /ram\b|ram[\d_]|\brom|\brf\b|mem|fifo|cache|[id]\$|tcm|otp|efuse/i
const IP_WORDS = /pll|dll\b|phy|serdes|\badc|\bdac|\bldo|\bpor\b|\bosc|temp|sensor|analog/i

/** Shapes of about the same size (also when turned) and the same colour as `id`. */
export function sameLook(index: DrawingIndex, id: string, pool: readonly DrawingShape[]): string[] {
  const s = index.byId.get(id)
  const b = index.boxes.get(id)
  if (!s || !b) return []
  const [short, long] = [boxW(b), boxH(b)].sort((x, y) => x - y)
  const near = (a: number, c: number) => Math.abs(a - c) <= Math.max(a, c) * 0.08
  return pool.filter(o => {
    const ob = index.boxes.get(o.id)!
    const [os, ol] = [boxW(ob), boxH(ob)].sort((x, y) => x - y)
    return o.fill === s.fill && near(short, os) && near(long, ol)
  }).map(o => o.id)
}

/**
 * Shapes inside the die that nobody has named yet, biggest first. What lies inside a named block
 * or macro is a detail of it and is not asked about.
 */
export function openLooks(drawing: TopDrawing, index: DrawingIndex, die: DrawingDie | null): DrawingLook[] {
  const box = dieBox(index, die)
  if (!box || !die) return []
  const boxOf = (s: DrawingShape) => index.boxes.get(s.id)!
  const within = (owners: DrawingBox[], s: DrawingShape) => owners.some(o => boxArea(o) > boxArea(boxOf(s)) && centreIn(o, boxOf(s)))
  const inside = areasInside(index, box, die.ids)
  const owners = inside.filter(s => drawing.roles[s.id] === 'block' || drawing.roles[s.id] === 'macro').map(boxOf)
  let rest = inside.filter(s => !drawing.roles[s.id] && !within(owners, s))
  rest.sort((a, b) => boxArea(boxOf(b)) - boxArea(boxOf(a)))

  const looks: DrawingLook[] = []
  const guessedOwners: DrawingBox[] = []
  while (rest.length > 0) {
    const first = rest[0]
    const detail = within(guessedOwners, first)
    const ids = sameLook(index, first.id, rest.filter(s => within(guessedOwners, s) === detail))
    const members = new Set(ids)
    const labels = [...new Set(ids.map(id => oneLine(index.labels.get(id) ?? '')).filter(Boolean))]
    const look: DrawingLook = { id: first.id, ids, width: boxW(boxOf(first)), height: boxH(boxOf(first)), fill: first.fill, labels, guess: null }
    if (!detail) look.guess = guessRole(look, index, box)
    if (look.guess === 'block' || look.guess === 'macro') guessedOwners.push(...ids.map(id => index.boxes.get(id)!))
    looks.push(look)
    rest = rest.filter(s => !members.has(s.id))
  }
  return looks
}

function guessRole(look: DrawingLook, index: DrawingIndex, die: DrawingBox): DrawingRole | null {
  const share = (look.width * look.height) / boxArea(die)
  const edge = Math.min(boxW(die), boxH(die)) * 0.05
  const onEdge = look.ids.filter(id => {
    const b = index.boxes.get(id)!
    return Math.min(b[0] - die[0], b[1] - die[1], die[2] - b[2], die[3] - b[3]) <= edge
  }).length
  if (share < 0.002 && look.ids.length >= 6 && onEdge >= look.ids.length * 0.8) return 'pad'
  const text = look.labels.join(' ')
  if (MEMORY_WORDS.test(text) || IP_WORDS.test(text)) return 'macro'
  if (share < 0.002) return null
  if (look.ids.length >= 2) return 'macro'
  return text && share >= 0.02 ? 'block' : null
}

// ---------------------------------------------------------------------------
// Draft with its guesses
// ---------------------------------------------------------------------------

export interface DrawingState {
  index: DrawingIndex
  /** Chosen die, or the guessed one while nobody has chosen. */
  die: DrawingDie | null
  dieGuessed: boolean
  box: DrawingBox | null
  /** Real size as given, or guessed from the page or the DEF. */
  size: DrawingScale | null
  sizeFrom: 'user' | 'text' | 'def' | null
  /** µm per page mm in x and y. */
  scale: [number, number] | null
  looks: DrawingLook[]
  /** Shapes outside the die: other figures, legends, notes. */
  outside: number
  counts: Record<DrawingRole, number>
}

export function describeDrawing(drawing: TopDrawing, index: DrawingIndex, known: DieSize | null): DrawingState {
  const die = drawing.die ?? guessDie(index, drawing.roles)
  const box = dieBox(index, die)
  const guessed = !drawing.scale && box ? guessSize(drawing.shapes, box, known) : null
  const size = drawing.scale ?? (guessed && { width_um: guessed.width_um, height_um: guessed.height_um })
  const ref = size?.ref ? index.boxes.get(size.ref) : box
  const counts: Record<DrawingRole, number> = { macro: 0, pad: 0, block: 0, hide: 0 }
  for (const role of Object.values(drawing.roles)) counts[role] += 1
  return {
    index,
    die,
    dieGuessed: !drawing.die && Boolean(die),
    box,
    size,
    sizeFrom: drawing.scale ? 'user' : (guessed?.from ?? null),
    scale: size && ref ? [size.width_um / boxW(ref), size.height_um / boxH(ref)] : null,
    looks: openLooks(drawing, index, die),
    outside: box && die
      ? index.areas.filter(s => !die.ids.includes(s.id) && !drawing.roles[s.id] && !centreIn(box, index.boxes.get(s.id)!)).length
      : 0,
    counts,
  }
}

export function startDrawing(upload: TopDrawingUpload): TopDrawing {
  const { v, source, page, width, height, shapes } = upload
  return { v, source, page, width, height, shapes, roles: {}, die: null, scale: null }
}

export function setRole(drawing: TopDrawing, ids: Iterable<string>, role: DrawingRole | null): TopDrawing {
  const roles = { ...drawing.roles }
  for (const id of ids) {
    if (role) roles[id] = role
    else delete roles[id]
  }
  // An outline that turns out to be something else is no longer the die.
  const die = role && drawing.die?.ids.some(id => roles[id]) ? null : drawing.die
  return { ...drawing, roles, die }
}

export function setDie(drawing: TopDrawing, die: DrawingDie): TopDrawing {
  const roles = { ...drawing.roles }
  for (const id of die.ids) delete roles[id]
  // A size given for another outline no longer holds.
  const sameShape = drawing.die?.ids.join() === die.ids.join()
  return { ...drawing, roles, die, scale: sameShape || drawing.scale?.ref ? drawing.scale : null }
}

/** The die and size on the screen become the chosen ones. */
function withDie(drawing: TopDrawing, state: DrawingState): TopDrawing {
  return { ...drawing, die: state.die, scale: state.size }
}

export function acceptGuesses(drawing: TopDrawing, state: DrawingState): TopDrawing {
  let next = withDie(drawing, state)
  for (const look of state.looks) if (look.guess) next = setRole(next, look.ids, look.guess)
  return next
}

export const DRAWING_OPS = ['open', 'close', 'accept', 'assign', 'size', 'move_die', 'show_hidden', 'undo', 'page', 'apply'] as const
export const DRAWING_COMMAND_ROLES = ['die', ...DRAWING_ROLES, 'none'] as const

export interface DrawingCommand {
  op: (typeof DRAWING_OPS)[number]
  /** assign: what the shapes are; `none` clears it. */
  role?: (typeof DRAWING_COMMAND_ROLES)[number]
  /** Shapes meant: a look from the list, or a label (`SRAM`, `SRAM*`). */
  look?: string
  pattern?: string
  widthUm?: number
  heightUm?: number
  dxUm?: number
  dyUm?: number
  /** 1-based page of the file. */
  page?: number
  keepBlocks?: boolean
}

function commandShapes(_drawing: TopDrawing, state: DrawingState, cmd: DrawingCommand): string[] {
  const { index, looks, box } = state
  if (cmd.look) return looks.find(l => l.id === cmd.look)?.ids ?? []
  const pattern = cmd.pattern?.trim().toLowerCase()
  if (!pattern) return []
  const whole = pattern.includes('*')
    ? new RegExp(`^${pattern.split('*').map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
    : null
  return index.areas.filter(s => {
    const label = oneLine(index.labels.get(s.id) ?? '').toLowerCase()
    if (!label || !(whole ? whole.test(label) : label.includes(pattern))) return false
    return cmd.role === 'die' || (box ? centreIn(box, index.boxes.get(s.id)!) && !state.die?.ids.includes(s.id) : true)
  }).map(s => s.id)
}

/** The edits a command can make to a drawing; opening, pages, undo and apply belong to the screen. */
export function editDrawing(drawing: TopDrawing, state: DrawingState, cmd: DrawingCommand): { drawing: TopDrawing; detail: string } | { error: string } {
  const { die, box, scale, index } = state
  if (cmd.op === 'accept') {
    const n = state.looks.filter(l => l.guess).length
    return n || state.dieGuessed ? { drawing: acceptGuesses(drawing, state), detail: i18n.t('추정 {{count}}건 확정', { count: n }) } : { error: i18n.t('확정할 추정이 없습니다.') }
  }
  if (cmd.op === 'show_hidden') {
    const n = drawing.shapes.filter(s => s.hidden).length
    return n ? { drawing: showHidden(drawing), detail: i18n.t('꺼 둔 레이어의 도형 {{count}}개 표시', { count: n }) } : { error: i18n.t('꺼 둔 레이어의 도형이 없습니다.') }
  }
  if (cmd.op === 'move_die') {
    if (!die || !scale) return { error: i18n.t('Die 외곽과 실제 크기를 먼저 정해 주세요.') }
    const [dx, dy] = [(cmd.dxUm ?? 0) / scale[0], (cmd.dyUm ?? 0) / scale[1]]
    return { drawing: setDie({ ...drawing, die, scale: state.size }, { ...die, dx: die.dx + dx, dy: die.dy + dy }), detail: i18n.t('Die 위치를 ({{dxUm}}, {{dyUm}}) µm 옮김', { dxUm: cmd.dxUm ?? 0, dyUm: cmd.dyUm ?? 0 }) }
  }
  const ids = commandShapes(drawing, state, cmd)
  const asked = cmd.pattern ?? cmd.look
  if (cmd.op === 'size') {
    if (asked && ids.length === 0) return { error: i18n.t('\'{{asked}}\' 도형을 찾지 못했습니다.', { asked }) }
    const ref = asked ? index.boxes.get(ids[0])! : box
    if (!ref || !die) return { error: i18n.t('Die 외곽을 먼저 정해 주세요.') }
    const ratio = boxH(ref) / boxW(ref)
    const w = cmd.widthUm ?? (cmd.heightUm ?? 0) / ratio
    const h = cmd.heightUm ?? w * ratio
    if (!(w > 0 && h > 0)) return { error: i18n.t('실제 크기(µm)를 알려 주세요.') }
    return {
      drawing: { ...drawing, die, scale: { ref: asked ? ids[0] : null, width_um: round2(w), height_um: round2(h) } },
      detail: `${asked ?? 'Die'} = ${Math.round(w)} × ${Math.round(h)} µm`,
    }
  }
  if (cmd.op !== 'assign' || !cmd.role) return { error: i18n.t('무엇으로 지정할지 알려 주세요.') }
  if (ids.length === 0) return { error: i18n.t('\'{{asked}}\' 도형을 찾지 못했습니다.', { asked: asked ?? '' }) }
  if (cmd.role === 'die') return { drawing: setDie(drawing, dieFromOutline(index, ids.slice(0, 1))), detail: i18n.t('Die 외곽 = {{get}}', { get: oneLine(index.labels.get(ids[0]) ?? '') || ids[0] }) }
  const role = cmd.role === 'none' ? null : cmd.role
  return { drawing: setRole(drawing, ids, role), detail: i18n.t('도형 {{count}}개 → {{drawingRoleLabel}}', { count: ids.length, drawingRoleLabel: role ? DRAWING_ROLE_LABEL[role] : i18n.t('지정 취소') }) }
}

export function showHidden(drawing: TopDrawing): TopDrawing {
  return { ...drawing, shapes: drawing.shapes.map(({ hidden: _hidden, ...s }) => s) }
}

/** What the assistant needs to know about the drawing on the screen. */
export function drawingDigest(drawing: TopDrawing, state: DrawingState, open: boolean, pages: string[]): Record<string, unknown> {
  const { scale } = state
  return {
    open,
    source: drawing.source,
    page: drawing.page,
    pages,
    die: state.die ? { guessed: state.dieGuessed, moved_onto_placement: state.die.dx !== 0 || state.die.dy !== 0 } : null,
    size_um: state.size ? { ...state.size, from: state.sizeFrom } : null,
    named: state.counts,
    // look = id for top.drawing{op:"assign"}; guess is a proposal until accepted
    looks: state.looks.slice(0, 20).map(l => ({
      look: l.id,
      count: l.ids.length,
      size: scale ? `${Math.round(l.width * scale[0])}x${Math.round(l.height * scale[1])}um` : `${l.width.toFixed(1)}x${l.height.toFixed(1)}mm`,
      labels: l.labels.slice(0, 4),
      guess: l.guess,
    })),
    looks_total: state.looks.length,
  }
}

// ---------------------------------------------------------------------------
// Drawing → plan
// ---------------------------------------------------------------------------

const PLAN_ID = 'vs_'
const round2 = (v: number) => Math.round(v * 100) / 100

export function cleanName(label: string): string {
  return label.split('\n')[0].trim().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_$./[\]-]/gu, '').replace(/^_+|_+$/g, '').slice(0, 120)
}

function uniqueName(used: Set<string>, label: string, base: string): string {
  let name = label || `${base}_1`
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${label || base}_${n}`
  used.add(name.toLowerCase())
  return name
}

/** Corner list of a right-angled outline with more than four corners; null for boxes and slanted shapes. */
function steppedOutline(path: number[], toPlan: (x: number, y: number) => [number, number], tol: number): [number, number][] | null {
  const pts: [number, number][] = []
  for (let i = 0; i < path.length - 2; i += 2) pts.push(toPlan(path[i], path[i + 1]))
  const n = pts.length
  if (n < 6 || n > 256) return null
  for (let i = 0; i < n; i++) {
    const [a, b] = [pts[i], pts[(i + 1) % n]]
    if (Math.abs(a[0] - b[0]) <= tol) b[0] = a[0]
    else if (Math.abs(a[1] - b[1]) <= tol) b[1] = a[1]
    else return null
  }
  const corners = pts.filter((p, i) => {
    const [a, b] = [pts[(i + n - 1) % n], pts[(i + 1) % n]]
    return !((a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1]))
  })
  return corners.length > 4 ? corners.map(([x, y]) => [round2(x), round2(y)]) : null
}

export interface DrawingApplyResult {
  plan: TopFloorplanPlan
  summary: string
}

/** Does this plan already come from this drawing? Then applying again only updates it. */
export function isSameDrawing(plan: TopFloorplanPlan, drawing: TopDrawing): boolean {
  return plan.drawing?.source === drawing.source && plan.drawing.page === drawing.page
}

/**
 * Put the named shapes into the plan. Entries made from the same drawing before keep the moves and
 * names given in TOP Planning unless the die or scale changed. `keepBlocks` also keeps blocks that
 * did not come from the drawing.
 */
export function applyDrawing(
  draft: TopDrawing,
  state: DrawingState,
  plan: TopFloorplanPlan,
  keepBlocks: boolean,
): DrawingApplyResult | { error: string } {
  if (!state.die || !state.box) return { error: i18n.t('Die 외곽을 먼저 정해 주세요.') }
  if (!state.scale) return { error: i18n.t('Die의 실제 크기를 입력해 주세요.') }
  const drawing = withDie(draft, state)
  const [sx, sy] = state.scale
  const [x0, y0, x1, y1] = state.box
  const again = isSameDrawing(plan, drawing)
  const samePlace = again
    && JSON.stringify([plan.drawing!.die, plan.drawing!.scale]) === JSON.stringify([drawing.die, drawing.scale])
  const keepOthers = again || keepBlocks
  const others = keepOthers ? plan.subblocks.filter(sb => !sb.id.startsWith(PLAN_ID)) : []
  const before = new Map(again ? plan.subblocks.map(sb => [sb.id, sb]) : [])

  const used = new Set(others.map(sb => sb.inst_name.toLowerCase()))
  const placed = (id: string) => {
    const b = state.index.boxes.get(id)!
    return {
      llx: round2((b[0] - x0) * sx),
      lly: round2((b[1] - y0) * sy),
      width: Math.max(0.01, round2(boxW(b) * sx)),
      height: Math.max(0.01, round2(boxH(b) * sy)),
    }
  }

  const blocks: TopSubblockEntry[] = []
  const pads: TopPad[] = []
  const padNames = new Set<string>()
  for (const shape of state.index.areas) {
    const role = drawing.roles[shape.id]
    if (!role || role === 'hide') continue
    const id = `${PLAN_ID}${shape.id}`
    const at = placed(shape.id)
    const text = oneLine(state.index.labels.get(shape.id) ?? '')
    const label = cleanName(state.index.labels.get(shape.id) ?? '')
    if (role === 'pad') {
      pads.push({ id, name: uniqueName(padNames, label, 'pad'), ...at })
      continue
    }
    const kind = role === 'macro' ? 'macro' : 'subblock'
    const old = before.get(id)
    if (old?.kind === kind && samePlace) {
      used.add(old.inst_name.toLowerCase())
      blocks.push(old)
      continue
    }
    const polygon = role === 'block' && shape.paths.length === 1
      ? steppedOutline(shape.paths[0], (x, y) => [(x - x0) * sx - at.llx, (y - y0) * sy - at.lly], Math.min(at.width, at.height) * 0.01)
      : null
    if (old?.kind === kind) {
      used.add(old.inst_name.toLowerCase())
      blocks.push({ ...old, ...at, polygon })
      continue
    }
    const name = uniqueName(used, label, role === 'macro' ? 'macro' : 'blk')
    blocks.push({
      id,
      inst_name: name,
      master: name,
      kind,
      mode: 'blackbox',
      ...at,
      orient: 'N',
      halo_um: [0, 0, 0, 0],
      core_margin_um: 0,
      polygon,
      color: TOP_SUBBLOCK_PALETTE[blocks.length % TOP_SUBBLOCK_PALETTE.length],
      locked: false,
      est_std_area_um2: 0,
      est_macro_area_um2: 0,
      area_source: 'manual',
      target_util_pct: null,
      custom_pins: [],
      note: text ? i18n.t('도면 글자: {{text}}', { text }).slice(0, 500) : '',
    })
  }
  const subblocks = [...others, ...blocks]
  if (subblocks.length > MAX_PLAN_BLOCKS) return { error: i18n.t('Macro·블록은 {{maxPlanBlocks}}개까지 넣을 수 있습니다 (지금 {{subblockCount}}개).', { maxPlanBlocks: MAX_PLAN_BLOCKS, subblockCount: subblocks.length }) }
  if (pads.length > MAX_PLAN_PADS) return { error: i18n.t('Pad는 {{maxPlanPads}}개까지 넣을 수 있습니다 (지금 {{padCount}}개).', { maxPlanPads: MAX_PLAN_PADS, padCount: pads.length }) }

  const dieW = round2((x1 - x0) * sx)
  const dieH = round2((y1 - y0) * sy)
  const { ids, dx, dy } = state.die
  const outline = ids.length === 1 ? state.index.byId.get(ids[0]) : undefined
  const diePolygon = outline && outline.paths.length === 1
    ? steppedOutline(outline.paths[0], (x, y) => [(x + dx - x0) * sx, (y + dy - y0) * sy], Math.min(dieW, dieH) * 0.005)
    : null
  const insts = new Set([TOP_IO_INST, ...subblocks.map(sb => sb.inst_name)])
  const next: TopFloorplanPlan = {
    ...(keepOthers ? plan : { base_fp_version_id: plan.base_fp_version_id, note: '', target_util_pct: plan.target_util_pct }),
    title: keepOthers ? plan.title : drawing.source.replace(/\.vsdx$/i, ''),
    note: keepOthers ? plan.note : '',
    die_width_um: dieW,
    die_height_um: dieH,
    die_polygon: diePolygon ?? [[0, 0], [dieW, 0], [dieW, dieH], [0, dieH]],
    subblocks,
    bus_links: keepOthers ? plan.bus_links.filter(l => insts.has(l.src_inst) && insts.has(l.dst_inst)) : [],
    top_pins: keepOthers ? plan.top_pins : [],
    pads,
    drawing,
    has_drawing: true,
  }
  const counts = [
    [state.counts.macro, 'Macro'],
    [state.counts.block, i18n.t('블록')],
    [pads.length, 'Pad'],
  ].filter(([n]) => n).map(([n, label]) => i18n.t('{{label}} {{count}}개', { label, count: n }))
  return { plan: next, summary: i18n.t('도면을 TOP 계획에 적용했습니다 (Die {{dieW}} × {{dieH}} µm{{counts}}).', { dieW: Math.round(dieW), dieH: Math.round(dieH), counts: counts.length ? ` · ${counts.join(' · ')}` : '' }) }
}

/** What still shows under the plan: shapes on the die that did not become plan entries and are not hidden. */
export function underlayOf(drawing: TopDrawing): { shapes: DrawingShape[]; box: DrawingBox; scale: [number, number] } | null {
  const index = indexDrawing(drawing.shapes)
  const box = dieBox(index, drawing.die)
  const { scale } = drawing
  const ref = scale?.ref ? index.boxes.get(scale.ref) : box
  if (!box || !scale || !ref || !drawing.die) return null
  const dieIds = drawing.die.ids
  const named = new Set(Object.keys(drawing.roles))
  const labelOwners = index.areas.filter(s => named.has(s.id)).map(s => index.boxes.get(s.id)!)
  const shapes = drawing.shapes.filter(s => {
    const b = index.boxes.get(s.id)!
    if (s.hidden || s.kind === 'picture' || named.has(s.id) || dieIds.includes(s.id) || !centreIn(box, b)) return false
    // The label of a placed block is already its name.
    return s.kind !== 'text' || !labelOwners.some(o => centreIn(o, b))
  })
  return { shapes, box, scale: [scale.width_um / boxW(ref), scale.height_um / boxH(ref)] }
}
