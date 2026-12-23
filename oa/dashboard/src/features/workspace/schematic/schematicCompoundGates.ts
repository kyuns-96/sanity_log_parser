/**
 * Compound (AOI/OAI family) gates drawn as their real AND/OR stages.
 *
 * The function is inferred from the master name and accepted only when the input pins agree with
 * it; otherwise the caller keeps the generic box rather than showing wrong logic.
 */
import type { SchematicNode, SchematicPin } from './schematicTypes'
import { GATE_BUBBLE_RADIUS, gateLeftCurveX } from './schematicGateSymbols'

type Op = 'AND' | 'OR'
type Leaf = { pin: SchematicPin; inverted: boolean }
type Gate = { op: Op; inverted: boolean; kids: LogicTree[] }
export type LogicTree = Leaf | Gate

const isLeaf = (t: LogicTree): t is Leaf => 'pin' in t
const opOf = (letter: string): Op => (letter === 'A' ? 'AND' : 'OR')

type InputPin = Leaf & { group: string; index: number }

function readInputs(pins: SchematicPin[]): InputPin[] | null {
  const out: InputPin[] = []
  for (const pin of pins) {
    // A trailing N marks an active-low input: A0N, BN, B_N.
    const m = /^([A-Z]+?)(\d*)_?(N?)$/.exec(pin.name.toUpperCase())
    if (!m) return null
    out.push({ pin, inverted: m[3] === 'N', group: m[1], index: Number(m[2] || 0) })
  }
  return out.sort((a, b) => a.group.localeCompare(b.group) || a.index - b.index)
}

/** Split the inputs into groups of the given sizes, by pin letter (A1 A2 B) or by position (A B C, IN1 IN2 IN3). */
function groupInputs(inputs: InputPin[], sizes: number[], ordered: boolean): Leaf[][] | null {
  if (sizes.some(s => s < 1) || sizes.reduce((a, b) => a + b, 0) !== inputs.length) return null
  const byLetter = new Map<string, Leaf[]>()
  for (const p of inputs) byLetter.set(p.group, [...(byLetter.get(p.group) ?? []), { pin: p.pin, inverted: p.inverted }])
  const groups = [...byLetter.values()]
  if (groups.length === 1 || groups.length === inputs.length) {
    const flat = groups.flat()
    let at = 0
    return sizes.map(s => flat.slice(at, (at += s)))
  }
  if (groups.length !== sizes.length) return null
  if (ordered) return groups.every((g, i) => g.length === sizes[i]) ? groups : null
  const rest = [...groups]
  const picked: Leaf[][] = []
  for (const s of sizes) {
    const i = rest.findIndex(g => g.length === s)
    if (i < 0) return null
    picked.push(...rest.splice(i, 1))
  }
  return picked
}

const stage = (op: Op, kids: LogicTree[], inverted = false): LogicTree =>
  kids.length === 1 && !inverted ? kids[0] : { op, inverted, kids }

function buildTree(prefix: string, letters: string, inverted: boolean, sizes: number[], inputs: InputPin[]): Gate | null {
  const chain = letters.length > 2
  const groups = groupInputs(inputs, sizes, chain || prefix !== '')
  if (!groups) return null
  const first = opOf(letters[0])
  const last = opOf(letters[letters.length - 1])
  if (chain) {
    // AOAI211: ((A1 & A2) | B) & C, one letter per stage.
    if (prefix || sizes.length !== letters.length || sizes[0] < 2 || sizes.slice(1).some(s => s !== 1)) return null
    let tree = stage(first, groups[0])
    for (let i = 1; i < letters.length; i++) {
      tree = { op: opOf(letters[i]), inverted: inverted && i === letters.length - 1, kids: [tree, ...groups[i]] }
    }
    return tree as Gate
  }
  if (prefix) {
    // IAO/IOA (first group) and MAOI/MOAI (second group) feed one group through the final gate's own inverted type.
    const special = prefix === 'I' ? 0 : 1
    if (sizes.length !== 2 || sizes[special] < 2 || (prefix === 'M') !== inverted) return null
    return { op: last, inverted: true, kids: groups.map((g, i) => (i === special ? stage(last, g, true) : stage(first, g))) }
  }
  return { op: last, inverted, kids: groups.map(g => stage(first, g)) }
}

