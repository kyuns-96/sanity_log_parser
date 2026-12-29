/** Validator for Category B Floorplan Review actions (Bounds, Blockages, Sandbox, Checklist, Review, AHB, Datapath, Persistence) & master validateAction. */
import type { BlockageKind, Orient } from '../floorplanApi'
import type { BoundSourceTool, UserBoundType } from '../boundCommands'
import { isFlowStepMode, isFlowStepUnit, isFlowView } from '../mermaidDataPath'
import type {
  FloorplanAction,
  MacroHighlightKind,
  SandboxAlignEdge,
  SandboxMacroFilter,
  SandboxPackCorner,
  SandboxPackFlow,
  SpatialSide,
  ValidationOutcome,
  SandboxAutoPlaceFlyline,
} from './schemaTypes'
import {
  VALID_ALIGN_EDGES,
  VALID_AUTO_PLACE_EDGES,
  VALID_AUTO_PLACE_OPTIMIZE_FOR,
  VALID_AUTO_PLACE_SCOPES,
  VALID_AUTO_PLACE_STRATEGIES,
  VALID_BLOCKAGE_KINDS,
  VALID_BOUND_TOOLS,
  VALID_BOUND_TYPES,
  VALID_MACRO_HIGHLIGHT_KINDS,
  VALID_ORIENTS,
  VALID_OVERALL_VERDICTS,
  VALID_PACK_CORNERS,
  VALID_PACK_FLOWS,
  VALID_SANDBOX_FILTERS,
  VALID_SEVERITIES,
  VALID_SPATIAL_SIDES,
  VALID_UNPLACE_SIDES,
  VALID_VERDICTS,
  asBbox,
  asBoolean,
  asFiniteNumber,
  asNonEmptyString,
  asOptionalString,
  asPaneTarget,
  asStringArray,
  isRecord,
} from './schemaConstants'
import { validateViewCategoryAction } from './validateActionView'

