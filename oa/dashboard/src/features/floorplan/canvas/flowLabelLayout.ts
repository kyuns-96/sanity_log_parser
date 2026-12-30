import { textWidth } from '../flowchartLayout'
import type { FlowOverview } from '../flowOverview'
import type { MermaidStyle } from '../mermaidStyle'
import type { ModuleLayer } from '../moduleContours'
import type { ColorBy } from '../floorplanApi'
import type { CellPackStore } from '../cellPack'
import type { CtsPackStore, CtsViewState } from '../ctsPack'
import {
  type DataFlowEdge,
  type DataFlowEdgeStyle,
  type DataFlowStepPlan,
  type FlowStepMode,
  type MermaidNodeKind,
  type FlowView,
  currentFlowView,
  flowViewsOf,
} from '../mermaidDataPath'
import type {
  BistVisualGroup,
  CellLabelMode,
  CellLegendItem,
} from './types'
import {
  computeShortLabels,
  distPointToBox,
} from './helpers'

const TAG_H = 24
const TAG_FONT = 11.5
const PLAIN: FlowLook = { kind: 'module' }
/** The block that carries a title keeps this size while pointed at, so the pointer never slips off it. */
const UNIT_H = 30
const UNIT_FONT = 13
/** A block about this wide on screen has room for its own name beside the titles. */
const ROOMY_PX = 150

export interface FlowLook { kind: MermaidNodeKind; style?: MermaidStyle }

export interface ComputeCellLabelLayoutParams {
  cellLegendItems: CellLegendItem[]
  bistVisualGroups: BistVisualGroup[]
  isCtsEnabled: boolean
  colorBy: ColorBy
  cellLabelMode: CellLabelMode
  k: number
  vbX: number
  vbY: number
  stageSize: { w: number; h: number }
  cellPackStore?: CellPackStore | null
  groupOrderByKey: Map<string, number>
  groupPillOffsets: Record<string, [number, number]>
  activeFocusModule: string
  /** Blocks joined to the focused one, which stay readable with it. */
  linkedKeys: ReadonlySet<string>
  hoveredModule: string
  selectedModule: string
  activeFocusBist: string
  hoveredBistGroup: string
  selectedBistGroup: string
  hasMermaidFlow?: boolean
  flowOverview?: FlowOverview | null
  /** Shape and style of each block in the diagram. */
  flowLooks?: ReadonlyMap<string, FlowLook>
  flowStepMode?: FlowStepMode
  stepActiveKeys?: ReadonlySet<string>
  stepTrailKeys?: ReadonlySet<string>
  stepFromKeys?: ReadonlySet<string>
  stepToKeys?: ReadonlySet<string>
}

/** Blocks joined to this one by an arrow of the diagram. */
export function linkedGroupKeys(edges: readonly DataFlowEdge[], key: string): Set<string> {
  const ends = edges.map(e => [`grp:${e.fromGroupId}`, `grp:${e.toGroupId}`])
  return new Set(ends.filter(pair => pair.includes(key)).flat())
}