/** Gate tree of a compound cell, or null when the name and pins do not pin down its function. */
export function resolveCompoundLogic(node: SchematicNode, inputPins: SchematicPin[]): LogicTree | null {
  if (inputPins.length < 2 || (node.hidden_pin_count ?? 0) > 0) return null
  const master = (node.master || '').toUpperCase()
  const inputs = readInputs(inputPins)
  if (!inputs) return null

  // AOI2222, OAI33, AO21, OA211, AOI2BB1, IAO21, MAOI22, AOAI211 ... and the A21OI / O21AI spelling.
  const a = /(?:^|_)([IM]?)((?:AO|OA)+[AO]?)(I?)(\d+)(BB(?=\d))?(\d*)(B?)/.exec(master)
  const b = a ? null : /(?:^|_)([AO])(\d{2,})(B?)([AO])(I?)(?![A-Z])/.exec(master)
  if (a || b) {
    const [prefix, letters, inv, digits, lowSuffix] = a
      ? [a[1], a[2], a[3], a[4] + a[6], a[5] || a[7]]
      : [ '', b![1] + b![4], b![5], b![2], b![3]]
    if (letters[0] === letters[letters.length - 1] && letters.length === 2) return null
    if (lowSuffix && !inputs.some(p => p.inverted)) return null
    // The last digits may be a drive strength; the pin count tells.
    for (let n = digits.length; n >= 2; n--) {
      const tree = buildTree(prefix, letters, inv === 'I', [...digits.slice(0, n)].map(Number), inputs)
      if (tree) return tree
    }
    return null
  }

  // Simple gates with active-low inputs: NAND2B (AN, B), and IND2 / INR3 / IIND4 (first letter group inverted).
  const c = /(?:^|_)(I*)(NAND|NOR|AND|OR|ND|NR|AN)(\d)/.exec(master)
  if (!c || Number(c[3]) !== inputs.length) return null
  if (c[1]) {
    if (!/^N/.test(c[2]) || inputs.filter(p => p.group === inputs[0].group).length !== c[1].length) return null
    for (const p of inputs) p.inverted = p.group === inputs[0].group
  }
  if (!inputs.some(p => p.inverted)) return null
  const op: Op = /^(NAND|AND|ND|AN)$/.test(c[2]) ? 'AND' : 'OR'
  return { op, inverted: /^N/.test(c[2]), kids: inputs.map(p => ({ pin: p.pin, inverted: p.inverted })) }
}

export type CompoundStage = {
  kind: 'AND' | 'NAND' | 'OR' | 'NOR'
  x: number
  y: number
  width: number
  height: number
  /** Straight back edge beyond the body, for stages with more inputs than the body can hold. */
  back: { y1: number; y2: number } | null
}

/** Coordinates are relative to the cell's top-left corner. */
export type CompoundGeometry = {
  width: number
  height: number
  outY: number
  inputs: { pin: SchematicPin; y: number }[]
  stages: CompoundStage[]
  wires: { x1: number; x2: number; y: number }[]
  bubbles: { cx: number; cy: number; r: number }[]
}

const ROW = 18
const GROUP_GAP = 8
const STAGE_GAP = 14
const MAX_BODY = 72
/** Lead-in before the first stage; also fits an input bubble. */
const LEAD = 10
const LOW_R = 3

