/** The part of Mermaid styling (`classDef`, `class`, `:::name`, `style`) that the data-flow chart draws. */

export interface MermaidStyle {
  fill?: string
  stroke?: string
  color?: string
  strokeWidth?: number
  /** SVG dash pattern, e.g. `5 5`. */
  dash?: string
}

/** Plain colours only: a diagram must not be able to load anything through `url(...)`. */
const COLOR = /^(?:#[0-9a-f]{3,8}|[a-z]{3,24}|(?:rgb|hsl)a?\([\d\s.,%/]+\))$/i
/** Class names that say the block is not part of this design. */
const VIRTUAL_CLASS = /ghost|virtual|dummy|phantom|external/i

/** Reads `fill:#fff,stroke:#999,stroke-dasharray: 5 5`; anything else in it is ignored. */
export function parseMermaidStyle(css: string): MermaidStyle {
  const out: MermaidStyle = {}
  for (const part of css.replace(/\\,/g, ' ').split(/[,;](?=\s*[\w-]+\s*:)/)) {
    const at = part.indexOf(':')
    if (at < 0) continue
    const name = part.slice(0, at).trim().toLowerCase()
    const value = part.slice(at + 1).replace(/!important|;\s*$/gi, '').trim()
    if ((name === 'fill' || name === 'stroke' || name === 'color') && COLOR.test(value)) out[name] = value
    else if (name === 'stroke-width' && Number.parseFloat(value) >= 0) out.strokeWidth = Math.min(6, Number.parseFloat(value))
    else if (name === 'stroke-dasharray' && /^[\d.]+(?:(?:px)?[\s,]+[\d.]+)*(?:px)?$/.test(value) && /[1-9]/.test(value)) {
      out.dash = value.replace(/px|,/g, ' ').replace(/\s+/g, ' ').trim()
    }
  }
  return out
}

/** Collects the styling statements of one diagram; what they apply to may be declared later. */
export class MermaidStyles {
  private readonly defs = new Map<string, MermaidStyle>()
  private readonly classes = new Map<string, string[]>()
  private readonly own = new Map<string, MermaidStyle>()

  /** Returns whether the statement was a styling one. */
  read(line: string): boolean {
    const m = /^(classDef|class|style)\s+(.+)$/i.exec(line)
    if (!m) return false
    const [, keyword, rest] = m
    if (keyword.toLowerCase() === 'class') {
      const c = /^(.+?)\s+([\w-]+)$/.exec(rest.trim())
      if (c) for (const id of names(c[1])) this.addClass(id, c[2])
      return true
    }
    const def = /^([\w.-]+(?:\s*,\s*[\w.-]+)*)\s+(.+)$/.exec(rest)
    if (!def) return true
    const into = keyword.toLowerCase() === 'style' ? this.own : this.defs
    const style = parseMermaidStyle(def[2])
    for (const name of names(def[1])) into.set(name, { ...into.get(name), ...style })
    return true
  }

  addClass(id: string, name: string) {
    const list = this.classes.get(id) || []
    if (!list.includes(name)) this.classes.set(id, [...list, name])
  }

  /** Names that styling refers to. */
  targets(): string[] {
    return [...new Set([...this.classes.keys(), ...this.own.keys()])]
  }

  /** Style of a node or subgraph; `classDef default` is for nodes only. */
  of(id: string, isNode: boolean): MermaidStyle | undefined {
    const style = Object.assign({}, isNode ? this.defs.get('default') : {}, this.written(id))
    return Object.keys(style).length ? style : undefined
  }

  /** Whether the diagram draws this node as one that is only there for context. */
  isVirtual(id: string, namesBlock: boolean): boolean {
    if (this.classes.get(id)?.some(c => VIRTUAL_CLASS.test(c))) return true
    return !namesBlock && Boolean(this.written(id).dash)
  }

  private written(id: string): MermaidStyle {
    return Object.assign({}, ...(this.classes.get(id) || []).map(c => this.defs.get(c)), this.own.get(id))
  }
}

const names = (list: string) => list.split(',').map(s => s.trim()).filter(Boolean)

/** Dark or light text for a fill given as hex or rgb; named colours are mostly light. */
export function inkOn(fill: string): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})/i.exec(fill)?.[1]
  const rgb = hex
    ? (hex.length === 3 ? [...hex].map(c => c + c) : hex.match(/../g)!).map(h => parseInt(h, 16))
    : /^rgb/i.test(fill) ? (fill.match(/[\d.]+/g) || []).slice(0, 3).map(Number) : [255, 255, 255]
  return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] < 140 ? '#ffffff' : '#0f172a'
}
