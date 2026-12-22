/**
 * Authentic IEEE / Verdi-style EDA Gate Symbol Geometry & Master-Fallback Classification.
 *
 * Renders crisp parametric SVG outlines for BUF, INV, AND, NAND, OR, NOR, XOR, XNOR,
 * MUX, ICG, FF, LATCH, TIE_HI, TIE_LO, and compound AOI/OAI/ADD gates — with exact
 * concave/slanted left-edge intersection points so input lead-in wires never float.
 */
import type { SchematicNode } from './schematicTypes'

export type GateSymbolKind =
  | 'PORT_IN'
  | 'PORT_OUT'
  | 'PORT_INOUT'
  | 'BUF_CHAIN'
  | 'BUF'
  | 'INV'
  | 'AND'
  | 'NAND'
  | 'OR'
  | 'NOR'
  | 'XOR'
  | 'XNOR'
  | 'MUX'
  | 'ICG'
  | 'FF'
  | 'LATCH'
  | 'TIE_HI'
  | 'TIE_LO'
  | 'AOI'
  | 'OAI'
  | 'ADDER'
  | 'MACRO'
  | 'COMBO'
  | 'UNKNOWN'

export const GATE_BUBBLE_RADIUS = 4.6

/**
 * Resolve the visual gate symbol kind from `node.logic_kind`, falling back to `node.master`
 * heuristics when an older DB stored a standard cell as `UNKNOWN` or `COMBO`.
 */
export function resolveGateSymbolKind(node: SchematicNode): GateSymbolKind {
  const k = (node.logic_kind || '').toUpperCase()
  const m = (node.master || '').toUpperCase()

  if (
    k === 'PORT_IN' ||
    k === 'PORT_OUT' ||
    k === 'PORT_INOUT' ||
    k === 'BUF_CHAIN' ||
    k === 'BUF' ||
    k === 'INV' ||
    k === 'AND' ||
    k === 'NAND' ||
    k === 'OR' ||
    k === 'NOR' ||
    k === 'XOR' ||
    k === 'XNOR' ||
    k === 'MUX' ||
    k === 'ICG' ||
    k === 'FF' ||
    k === 'LATCH' ||
    k === 'TIE_HI' ||
    k === 'TIE_LO' ||
    k === 'MACRO'
  ) {
    return k as GateSymbolKind
  }

  // Refine COMBO or recover UNKNOWN from master cell naming conventions (no DB re-extract needed)
  if (/(?:^|_)AOI\d/.test(m)) return 'AOI'
  if (/(?:^|_)OAI\d/.test(m)) return 'OAI'
  if (/(?:^|_)(?:FA|HA|ADD|ADDF|ADDH)\d?/.test(m)) return 'ADDER'

  if (k === 'UNKNOWN' || k === 'COMBO' || !k) {
    if (/(?:^|_)TIEH|TIE1|TIEHI|LOGIC1/.test(m)) return 'TIE_HI'
    if (/(?:^|_)TIEL|TIE0|TIELO|LOGIC0/.test(m)) return 'TIE_LO'
    if (/ICG|CKLNQ|CKLHQ|CLKGAT|CGLP|PREICG|LATCG/.test(m)) return 'ICG'
    if (/(?:^|_)S?DFF|FLOP|MSFF|SYNCFF/.test(m)) return 'FF'
    if (/LATCH|DLH|DLL|LDN|LDP|TLAT/.test(m)) return 'LATCH'
    if (/MUX|MX[248]|MXI[248]|CKMUX/.test(m)) return 'MUX'
    if (/(?:^|_)C?K?XNOR|(?:^|_)XNR[234]/.test(m)) return 'XNOR'
    if (/(?:^|_)C?K?XOR|(?:^|_)XR[234]/.test(m)) return 'XOR'
    if (/(?:^|_)C?K?NAND|(?:^|_)ND[234]/.test(m)) return 'NAND'
    if (/(?:^|_)C?K?NOR|(?:^|_)NR[234]/.test(m)) return 'NOR'
    if (/(?:^|_)C?K?AND|(?:^|_)AN[234]/.test(m)) return 'AND'
    if (/(?:^|_)C?K?OR[234]|(?:^|_)OR[234]X|(?:^|_)OR\b/.test(m)) return 'OR'
    if (/(?:^|_)C?K?INV|INVD|CKND|INVX|^IV/.test(m)) return 'INV'
    if (/(?:^|_)C?K?BUF|BUFD|BUFX|CKBD|DEL[0-9]|DLY/.test(m)) return 'BUF'
  }

  return k === 'COMBO' ? 'COMBO' : 'UNKNOWN'
}

/**
 * Compact symbolic logic gates use classic IEEE shapes with Verdi-style external labels
 * (instance name above, master name below) instead of rectangular boxes.
 */
export function isSymbolicLogicGate(kind: GateSymbolKind): boolean {
  return (
    kind === 'BUF' ||
    kind === 'INV' ||
    kind === 'AND' ||
    kind === 'NAND' ||
    kind === 'OR' ||
    kind === 'NOR' ||
    kind === 'XOR' ||
    kind === 'XNOR' ||
    kind === 'TIE_HI' ||
    kind === 'TIE_LO'
  )
}