/** Lay the tree out with every wire straight: each stage is centred on its own inputs. */
export function layoutCompound(root: LogicTree, wireOrder?: (pin: SchematicPin) => number): CompoundGeometry {
  // Inputs of one stage are interchangeable, so they follow the incoming wires.
  const rankOf = (t: LogicTree): number => (isLeaf(t) ? wireOrder!(t.pin) : Math.min(...t.kids.map(rankOf)))
  const kidsOf = (g: Gate) => (wireOrder ? [...g.kids].sort((p, q) => rankOf(p) - rankOf(q)) : g.kids)

  type Placed = { tree: LogicTree; y: number; depth: number; kids: Placed[] }
  const inputs: CompoundGeometry['inputs'] = []
  const columns: { width: number; inverted: boolean }[] = []
  let cursor = 0
  const single = isLeaf(root) || root.kids.every(isLeaf)
  const bodyOf = (kids: Placed[], final: boolean) => {
    const span = kids[kids.length - 1].y - kids[0].y
    // A lone gate keeps the size of the plain AND/OR symbols.
    if (single) return { height: span + ROW, width: 44 }
    const height = Math.min(MAX_BODY, span + (final ? 18 : 14))
    return { height, width: Math.round(Math.max(30, Math.min(final ? 46 : 38, height * 0.92))) }
  }
  const place = (tree: LogicTree, depth: number): Placed => {
    if (isLeaf(tree)) {
      const y = cursor + ROW / 2
      cursor += ROW
      inputs.push({ pin: tree.pin, y })
      return { tree, y, depth, kids: [] }
    }
    const kids: Placed[] = []
    kidsOf(tree).forEach((kid, i) => {
      if (i && (!isLeaf(kid) || !isLeaf(kids[i - 1].tree))) cursor += GROUP_GAP
      kids.push(place(kid, depth + 1))
    })
    const col = (columns[depth] ??= { width: 0, inverted: false })
    col.width = Math.max(col.width, bodyOf(kids, depth === 0).width)
    col.inverted ||= tree.inverted
    return { tree, y: Math.round((kids[0].y + kids[kids.length - 1].y) / 2), depth, kids }
  }
  const top = place(root, 0)

  // Column right edges, deepest stage first.
  const right: number[] = []
  let x = LEAD
  for (let d = columns.length - 1; d >= 0; d--) {
    x += columns[d].width + (columns[d].inverted ? GATE_BUBBLE_RADIUS * 2 : 0)
    right[d] = x
    if (d) x += STAGE_GAP
  }

  const stages: CompoundStage[] = []
  const wires: CompoundGeometry['wires'] = []
  const bubbles: CompoundGeometry['bubbles'] = []
  const draw = (p: Placed) => {
    if (isLeaf(p.tree)) return
    const { op, inverted } = p.tree
    const body = bodyOf(p.kids, p.depth === 0)
    const kind = inverted ? (op === 'AND' ? 'NAND' : 'NOR') : op
    const width = columns[p.depth].width + (inverted ? GATE_BUBBLE_RADIUS * 2 : 0)
    const gx = right[p.depth] - width
    const gy = p.y - body.height / 2
    const first = p.kids[0].y
    const last = p.kids[p.kids.length - 1].y
    const y1 = first < gy + 4 ? first - 6 : gy
    const y2 = last > gy + body.height - 4 ? last + 6 : gy + body.height
    stages.push({ kind, x: gx, y: gy, width, height: body.height, back: y1 < gy || y2 > gy + body.height ? { y1, y2 } : null })
    for (const kid of p.kids) {
      let end = gateLeftCurveX(kind, gx, gy, width, body.height, kid.y)
      if (isLeaf(kid.tree) && kid.tree.inverted) {
        bubbles.push({ cx: end - LOW_R, cy: kid.y, r: LOW_R })
        end -= LOW_R * 2
      }
      const start = isLeaf(kid.tree) ? 0 : right[kid.depth]
      if (end > start) wires.push({ x1: start, x2: end, y: kid.y })
      draw(kid)
    }
  }
  draw(top)
  return { width: right[0], height: cursor, outY: top.y, inputs, stages, wires, bubbles }
}