export function computeCellLabelLayout(params: ComputeCellLabelLayoutParams) {
  const {
    cellLegendItems,
    bistVisualGroups,
    isCtsEnabled,
    colorBy,
    cellLabelMode,
    k,
    vbX,
    vbY,
    stageSize,
    cellPackStore,
    groupOrderByKey,
    groupPillOffsets,
    activeFocusModule,
    linkedKeys,
    hoveredModule,
    selectedModule,
    activeFocusBist,
    hoveredBistGroup,
    selectedBistGroup,
    hasMermaidFlow = false,
    flowOverview = null,
    flowLooks,
    flowStepMode = 'all',
    stepActiveKeys,
    stepTrailKeys,
    stepFromKeys,
    stepToKeys,
  } = params
    const hasModules = cellLegendItems.length > 0
    const hasBist = !isCtsEnabled && colorBy === 'bist' && bistVisualGroups.length > 0
    if (cellLabelMode === 'off' || (!hasModules && !hasBist) || !(k > 0)) {
      return { items: [], hiddenCount: 0 }
    }
    const invK = 1 / k
    const W = stageSize.w
    const H = stageSize.h
    const pad = 8
    const sep = cellPackStore?.index.hier_separator || '/'
    const ungroupedPaths = cellLegendItems.filter(it => !it.groupName).map(it => it.layer.path)
    const shortLabels = computeShortLabels(ungroupedPaths, sep)
    const hasActiveFocus = cellLegendItems.length > 1 && cellLegendItems.some(it => it.key === activeFocusModule)
    const hasBistFocus = Boolean(activeFocusBist)
    const onlyFocus = cellLabelMode === 'focus'
    const numMode = cellLabelMode === 'number'
    const showGroupOrder = groupOrderByKey.size >= 2
    const focusInFlow = Boolean(flowOverview?.unitByKey.has(activeFocusModule))
    const stepIsolated = Boolean(hasMermaidFlow && flowStepMode !== 'all' && stepActiveKeys && stepActiveKeys.size > 0)

    type Candidate = {
      kind: 'module' | 'bist'
      key: string
      layer: ModuleLayer
      groupName: string | null
      bistGroup: string | null
      bistMemberCount: number
      bistMaxSpanUm: number
      bistController: string | null
      bistCtrlMacroCount: number
      isGroup: boolean
      grpOrder: number | undefined
      isNumOnly: boolean
      /** A plain name on the floorplan, for the blocks of a Mermaid diagram. */
      isTag: boolean
      /** The title of a subgraph. */
      isUnit: boolean
      /** A title with several blocks behind it. */
      isStack: boolean
      look: FlowLook
      stepRole: 'from' | 'to' | 'both' | null
      isStepTrail: boolean
      hasManualOffset: boolean
      memberPaths: string[]
      label: string
      cellCount: number
      macroCount: number
      areaUm2: number
      selected: boolean
      focused: boolean
      hovered: boolean
      dimmed: boolean
      rawAx: number
      rawAy: number
      ax: number
      ay: number
      sbx0: number
      sby0: number
      sbx1: number
      sby1: number
      compact: boolean
      pillW: number
      pillH: number
    }

    const makeCandidate = (
      entry: (typeof cellLegendItems)[number],
      useFullPath: boolean,
      opts?: { forceNumOnly?: boolean; forceDimmed?: boolean; isStepTrail?: boolean },
    ): Candidate | null => {
      const { key, layer, groupName, memberPaths, cellCount, macroCount, areaUm2, anchor } = entry
      if (!anchor) return null
      const isGroup = Boolean(layer.groupId || groupName)
      const grpOrder = groupOrderByKey.get(key)
      const manualOff = groupPillOffsets[key]
      const rawAx = (anchor.x - vbX) * invK
      const rawAy = (-anchor.y - vbY) * invK
      const at = (hasMermaidFlow && entry.mark) || anchor
      const ax = manualOff ? (anchor.x + manualOff[0] - vbX) * invK : (at.x - vbX) * invK
      const ay = manualOff ? (-(anchor.y + manualOff[1]) - vbY) * invK : (-at.y - vbY) * invK
      if (ax < -40 || ax > W + 40 || ay < -40 || ay > H + 40) return null
      const [bx0, by0, bx1, by1] = anchor.bbox
      const sbx0 = (bx0 - vbX) * invK
      const sbx1 = (bx1 - vbX) * invK
      const sby0 = (-by1 - vbY) * invK
      const sby1 = (-by0 - vbY) * invK
      const bwPx = Math.max(0, sbx1 - sbx0)
      const bhPx = Math.max(0, sby1 - sby0)
      const compact = bwPx < 36 && bhPx < 24
      const unit = flowOverview?.unitByKey.get(key)
      const title = unit?.rep === key ? unit.title : null
      const isUnit = title !== null && !focusInFlow
      const label = isUnit
        ? title
        : groupName
        ? groupName
        : (useFullPath ? layer.path : (shortLabels.get(layer.path) || layer.path))
      const isNumOnly = Boolean((numMode || opts?.forceNumOnly) && grpOrder)
      const own = flowLooks?.get(key) ?? PLAIN
      const isStack = isUnit && unit!.keys.length > 1
      const look: FlowLook = isStack ? { kind: 'module', style: unit!.style } : own
      // Pointed ends and round caps leave less room for text.
      const ends = own.kind === 'mux' || own.kind === 'pin' ? 28 : 20
      const isTag = hasMermaidFlow && isGroup && !isNumOnly
      const pillH = isNumOnly ? (hasMermaidFlow || opts?.isStepTrail ? 16 : 22) : isTag ? (title === null ? TAG_H : UNIT_H) : 20
      const maxW = useFullPath ? 260 : 176
      const extraLeft = isGroup && showGroupOrder ? 30 : 22
      const pillW = isNumOnly ? pillH : isTag ? Math.min(maxW, Math.ceil(Math.max(textWidth(groupName || label, TAG_FONT) + ends, title === null ? 0 : textWidth(title, UNIT_FONT) + ends + 4))) : Math.min(maxW, Math.max(46, label.length * 6.8 + extraLeft))
      const isFrom = Boolean(stepIsolated && stepFromKeys?.has(key))
      const isTo = Boolean(stepIsolated && stepToKeys?.has(key))
      const stepRole: 'from' | 'to' | 'both' | null = isFrom && isTo ? 'both' : isFrom ? 'from' : isTo ? 'to' : null
      return {
        kind: 'module',
        key,
        layer,
        groupName,
        bistGroup: null,
        bistMemberCount: 0,
        bistMaxSpanUm: 0,
        bistController: null,
        bistCtrlMacroCount: 0,
        isGroup,
        grpOrder,
        isNumOnly,
        isTag,
        isUnit,
        isStack,
        look,
        stepRole,
        isStepTrail: Boolean(opts?.isStepTrail),
        hasManualOffset: Boolean(manualOff),
        memberPaths,
        label,
        cellCount,
        macroCount,
        areaUm2,
        selected: key === selectedModule,
        focused: key === activeFocusModule,
        hovered: key === hoveredModule,
        dimmed: Boolean(opts?.forceDimmed) || (hasActiveFocus && key !== activeFocusModule && !linkedKeys.has(key)) || hasBistFocus,
        rawAx,
        rawAy,
        ax,
        ay,
        sbx0,
        sby0,
        sbx1,
        sby1,
        compact,
        pillW,
        pillH,
      }
    }

    const makeBistCandidate = (bg: (typeof bistVisualGroups)[number]): Candidate | null => {
      if (!bg.anchor) return null
      const { key, bist, color, ctrlPaths, ctrlCellCount, ctrlMacroCount, areaUm2, anchor } = bg
      const manualOff = groupPillOffsets[key]
      const rawAx = (anchor.x - vbX) * invK
      const rawAy = (-anchor.y - vbY) * invK
      const ax = manualOff ? (anchor.x + manualOff[0] - vbX) * invK : rawAx
      const ay = manualOff ? (-(anchor.y + manualOff[1]) - vbY) * invK : rawAy
      if (ax < -40 || ax > W + 40 || ay < -40 || ay > H + 40) return null
      const [bx0, by0, bx1, by1] = anchor.bbox
      const sbx0 = (bx0 - vbX) * invK
      const sbx1 = (bx1 - vbX) * invK
      const sby0 = (-by1 - vbY) * invK
      const sby1 = (-by0 - vbY) * invK
      const bwPx = Math.max(0, sbx1 - sbx0)
      const bhPx = Math.max(0, sby1 - sby0)
      const compact = bwPx < 36 && bhPx < 24
      const label = bist.bist_group
      const isFocused = bist.bist_group === activeFocusBist
      const pillH = 20
      const maxW = isFocused ? 260 : 176
      const pillW = Math.min(maxW, Math.max(46, label.length * 6.8 + 22))
      return {
        kind: 'bist',
        key,
        layer: { path: bist.bist_group, color, groupId: key, groupName: bist.bist_group },
        groupName: bist.bist_group,
        bistGroup: bist.bist_group,
        bistMemberCount: bist.member_count,
        bistMaxSpanUm: bist.max_manhattan_span_um,
        bistController: bist.controller || ctrlPaths[0] || null,
        bistCtrlMacroCount: ctrlMacroCount,
        isGroup: true,
        grpOrder: undefined,
        isNumOnly: false,
        isTag: false,
        isUnit: false,
        isStack: false,
        look: PLAIN,
        stepRole: null,
        isStepTrail: false,
        hasManualOffset: Boolean(manualOff),
        memberPaths: ctrlPaths,
        label,
        cellCount: ctrlCellCount,
        macroCount: bist.member_count + ctrlMacroCount,
        areaUm2,
        selected: bist.bist_group === selectedBistGroup,
        focused: isFocused,
        hovered: bist.bist_group === hoveredBistGroup,
        dimmed: Boolean(activeFocusBist && activeFocusBist !== bist.bist_group) || (hasActiveFocus && !activeFocusBist),
        rawAx,
        rawAy,
        ax,
        ay,
        sbx0,
        sby0,
        sbx1,
        sby1,
        compact,
        pillW,
        pillH,
      }
    }

    const candidates: Candidate[] = cellLegendItems.flatMap(entry => {
      if (onlyFocus && entry.key !== activeFocusModule) return []
      // In 'number' mode, keep non-group single instances hidden unless focused/hovered so the floorplan stays ultra-clean
      if (numMode && !groupOrderByKey.has(entry.key) && entry.key !== activeFocusModule && entry.key !== hoveredModule) return []
      const isGroupEntry = Boolean(entry.layer.groupId || entry.groupName)
      const isDirectFocus = entry.key === activeFocusModule || entry.key === hoveredModule || (hasActiveFocus && linkedKeys.has(entry.key))
      const unit = flowOverview?.unitByKey.get(entry.key)
      if (unit && !numMode) {
        const titled = unit.rep === entry.key && flowOverview!.edges.some(e => `grp:${e.fromGroupId}` === entry.key || `grp:${e.toGroupId}` === entry.key)
        const roomy = entry.cellCount > 0 && Math.sqrt(entry.areaUm2) * invK > ROOMY_PX
        if (focusInFlow ? !isDirectFocus : !titled && !roomy) return []
      }
      let forceNumOnly = false
      let forceDimmed = false
      let isStepTrail = false
      if (stepIsolated && isGroupEntry) {
        const isInActive = Boolean(stepActiveKeys?.has(entry.key))
        const isInTrail = flowStepMode === 'trail' && Boolean(stepTrailKeys?.has(entry.key))
        if (!isInActive && !isDirectFocus) {
          if (isInTrail) {
            forceNumOnly = true
            forceDimmed = true
            isStepTrail = true
          } else {
            return []
          }
        }
      }
      const useFullPath = entry.key === selectedModule || (onlyFocus && entry.key === hoveredModule)
      const cand = makeCandidate(entry, useFullPath, { forceNumOnly, forceDimmed, isStepTrail })
      return cand ? [cand] : []
    })

    if (hasBist) {
      for (const bg of bistVisualGroups) {
        if (onlyFocus && bg.bist.bist_group !== activeFocusBist) continue
        const cand = makeBistCandidate(bg)
        if (cand) candidates.push(cand)
      }
    }

    // Stable priority: manually positioned first, then locked selection, then groups in Data Chain order, then area descending
    candidates.sort((a, b) => {
      if (a.hasManualOffset !== b.hasManualOffset) return a.hasManualOffset ? -1 : 1
      if (a.selected !== b.selected) return a.selected ? -1 : 1
      if (a.isGroup !== b.isGroup) return a.isGroup ? -1 : 1
      if (a.grpOrder !== undefined && b.grpOrder !== undefined) return a.grpOrder - b.grpOrder
      return (b.areaUm2 || b.cellCount) - (a.areaUm2 || a.cellCount)
    })

    const placedBoxes: { x0: number; y0: number; x1: number; y1: number }[] = []
    const overlaps = (x0: number, y0: number, x1: number, y1: number) =>
      placedBoxes.some(b => x0 < b.x1 && x1 > b.x0 && y0 < b.y1 && y1 > b.y0)

    const items: Array<{
      kind: 'module' | 'bist'
      key: string
      layer: ModuleLayer
      groupName: string | null
      bistGroup: string | null
      bistMemberCount: number
      bistMaxSpanUm: number
      bistController: string | null
      bistCtrlMacroCount: number
      isNumOnly: boolean
      /** A plain name on the floorplan, for the blocks of a Mermaid diagram. */
      isTag: boolean
      /** The title of a subgraph. */
      isUnit: boolean
      /** A title with several blocks behind it. */
      isStack: boolean
      look: FlowLook
      stepRole: 'from' | 'to' | 'both' | null
      isStepTrail: boolean
      hasManualOffset: boolean
      memberPaths: string[]
      label: string
      cellCount: number
      macroCount: number
      areaUm2: number
      focused: boolean
      hovered: boolean
      dimmed: boolean
      rawAx: number
      rawAy: number
      ax: number
      ay: number
      px: number
      py: number
      pillW: number
      pillH: number
      compact: boolean
    }> = []
    const placedKeys = new Set<string>()
    let hiddenCount = 0

    const slotsFor = (
      ax: number,
      ay: number,
      pillW: number,
      pillH: number,
      compact: boolean,
      isGroup: boolean,
    ): [number, number][] => {
      const clampX = (x: number) => Math.max(pad, Math.min(W - pillW - pad, x))
      const clampY = (y: number) => Math.max(pad, Math.min(H - pillH - pad, y))
      if (compact && !isGroup) {
        return [
          [clampX(ax - pillW / 2), clampY(ay - pillH - 6)],
          [clampX(ax - pillW / 2), clampY(ay + 6)],
          [clampX(ax + 7), clampY(ay - pillH / 2)],
          [clampX(ax - pillW - 7), clampY(ay - pillH / 2)],
        ]
      }
      const list: [number, number][] = [
        [clampX(ax - pillW / 2), clampY(ay - pillH / 2)],
        [clampX(ax - pillW / 2), clampY(ay - pillH - 6)],
        [clampX(ax - pillW / 2), clampY(ay + 6)],
        [clampX(ax + pillW * 0.5 + 8), clampY(ay - pillH / 2)],
        [clampX(ax - pillW * 1.5 - 8), clampY(ay - pillH / 2)],
      ]
      if (isGroup) {
        list.push(
          [clampX(ax - pillW / 2), clampY(ay - pillH * 2 - 12)],
          [clampX(ax - pillW / 2), clampY(ay + pillH + 12)],
          [clampX(ax + 12), clampY(ay - pillH - 8)],
          [clampX(ax - pillW - 12), clampY(ay + 8)],
        )
      }
      return list
    }

    let fallbackIdx = 0
    for (const item of candidates) {
      const { ax, ay, rawAx, rawAy, compact, isGroup, hasManualOffset, selected, sbx0, sby0, sbx1, sby1 } = item
      let { pillW, pillH } = item
      const clampX = (x: number) => Math.max(pad, Math.min(W - pillW - pad, x))
      const clampY = (y: number) => Math.max(pad, Math.min(H - pillH - pad, y))

      let chosen: [number, number] | null = null
      if (hasManualOffset) {
        // Respect exact user-dragged position without snapping away
        chosen = [clampX(ax - pillW / 2), clampY(ay - pillH / 2)]
      } else {
        // A name that drifts away reads as the name of the block it lands on, so tags stay on their own.
        const slots = slotsFor(ax, ay, pillW, pillH, compact, isGroup).slice(0, item.isTag ? 3 : undefined)
        for (let si = 0; si < slots.length; si++) {
          const [cx, cy] = slots[si]
          if (!compact && !isGroup && si > 0 && (cx + pillW < sbx0 || cx > sbx1 || cy + pillH < sby0 || cy > sby1)) {
            continue
          }
          if (!overlaps(cx - 3, cy - 3, cx + pillW + 3, cy + pillH + 3)) {
            chosen = [cx, cy]
            break
          }
        }
        if (!chosen) {
          if (item.isTag && item.grpOrder && !item.focused) {
            // No room for the name here: its number, until zooming in makes room.
            item.isNumOnly = true
            item.isTag = false
            pillW = pillH = 16
            chosen = [clampX(ax - 8), clampY(ay - 8)]
          } else if (isGroup || selected || onlyFocus || numMode) {
            // Keep colored groups visible even if many share an identical centroid
            const shiftY = isGroup ? ((fallbackIdx++ % 4) + 1) * (pillH + 6) : 0
            chosen = [clampX(ax - pillW / 2), clampY(ay - pillH / 2 - shiftY)]
          } else {
            hiddenCount += 1
            continue
          }
        }
      }

      const [px, py] = chosen
      placedBoxes.push({ x0: px - 3, y0: py - 3, x1: px + pillW + 3, y1: py + pillH + 3 })
      placedKeys.add(item.key)
      items.push({
        kind: item.kind,
        key: item.key,
        layer: item.layer,
        groupName: item.groupName,
        bistGroup: item.bistGroup,
        bistMemberCount: item.bistMemberCount,
        bistMaxSpanUm: item.bistMaxSpanUm,
        bistController: item.bistController,
        bistCtrlMacroCount: item.bistCtrlMacroCount,
        isNumOnly: item.isNumOnly,
        isTag: item.isTag,
        isUnit: item.isUnit,
        isStack: item.isStack,
        look: item.look,
        stepRole: item.stepRole,
        isStepTrail: item.isStepTrail,
        hasManualOffset,
        memberPaths: item.memberPaths,
        label: item.label,
        cellCount: item.cellCount,
        macroCount: item.macroCount,
        areaUm2: item.areaUm2,
        focused: item.focused,
        hovered: item.hovered,
        dimmed: item.dimmed,
        rawAx,
        rawAy,
        ax,
        ay,
        px,
        py,
        pillW,
        pillH,
        compact,
      })
    }

    // If a legend-hovered item was culled in crowded auto mode, reveal it on top at its real core
    if (hoveredModule && !placedKeys.has(hoveredModule)) {
      const entry = cellLegendItems.find(it => it.key === hoveredModule)
      const hovCand = entry ? makeCandidate(entry, true) : null
      if (hovCand) {
        const [px, py] = slotsFor(hovCand.ax, hovCand.ay, hovCand.pillW, hovCand.pillH, hovCand.compact, hovCand.isGroup)[0]
        items.push({
          kind: 'module',
          key: hovCand.key,
          layer: hovCand.layer,
          groupName: hovCand.groupName,
          bistGroup: null,
          bistMemberCount: 0,
          bistMaxSpanUm: 0,
          bistController: null,
          bistCtrlMacroCount: 0,
          isNumOnly: hovCand.isNumOnly,
          isTag: hovCand.isTag,
          isUnit: hovCand.isUnit,
          isStack: hovCand.isStack,
          look: hovCand.look,
          stepRole: hovCand.stepRole,
          isStepTrail: hovCand.isStepTrail,
          hasManualOffset: hovCand.hasManualOffset,
          memberPaths: hovCand.memberPaths,
          label: hovCand.label,
          cellCount: hovCand.cellCount,
          macroCount: hovCand.macroCount,
          areaUm2: hovCand.areaUm2,
          focused: true,
          hovered: true,
          dimmed: false,
          rawAx: hovCand.rawAx,
          rawAy: hovCand.rawAy,
          ax: hovCand.ax,
          ay: hovCand.ay,
          px,
          py,
          pillW: hovCand.pillW,
          pillH: hovCand.pillH,
          compact: hovCand.compact,
        })
      }
    }

    return { items, hiddenCount }
}