export function isInvertedGate(kind: GateSymbolKind): boolean {
  return kind === 'INV' || kind === 'NAND' || kind === 'NOR' || kind === 'XNOR'
}

export function gateBubbleRadius(kind: GateSymbolKind): number {
  return isInvertedGate(kind) || kind === 'AOI' || kind === 'OAI' ? GATE_BUBBLE_RADIUS : 0
}

/**
 * Compute exact X coordinate on the left body curve/edge of a symbolic gate at vertical coordinate `py`,
 * so input lead-in wires meet concave OR/NOR/XOR/XNOR arcs cleanly with zero floating gaps.
 */
export function gateLeftCurveX(
  kind: GateSymbolKind,
  x: number,
  y: number,
  w: number,
  h: number,
  py: number,
): number {
  const t = Math.max(0, Math.min(1, (py - y) / Math.max(1, h)))
  const s = 1 - t
  if (kind === 'OR' || kind === 'NOR') {
    const curveDepth = Math.min(18, w * 0.24)
    // Quadratic Bezier from (x, y) via control (x + curveDepth, y + h/2) to (x, y + h):
    // B_x(t) = x + 2*s*t*curveDepth
    return x + 2 * s * t * curveDepth
  }
  if (kind === 'XOR' || kind === 'XNOR') {
    const xorGap = 7
    const curveDepth = Math.min(16, w * 0.22)
    // Lead-in connects cleanly to the outer XOR input arc at `x`
    return x + 2 * s * t * curveDepth + Math.min(0, xorGap * 0)
  }
  return x
}

export interface GateShapeGeometry {
  bodyPath: string
  extraPaths?: string[]
  bubble?: { cx: number; cy: number; r: number }
  centerGlyph?: string
  centerOffsetX?: number
}

/**
 * Parametric SVG geometry for IEEE logic gate symbols inside bounding box `(x, y, w, h)`.
 * Output tip (or outer edge of inversion bubble) always ends strictly at `x + w, y + h / 2`.
 */
