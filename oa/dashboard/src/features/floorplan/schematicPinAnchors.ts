/**
 * Resolve schematic net endpoints to physical pin centers.
 *
 * `DAFPNETL` cone nodes carry instance *center* coordinates only, so pins are looked up client-side
 * from `DAFPCELL` (cell geometry) + `DAFPPIN1` (pin templates / orientation).
 */
import type { SchematicEdge, SchematicNode } from '@/features/workspace/schematic/schematicTypes'
import type { CellPackStore, ChunkBlockMeta } from './cellPack'
import type { EffectiveMacroBox } from './floorplanApi'
import type { PinPackStore, ResolvedInstancePins } from './pinPack'

export interface SchematicPinAnchor {
  nodeId: string
  pin: string
  x: number
  y: number
  isDriver: boolean
  /** False while (or if) the physical pin is unavailable and the instance center is used instead. */
  exact: boolean
}

export interface SchematicPinAnchors {
  byKey: Map<string, SchematicPinAnchor>
  missingCellChunks: ChunkBlockMeta[]
  missingPinChunks: number[]
}

export function schematicPinKey(nodeId: string, pin: string): string {
  return `${nodeId}\0${pin}`
}

/** DEF/Verilog escapes (`D\[3\]`) are not part of the LEF pin name. */
function pinNameKey(name: string): string {
  return name.replace(/\\/g, '')
}

export function resolveSchematicPinAnchors(
  nodes: readonly SchematicNode[],
  edges: readonly SchematicEdge[],
  /** When set, only endpoints on this net are resolved (including pins whose far side is not in the cone). */
  netName: string | null,
  cellPackStore: CellPackStore | null,
  pinPackStore: PinPackStore | null,
  effectiveMacros: readonly EffectiveMacroBox[],
): SchematicPinAnchors {
  const byKey = new Map<string, SchematicPinAnchor>()
  const cellChunks = new Map<string, ChunkBlockMeta>()
  const pinChunks = new Set<number>()
  const nodeById = new Map(nodes.map(n => [n.id, n]))
  const macroIndex = new Map(effectiveMacros.map((m, i) => [m.inst_name, i]))
  const instPins = new Map<string, ResolvedInstancePins | null>()

  const pinsOfInstance = (name: string, xUm: number, yUm: number): ResolvedInstancePins | null => {
    const cached = instPins.get(name)
    if (cached !== undefined) return cached
    let resolved: ResolvedInstancePins | null = null
    const mi = macroIndex.get(name)
    if (pinPackStore && mi !== undefined) {
      resolved = pinPackStore.getMacroPinInfo(mi, effectiveMacros[mi])
    } else if (pinPackStore && cellPackStore) {
      const slash = name.lastIndexOf('/')
      const { hit, missingChunks } = cellPackStore.findCellByOrigin(xUm, yUm, {
        preferredPath: slash > 0 ? name.slice(0, slash) : '',
        anchor: 'center',
      })
      for (const m of missingChunks) cellChunks.set(m.key, m)
      if (hit) {
        if (pinPackStore.getChunk(hit.chunkIndex)) resolved = pinPackStore.getCellPinInfo(hit)
        else pinChunks.add(hit.chunkIndex)
      }
    }
    instPins.set(name, resolved)
    return resolved
  }

  const add = (nodeId: string, pin: string, isDriver: boolean) => {
    const key = schematicPinKey(nodeId, pin)
    if (byKey.has(key)) return
    const nd = nodeById.get(nodeId)
    if (!nd) return
    let name = nd.name
    let x = nd.x_um
    let y = nd.y_um
    if (nd.logic_kind === 'BUF_CHAIN' && nd.collapsed_members?.length) {
      // Collapsed chain pins are synthetic: anchor at the physical head (input) / tail (output) buffer.
      const members = nd.collapsed_members
      const m = isDriver ? members[members.length - 1] : members[0]
      name = m.name
      x = m.x_um
      y = m.y_um
    }
    const macro = effectiveMacros[macroIndex.get(name) ?? -1]
    if (macro) {
      const rotated = macro.orient === 'E' || macro.orient === 'W' || macro.orient === 'FE' || macro.orient === 'FW'
      x = macro.llx + (rotated ? macro.height : macro.width) * 0.5
      y = macro.lly + (rotated ? macro.width : macro.height) * 0.5
    }
    if (typeof x !== 'number' || typeof y !== 'number') return
    let exact = nd.logic_kind.startsWith('PORT_')
    if (!exact) {
      const info = pinsOfInstance(name, x, y)
      let hit = info?.pins.find(p => pinNameKey(p.name) === pinNameKey(pin))
      if (!hit && info && nd.logic_kind === 'BUF_CHAIN') {
        const want = isDriver ? 'OUTPUT' : 'INPUT'
        hit = info.pins.find(p => p.direction === want && p.use !== 'OTHER')
      }
      if (hit) {
        x = hit.cx
        y = hit.cy
        exact = true
      }
    }
    byKey.set(key, { nodeId, pin, x, y, isDriver, exact })
  }

  for (const e of edges) {
    if (netName !== null && e.net !== netName) continue
    add(e.source, e.source_pin, true)
    add(e.target, e.target_pin, false)
  }
  if (netName !== null) {
    for (const nd of nodes) {
      for (const p of nd.pins) {
        if (p.net !== netName) continue
        // An input port drives the net inside the block.
        add(nd.id, p.name, nd.logic_kind.startsWith('PORT_') ? nd.logic_kind === 'PORT_IN' : p.direction === 'OUTPUT')
      }
    }
  }
  return { byKey, missingCellChunks: [...cellChunks.values()], missingPinChunks: [...pinChunks] }
}