export type CellLabelLayoutResult = ReturnType<typeof computeCellLabelLayout>

export interface ComputeGroupFlowOverlayParams {
  cellLegendItems: CellLegendItem[]
  groupOrderByKey: Map<string, number>
  ctsPackStore?: CtsPackStore | null
  ctsView?: CtsViewState | null
  layersDatapaths: boolean
  flowEdges?: readonly DataFlowEdge[]
  flowView?: FlowView | null
  /** The arrows between subgraphs, drawn while nothing is pointed at. */
  flowOverview?: FlowOverview | null
  /** The arrows around the block pointed at. */
  flowScope?: readonly DataFlowEdge[] | null
  flowStepMode?: FlowStepMode
  stepPlan?: DataFlowStepPlan | null
  activeStepIndex?: number
  detourEdgeIds?: ReadonlySet<string>
  cellLabelLayout: CellLabelLayoutResult
  groupPillOffsets: Record<string, [number, number]>
  groupFlowArcOffsets: Record<string, [number, number]>
  k: number
  vbX: number
  vbY: number
  stageSize: { w: number; h: number }
  activeFocusModule: string
  /** Blocks joined to the focused one, which stay readable with it. */
  linkedKeys: ReadonlySet<string>
  hoveredModule: string
  hoveredFlowSegId: string | null
  draggingFlowId: string | null
}