export function buildSymbolicGateGeometry(
  kind: GateSymbolKind,
  x: number,
  y: number,
  w: number,
  h: number,
): GateShapeGeometry | null {
  const r = isInvertedGate(kind) ? GATE_BUBBLE_RADIUS : 0
  const bodyEnd = x + w - r * 2
  const cy = y + h / 2

  if (kind === 'BUF' || kind === 'INV') {
    const bodyPath = `M ${x.toFixed(1)} ${y.toFixed(1)} L ${bodyEnd.toFixed(1)} ${cy.toFixed(1)} L ${x.toFixed(1)} ${(y + h).toFixed(1)} Z`
    return {
      bodyPath,
      bubble: r > 0 ? { cx: x + w - r, cy, r } : undefined,
      centerGlyph: kind === 'BUF' ? '1' : undefined,
      centerOffsetX: -w * 0.14,
    }
  }

  if (kind === 'AND' || kind === 'NAND') {
    const bw = bodyEnd - x
    const arcR = h / 2
    const straightEnd = Math.max(x + 8, bodyEnd - Math.min(arcR, bw * 0.56))
    const rx = Math.max(8, bodyEnd - straightEnd)
    const bodyPath = [
      `M ${x.toFixed(1)} ${y.toFixed(1)}`,
      `L ${straightEnd.toFixed(1)} ${y.toFixed(1)}`,
      `A ${rx.toFixed(1)} ${arcR.toFixed(1)} 0 0 1 ${straightEnd.toFixed(1)} ${(y + h).toFixed(1)}`,
      `L ${x.toFixed(1)} ${(y + h).toFixed(1)}`,
      'Z',
    ].join(' ')
    return {
      bodyPath,
      bubble: r > 0 ? { cx: x + w - r, cy, r } : undefined,
      centerGlyph: '&',
      centerOffsetX: -r * 0.5,
    }
  }

  if (kind === 'OR' || kind === 'NOR') {
    const bw = bodyEnd - x
    const curveIn = Math.min(18, w * 0.24)
    const topShoulderX = x + bw * 0.42
    const bodyPath = [
      `M ${x.toFixed(1)} ${y.toFixed(1)}`,
      `L ${topShoulderX.toFixed(1)} ${y.toFixed(1)}`,
      `Q ${(x + bw * 0.82).toFixed(1)} ${y.toFixed(1)} ${bodyEnd.toFixed(1)} ${cy.toFixed(1)}`,
      `Q ${(x + bw * 0.82).toFixed(1)} ${(y + h).toFixed(1)} ${topShoulderX.toFixed(1)} ${(y + h).toFixed(1)}`,
      `L ${x.toFixed(1)} ${(y + h).toFixed(1)}`,
      `Q ${(x + curveIn).toFixed(1)} ${cy.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)}`,
      'Z',
    ].join(' ')
    return {
      bodyPath,
      bubble: r > 0 ? { cx: x + w - r, cy, r } : undefined,
      centerGlyph: '≥1',
      centerOffsetX: curveIn * 0.18 - r * 0.4,
    }
  }

  if (kind === 'XOR' || kind === 'XNOR') {
    const xorGap = 7.5
    const bodyX = x + xorGap
    const bw = Math.max(24, bodyEnd - bodyX)
    const curveIn = Math.min(16, w * 0.22)
    const topShoulderX = bodyX + bw * 0.40
    const bodyPath = [
      `M ${bodyX.toFixed(1)} ${y.toFixed(1)}`,
      `L ${topShoulderX.toFixed(1)} ${y.toFixed(1)}`,
      `Q ${(bodyX + bw * 0.82).toFixed(1)} ${y.toFixed(1)} ${bodyEnd.toFixed(1)} ${cy.toFixed(1)}`,
      `Q ${(bodyX + bw * 0.82).toFixed(1)} ${(y + h).toFixed(1)} ${topShoulderX.toFixed(1)} ${(y + h).toFixed(1)}`,
      `L ${bodyX.toFixed(1)} ${(y + h).toFixed(1)}`,
      `Q ${(bodyX + curveIn).toFixed(1)} ${cy.toFixed(1)} ${bodyX.toFixed(1)} ${y.toFixed(1)}`,
      'Z',
    ].join(' ')
    // Characteristic double concave arc on left edge of XOR/XNOR
    const extraArc = `M ${x.toFixed(1)} ${(y + 1).toFixed(1)} Q ${(x + curveIn).toFixed(1)} ${cy.toFixed(1)} ${x.toFixed(1)} ${(y + h - 1).toFixed(1)}`
    return {
      bodyPath,
      extraPaths: [extraArc],
      bubble: r > 0 ? { cx: x + w - r, cy, r } : undefined,
      centerGlyph: '=1',
      centerOffsetX: xorGap * 0.5 - r * 0.4,
    }
  }

  if (kind === 'TIE_HI') {
    // Classic VDD T-bar + output tap to (x + w, cy)
    const stemX = x + w * 0.36
    const topY = y + 8
    const bodyPath = `M ${(stemX - 13).toFixed(1)} ${topY.toFixed(1)} L ${(stemX + 13).toFixed(1)} ${topY.toFixed(1)} M ${stemX.toFixed(1)} ${topY.toFixed(1)} L ${stemX.toFixed(1)} ${cy.toFixed(1)} L ${(x + w).toFixed(1)} ${cy.toFixed(1)}`
    return { bodyPath, centerGlyph: '1', centerOffsetX: 0 }
  }

  if (kind === 'TIE_LO') {
    // Classic 3-bar GND symbol + output tap to (x + w, cy)
    const stemX = x + w * 0.36
    const gndY = y + h - 13
    const bodyPath = [
      `M ${stemX.toFixed(1)} ${cy.toFixed(1)} L ${(x + w).toFixed(1)} ${cy.toFixed(1)}`,
      `M ${stemX.toFixed(1)} ${cy.toFixed(1)} L ${stemX.toFixed(1)} ${gndY.toFixed(1)}`,
      `M ${(stemX - 12).toFixed(1)} ${gndY.toFixed(1)} L ${(stemX + 12).toFixed(1)} ${gndY.toFixed(1)}`,
      `M ${(stemX - 8).toFixed(1)} ${(gndY + 4.5).toFixed(1)} L ${(stemX + 8).toFixed(1)} ${(gndY + 4.5).toFixed(1)}`,
      `M ${(stemX - 4).toFixed(1)} ${(gndY + 9).toFixed(1)} L ${(stemX + 4).toFixed(1)} ${(gndY + 9).toFixed(1)}`,
    ].join(' ')
    return { bodyPath, centerGlyph: '0', centerOffsetX: 0 }
  }

  return null
}

/** Palette CSS class name matching `schematic.css` (.sch-k-*) */
export function gateSymbolClass(kind: GateSymbolKind): string {
  switch (kind) {
    case 'PORT_IN':
      return 'sch-k-portin'
    case 'PORT_OUT':
    case 'PORT_INOUT':
      return 'sch-k-portout'
    case 'MUX':
      return 'sch-k-mux'
    case 'ICG':
      return 'sch-k-icg'
    case 'FF':
    case 'LATCH':
      return 'sch-k-ff'
    case 'BUF_CHAIN':
      return 'sch-k-chain'
    case 'TIE_HI':
    case 'TIE_LO':
      return 'sch-k-tie'
    case 'MACRO':
      return 'sch-k-macro'
    case 'BUF':
      return 'sch-k-buf'
    case 'INV':
      return 'sch-k-inv'
    case 'AND':
    case 'NAND':
      return 'sch-k-and'
    case 'OR':
    case 'NOR':
      return 'sch-k-or'
    case 'XOR':
    case 'XNOR':
      return 'sch-k-xor'
    case 'AOI':
    case 'OAI':
    case 'ADDER':
    case 'COMBO':
      return 'sch-k-combo'
    default:
      return 'sch-k-default'
  }
}