export function validateAction(raw: unknown): ValidationOutcome<FloorplanAction> {
  if (!isRecord(raw)) return { ok: false, errors: ['Action must be an object.'] }
  const type = typeof raw.type === 'string' ? raw.type.trim() : ''
  const pane = asPaneTarget(raw.pane)

  const viewHit = validateViewCategoryAction(type, raw, pane)
  if (viewHit) return viewHit

  switch (type) {
    // ── B1. CMU Bounds ──
    case 'bound.add_from_tcl': {
      const tcl = asNonEmptyString(raw.tcl, 16000)
      if (!tcl) return { ok: false, errors: ['bound.add_from_tcl requires non-empty tcl text.'] }
      const tool = raw.tool === 'auto' || (typeof raw.tool === 'string' && VALID_BOUND_TOOLS.has(raw.tool as BoundSourceTool))
        ? (raw.tool as 'auto' | BoundSourceTool)
        : undefined
      return { ok: true, value: { type, tcl, ...(tool ? { tool } : {}) }, errors: [] }
    }

    case 'bound.add_box': {
      const bbox = asBbox(raw.bbox)
      if (!bbox) return { ok: false, errors: ['bound.add_box requires bbox: [x0, y0, x1, y1].'] }
      const name = asNonEmptyString(raw.name, 80)
      const boundType = typeof raw.boundType === 'string' && VALID_BOUND_TYPES.has(raw.boundType as UserBoundType)
        ? (raw.boundType as UserBoundType)
        : undefined
      const memberPatterns = asStringArray(raw.memberPatterns, 20, 240)
      const sourceTool = typeof raw.sourceTool === 'string' && VALID_BOUND_TOOLS.has(raw.sourceTool as BoundSourceTool)
        ? (raw.sourceTool as BoundSourceTool)
        : undefined
      const ffOnly = asBoolean(raw.ffOnly)
      return {
        ok: true,
        value: {
          type,
          bbox,
          ...(name ? { name } : {}),
          ...(boundType ? { boundType } : {}),
          ...(memberPatterns?.length ? { memberPatterns } : {}),
          ...(sourceTool ? { sourceTool } : {}),
          ...(ffOnly !== undefined ? { ffOnly } : {}),
        },
        errors: [],
      }
    }

    case 'bound.update': {
      const nameOrId = asNonEmptyString(raw.nameOrId, 160)
      if (!nameOrId) return { ok: false, errors: ['bound.update requires non-empty nameOrId.'] }
      const name = asNonEmptyString(raw.name, 80)
      const boundType = typeof raw.boundType === 'string' && VALID_BOUND_TYPES.has(raw.boundType as UserBoundType)
        ? (raw.boundType as UserBoundType)
        : undefined
      const bbox = asBbox(raw.bbox)
      const ffOnly = asBoolean(raw.ffOnly)
      const memberPatterns = asStringArray(raw.memberPatterns, 20, 240)
      const color = asNonEmptyString(raw.color, 32)
      const note = asOptionalString(raw.note, 400)
      return {
        ok: true,
        value: {
          type,
          nameOrId,
          ...(name ? { name } : {}),
          ...(boundType ? { boundType } : {}),
          ...(bbox ? { bbox } : {}),
          ...(ffOnly !== undefined ? { ffOnly } : {}),
          ...(memberPatterns ? { memberPatterns } : {}),
          ...(color ? { color } : {}),
          ...(note !== undefined ? { note } : {}),
        },
        errors: [],
      }
    }

    case 'bound.set_options': {
      const drawMode = asBoolean(raw.drawMode)
      const drawFfOnly = asBoolean(raw.drawFfOnly)
      const preferredTool = typeof raw.preferredTool === 'string' && VALID_BOUND_TOOLS.has(raw.preferredTool as BoundSourceTool)
        ? (raw.preferredTool as BoundSourceTool)
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(drawMode !== undefined ? { drawMode } : {}),
          ...(drawFfOnly !== undefined ? { drawFfOnly } : {}),
          ...(preferredTool ? { preferredTool } : {}),
        },
        errors: [],
      }
    }

    case 'bound.focus':
    case 'bound.highlight_targets':
    case 'bound.remove': {
      const nameOrId = asNonEmptyString(raw.nameOrId, 160)
      if (!nameOrId) return { ok: false, errors: [`${type} requires non-empty nameOrId.`] }
      return { ok: true, value: { type, nameOrId }, errors: [] }
    }

    case 'bound.toggle_violations': {
      const enabled = asBoolean(raw.enabled)
      if (enabled === undefined) return { ok: false, errors: ['bound.toggle_violations requires boolean enabled.'] }
      return { ok: true, value: { type, enabled }, errors: [] }
    }

    case 'blockage.add': {
      const bbox = asBbox(raw.bbox)
      if (!bbox) return { ok: false, errors: ['blockage.add requires bbox: [x0, y0, x1, y1].'] }
      const name = asNonEmptyString(raw.name, 120)
      const kind = typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind)
        ? (raw.kind as BlockageKind)
        : undefined
      const maxDensityPct = asFiniteNumber(raw.maxDensityPct)
      const note = asOptionalString(raw.note, 400)
      return {
        ok: true,
        value: {
          type,
          bbox,
          ...(name ? { name } : {}),
          ...(kind ? { kind } : {}),
          ...(maxDensityPct !== undefined ? { maxDensityPct: Math.max(1, Math.min(99, maxDensityPct)) } : {}),
          ...(note !== undefined ? { note } : {}),
        },
        errors: [],
      }
    }

    case 'blockage.update': {
      const target = asNonEmptyString(raw.target, 160)
      if (!target) return { ok: false, errors: ['blockage.update requires non-empty target.'] }
      const name = asNonEmptyString(raw.name, 120)
      const kind = typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind)
        ? (raw.kind as BlockageKind)
        : undefined
      const bbox = asBbox(raw.bbox)
      const maxDensityPct = asFiniteNumber(raw.maxDensityPct)
      const note = asOptionalString(raw.note, 400)
      return {
        ok: true,
        value: {
          type,
          target,
          ...(name ? { name } : {}),
          ...(kind ? { kind } : {}),
          ...(bbox ? { bbox } : {}),
          ...(maxDensityPct !== undefined ? { maxDensityPct: Math.max(1, Math.min(99, maxDensityPct)) } : {}),
          ...(note !== undefined ? { note } : {}),
        },
        errors: [],
      }
    }

    case 'blockage.remove':
    case 'blockage.restore': {
      const kind = typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind)
        ? (raw.kind as BlockageKind)
        : undefined
      const rawTarget = asNonEmptyString(raw.target, 160)
      const target = rawTarget || (kind ? 'all' : undefined)
      if (!target) return { ok: false, errors: [`${type} requires non-empty target.`] }
      return { ok: true, value: { type, target, ...(kind ? { kind } : {}) }, errors: [] }
    }

    case 'blockage.focus': {
      const target = asNonEmptyString(raw.target, 160)
      if (!target) return { ok: false, errors: ['blockage.focus requires non-empty target.'] }
      const select = asBoolean(raw.select)
      return { ok: true, value: { type, target, ...(select !== undefined ? { select } : {}) }, errors: [] }
    }

    case 'blockage.set_draw_mode': {
      const kind = raw.kind === null
        ? null
        : (typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind) ? (raw.kind as BlockageKind) : undefined)
      if (kind === undefined) {
        return { ok: false, errors: ["blockage.set_draw_mode requires kind: 'soft_blockage' | 'blockage' | 'partial_blockage' | null."] }
      }
      return { ok: true, value: { type, kind }, errors: [] }
    }

    // ── B2. Sandbox Macro Placement ──
    case 'sandbox.select_macros': {
      const filter = typeof raw.filter === 'string' && VALID_SANDBOX_FILTERS.has(raw.filter as SandboxMacroFilter)
        ? (raw.filter as SandboxMacroFilter)
        : undefined
      const patterns = asStringArray(raw.patterns, 30, 240)
      const bistGroup = asNonEmptyString(raw.bistGroup, 160)
      const master = asNonEmptyString(raw.master, 160)
      if (!filter && !patterns?.length && !bistGroup && !master) {
        return { ok: false, errors: ['sandbox.select_macros requires filter, patterns, bistGroup, or master.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(filter ? { filter } : {}),
          ...(patterns?.length ? { patterns } : {}),
          ...(bistGroup ? { bistGroup } : {}),
          ...(master ? { master } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.move': {
      const targets = asStringArray(raw.targets, 60, 240)
      const dx = asFiniteNumber(raw.dx)
      const dy = asFiniteNumber(raw.dy)
      const llx = asFiniteNumber(raw.llx)
      const lly = asFiniteNumber(raw.lly)
      if (dx === undefined && dy === undefined && llx === undefined && lly === undefined) {
        return { ok: false, errors: ['sandbox.move requires dx/dy or llx/lly.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(dx !== undefined ? { dx } : {}),
          ...(dy !== undefined ? { dy } : {}),
          ...(llx !== undefined ? { llx } : {}),
          ...(lly !== undefined ? { lly } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.swap': {
      const targetsA = asStringArray(raw.targetsA, 60, 240)
      const targetsB = asStringArray(raw.targetsB, 60, 240)
      const sideA = typeof raw.sideA === 'string' && VALID_SPATIAL_SIDES.has(raw.sideA as SpatialSide)
        ? (raw.sideA as SpatialSide)
        : undefined
      const sideB = typeof raw.sideB === 'string' && VALID_SPATIAL_SIDES.has(raw.sideB as SpatialSide)
        ? (raw.sideB as SpatialSide)
        : undefined
      const normKind = raw.kind === 'ip' ? 'macro' : raw.kind
      const kind = typeof normKind === 'string' && VALID_MACRO_HIGHLIGHT_KINDS.has(normKind as MacroHighlightKind)
        ? (normKind as MacroHighlightKind)
        : undefined
      const mirror = asBoolean(raw.mirror)
      const hasA = Boolean(targetsA?.length || sideA)
      const hasB = Boolean(targetsB?.length || sideB)
      if (!hasA || !hasB) {
        return { ok: false, errors: ['sandbox.swap requires both group A (targetsA/sideA) and group B (targetsB/sideB).'] }
      }
      if (!targetsA?.length && !targetsB?.length && sideA && sideB && sideA === sideB) {
        return { ok: false, errors: ['sandbox.swap requires two distinct sides (sideA !== sideB).'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(targetsA?.length ? { targetsA } : {}),
          ...(targetsB?.length ? { targetsB } : {}),
          ...(sideA ? { sideA } : {}),
          ...(sideB ? { sideB } : {}),
          ...(kind ? { kind } : {}),
          ...(mirror !== undefined ? { mirror } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.align': {
      if (typeof raw.edge !== 'string' || !VALID_ALIGN_EDGES.has(raw.edge as SandboxAlignEdge)) {
        return { ok: false, errors: ['sandbox.align requires a valid edge.'] }
      }
      const targets = asStringArray(raw.targets, 60, 240)
      return {
        ok: true,
        value: { type, edge: raw.edge as SandboxAlignEdge, ...(targets?.length ? { targets } : {}) },
        errors: [],
      }
    }

    case 'sandbox.stack': {
      if (raw.axis !== 'x' && raw.axis !== 'y') {
        return { ok: false, errors: ["sandbox.stack requires axis: 'x' | 'y'."] }
      }
      const gapUm = asFiniteNumber(raw.gapUm)
      const targets = asStringArray(raw.targets, 60, 240)
      return {
        ok: true,
        value: {
          type,
          axis: raw.axis,
          ...(gapUm !== undefined ? { gapUm: Math.max(0, Math.min(2000, gapUm)) } : {}),
          ...(targets?.length ? { targets } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.pack_grid': {
      const targets = asStringArray(raw.targets, 60, 240)
      const kind = raw.kind === 'all' || raw.kind === 'sram' || raw.kind === 'non_sram' ? raw.kind : undefined
      const corner = typeof raw.corner === 'string' && VALID_PACK_CORNERS.has(raw.corner as SandboxPackCorner)
        ? (raw.corner as SandboxPackCorner)
        : undefined
      const flow = typeof raw.flow === 'string' && VALID_PACK_FLOWS.has(raw.flow as SandboxPackFlow)
        ? (raw.flow as SandboxPackFlow)
        : undefined
      const gapUm = asFiniteNumber(raw.gapUm)
      const gapXUm = asFiniteNumber(raw.gapXUm)
      const gapYUm = asFiniteNumber(raw.gapYUm)
      const obstacleGapUm = asFiniteNumber(raw.obstacleGapUm)
      const marginUm = asFiniteNumber(raw.marginUm)
      const tiers = asFiniteNumber(raw.tiers)
      const maxTiers = asFiniteNumber(raw.maxTiers)
      const sortBy = raw.sortBy === 'width_desc' || raw.sortBy === 'height_desc' || raw.sortBy === 'area_desc' || raw.sortBy === 'name'
        ? raw.sortBy
        : undefined
      const respectHalo = asBoolean(raw.respectHalo)
      const respectBlockages = asBoolean(raw.respectBlockages)
      const clampedTiers = tiers !== undefined ? Math.max(1, Math.min(12, Math.trunc(tiers))) : undefined
      const clampedMaxTiers = maxTiers !== undefined
        ? Math.max(clampedTiers ?? 1, Math.min(12, Math.trunc(maxTiers)))
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(kind ? { kind } : {}),
          ...(corner ? { corner } : {}),
          ...(flow ? { flow } : {}),
          ...(gapUm !== undefined ? { gapUm: Math.max(0, Math.min(2000, gapUm)) } : {}),
          ...(gapXUm !== undefined ? { gapXUm: Math.max(0, Math.min(2000, gapXUm)) } : {}),
          ...(gapYUm !== undefined ? { gapYUm: Math.max(0, Math.min(2000, gapYUm)) } : {}),
          ...(obstacleGapUm !== undefined ? { obstacleGapUm: Math.max(0, Math.min(2000, obstacleGapUm)) } : {}),
          ...(marginUm !== undefined ? { marginUm: Math.max(0, Math.min(2000, marginUm)) } : {}),
          ...(clampedTiers !== undefined ? { tiers: clampedTiers } : {}),
          ...(clampedMaxTiers !== undefined ? { maxTiers: clampedMaxTiers } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(respectHalo !== undefined ? { respectHalo } : {}),
          ...(respectBlockages !== undefined ? { respectBlockages } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.unplace': {
      const targets = asStringArray(raw.targets, 60, 240)
      const normKind = raw.kind === 'ip' ? 'macro' : raw.kind
      const kind = normKind === 'all' || normKind === 'sram' || normKind === 'non_sram' || normKind === 'macro' ? normKind : undefined
      const side = typeof raw.side === 'string' && VALID_UNPLACE_SIDES.has(raw.side as never)
        ? (raw.side as 'bottom' | 'right' | 'top' | 'left')
        : undefined
      const gapUm = asFiniteNumber(raw.gapUm)
      const includeLocked = asBoolean(raw.includeLocked)
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(kind ? { kind } : {}),
          ...(side ? { side } : {}),
          ...(gapUm !== undefined ? { gapUm: Math.max(0, Math.min(500, gapUm)) } : {}),
          ...(includeLocked !== undefined ? { includeLocked } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.auto_place': {
      const targets = asStringArray(raw.targets, 60, 240)
      const scope = typeof raw.scope === 'string' && VALID_AUTO_PLACE_SCOPES.has(raw.scope as never)
        ? (raw.scope as 'auto' | 'unplaced' | 'all' | 'selected')
        : undefined
      const normKind = raw.kind === 'ip' ? 'macro' : raw.kind
      const kind = normKind === 'all' || normKind === 'sram' || normKind === 'non_sram' || normKind === 'macro' ? normKind : undefined
      const strategy = typeof raw.strategy === 'string' && VALID_AUTO_PLACE_STRATEGIES.has(raw.strategy as never)
        ? (raw.strategy as 'perimeter' | 'affinity' | 'bist_grouped' | 'corners')
        : undefined
      let edges: ('left' | 'right' | 'top' | 'bottom')[] | undefined
      if (Array.isArray(raw.edges)) {
        const filtered = raw.edges.filter(
          (e): e is 'left' | 'right' | 'top' | 'bottom' => typeof e === 'string' && VALID_AUTO_PLACE_EDGES.has(e as never),
        )
        if (filtered.length) edges = Array.from(new Set(filtered))
      }
      let zonePlan: Array<{ target: string; edge: 'left' | 'right' | 'top' | 'bottom'; priority?: number }> | undefined
      if (Array.isArray(raw.zonePlan)) {
        const parsed: Array<{ target: string; edge: 'left' | 'right' | 'top' | 'bottom'; priority?: number }> = []
        for (const item of raw.zonePlan.slice(0, 24)) {
          if (!isRecord(item)) continue
          const target = asNonEmptyString(item.target, 240)
          const edge = typeof item.edge === 'string' && VALID_AUTO_PLACE_EDGES.has(item.edge as never)
            ? (item.edge as 'left' | 'right' | 'top' | 'bottom')
            : undefined
          if (!target || !edge) continue
          const prio = asFiniteNumber(item.priority)
          parsed.push({ target, edge, ...(prio !== undefined ? { priority: Math.max(-10, Math.min(100, Math.trunc(prio))) } : {}) })
        }
        if (parsed.length) zonePlan = parsed
      }
      const channelGapUm = asFiniteNumber(raw.channelGapUm)
      const pinChannelUm = asFiniteNumber(raw.pinChannelUm)
      const pairGapUm = asFiniteNumber(raw.pairGapUm)
      const edgeMarginUm = asFiniteNumber(raw.edgeMarginUm)
      const respectHalo = asBoolean(raw.respectHalo)
      const respectBlockages = asBoolean(raw.respectBlockages)
      const avoidCongestion = asBoolean(raw.avoidCongestion)
      const optimizeFor = typeof raw.optimizeFor === 'string' && VALID_AUTO_PLACE_OPTIMIZE_FOR.has(raw.optimizeFor as never)
        ? (raw.optimizeFor as 'balanced' | 'core_area' | 'wirelength' | 'pin_facing' | 'bist_compact')
        : undefined
      let flyline: SandboxAutoPlaceFlyline | undefined
      if (isRecord(raw.flyline)) {
        const dir = raw.flyline.direction
        const dataPins = asStringArray(raw.flyline.dataPins, 24, 64)
        flyline = {
          direction: dir === 'fanout' || dir === 'both' ? dir : 'fanin',
          basis: raw.flyline.basis === 'diagram' || raw.flyline.basis === 'placed' ? raw.flyline.basis : 'netlist',
          pins: raw.flyline.pins === 'all' ? 'all' : 'data',
          ...(dataPins?.length ? { dataPins } : {}),
        }
      }
      const candidates = asFiniteNumber(raw.candidates)
      const maxStack = asFiniteNumber(raw.maxStack)
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(maxStack !== undefined ? { maxStack: Math.max(1, Math.min(6, Math.trunc(maxStack))) } : {}),
          ...(scope ? { scope } : {}),
          ...(kind ? { kind } : {}),
          ...(strategy ? { strategy } : {}),
          ...(edges?.length ? { edges } : {}),
          ...(zonePlan?.length ? { zonePlan } : {}),
          ...(channelGapUm !== undefined ? { channelGapUm: Math.max(0, Math.min(500, channelGapUm)) } : {}),
          ...(pinChannelUm !== undefined ? { pinChannelUm: Math.max(0, Math.min(500, pinChannelUm)) } : {}),
          ...(pairGapUm !== undefined ? { pairGapUm: Math.max(0, Math.min(500, pairGapUm)) } : {}),
          ...(edgeMarginUm !== undefined ? { edgeMarginUm: Math.max(0, Math.min(500, edgeMarginUm)) } : {}),
          ...(respectHalo !== undefined ? { respectHalo } : {}),
          ...(respectBlockages !== undefined ? { respectBlockages } : {}),
          ...(avoidCongestion !== undefined ? { avoidCongestion } : {}),
          ...(optimizeFor ? { optimizeFor } : {}),
          ...(flyline ? { flyline } : {}),
          ...(candidates !== undefined ? { candidates: Math.max(1, Math.min(12, Math.trunc(candidates))) } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.orient': {
      const op = raw.op
      if (
        op !== 'flip_x'
        && op !== 'flip_y'
        && op !== 'rotate_90'
        && op !== 'rotate_cw'
        && op !== 'rotate_180'
        && op !== 'set'
      ) {
        return {
          ok: false,
          errors: ["sandbox.orient requires op: 'flip_x' | 'flip_y' | 'rotate_90' | 'rotate_cw' | 'rotate_180' | 'set'."],
        }
      }
      const orient = typeof raw.orient === 'string' && VALID_ORIENTS.has(raw.orient as Orient)
        ? (raw.orient as Orient)
        : undefined
      if (op === 'set' && !orient) return { ok: false, errors: ['sandbox.orient with op="set" requires valid orient.'] }
      const targets = asStringArray(raw.targets, 60, 240)
      return {
        ok: true,
        value: { type, op, ...(orient ? { orient } : {}), ...(targets?.length ? { targets } : {}) },
        errors: [],
      }
    }

    case 'sandbox.toggle_lock': {
      const locked = asBoolean(raw.locked)
      const targets = asStringArray(raw.targets, 60, 240)
      return {
        ok: true,
        value: { type, ...(locked !== undefined ? { locked } : {}), ...(targets?.length ? { targets } : {}) },
        errors: [],
      }
    }

    case 'sandbox.set_halo': {
      const targets = asStringArray(raw.targets, 60, 240)
      const reset = asBoolean(raw.reset)
      let haloUm: number | [number, number, number, number] | undefined
      const numHalo = asFiniteNumber(raw.haloUm)
      if (numHalo !== undefined) {
        haloUm = Math.max(0, Math.min(500, numHalo))
      } else if (Array.isArray(raw.haloUm) && raw.haloUm.length === 4) {
        const nums = raw.haloUm.map(v => asFiniteNumber(v))
        if (nums.every(v => v !== undefined)) {
          haloUm = nums.map(v => Math.max(0, Math.min(500, v!))) as [number, number, number, number]
        }
      }
      if (!reset && haloUm === undefined) {
        return { ok: false, errors: ['sandbox.set_halo requires haloUm (number or [L,B,R,T]) or reset=true.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(haloUm !== undefined ? { haloUm } : {}),
          ...(reset !== undefined ? { reset } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.set_snap': {
      const enabled = asBoolean(raw.enabled)
      const gridRaw = asFiniteNumber(raw.gridUm)
      const gridUm = gridRaw === 0 || gridRaw === 1 || gridRaw === 5 || gridRaw === 10 ? gridRaw : undefined
      const onlyChangedTcl = asBoolean(raw.onlyChangedTcl)
      return {
        ok: true,
        value: {
          type,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(gridUm !== undefined ? { gridUm } : {}),
          ...(onlyChangedTcl !== undefined ? { onlyChangedTcl } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.history': {
      const direction = raw.direction
      if (direction !== 'undo' && direction !== 'redo') {
        return { ok: false, errors: ["sandbox.history requires direction: 'undo' | 'redo'."] }
      }
      return { ok: true, value: { type, direction }, errors: [] }
    }

    case 'sandbox.export_tcl': {
      const format = raw.format
      if (format !== 'innovus' && format !== 'icc2' && format !== 'csv') {
        return { ok: false, errors: ["sandbox.export_tcl requires format: 'innovus' | 'icc2' | 'csv'."] }
      }
      const onlyChanged = asBoolean(raw.onlyChanged)
      const cleanSlate = asBoolean(raw.cleanSlate)
      return {
        ok: true,
        value: {
          type,
          format,
          ...(onlyChanged !== undefined ? { onlyChanged } : {}),
          ...(cleanSlate !== undefined ? { cleanSlate } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.reset': {
      const targets = asStringArray(raw.targets, 60, 240)
      return { ok: true, value: { type, ...(targets?.length ? { targets } : {}) }, errors: [] }
    }

    case 'auto_place.run': {
      const modeRaw = raw.mode
      const mode = modeRaw === 'top_partition' || modeRaw === 'macro_place' || modeRaw === 'clean_slate_re_floorplan'
        ? modeRaw
        : undefined
      const ignoreExistingCells = asBoolean(raw.ignoreExistingCells)
      const targetUtil = asFiniteNumber(raw.targetUtil)
      const haloUm = asFiniteNumber(raw.haloUm)
      const channelUm = asFiniteNumber(raw.channelUm)
      const pdnSnap = asBoolean(raw.pdnSnap)
      const respectBlockages = asBoolean(raw.respectBlockages)
      const enableGwtw = asBoolean(raw.enableGwtw)
      const applyBest = asBoolean(raw.applyBest)
      const vlmConnectionId = asNonEmptyString(raw.vlmConnectionId, 120)
      const vlmModelId = asNonEmptyString(raw.vlmModelId, 160)
      const ipmRaw = raw.imagePackingMode
      const imagePackingMode = ipmRaw === 'auto' || ipmRaw === 'multi' || ipmRaw === 'composite' ? ipmRaw : undefined
      const llmRounds = asFiniteNumber(raw.llmRounds)
      const forbidSramRot90 = asBoolean(raw.forbidSramRot90)
      const forbidAnalogOrientChange = asBoolean(raw.forbidAnalogOrientChange)
      const useGoldenPool = asBoolean(raw.useGoldenPool)
      const goldenProjectFilter = asOptionalString(raw.goldenProjectFilter, 120)
      return {
        ok: true,
        value: {
          type,
          ...(mode ? { mode } : {}),
          ...(ignoreExistingCells !== undefined ? { ignoreExistingCells } : {}),
          ...(targetUtil !== undefined ? { targetUtil: Math.max(0.2, Math.min(0.95, targetUtil)) } : {}),
          ...(haloUm !== undefined ? { haloUm: Math.max(0, Math.min(30, haloUm)) } : {}),
          ...(channelUm !== undefined ? { channelUm: Math.max(2, Math.min(200, channelUm)) } : {}),
          ...(pdnSnap !== undefined ? { pdnSnap } : {}),
          ...(respectBlockages !== undefined ? { respectBlockages } : {}),
          ...(enableGwtw !== undefined ? { enableGwtw } : {}),
          ...(applyBest !== undefined ? { applyBest } : {}),
          ...(vlmConnectionId ? { vlmConnectionId } : {}),
          ...(vlmModelId ? { vlmModelId } : {}),
          ...(imagePackingMode ? { imagePackingMode } : {}),
          ...(llmRounds !== undefined ? { llmRounds: Math.max(1, Math.min(3, Math.trunc(llmRounds))) } : {}),
          ...(forbidSramRot90 !== undefined ? { forbidSramRot90 } : {}),
          ...(forbidAnalogOrientChange !== undefined ? { forbidAnalogOrientChange } : {}),
          ...(useGoldenPool !== undefined ? { useGoldenPool } : {}),
          ...(goldenProjectFilter !== undefined ? { goldenProjectFilter } : {}),
        },
        errors: [],
      }
    }

    case 'auto_place.select_candidate': {
      const candidateId = asNonEmptyString(raw.candidateId, 120)
      const index = asFiniteNumber(raw.index)
      const apply = asBoolean(raw.apply)
      if (!candidateId && index === undefined) {
        return { ok: false, errors: ['auto_place.select_candidate requires candidateId or index.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(candidateId ? { candidateId } : {}),
          ...(index !== undefined ? { index: Math.max(1, Math.trunc(index)) } : {}),
          ...(apply !== undefined ? { apply } : {}),
        },
        errors: [],
      }
    }

    case 'auto_place.toggle_drc_overlay': {
      const enabled = asBoolean(raw.enabled)
      const openDock = asBoolean(raw.openDock)
      return {
        ok: true,
        value: {
          type,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(openDock !== undefined ? { openDock } : {}),
        },
        errors: [],
      }
    }

    case 'auto_place.save_decision': {
      const title = asNonEmptyString(raw.title, 200)
      if (!title) return { ok: false, errors: ['auto_place.save_decision requires non-empty title.'] }
      const approvalReason = asOptionalString(raw.approvalReason, 4000)
      const applicabilityConditions = asOptionalString(raw.applicabilityConditions, 2000)
      const isCorpusEnabled = asBoolean(raw.isCorpusEnabled)
      return {
        ok: true,
        value: {
          type,
          title,
          ...(approvalReason !== undefined ? { approvalReason } : {}),
          ...(applicabilityConditions !== undefined ? { applicabilityConditions } : {}),
          ...(isCorpusEnabled !== undefined ? { isCorpusEnabled } : {}),
        },
        errors: [],
      }
    }

    case 'auto_place.register_golden': {
      const registered = asBoolean(raw.registered)
      const note = asOptionalString(raw.note, 1000)
      return {
        ok: true,
        value: {
          type,
          ...(registered !== undefined ? { registered } : {}),
          ...(note !== undefined ? { note } : {}),
        },
        errors: [],
      }
    }

    case 'auto_place.build_playbook_loo': {
      const projectFilter = asOptionalString(raw.projectFilter, 120)
      const vlmConnectionId = asNonEmptyString(raw.vlmConnectionId, 120)
      const vlmModelId = asNonEmptyString(raw.vlmModelId, 160)
      const ipmRaw = raw.imagePackingMode
      const imagePackingMode = ipmRaw === 'auto' || ipmRaw === 'multi' || ipmRaw === 'composite' ? ipmRaw : undefined
      const llmRounds = asFiniteNumber(raw.llmRounds)
      const forbidSramRot90 = asBoolean(raw.forbidSramRot90)
      return {
        ok: true,
        value: {
          type,
          ...(projectFilter !== undefined ? { projectFilter } : {}),
          ...(vlmConnectionId ? { vlmConnectionId } : {}),
          ...(vlmModelId ? { vlmModelId } : {}),
          ...(imagePackingMode ? { imagePackingMode } : {}),
          ...(llmRounds !== undefined ? { llmRounds: Math.max(1, Math.min(3, Math.trunc(llmRounds))) } : {}),
          ...(forbidSramRot90 !== undefined ? { forbidSramRot90 } : {}),
        },
        errors: [],
      }
    }

    // ── B3. Review & Checklist ──
    case 'review.select_step': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const summary = asBoolean(raw.summary)
      const openView = asBoolean(raw.openView)
      if (stepIndex === undefined && !itemId && !itemQuery && summary === undefined) {
        return { ok: false, errors: ['review.select_step requires stepIndex, itemId, itemQuery, or summary.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(openView !== undefined ? { openView } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.open_view': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      const viewCaption = asNonEmptyString(raw.viewCaption, 160)
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
          ...(viewCaption ? { viewCaption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.add_view': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const caption = asNonEmptyString(raw.caption, 120)
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(caption ? { caption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.rename_view': {
      const caption = asNonEmptyString(raw.caption, 120)
      if (!caption) return { ok: false, errors: ['checklist.rename_view requires non-empty caption.'] }
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      return {
        ok: true,
        value: {
          type,
          caption,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.remove_view': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      const viewCaption = asNonEmptyString(raw.viewCaption, 160)
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
          ...(viewCaption ? { viewCaption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.reset_view': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.add_custom_view': {
      const caption = asNonEmptyString(raw.caption, 120)
      return { ok: true, value: { type, ...(caption ? { caption } : {}) }, errors: [] }
    }

    case 'checklist.open_custom_view':
    case 'checklist.remove_custom_view': {
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      const caption = asNonEmptyString(raw.caption, 160)
      return {
        ok: true,
        value: {
          type,
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
          ...(caption ? { caption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.rename_custom_view': {
      const caption = asNonEmptyString(raw.caption, 120)
      if (!caption) return { ok: false, errors: ['checklist.rename_custom_view requires non-empty caption.'] }
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      const targetCaption = asNonEmptyString(raw.targetCaption, 160)
      return {
        ok: true,
        value: {
          type,
          caption,
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
          ...(targetCaption ? { targetCaption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.save_template': {
      const op = raw.operation
      if (op !== 'add_item' && op !== 'toggle_item' && op !== 'reset_defaults') {
        return { ok: false, errors: ["checklist.save_template requires operation: 'add_item' | 'toggle_item' | 'reset_defaults'."] }
      }
      const title = asNonEmptyString(raw.title, 160)
      const category = asNonEmptyString(raw.category, 60)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const active = asBoolean(raw.active)
      if (op === 'add_item' && !title) return { ok: false, errors: ['checklist.save_template (add_item) requires title.'] }
      if (op === 'toggle_item' && !itemId) return { ok: false, errors: ['checklist.save_template (toggle_item) requires itemId.'] }
      return {
        ok: true,
        value: {
          type,
          operation: op,
          ...(title ? { title } : {}),
          ...(category ? { category } : {}),
          ...(itemId ? { itemId } : {}),
          ...(active !== undefined ? { active } : {}),
        },
        errors: [],
      }
    }

    case 'review.add_pin': {
      const x = asFiniteNumber(raw.x)
      const y = asFiniteNumber(raw.y)
      const title = asNonEmptyString(raw.title, 120)
      if (x === undefined || y === undefined || !title) {
        return { ok: false, errors: ['review.add_pin requires x, y, and title.'] }
      }
      const comment = asOptionalString(raw.comment, 1000)
      const severity = typeof raw.severity === 'string' && VALID_SEVERITIES.has(raw.severity)
        ? (raw.severity as 'PASS' | 'WARN' | 'ACTION')
        : undefined
      return {
        ok: true,
        value: { type, x, y, title, ...(comment !== undefined ? { comment } : {}), ...(severity ? { severity } : {}) },
        errors: [],
      }
    }

    case 'review.manage_pin': {
      const op = raw.operation
      if (op !== 'focus' && op !== 'edit' && op !== 'resolve' && op !== 'reopen' && op !== 'remove') {
        return { ok: false, errors: ["review.manage_pin requires operation: 'focus' | 'edit' | 'resolve' | 'reopen' | 'remove'."] }
      }
      const targetNum = asFiniteNumber(raw.target)
      const targetStr = asNonEmptyString(raw.target, 160)
      const target = targetNum !== undefined ? Math.max(0, Math.trunc(targetNum)) : targetStr
      if (target === undefined) return { ok: false, errors: ['review.manage_pin requires target (pin id, title, or 1-based index).'] }
      const title = asNonEmptyString(raw.title, 160)
      const comment = asOptionalString(raw.comment, 1000)
      const severity = typeof raw.severity === 'string' && VALID_SEVERITIES.has(raw.severity)
        ? (raw.severity as 'PASS' | 'WARN' | 'ACTION')
        : undefined
      return {
        ok: true,
        value: {
          type,
          operation: op,
          target,
          ...(title ? { title } : {}),
          ...(comment !== undefined ? { comment } : {}),
          ...(severity ? { severity } : {}),
        },
        errors: [],
      }
    }

    case 'review.set_verdict': {
      if (typeof raw.verdict !== 'string' || !VALID_VERDICTS.has(raw.verdict)) {
        return { ok: false, errors: ['review.set_verdict requires valid verdict.'] }
      }
      const itemId = asNonEmptyString(raw.itemId, 80)
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const comment = asOptionalString(raw.comment, 2000)
      const includeInExport = asBoolean(raw.includeInExport)
      return {
        ok: true,
        value: {
          type,
          ...(itemId ? { itemId } : {}),
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          verdict: raw.verdict as 'PENDING' | 'PASS' | 'WARN' | 'ACTION' | 'N/A',
          ...(comment !== undefined ? { comment } : {}),
          ...(includeInExport !== undefined ? { includeInExport } : {}),
        },
        errors: [],
      }
    }

    case 'review.set_summary': {
      const overallVerdict = typeof raw.overallVerdict === 'string' && VALID_OVERALL_VERDICTS.has(raw.overallVerdict)
        ? (raw.overallVerdict as 'PENDING' | 'PASS' | 'WARN' | 'ACTION')
        : undefined
      const summaryNote = asOptionalString(raw.summaryNote, 3000)
      if (overallVerdict === undefined && summaryNote === undefined) {
        return { ok: false, errors: ['review.set_summary requires overallVerdict or summaryNote.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(overallVerdict ? { overallVerdict } : {}),
          ...(summaryNote !== undefined ? { summaryNote } : {}),
        },
        errors: [],
      }
    }

    case 'ahb.manage': {
      const op = raw.operation
      if (op !== 'auto_detect' && op !== 'add' && op !== 'remove' && op !== 'clear') {
        return { ok: false, errors: ["ahb.manage requires operation: 'auto_detect' | 'add' | 'remove' | 'clear'."] }
      }
      const macros = asStringArray(raw.macros, 200, 240)
      if ((op === 'add' || op === 'remove') && !macros?.length) {
        return { ok: false, errors: [`ahb.manage (${op}) requires non-empty macros.`] }
      }
      return { ok: true, value: { type, operation: op, ...(macros?.length ? { macros } : {}) }, errors: [] }
    }

    case 'datapath.manage': {
      const op = raw.operation
      if (op !== 'add' && op !== 'remove' && op !== 'clear') {
        return { ok: false, errors: ["datapath.manage requires operation: 'add' | 'remove' | 'clear'."] }
      }
      const id = asNonEmptyString(raw.id, 120)
      const label = asNonEmptyString(raw.label, 120)
      const color = asNonEmptyString(raw.color, 32)
      let points: [number, number][] | undefined
      if (Array.isArray(raw.points)) {
        const parsed: [number, number][] = []
        for (const pt of raw.points.slice(0, 64)) {
          if (Array.isArray(pt) && pt.length === 2) {
            const x = asFiniteNumber(pt[0])
            const y = asFiniteNumber(pt[1])
            if (x !== undefined && y !== undefined) parsed.push([x, y])
          }
        }
        if (parsed.length >= 2) points = parsed
      }
      if (op === 'add' && (!label || !points)) {
        return { ok: false, errors: ['datapath.manage (add) requires label and at least 2 [x, y] points.'] }
      }
      if (op === 'remove' && !id && !label) {
        return { ok: false, errors: ['datapath.manage (remove) requires id or label.'] }
      }
      return {
        ok: true,
        value: {
          type,
          operation: op,
          ...(id ? { id } : {}),
          ...(label ? { label } : {}),
          ...(color ? { color } : {}),
          ...(points ? { points } : {}),
        },
        errors: [],
      }
    }

    case 'datapath.import_mermaid': {
      const rawOp = typeof raw.operation === 'string' ? raw.operation : 'apply'
      if (
        rawOp !== 'apply' && rawOp !== 'clear' && rawOp !== 'remap_node' && rawOp !== 'set_view'
        && rawOp !== 'set_step' && rawOp !== 'extract' && rawOp !== 'set_link' && rawOp !== 'confirm_guess'
      ) {
        return { ok: false, errors: ["datapath.import_mermaid requires operation: 'apply' | 'clear' | 'remap_node' | 'confirm_guess' | 'set_view' | 'set_step' | 'extract' | 'set_link'."] }
      }
      const fromNode = asNonEmptyString(raw.fromNode, 120)
      const toNode = asNonEmptyString(raw.toNode, 120)
      const bits = asFiniteNumber(raw.bits)
      if (rawOp === 'set_link' && (!fromNode || !toNode || bits === undefined)) {
        return { ok: false, errors: ['datapath.import_mermaid (set_link) requires fromNode, toNode and bits.'] }
      }
      const mermaid = typeof raw.mermaid === 'string' && raw.mermaid.trim() ? raw.mermaid.slice(0, 24000) : undefined
      const clearPrevious = typeof raw.clearPrevious === 'boolean' ? raw.clearPrevious : undefined
      const nodeId = asNonEmptyString(raw.nodeId, 120)
      const pattern = asNonEmptyString(raw.pattern, 240)
      const flowView = isFlowView(raw.flowView) ? raw.flowView : undefined
      const flowStepMode = isFlowStepMode(raw.flowStepMode) ? raw.flowStepMode : undefined
      const flowStepUnit = isFlowStepUnit(raw.flowStepUnit) ? raw.flowStepUnit : undefined
      let flowStep: number | 'next' | 'prev' | 'first' | 'last' | undefined
      if (raw.flowStep === 'next' || raw.flowStep === 'prev' || raw.flowStep === 'first' || raw.flowStep === 'last') {
        flowStep = raw.flowStep
      } else {
        const fsNum = asFiniteNumber(raw.flowStep)
        if (fsNum !== undefined && fsNum >= 1) flowStep = Math.min(1000, Math.trunc(fsNum))
      }
      if (rawOp === 'apply' && !mermaid) {
        return { ok: false, errors: ['datapath.import_mermaid (apply) requires mermaid text.'] }
      }
      if (rawOp === 'remap_node' && (!nodeId || !pattern)) {
        return { ok: false, errors: ['datapath.import_mermaid (remap_node) requires nodeId and pattern.'] }
      }
      if (rawOp === 'set_view' && !flowView) {
        return { ok: false, errors: ["datapath.import_mermaid (set_view) requires flowView: 'key' | 'data' | 'all'."] }
      }
      if (rawOp === 'set_step' && !flowStepMode && !flowStepUnit && flowStep === undefined) {
        return { ok: false, errors: ['datapath.import_mermaid (set_step) requires flowStep, flowStepMode, or flowStepUnit.'] }
      }
      return {
        ok: true,
        value: {
          type,
          operation: rawOp,
          ...(mermaid ? { mermaid } : {}),
          ...(clearPrevious !== undefined ? { clearPrevious } : {}),
          ...(nodeId ? { nodeId } : {}),
          ...(pattern ? { pattern } : {}),
          ...(fromNode ? { fromNode } : {}),
          ...(toNode ? { toNode } : {}),
          ...(bits !== undefined ? { bits: Math.max(0, Math.min(65536, Math.round(bits))) } : {}),
          ...(flowView ? { flowView } : {}),
          ...(flowStepMode ? { flowStepMode } : {}),
          ...(flowStepUnit ? { flowStepUnit } : {}),
          ...(flowStep !== undefined ? { flowStep } : {}),
        },
        errors: [],
      }
    }

    case 'review.save':
    case 'confluence.open':
      return { ok: true, value: { type }, errors: [] }

    case 'proposal.save': {
      const title = asNonEmptyString(raw.title, 120)
      if (!title) return { ok: false, errors: ['proposal.save requires non-empty title.'] }
      const note = asOptionalString(raw.note, 1000)
      return { ok: true, value: { type, title, ...(note !== undefined ? { note } : {}) }, errors: [] }
    }

    default:
      return { ok: false, errors: [`Unsupported action type: '${type || '(empty)'}'.`] }
  }
}