export function computeGroupFlowOverlay(params: ComputeGroupFlowOverlayParams) {
  const {
    cellLegendItems,
    groupOrderByKey,
    ctsPackStore,
    ctsView,
    layersDatapaths,
    flowEdges,
    flowView = null,
    flowOverview = null,
    flowScope = null,
    flowStepMode = 'all',
    stepPlan = null,
    activeStepIndex = 0,
    detourEdgeIds,
    cellLabelLayout,
    groupPillOffsets,
    groupFlowArcOffsets,
    k,
    vbX,
    vbY,
    stageSize,
    activeFocusModule,
    linkedKeys,
    hoveredModule,
    hoveredFlowSegId,
    draggingFlowId,
  } = params
  const layers = { datapaths: layersDatapaths }
    const orderedGroups = cellLegendItems.filter(it => Boolean(it.layer.groupId || it.groupName) && Boolean(it.anchor))
    const orderByKey = groupOrderByKey
    const isCtsOn = Boolean(ctsPackStore && ctsView?.enabled)
    const hasExplicitDag = Boolean(flowEdges && flowEdges.length > 0)
    const hasFocus = Boolean(activeFocusModule && orderedGroups.some(g => g.key === activeFocusModule))
    const isStepIsolated = Boolean(
      hasExplicitDag && flowStepMode !== 'all' && stepPlan && activeStepIndex > 0 && activeStepIndex <= stepPlan.steps.length,
    )
    const currentStep = isStepIsolated && stepPlan ? stepPlan.steps[activeStepIndex - 1] : null

    const mainIds = new Set((flowViewsOf(flowEdges || [])[0]?.edges || []).map(e => e.id))
    // Pointing at a subgraph shows many arrows at once, so their widths wait until one block or arrow is picked.
    const quiet = Boolean(flowScope?.some(e => !linkedGroupKeys([e], activeFocusModule).size))
    const inOverview = new Set(flowOverview?.edges.map(e => e.id))
    const activeDagEdges: Array<{ edge: DataFlowEdge; isTrail: boolean; stepIndex: number | null }> = []
    if (isStepIsolated && stepPlan && currentStep) {
      const currentIds = new Set(currentStep.edges.map(e => e.id))
      if (flowStepMode === 'trail') {
        for (let si = 0; si < activeStepIndex - 1; si++) {
          const st = stepPlan.steps[si]
          for (const e of st.edges) {
            if (!currentIds.has(e.id)) {
              activeDagEdges.push({ edge: e, isTrail: true, stepIndex: st.index })
            }
          }
        }
      }
      for (const e of currentStep.edges) {
        activeDagEdges.push({ edge: e, isTrail: false, stepIndex: currentStep.index })
      }
    } else if (hasExplicitDag) {
      const pointed = draggingFlowId || hoveredFlowSegId
      const shown = flowOverview ? flowScope ?? flowOverview.edges : currentFlowView(flowEdges || [], flowView)?.edges || []
      const inView = new Set(shown.map(e => e.id))
      const drawn = flowOverview && !flowScope ? [...flowOverview.edges, ...(flowEdges || [])] : flowEdges || []
      for (const e of drawn) {
        if (!inView.has(e.id) && e.id !== pointed && !(!flowOverview && hasFocus && linkedGroupKeys([e], activeFocusModule).size)) continue
        activeDagEdges.push({ edge: e, isTrail: false, stepIndex: stepPlan?.edgeStepIndex.get(e.id) ?? null })
      }
    }
    type FlowNode = {
      key: string
      name: string
      order: number
      sx: number
      sy: number
      rawSx: number
      rawSy: number
      hasPill: boolean
      hasManualOffset: boolean
      shape: 'rect' | 'circle'
      hw: number
      hh: number
      color: string
      dimmed: boolean
    }
    type FlowSeg = {
      id: string
      fromKey: string
      toKey: string
      fromName: string
      toName: string
      x1: number
      y1: number
      c1x: number
      c1y: number
      c2x: number
      c2y: number
      x2: number
      y2: number
      baseMx: number
      baseMy: number
      mx: number
      my: number
      color: string
      dimmed: boolean
      highlighted: boolean
      isManual: boolean
      ux: number
      uy: number
      style: DataFlowEdgeStyle
      bidirectional: boolean
      label: string
      showLabel: boolean
      bitWidth: number | null
      manhattanUm: number | null
      isDetour: boolean
      stepIndex: number | null
      isTrail: boolean
      /** Between two subgraphs. */
      trunk: boolean
      /** On the main path: drawn stronger than the rest. */
      main: boolean
    }
    if (isCtsOn || !layers.datapaths || orderedGroups.length < 2 || !(k > 0)) {
      return {
        orderByKey,
        nodes: [] as FlowNode[],
        segments: [] as FlowSeg[],
        isDag: hasExplicitDag,
        stepMode: flowStepMode,
        activeStepIndex: isStepIsolated ? activeStepIndex : 0,
        stepCount: stepPlan?.steps.length ?? 0,
        currentStepTitle: currentStep?.title ?? '',
      }
    }
    const invK = 1 / k
    const W = Math.max(1, stageSize.w)
    const H = Math.max(1, stageSize.h)
    const placedByKey = new Map(cellLabelLayout.items.map(it => [it.key, it]))
    const anchorByKey = new Map(orderedGroups.map(g => [g.key, g.anchor!]))
    const allPillBoxes = cellLabelLayout.items.map(it => ({
      key: it.key,
      x0: it.px,
      y0: it.py,
      x1: it.px + it.pillW,
      y1: it.py + it.pillH,
    }))

    const activeNodeKeysInStep = isStepIsolated && currentStep
      ? new Set(currentStep.nodeGroupIds.map(gid => `grp:${gid}`))
      : null
    const trailNodeKeysInStep = isStepIsolated && flowStepMode === 'trail' && stepPlan
      ? new Set(
          stepPlan.steps
            .slice(0, Math.max(0, activeStepIndex - 1))
            .flatMap(st => st.nodeGroupIds.map(gid => `grp:${gid}`)),
        )
      : null

    const nodes: FlowNode[] = orderedGroups.flatMap((g, idx): FlowNode[] => {
      if (activeNodeKeysInStep && !activeNodeKeysInStep.has(g.key) && !trailNodeKeysInStep?.has(g.key) && g.key !== activeFocusModule && !linkedKeys.has(g.key)) {
        return []
      }
      const rawSx = (g.anchor!.x - vbX) * invK
      const rawSy = (-g.anchor!.y - vbY) * invK
      const placed = placedByKey.get(g.key)
      const manualOff = groupPillOffsets[g.key]
      const name = g.groupName || g.layer.groupName || g.layer.path
      const isTrailOnlyNode = Boolean(activeNodeKeysInStep && !activeNodeKeysInStep.has(g.key) && trailNodeKeysInStep?.has(g.key))
      const nodeDimmed = isTrailOnlyNode || (hasFocus && g.key !== activeFocusModule && !linkedKeys.has(g.key))
      const order = orderByKey.get(g.key) ?? (idx + 1)
      if (placed) {
        return [{
          key: g.key,
          name,
          order,
          sx: placed.px + placed.pillW * 0.5,
          sy: placed.py + placed.pillH * 0.5,
          rawSx,
          rawSy,
          hasPill: true,
          hasManualOffset: placed.hasManualOffset,
          shape: placed.isNumOnly ? 'circle' : 'rect',
          hw: placed.pillW * 0.5 + 3,
          hh: placed.pillH * 0.5 + 3,
          color: g.layer.color,
          dimmed: nodeDimmed,
        }]
      }
      const sx = manualOff ? (g.anchor!.x + manualOff[0] - vbX) * invK : rawSx
      const sy = manualOff ? (-(g.anchor!.y + manualOff[1]) - vbY) * invK : rawSy
      return [{
        key: g.key,
        name,
        order,
        sx,
        sy,
        rawSx,
        rawSy,
        hasPill: false,
        hasManualOffset: Boolean(manualOff),
        shape: 'circle',
        hw: 7,
        hh: 7,
        color: g.layer.color,
        dimmed: nodeDimmed,
      }]
    })

    const minClearanceToBoxes = (px: number, py: number) => {
      if (!allPillBoxes.length) return 999
      let best = Infinity
      for (const b of allPillBoxes) {
        const d = distPointToBox(px, py, b)
        if (d < best) best = d
      }
      return best
    }

    type EdgeSpec = {
      id: string
      a: FlowNode
      b: FlowNode
      style: DataFlowEdgeStyle
      bidirectional: boolean
      label: string
      bitWidth: number | null
      isDetour: boolean
      stepIndex: number | null
      isTrail: boolean
      trunk: boolean
      main: boolean
    }
    const edgeSpecs: EdgeSpec[] = []
    if (hasExplicitDag) {
      const nodeByKey = new Map(nodes.map(n => [n.key, n]))
      for (const item of activeDagEdges) {
        const e = item.edge
        const a = nodeByKey.get(`grp:${e.fromGroupId}`)
        const b = nodeByKey.get(`grp:${e.toGroupId}`)
        if (!a || !b || a.key === b.key) continue
        edgeSpecs.push({
          id: e.id,
          a,
          b,
          style: e.style,
          bidirectional: Boolean(e.bidirectional),
          label: e.label || '',
          bitWidth: e.bitWidth ?? null,
          isDetour: Boolean(detourEdgeIds?.has(e.id)),
          stepIndex: item.stepIndex,
          isTrail: item.isTrail,
          trunk: inOverview.has(e.id),
          main: mainIds.has(e.id) || Boolean(flowOverview && inOverview.has(e.id)),
        })
      }
    } else {
      for (let i = 0; i < nodes.length - 1; i++) {
        const a = nodes[i]
        const b = nodes[i + 1]
        edgeSpecs.push({
          id: `${a.key}->${b.key}`,
          a,
          b,
          style: 'normal',
          bidirectional: false,
          label: '',
          bitWidth: null,
          isDetour: false,
          stepIndex: null,
          isTrail: false,
          trunk: false,
          main: true,
        })
      }
    }

    const pairTotals = new Map<string, number>()
    const pairSeen = new Map<string, number>()
    for (const sp of edgeSpecs) {
      const pk = sp.a.key < sp.b.key ? `${sp.a.key}|${sp.b.key}` : `${sp.b.key}|${sp.a.key}`
      pairTotals.set(pk, (pairTotals.get(pk) || 0) + 1)
    }

    // While only some of the flow is drawn, the other blocks stay unmarked.
    const shownKeys = flowOverview && new Set(edgeSpecs.flatMap(sp => [sp.a.key, sp.b.key]))
    // Arrows meeting on one side of a node spread along it, in the order of their other ends.
    type Port = { node: FlowNode; other: FlowNode; nx: number; ny: number; x: number; y: number }
    const ports = new Map<EdgeSpec, { from: Port; to: Port }>()
    const sides = new Map<string, Port[]>()
    for (const sp of edgeSpecs) {
      const gapX = Math.abs(sp.b.sx - sp.a.sx) - sp.a.hw - sp.b.hw
      const gapY = Math.abs(sp.b.sy - sp.a.sy) - sp.a.hh - sp.b.hh
      const level = gapX > gapY
      const port = (node: FlowNode, other: FlowNode): Port => {
        const nx = level ? (other.sx >= node.sx ? 1 : -1) : 0
        const ny = level ? 0 : other.sy >= node.sy ? 1 : -1
        const out = { node, other, nx, ny, x: node.sx + nx * node.hw, y: node.sy + ny * node.hh }
        const id = `${node.key}|${nx}|${ny}`
        sides.set(id, [...(sides.get(id) || []), out])
        return out
      }
      ports.set(sp, { from: port(sp.a, sp.b), to: port(sp.b, sp.a) })
    }
    for (const list of sides.values()) {
      const along = list[0].nx ? 'y' : 'x'
      const half = along === 'y' ? list[0].node.hh - 5 : list[0].node.hw - 12
      const at = (p: Port) => (along === 'y' ? p.other.sy : p.other.sx)
      const step = Math.min(16, (2 * Math.max(0, half)) / Math.max(1, list.length - 1))
      list.sort((p, q) => at(p) - at(q)).forEach((p, i) => { p[along] += (i - (list.length - 1) / 2) * step })
    }

    const segments: FlowSeg[] = []
    for (const spec of edgeSpecs) {
      const { id: segId, a, b, style, bidirectional, label, bitWidth, isDetour, stepIndex, isTrail, main, trunk } = spec
      const ancA = anchorByKey.get(a.key)
      const ancB = anchorByKey.get(b.key)
      const manhattanUm = ancA && ancB
        ? Math.round(Math.abs(ancB.x - ancA.x) + Math.abs(ancB.y - ancA.y))
        : null
      const dx = b.sx - a.sx
      const dy = b.sy - a.sy
      const dist = Math.hypot(dx, dy)
      const baseMx = (a.sx + b.sx) * 0.5
      const baseMy = (a.sy + b.sy) * 0.5
      const segDimmed = Boolean(hoveredFlowSegId && hoveredFlowSegId !== segId) || (hasFocus && !flowScope && a.key !== activeFocusModule && b.key !== activeFocusModule)
      const highlighted = !isTrail && Boolean(
        draggingFlowId === segId ||
        hoveredFlowSegId === segId ||
        (hoveredModule && (a.key === hoveredModule || b.key === hoveredModule)),
      )
      const showLabel = !isTrail && (!quiet || hoveredFlowSegId === segId) && (highlighted || (!hoveredFlowSegId && ((hasFocus && !segDimmed) || isStepIsolated)))
      const arcOff = groupFlowArcOffsets[segId]

      // Identical-coordinate fallback (e.g., labels OFF + exact same centroid) -> crisp mini loop arc
      if (dist < 4 && !arcOff) {
        const sx1 = a.sx + 5
        const sy1 = a.sy - 2
        const sx2 = a.sx + 2
        const sy2 = a.sy - 5
        const qx = a.sx + 40
        const qy = a.sy - 40
        const mx = 0.125 * sx1 + 0.75 * qx + 0.125 * sx2
        const my = 0.125 * sy1 + 0.75 * qy + 0.125 * sy2
        segments.push({
          id: segId,
          fromKey: a.key,
          toKey: b.key,
          fromName: a.name,
          toName: b.name,
          x1: sx1,
          y1: sy1,
          c1x: qx,
          c1y: qy,
          c2x: qx,
          c2y: qy,
          x2: sx2,
          y2: sy2,
          baseMx,
          baseMy,
          mx,
          my,
          color: a.color,
          dimmed: segDimmed,
          highlighted,
          isManual: false,
          ux: 0.707,
          uy: -0.707,
          style,
          bidirectional,
          label,
          showLabel,
          bitWidth,
          manhattanUm,
          isDetour,
          stepIndex,
          isTrail,
          main,
          trunk,
        })
        continue
      }

      const ux = dist >= 1 ? dx / dist : 1
      const uy = dist >= 1 ? dy / dist : 0
      const nx = -uy
      const ny = ux
      const { from, to } = ports.get(spec)!

      const pairKey = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`
      const pairCount = pairTotals.get(pairKey) || 1
      const pairSlot = pairSeen.get(pairKey) || 0
      pairSeen.set(pairKey, pairSlot + 1)

      let targetMx = baseMx
      let targetMy = baseMy
      if (arcOff) {
        targetMx = baseMx + arcOff[0] * invK
        targetMy = baseMy - arcOff[1] * invK
      } else {
        // Check if straight segment passes through a third pill
        let blockedByOther = false
        for (const box of allPillBoxes) {
          if (box.key === a.key || box.key === b.key) continue
          for (const t of [0.3, 0.5, 0.7]) {
            const px = a.sx + dx * t
            const py = a.sy + dy * t
            if (distPointToBox(px, py, box) < 10) {
              blockedByOther = true
              break
            }
          }
          if (blockedByOther) break
        }

        if (pairCount > 1) {
          const slotOffset = pairSlot - (pairCount - 1) * 0.5
          const sign = slotOffset >= 0 ? 1 : -1
          const tier = Math.abs(slotOffset) + 0.5
          const bow = Math.min(110, Math.max(28, tier * 36))
          // Use canonical normal direction so A->B and B->A bow to opposite sides cleanly
          const canonSign = a.key < b.key ? 1 : -1
          targetMx = baseMx + sign * canonSign * nx * bow
          targetMy = baseMy + sign * canonSign * ny * bow
        } else if (blockedByOther) {
          const projA = Math.abs(nx) * a.hw + Math.abs(ny) * a.hh
          const projB = Math.abs(nx) * b.hw + Math.abs(ny) * b.hh
          const neededBow = Math.max(
            28,
            Math.max(projA, projB) + 18,
            blockedByOther ? Math.min(72, Math.max(38, dist * 0.16)) : 0,
          )
          const bow = Math.min(115, neededBow)

          const scoreSide = (sign: number) => {
            const cx = baseMx + sign * nx * bow
            const cy = baseMy + sign * ny * bow
            let sc = Math.min(60, minClearanceToBoxes(cx, cy))
            if (cx < 24 || cx > W - 24 || cy < 24 || cy > H - 24) sc -= 80
            // Arrows leaving side by side bend away from each other.
            if (((from.x - a.sx) * (from.nx ? 0 : nx) + (from.y - a.sy) * (from.nx ? ny : 0)) * sign > 0.5) sc += 40
            // Gentle visual preference for arching upward (smaller screen Y)
            if (sign * ny < -0.1) sc += 3
            return sc
          }
          const bestSign = scoreSide(1) >= scoreSide(-1) ? 1 : -1
          targetMx = baseMx + bestSign * nx * bow
          targetMy = baseMy + bestSign * ny * bow
        }
      }

      // Leaves and enters by the sides of the nodes, like Mermaid; a detour shifts both controls so the middle follows it.
      const reach = Math.max(18, Math.min(150, (from.nx ? Math.abs(to.x - from.x) : Math.abs(to.y - from.y)) * 0.5))
      const [offX, offY] = [((targetMx - baseMx) * 4) / 3, ((targetMy - baseMy) * 4) / 3]
      const [sx1, sy1, sx2, sy2] = [from.x, from.y, to.x, to.y]
      const c1x = sx1 + from.nx * reach + offX
      const c1y = sy1 + from.ny * reach + offY
      const c2x = sx2 + to.nx * reach + offX
      const c2y = sy2 + to.ny * reach + offY
      const mx = (sx1 + 3 * c1x + 3 * c2x + sx2) / 8
      const my = (sy1 + 3 * c1y + 3 * c2y + sy2) / 8

      segments.push({
        id: segId,
        fromKey: a.key,
        toKey: b.key,
        fromName: a.name,
        toName: b.name,
        x1: sx1,
        y1: sy1,
        c1x,
        c1y,
        c2x,
        c2y,
        x2: sx2,
        y2: sy2,
        baseMx: mx - (targetMx - baseMx),
        baseMy: my - (targetMy - baseMy),
        mx,
        my,
        color: a.color,
        dimmed: segDimmed,
        highlighted,
        isManual: Boolean(arcOff),
        ux,
        uy,
        style,
        bidirectional,
        label,
        showLabel,
        bitWidth,
        manhattanUm,
        isDetour,
        stepIndex,
        isTrail,
        main,
        trunk,
      })
    }

    return {
      orderByKey,
      nodes: shownKeys ? nodes.filter(n => n.hasPill || shownKeys.has(n.key)) : nodes,
      segments,
      isDag: hasExplicitDag,
      stepMode: flowStepMode,
      activeStepIndex: isStepIsolated ? activeStepIndex : 0,
      stepCount: stepPlan?.steps.length ?? 0,
      currentStepTitle: currentStep?.title ?? '',
    }
}

export type GroupFlowOverlayResult = ReturnType<typeof computeGroupFlowOverlay>
