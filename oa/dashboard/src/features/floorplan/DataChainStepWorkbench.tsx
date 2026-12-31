/**
 * Dedicated zero-clutter workbench for Checklist Step 1:
 *   "Data chain별 Memory & Instance 배치 확인"
 *
 * Key UX capabilities:
 *  - Wildcard (`*`, `?`) & substring search across all hierarchy depths:
 *    strictly filters to matching items only (zero non-matching ancestors) and ranks by match ratio.
 *  - 1-click batch action on search results (`모두 담기` into active group, or `한 그룹으로 묶기`
 *    auto-named from the search pattern; Enter key in search triggers immediately).
 *  - Click directly on any Group name to rename inline.
 *  - Compact 1-line Group cards with expandable bounded member drawer so selecting 50+ instances
 *    never bloats the panel.
 */

import { Fragment, useMemo, useState, type ReactNode } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Crosshair,
  FolderPlus,
  GitFork,
  Layers,
  RotateCcw,
  Search,
  Trash2,
  Ungroup,
  X,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import type { EffectiveMacroBox, FloorplanScene } from './floorplanApi'
import type { CellPackStore, CellTreeNode } from './cellPack'
import type { CellNamePackStore } from './cellNamePack'
import { compileSearchPattern, scoreMatch } from './checklistReuse'
import { MODULE_PALETTE, moduleLayerFocusKey, type ModuleLayer } from './moduleContours'
import { useInstanceCopyMenu } from './InstanceCopyContextMenu'
import { MermaidDataPathPanel } from './MermaidDataPathPanel'
import { buildDataFlowStepPlan, parseMermaidDataPath, subgraphGroups, type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from './mermaidDataPath'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

interface DataChainStepWorkbenchProps {
  scene: FloorplanScene | null
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  macros: EffectiveMacroBox[]
  moduleLayers: ModuleLayer[]
  onModuleLayersChange: (next: ModuleLayer[]) => void
  onToggleAllInstances?: () => void
  selectedModule: string
  onFocusModule: (key: string) => void
  selectedInst: string
  selectedSet: Set<string>
  canWrite: boolean
  isTop?: boolean
  mermaidSource?: string
  flowEdges?: DataFlowEdge[]
  onApplyMermaidDataPath?: (payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowView?: FlowView | null
    flowStepMode?: FlowStepMode
    flowStepUnit?: FlowStepUnit
    flowStep?: number
    enableDatapathsLayer?: boolean
  }) => void
  onClearMermaidDataPath?: (opts?: { clearLayers?: boolean }) => void
}

interface DraftGroup {
  id: string
  name: string
  color: string
}

interface DerivedGroup {
  id: string
  name: string
  color: string
  members: ModuleLayer[]
  isDraftOnly: boolean
}

interface FlatInstanceEntry {
  path: string
  leafName: string
  cellCount: number
}

function cleanPatternForGroupName(rawQuery: string): string {
  const cleaned = rawQuery.trim().replace(/^[*?/\s]+|[*?/\s]+$/g, '').replace(/[*?]+/g, '_')
  return cleaned.slice(0, 28)
}

function pickNextColor(usedColors: Iterable<string>, fallbackIndex: number): string {
  const used = new Set(usedColors)
  return MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[fallbackIndex % MODULE_PALETTE.length]
}

function shortInstLabel(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts.length > 1 ? parts.slice(-2).join('/') : path
}

export function DataChainStepWorkbench({
  scene,
  cellPackStore,
  cellNamePackStore = null,
  macros,
  moduleLayers,
  onModuleLayersChange,
  onToggleAllInstances,
  selectedModule,
  onFocusModule,
  selectedInst,
  selectedSet,
  canWrite,
  isTop = false,
  mermaidSource = '',
  flowEdges = [],
  onApplyMermaidDataPath,
  onClearMermaidDataPath,
}: DataChainStepWorkbenchProps) {
  const { t } = useTranslation()
  const hasInstances = Boolean(cellPackStore || (scene?.module_regions?.length ?? 0) > 0)
  const [mermaidEditorOpen, setMermaidEditorOpen] = useState(false)
  const [draftGroups, setDraftGroups] = useState<DraftGroup[]>([])
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null)
  const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(() => new Set())
  const [pickerTab, setPickerTab] = useState<'instance' | 'memory'>(() => (hasInstances ? 'instance' : 'memory'))
  const [query, setQuery] = useState('')
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set())
  const [checkedItems, setCheckedItems] = useState<Map<string, boolean>>(() => new Map()) // path -> isMacro
  const [colorPickerKey, setColorPickerKey] = useState<string | null>(null)
  const [editingGroup, setEditingGroup] = useState<{ id: string; name: string } | null>(null)
  const [searchRowLimit, setSearchRowLimit] = useState(120)
  const [drawerRowLimit, setDrawerRowLimit] = useState(100)
  const copyMenu = useInstanceCopyMenu()
  const hierSep = cellPackStore?.index.hier_separator || '/'

  // Flatten ALL std-cell hierarchy depths once for strict search + relevance ranking
  const allInstances = useMemo<FlatInstanceEntry[]>(() => {
    if (cellPackStore) {
      const out: FlatInstanceEntry[] = []
      const walk = (nodes: CellTreeNode[]) => {
        for (const t of nodes) {
          out.push({ path: t.node.path, leafName: t.node.name, cellCount: t.subtreeCellCount })
          if (t.children.length) walk(t.children)
        }
      }
      walk(cellPackStore.treeRoots)
      return out
    }
    return (scene?.module_regions || []).map(mr => ({
      path: mr.hier_path,
      leafName: mr.hier_path.split('/').pop() || mr.hier_path,
      cellCount: mr.cell_count,
    }))
  }, [cellPackStore, scene?.module_regions])

  // Derive unified group list (populated groups from moduleLayers + empty newly created drafts)
  const { groups, ungrouped, layerByPath } = useMemo(() => {
    const byPath = new Map<string, ModuleLayer>()
    const groupOrder: string[] = []
    const groupMap = new Map<string, DerivedGroup>()
    const singles: ModuleLayer[] = []

    for (const l of moduleLayers) {
      byPath.set(l.path, l)
      if (l.groupId) {
        let g = groupMap.get(l.groupId)
        if (!g) {
          g = {
            id: l.groupId,
            name: l.groupName || t('그룹'),
            color: l.color,
            members: [],
            isDraftOnly: false,
          }
          groupMap.set(l.groupId, g)
          groupOrder.push(l.groupId)
        }
        g.members.push(l)
      } else {
        singles.push(l)
      }
    }

    for (const dg of draftGroups) {
      if (!groupMap.has(dg.id)) {
        groupMap.set(dg.id, { ...dg, members: [], isDraftOnly: true })
        groupOrder.push(dg.id)
      }
    }

    return {
      groups: groupOrder.map(id => groupMap.get(id)!),
      ungrouped: singles,
      layerByPath: byPath,
    }
  }, [moduleLayers, draftGroups, t])

  const activeGroup = useMemo(
    () => (activeGroupId ? groups.find(g => g.id === activeGroupId) || null : null),
    [groups, activeGroupId],
  )

  const canvasSelectedMacros = useMemo(() => {
    const names = new Set<string>()
    for (const n of selectedSet) names.add(n)
    if (selectedInst) names.add(selectedInst)
    return macros.filter(m => names.has(m.inst_name))
  }, [macros, selectedSet, selectedInst])

  const sortedMacros = useMemo(() => {
    const srams = macros.filter(m => m.kind === 'sram')
    const others = macros.filter(m => m.kind !== 'sram')
    return [...srams, ...others]
  }, [macros])

  // Compiled wildcard/substring pattern + strictly matched, relevance-sorted lists
  const compiledPat = useMemo(() => compileSearchPattern(query), [query])

  const matchedInstances = useMemo(() => {
    if (!compiledPat) return [] as (FlatInstanceEntry & { score: number })[]
    const hits: (FlatInstanceEntry & { score: number })[] = []
    for (const inst of allInstances) {
      const sc = scoreMatch(inst.path, inst.leafName, compiledPat)
      if (sc !== null) hits.push({ ...inst, score: sc })
    }
    hits.sort((a, b) => (b.score - a.score) || (a.path.length - b.path.length) || a.path.localeCompare(b.path))
    return hits
  }, [allInstances, compiledPat])

  const matchedMacros = useMemo(() => {
    if (!compiledPat) return sortedMacros.map(m => ({ macro: m, score: 0 }))
    const hits: { macro: EffectiveMacroBox; score: number }[] = []
    for (const m of sortedMacros) {
      const leaf = m.inst_name.split('/').pop() || m.inst_name
      const sc = scoreMatch(m.inst_name, leaf, compiledPat)
      if (sc !== null) hits.push({ macro: m, score: sc })
    }
    hits.sort((a, b) => (b.score - a.score) || (a.macro.inst_name.length - b.macro.inst_name.length) || a.macro.inst_name.localeCompare(b.macro.inst_name))
    return hits
  }, [sortedMacros, compiledPat])

  const effectivePickerTab: 'instance' | 'memory' = !hasInstances && sortedMacros.length > 0 ? 'memory' : pickerTab

  const activeSearchTargets = useMemo(() => {
    if (!compiledPat) return [] as { path: string; isMacro: boolean }[]
    if (effectivePickerTab === 'instance') {
      return matchedInstances.map(x => ({ path: x.path, isMacro: false }))
    }
    return matchedMacros.map(x => ({ path: x.macro.inst_name, isMacro: true }))
  }, [compiledPat, effectivePickerTab, matchedInstances, matchedMacros])

  const allMatchedInActiveGroup = useMemo(() => {
    if (!activeGroup || !activeSearchTargets.length) return false
    return activeSearchTargets.every(t => layerByPath.get(t.path)?.groupId === activeGroup.id)
  }, [activeGroup, activeSearchTargets, layerByPath])

  function nextGroupName(preferred?: string): string {
    const used = new Set(groups.map(g => g.name))
    if (preferred && !used.has(preferred)) return preferred
    let n = groups.length + 1
    const base = preferred || 'Chain'
    while (used.has(preferred ? `${base}_${n}` : `${base} ${n}`)) n++
    return preferred ? `${base}_${n}` : `${base} ${n}`
  }

  function createNewGroup() {
    const id = `dc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    const color = pickNextColor(
      [...groups.map(g => g.color), ...ungrouped.map(u => u.color)],
      groups.length + ungrouped.length,
    )
    const name = nextGroupName()
    setDraftGroups(prev => [...prev, { id, name, color }])
    setActiveGroupId(id)
    setCheckedItems(new Map())
    setColorPickerKey(null)
  }

  function toggleItemInView(path: string, isMacro: boolean) {
    if (!canWrite) return
    const existing = layerByPath.get(path)

    // Active group brush: click toggles membership in that group
    if (activeGroup) {
      if (existing && existing.groupId === activeGroup.id) {
        onModuleLayersChange(moduleLayers.filter(l => l.path !== path))
        if (selectedModule === path) onFocusModule('')
        return
      }
      const nextEntry: ModuleLayer = {
        path,
        color: activeGroup.color,
        groupId: activeGroup.id,
        groupName: activeGroup.name,
        ...(isMacro ? { isMacro: true } : {}),
      }
      const filtered = moduleLayers.filter(l => l.path !== path)
      onModuleLayersChange([...filtered, nextEntry])
      setDraftGroups(prev => prev.filter(d => d.id !== activeGroup.id))
      return
    }

    // Individual paint mode
    if (existing) {
      onModuleLayersChange(moduleLayers.filter(l => l.path !== path))
      if (selectedModule === path) onFocusModule('')
    } else {
      const color = pickNextColor(moduleLayers.map(l => l.color), moduleLayers.length)
      onModuleLayersChange([
        ...moduleLayers,
        { path, color, ...(isMacro ? { isMacro: true } : {}) },
      ])
    }
  }

  function applySearchToActiveGroup() {
    if (!canWrite || !activeGroup || !activeSearchTargets.length) return
    const targetPaths = new Set(activeSearchTargets.map(t => t.path))
    if (allMatchedInActiveGroup) {
      onModuleLayersChange(moduleLayers.filter(l => !(l.groupId === activeGroup.id && targetPaths.has(l.path))))
      return
    }
    const rawPat = query.trim()
    const kept = moduleLayers.filter(l => !targetPaths.has(l.path))
    const added: ModuleLayer[] = activeSearchTargets.map(t => ({
      path: t.path,
      color: activeGroup.color,
      groupId: activeGroup.id,
      groupName: activeGroup.name,
      ...(t.isMacro ? { isMacro: true } : {}),
      ...(rawPat ? { matchPattern: rawPat } : {}),
    }))
    onModuleLayersChange([...kept, ...added])
    setDraftGroups(prev => prev.filter(d => d.id !== activeGroup.id))
  }

  function groupSearchMatches() {
    if (!canWrite || !activeSearchTargets.length) return
    const id = `dc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    const color = pickNextColor(
      [...groups.map(g => g.color), ...ungrouped.map(u => u.color)],
      groups.length + ungrouped.length,
    )
    const rawPat = query.trim()
    const suggested = cleanPatternForGroupName(query)
    const name = nextGroupName(suggested || undefined)
    const targetPaths = new Set(activeSearchTargets.map(t => t.path))
    const kept = moduleLayers.filter(l => !targetPaths.has(l.path))
    const added: ModuleLayer[] = activeSearchTargets.map(t => ({
      path: t.path,
      color,
      groupId: id,
      groupName: name,
      ...(t.isMacro ? { isMacro: true } : {}),
      ...(rawPat ? { matchPattern: rawPat } : {}),
    }))
    onModuleLayersChange([...kept, ...added])
    setActiveGroupId(id)
    setCheckedItems(new Map())
  }

  function groupCheckedItems() {
    if (!canWrite || checkedItems.size < 2) return
    const id = `dc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    const name = nextGroupName()
    let chosenColor: string | null = null
    for (const p of checkedItems.keys()) {
      const ex = layerByPath.get(p)
      if (ex) { chosenColor = ex.color; break }
    }
    const color = chosenColor || pickNextColor(moduleLayers.map(l => l.color), groups.length)
    const checkedPaths = new Set(checkedItems.keys())
    const kept = moduleLayers.filter(l => !checkedPaths.has(l.path))
    const added: ModuleLayer[] = []
    for (const [path, isMacro] of checkedItems.entries()) {
      added.push({
        path,
        color,
        groupId: id,
        groupName: name,
        ...(isMacro ? { isMacro: true } : {}),
      })
    }
    onModuleLayersChange([...kept, ...added])
    setCheckedItems(new Map())
    setActiveGroupId(id)
  }

  function addCanvasSelectionToGroup(targetGroup: DerivedGroup) {
    if (!canWrite || !canvasSelectedMacros.length) return
    const addSet = new Set(canvasSelectedMacros.map(m => m.inst_name))
    const kept = moduleLayers.filter(l => !addSet.has(l.path))
    const added: ModuleLayer[] = canvasSelectedMacros.map(m => ({
      path: m.inst_name,
      color: targetGroup.color,
      groupId: targetGroup.id,
      groupName: targetGroup.name,
      isMacro: true,
    }))
    onModuleLayersChange([...kept, ...added])
    setDraftGroups(prev => prev.filter(d => d.id !== targetGroup.id))
  }

  function recolorGroups(groupIds: readonly string[], color: string) {
    setDraftGroups(prev => prev.map(d => groupIds.includes(d.id) ? { ...d, color } : d))
    onModuleLayersChange(moduleLayers.map(l => l.groupId && groupIds.includes(l.groupId) ? { ...l, color } : l))
    setColorPickerKey(null)
  }

  function recolorSingle(path: string, color: string) {
    onModuleLayersChange(moduleLayers.map(l => l.path === path ? { ...l, color } : l))
    setColorPickerKey(null)
  }

  function commitGroupRename() {
    if (!editingGroup) return
    const trimmed = editingGroup.name.trim()
    if (trimmed) {
      setDraftGroups(prev => prev.map(d => d.id === editingGroup.id ? { ...d, name: trimmed } : d))
      onModuleLayersChange(moduleLayers.map(l => l.groupId === editingGroup.id ? { ...l, groupName: trimmed } : l))
    }
    setEditingGroup(null)
  }

  function ungroupMembers(groupId: string) {
    const used = new Set(moduleLayers.filter(l => l.groupId !== groupId).map(l => l.color))
    let idx = 0
    onModuleLayersChange(moduleLayers.map(l => {
      if (l.groupId !== groupId) return l
      const c = idx === 0 ? l.color : pickNextColor(used, idx)
      used.add(c)
      idx++
      return { path: l.path, color: c, ...(l.isMacro ? { isMacro: true } : {}) }
    }))
    setDraftGroups(prev => prev.filter(d => d.id !== groupId))
    if (activeGroupId === groupId) setActiveGroupId(null)
    if (selectedModule === `grp:${groupId}`) onFocusModule('')
  }

  function deleteGroup(groupId: string) {
    setDraftGroups(prev => prev.filter(d => d.id !== groupId))
    onModuleLayersChange(moduleLayers.filter(l => l.groupId !== groupId))
    setExpandedGroupIds(prev => {
      if (!prev.has(groupId)) return prev
      const next = new Set(prev)
      next.delete(groupId)
      return next
    })
    if (activeGroupId === groupId) setActiveGroupId(null)
    if (selectedModule === `grp:${groupId}`) onFocusModule('')
  }

  function removeMember(path: string) {
    onModuleLayersChange(moduleLayers.filter(l => l.path !== path))
    if (selectedModule === path) onFocusModule('')
  }

  function moveGroupOrder(groupId: string, delta: -1 | 1) {
    if (!canWrite) return
    const idx = groups.findIndex(g => g.id === groupId)
    const targetIdx = idx + delta
    if (idx < 0 || targetIdx < 0 || targetIdx >= groups.length) return
    const cur = groups[idx]
    const target = groups[targetIdx]
    if (cur.isDraftOnly !== target.isDraftOnly) return
    if (cur.isDraftOnly) {
      setDraftGroups(prev => {
        const i1 = prev.findIndex(d => d.id === cur.id)
        const i2 = prev.findIndex(d => d.id === target.id)
        if (i1 < 0 || i2 < 0) return prev
        const copy = [...prev]
        const tmp = copy[i1]
        copy[i1] = copy[i2]
        copy[i2] = tmp
        return copy
      })
      return
    }
    const populated = groups.filter(g => !g.isDraftOnly)
    const p1 = populated.findIndex(g => g.id === cur.id)
    const p2 = populated.findIndex(g => g.id === target.id)
    if (p1 < 0 || p2 < 0) return
    const reordered = [...populated]
    const tmp = reordered[p1]
    reordered[p1] = reordered[p2]
    reordered[p2] = tmp
    onModuleLayersChange([...reordered.flatMap(g => g.members), ...ungrouped])
  }

  function clearAll() {
    setDraftGroups([])
    setActiveGroupId(null)
    setExpandedGroupIds(new Set())
    setCheckedItems(new Map())
    setColorPickerKey(null)
    onModuleLayersChange([])
    onFocusModule('')
  }

  function toggleChecked(path: string, isMacro: boolean) {
    setCheckedItems(prev => {
      const next = new Map(prev)
      if (next.has(path)) next.delete(path)
      else next.set(path, isMacro)
      return next
    })
  }

  function toggleGroupExpanded(groupId: string) {
    setExpandedGroupIds(prev => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }

  const hasAnyColored = groups.length > 0 || ungrouped.length > 0
  const flowTopoOrder = useMemo(() => {
    if (!flowEdges.length) return null
    return buildDataFlowStepPlan(flowEdges, {
      allEdges: flowEdges,
      allGroupIds: groups.map(g => g.id),
    }).nodeOrderByGroupId
  }, [flowEdges, groups, t])
  const displayGroups = useMemo(() => {
    if (!flowTopoOrder) return groups
    return [...groups].sort((a, b) => (flowTopoOrder.get(a.id) ?? 9999) - (flowTopoOrder.get(b.id) ?? 9999))
  }, [groups, flowTopoOrder])
  // Blocks of one Mermaid subgraph are one row of the list, at the place of the first of them.
  const subgraphs = useMemo(
    () => (flowEdges.length && mermaidSource ? subgraphGroups(parseMermaidDataPath(mermaidSource)) : []),
    [flowEdges.length, mermaidSource, t],
  )
  const listRows = useMemo(() => {
    const rows: { key: string; title: string | null; items: DerivedGroup[] }[] = []
    for (const g of displayGroups) {
      const sg = subgraphs.find(s => s.groupIds.includes(g.id))
      const key = sg ? `subgraph:${sg.index}` : g.id
      const row = rows.find(r => r.key === key)
      if (row) row.items.push(g)
      else rows.push({ key, title: sg?.title ?? null, items: [g] })
    }
    return rows
  }, [displayGroups, subgraphs])

  const renderGroup = (grp: DerivedGroup, gIdx: number) => {
    const isTarget = activeGroupId === grp.id
    const isExpanded = expandedGroupIds.has(grp.id)
    const focusKey = `grp:${grp.id}`
    const isFocused = selectedModule === focusKey
    const isEditing = editingGroup?.id === grp.id
    const showPalette = colorPickerKey === focusKey
    const orderNum = flowTopoOrder?.get(grp.id) ?? (gIdx + 1)
    const canReorderManual = !flowTopoOrder && canWrite && groups.length >= 2
    const canMoveUp = canReorderManual && gIdx > 0 && groups[gIdx - 1].isDraftOnly === grp.isDraftOnly
    const canMoveDown = canReorderManual && gIdx < groups.length - 1 && groups[gIdx + 1].isDraftOnly === grp.isDraftOnly
    return (
      <div
        key={grp.id}
        className={`fp-dc-group-card${isTarget ? ' is-target' : ''}${isFocused ? ' is-focused' : ''}`}
        style={{ borderLeftColor: grp.color }}
      >
        <div className="fp-dc-group-top">
          <button
            type="button"
            className="fp-dc-swatch-btn"
            style={{ background: grp.color }}
            title={t('색상 변경')}
            aria-label={t('{{name}} 색상 변경', { name: grp.name })}
            disabled={!canWrite}
            onClick={() => setColorPickerKey(showPalette ? null : focusKey)}
          />
          <span
            className="fp-dc-order"
            title={flowTopoOrder ? t('Mermaid Data-path 흐름 순서 번호') : t('Data Path 화살표 순서')}
          >
            {orderNum}
          </span>
          {canReorderManual && (
            <span className="fp-dc-order-ctrl">
              <button
                type="button"
                disabled={!canMoveUp}
                title={t('순서 위로 (Data Path 앞 단계로)')}
                aria-label={t('{{name}} 순서 위로', { name: grp.name })}
                onClick={() => moveGroupOrder(grp.id, -1)}
              >
                <ArrowUp size={9} aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={!canMoveDown}
                title={t('순서 아래로 (Data Path 다음 단계로)')}
                aria-label={t('{{name}} 순서 아래로', { name: grp.name })}
                onClick={() => moveGroupOrder(grp.id, 1)}
              >
                <ArrowDown size={9} aria-hidden="true" />
              </button>
            </span>
          )}
          {isEditing ? (
            <input
              className="fp-dc-rename-input"
              autoFocus
              maxLength={40}
              aria-label={t('그룹 이름 편집')}
              value={editingGroup.name}
              onFocus={e => e.currentTarget.select()}
              onChange={e => setEditingGroup({ id: grp.id, name: e.target.value })}
              onBlur={commitGroupRename}
              onKeyDown={e => {
                if (e.key === 'Enter') commitGroupRename()
                if (e.key === 'Escape') setEditingGroup(null)
              }}
            />
          ) : (
            <button
              type="button"
              className="fp-dc-name-btn"
              disabled={!canWrite}
              title={t('클릭하여 그룹 이름 변경')}
              onClick={() => setEditingGroup({ id: grp.id, name: grp.name })}
            >
              <strong>{grp.name}</strong>
            </button>
          )}

          {grp.members.length > 0 && (
            <button
              type="button"
              className={`fp-dc-expand-cnt${isExpanded ? ' is-open' : ''}`}
              aria-expanded={isExpanded}
              title={isExpanded ? t('포함 목록 접기') : t('포함된 항목 목록 보기')}
              onClick={() => toggleGroupExpanded(grp.id)}
            >
              <span>{grp.members.length}</span>
              {isExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
            </button>
          )}

          {canWrite && (
            <button
              type="button"
              className={`fp-dc-brush-pill${isTarget ? ' is-active' : ''}`}
              title={isTarget ? t('담기 모드 종료') : t('아래 검색/목록 클릭 시 이 그룹에 바로 추가')}
              onClick={() => setActiveGroupId(isTarget ? null : grp.id)}
            >
              <StableLabel reserve={t('담기 중')}>{isTarget ? t('담기 중') : t('담기')}</StableLabel>
            </button>
          )}

          <div className="fp-dc-row-tools">
            {canWrite && canvasSelectedMacros.length > 0 && (
              <button
                type="button"
                className="fp-dc-mini-add"
                title={t('도면에서 선택한 Memory/Macro를 이 그룹에 추가')}
                onClick={() => addCanvasSelectionToGroup(grp)}
              >
                +{canvasSelectedMacros.length}
              </button>
            )}
            {grp.members.length > 0 && (
              <button
                type="button"
                className={`fp-dc-icon${isFocused ? ' is-on' : ''}`}
                title={isFocused ? t('단독 강조 해제') : t('이 그룹만 도면에서 강조')}
                aria-label={t('{{name}} 도면 강조', { name: grp.name })}
                onClick={() => onFocusModule(isFocused ? '' : focusKey)}
              >
                <Crosshair size={12} />
              </button>
            )}
            {canWrite && grp.members.length > 1 && (
              <button
                type="button"
                className="fp-dc-icon"
                title={t('그룹 해제 (개별 색칠로 분리)')}
                aria-label={t('{{name}} 그룹 해제', { name: grp.name })}
                onClick={() => ungroupMembers(grp.id)}
              >
                <Ungroup size={11} />
              </button>
            )}
            {canWrite && (
              <button
                type="button"
                className="fp-dc-icon is-danger"
                title={t('그룹 삭제')}
                aria-label={t('{{label}} 삭제', { label: grp.name })}
                onClick={() => deleteGroup(grp.id)}
              >
                <Trash2 size={11} />
              </button>
            )}
          </div>
        </div>

        {showPalette && canWrite && (
          <div className="fp-dc-palette" role="group" aria-label={t('그룹 색상 선택')}>
            {MODULE_PALETTE.map(c => (
              <button
                key={c}
                type="button"
                className={`fp-dc-pal-dot${c === grp.color ? ' is-active' : ''}`}
                style={{ background: c }}
                aria-label={t('색상 {{value}}', { value: c })}
                onClick={() => recolorGroups([grp.id], c)}
              />
            ))}
          </div>
        )}

        {/* Bounded scrollable member list ONLY when user expands the count pill */}
        {isExpanded && grp.members.length > 0 && (() => {
          const savedPatterns = Array.from(new Set(grp.members.map(m => m.matchPattern).filter((p): p is string => Boolean(p))))
          return (
          <div className="fp-dc-member-drawer">
            {savedPatterns.length > 0 && (
              <div className="fp-dc-pattern-strip" title={t('다른 프로젝트 재활용 시 이 패턴으로 자동 매칭됩니다')}>
                <span>{t('재활용 패턴')}</span>
                {savedPatterns.map(pat => <code key={pat}>{pat}</code>)}
              </div>
            )}
            {grp.members.slice(0, drawerRowLimit).map(m => (
              <div
                key={m.path}
                className="fp-dc-mdrawer-row"
                title={t('{{path}} — 우클릭: 경로·이름 복사', { path: m.path })}
                onContextMenu={e =>
                  copyMenu.openMenu(e, {
                    fullPath: m.path,
                    separator: hierSep,
                    badge: m.isMacro ? 'MACRO' : 'MOD',
                  })
                }
              >
                <span className="fp-dc-mdrawer-name">
                  {m.isPin && <em className="fp-dc-mtag">P</em>}
                  {m.isMacro && <em className="fp-dc-mtag">M</em>}
                  <span>{m.path}</span>
                </span>
                {canWrite && (
                  <button
                    type="button"
                    className="fp-dc-icon"
                    aria-label={t('{{path}} 제거', { path: m.path })}
                    onClick={() => removeMember(m.path)}
                  >
                    <X size={10} />
                  </button>
                )}
              </div>
            ))}
            {grp.members.length > drawerRowLimit && (
              <button
                type="button"
                className="fp-link-btn fp-dc-more-btn"
                onClick={() => setDrawerRowLimit(n => n + 100)}
              >
                {t('+ {{value}}개 더 보기 (총 {{memberCount}}개)', { value: Math.min(100, grp.members.length - drawerRowLimit), memberCount: grp.members.length })}
              </button>
            )}
          </div>
          )
        })()}
      </div>
    )
  }

  return (
    <div className="fp-dc-wb">
      {/* Top compact action bar */}
      <div className="fp-dc-head">
        <span className="fp-dc-head-title">
          {t('색칠 · 그룹')}
          {hasAnyColored && (
            <em className="fp-dc-badge">
              {groups.length > 0 ? t('그룹 {{listRowCount}}', { listRowCount: listRows.length }) : ''}
              {groups.length > 0 && ungrouped.length > 0 ? ' · ' : ''}
              {ungrouped.length > 0 ? t('개별 {{ungroupedCount}}', { ungroupedCount: ungrouped.length }) : ''}
            </em>
          )}
        </span>
        <div className="fp-dc-actions">
          {!isTop && onApplyMermaidDataPath && (
            <button
              type="button"
              className={`fp-dc-btn${mermaidEditorOpen || flowEdges.length > 0 ? ' is-mmd-on' : ''}`}
              title={t('설계팀 Mermaid flowchart로 Sub-block Data-path 자동 배치·화살표 시각화')}
              onClick={() => setMermaidEditorOpen(v => !v)}
            >
              <GitFork size={12} aria-hidden="true" />
              Mermaid{flowEdges.length > 0 ? ` (${flowEdges.length})` : ''}
            </button>
          )}
          {canWrite && (
            <button type="button" className="fp-dc-btn is-primary" onClick={createNewGroup}>
              <FolderPlus size={12} aria-hidden="true" />{t('새 그룹')}
            </button>
          )}
          {canWrite && cellPackStore && onToggleAllInstances && (
            <button type="button" className="fp-dc-btn" onClick={() => { setActiveGroupId(null); onToggleAllInstances() }}>
              <Layers size={12} aria-hidden="true" />{t('전체 색칠')}
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              disabled={!hasAnyColored && flowEdges.length === 0}
              className="fp-dc-btn is-ghost"
              onClick={() => {
                clearAll()
                onClearMermaidDataPath?.({ clearLayers: false })
              }}
              title={t('모든 색칠·그룹·Mermaid 경로 해제')}
            >
              <RotateCcw size={11} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {!isTop && onApplyMermaidDataPath && onClearMermaidDataPath && (
        <MermaidDataPathPanel
          scene={scene}
          cellPackStore={cellPackStore}
          cellNamePackStore={cellNamePackStore}
          macros={macros}
          moduleLayers={moduleLayers}
          mermaidSource={mermaidSource}
          flowEdges={flowEdges}
          onApplyMermaidDataPath={onApplyMermaidDataPath}
          onClearMermaidDataPath={onClearMermaidDataPath}
          onFocusModule={onFocusModule}
          canWrite={canWrite}
          editorOpen={mermaidEditorOpen}
          onEditorOpenChange={setMermaidEditorOpen}
        />
      )}

      {/* Compact Scrollable Active Groups & Colored Items (never bloats even with 100+ members) */}
      {hasAnyColored && (
        <div className="fp-dc-active-list">
          {listRows.map(({ key, title, items }) => {
            if (title === null) return <Fragment key={key}>{renderGroup(items[0], displayGroups.indexOf(items[0]))}</Fragment>
            const color = items.every(g => g.color === items[0].color) ? items[0].color : null
            const holdsCurrent = items.some(g => g.id === activeGroupId || selectedModule === `grp:${g.id}`)
            const isOpen = holdsCurrent || expandedGroupIds.has(key)
            const showPalette = colorPickerKey === key
            return (
              <div key={key} className="fp-dc-subgraph" style={{ borderLeftColor: color ?? undefined }}>
                <div className="fp-dc-group-top">
                  <button
                    type="button"
                    className="fp-dc-swatch-btn"
                    style={{ background: color ?? `conic-gradient(${items.map(g => g.color).join(', ')})` }}
                    title={t('subgraph 색상 변경')}
                    aria-label={t('{{title}} subgraph 색상 변경', { title })}
                    disabled={!canWrite}
                    onClick={() => setColorPickerKey(showPalette ? null : key)}
                  />
                  <button type="button" className="fp-dc-subgraph-name" aria-expanded={isOpen} onClick={() => toggleGroupExpanded(key)}>
                    <strong>{title}</strong>
                    <span>{t('블록 {{itemCount}}', { itemCount: items.length })}</span>
                    {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </button>
                </div>
                {showPalette && canWrite && (
                  <div className="fp-dc-palette" role="group" aria-label={t('subgraph 색상 선택')}>
                    {MODULE_PALETTE.map(c => (
                      <button
                        key={c}
                        type="button"
                        className={`fp-dc-pal-dot${c === color ? ' is-active' : ''}`}
                        style={{ background: c }}
                        aria-label={t('색상 {{value}}', { value: c })}
                        onClick={() => recolorGroups(items.map(g => g.id), c)}
                      />
                    ))}
                  </div>
                )}
                {isOpen && items.map(g => renderGroup(g, displayGroups.indexOf(g)))}
              </div>
            )
          })}

          {/* Compact scrollable ungrouped singles */}
          {ungrouped.length > 0 && (
            <div className="fp-dc-singles">
              {ungrouped.map(item => {
                const fKey = moduleLayerFocusKey(item)
                const isFocused = selectedModule === fKey
                const showPalette = colorPickerKey === item.path
                const isChecked = checkedItems.has(item.path)
                return (
                  <div key={item.path} className="fp-dc-single-wrap">
                    <div
                      className={`fp-dc-single-row${isFocused ? ' is-focused' : ''}`}
                      onContextMenu={e =>
                        copyMenu.openMenu(e, {
                          fullPath: item.path,
                          separator: hierSep,
                          badge: item.isMacro ? 'MACRO' : 'MOD',
                        })
                      }
                    >
                      {canWrite && !activeGroup && (
                        <input
                          type="checkbox"
                          className="fp-dc-chk"
                          checked={isChecked}
                          aria-label={t('{{path}} 그룹화 선택', { path: item.path })}
                          onChange={() => toggleChecked(item.path, Boolean(item.isMacro))}
                        />
                      )}
                      <button
                        type="button"
                        className="fp-dc-swatch-btn"
                        style={{ background: item.color }}
                        title={t('색상 변경')}
                        disabled={!canWrite}
                        onClick={() => setColorPickerKey(showPalette ? null : item.path)}
                      />
                      <button
                        type="button"
                        className="fp-dc-single-name"
                        title={t('{{path}} — 클릭 시 도면에서 단독 강조', { path: item.path })}
                        onClick={() => onFocusModule(isFocused ? '' : fKey)}
                      >
                        {item.isMacro && <em className="fp-dc-mtag">M</em>}
                        <span>{shortInstLabel(item.path)}</span>
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          className="fp-dc-icon"
                          aria-label={t('{{path}} 색칠 해제', { path: item.path })}
                          onClick={() => removeMember(item.path)}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                    {showPalette && canWrite && (
                      <div className="fp-dc-palette" role="group" aria-label={t('색상 선택')}>
                        {MODULE_PALETTE.map(c => (
                          <button
                            key={c}
                            type="button"
                            className={`fp-dc-pal-dot${c === item.color ? ' is-active' : ''}`}
                            style={{ background: c }}
                            aria-label={t('색상 {{value}}', { value: c })}
                            onClick={() => recolorSingle(item.path, c)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Multi-select grouping bar */}
      {canWrite && !activeGroup && checkedItems.size > 0 && (
        <div className="fp-dc-batch-bar">
          <span><Trans t={t} i18nKey="<b>{{checkedItemCount}}</b>개 선택" values={{ checkedItemCount: checkedItems.size }} components={{ b: <b /> }} /></span>
          <div className="fp-dc-actions">
            <button
              type="button"
              className="fp-dc-btn is-primary"
              disabled={checkedItems.size < 2}
              onClick={groupCheckedItems}
            >
              <FolderPlus size={12} aria-hidden="true" />{t('그룹으로 묶기')}
            </button>
            <button type="button" className="fp-dc-btn is-ghost" onClick={() => setCheckedItems(new Map())}>
              {t('취소')}
            </button>
          </div>
        </div>
      )}

      {/* Instance / Memory Picker with Wildcard Search (*pattern*) & Batch Select */}
      <div className="fp-dc-picker-box">
        <div className="fp-dc-picker-bar">
          <div className="fp-seg is-small" role="tablist" aria-label={t('배치 대상 선택')}>
            <button
              type="button"
              role="tab"
              aria-selected={effectivePickerTab === 'instance'}
              disabled={!hasInstances}
              onClick={() => setPickerTab('instance')}
            >
              Instance{compiledPat ? ` (${matchedInstances.length})` : ''}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectivePickerTab === 'memory'}
              onClick={() => setPickerTab('memory')}
            >
              Memory ({compiledPat ? matchedMacros.length : sortedMacros.length})
            </button>
          </div>
          <label className="fp-dc-search" title={t('* 와일드카드 지원 (예: *mem_top_qwe*) · Enter로 일치 항목 일괄 선택')}>
            <Search size={11} aria-hidden="true" />
            <input
              type="text"
              placeholder={t('*패턴* 검색…')}
              value={query}
              onChange={e => { setQuery(e.target.value); setSearchRowLimit(120) }}
              onKeyDown={e => {
                if (e.key === 'Enter' && compiledPat && activeSearchTargets.length > 0 && canWrite) {
                  e.preventDefault()
                  if (activeGroup) applySearchToActiveGroup()
                  else groupSearchMatches()
                } else if (e.key === 'Escape' && query) {
                  setQuery('')
                }
              }}
            />
            {query && (
              <button type="button" className="fp-dc-clear-q" aria-label={t('검색어 지우기')} onClick={() => setQuery('')}>
                <X size={10} />
              </button>
            )}
          </label>
        </div>

        {/* Active Group Brush Banner */}
        {activeGroup && (
          <div className="fp-dc-brush-banner" style={{ borderLeftColor: activeGroup.color }}>
            <span>
              <i className="fp-dc-dot" style={{ background: activeGroup.color }} aria-hidden="true" />
              <Trans t={t} i18nKey="<b>{{name}}</b>에 담기" values={{ name: activeGroup.name }} components={{ b: <b /> }} />
            </span>
            <button type="button" className="fp-link-btn" onClick={() => setActiveGroupId(null)}>
              {t('완료')}
            </button>
          </div>
        )}

        {/* Wildcard / Search Batch Selection Bar */}
        {compiledPat && activeSearchTargets.length > 0 && canWrite && (
          <div className="fp-dc-search-actions">
            <span><Trans t={t} i18nKey="일치 <b>{{activeSearchTargetCount}}</b>개" values={{ activeSearchTargetCount: activeSearchTargets.length }} components={{ b: <b /> }} /></span>
            <div className="fp-dc-actions">
              {activeGroup ? (
                <button
                  type="button"
                  className={`fp-dc-btn${allMatchedInActiveGroup ? '' : ' is-primary'}`}
                  onClick={applySearchToActiveGroup}
                >
                  {allMatchedInActiveGroup ? t('모두 빼기') : t('{{name}}에 모두 담기', { name: activeGroup.name })}
                </button>
              ) : (
                <button
                  type="button"
                  className="fp-dc-btn is-primary"
                  onClick={groupSearchMatches}
                >
                  <FolderPlus size={11} aria-hidden="true" />{t('일치 {{count}}개 그룹화', { count: activeSearchTargets.length })}
                </button>
              )}
            </div>
          </div>
        )}

        <div className="fp-dc-picker-scroll">
          {(() => {
            const renderPickRow = (opts: {
              path: string
              label: string
              title: string
              isMacro: boolean
              meta?: string
              kindPill?: string
              paddingLeft?: string
              prefixNode?: ReactNode
            }) => {
              const layer = layerByPath.get(opts.path)
              const inActive = Boolean(activeGroup && layer?.groupId === activeGroup.id)
              const isChecked = checkedItems.has(opts.path)
              return (
                <div
                  key={opts.path}
                  className={`fp-dc-pick-row${layer ? ' is-painted' : ''}${inActive ? ' is-in-target' : ''}`}
                  style={opts.paddingLeft ? { paddingLeft: opts.paddingLeft } : undefined}
                  onContextMenu={e =>
                    copyMenu.openMenu(e, {
                      fullPath: opts.path,
                      separator: hierSep,
                      badge: opts.kindPill
                        ? (opts.kindPill === 'sram' ? 'SRAM' : opts.kindPill.toUpperCase())
                        : (opts.isMacro ? 'MACRO' : 'MOD'),
                    })
                  }
                >
                  {canWrite && !activeGroup && (
                    <input
                      type="checkbox"
                      className="fp-dc-chk"
                      checked={isChecked}
                      aria-label={t('{{path}} 선택', { path: opts.path })}
                      onChange={() => toggleChecked(opts.path, opts.isMacro)}
                    />
                  )}
                  {opts.prefixNode}
                  <button
                    type="button"
                    className="fp-dc-pick-btn"
                    disabled={!canWrite}
                    onClick={() => toggleItemInView(opts.path, opts.isMacro)}
                    title={opts.title}
                  >
                    <span
                      className="fp-dc-pick-dot"
                      style={layer ? { background: layer.color, borderColor: layer.color } : undefined}
                      aria-hidden="true"
                    >
                      {inActive && <Check size={8} color="#fff" strokeWidth={3} />}
                    </span>
                    {opts.kindPill && (
                      <em className={`fp-dc-kind-pill is-${opts.kindPill}`}>
                        {opts.kindPill === 'sram' ? 'SRAM' : opts.kindPill.toUpperCase()}
                      </em>
                    )}
                    <span className="fp-dc-pick-name">{opts.label}</span>
                    {layer?.groupName && (
                      <span className="fp-dc-pick-grp" style={{ color: layer.color, borderColor: layer.color }}>
                        {layer.groupName}
                      </span>
                    )}
                    {opts.meta && <small className="fp-dc-pick-meta">{opts.meta}</small>}
                  </button>
                </div>
              )
            }

            if (effectivePickerTab === 'instance') {
              if (compiledPat) {
                /* Strict Flat Relevance-Sorted Search Results (ZERO non-matching parents, DOM-capped for large chips) */
                return matchedInstances.length === 0 ? (
                  <div className="fp-dc-empty">{t('일치하는 Instance가 없습니다.')}</div>
                ) : (
                  <>
                    {matchedInstances.slice(0, searchRowLimit).map(inst =>
                      renderPickRow({
                        path: inst.path,
                        label: inst.path,
                        title: inst.path,
                        isMacro: false,
                        meta: inst.cellCount.toLocaleString(),
                      }),
                    )}
                    {matchedInstances.length > searchRowLimit && (
                      <button
                        type="button"
                        className="fp-link-btn fp-dc-more-btn"
                        onClick={() => setSearchRowLimit(n => n + 120)}
                      >
                        {t('+ {{count}}개 더 보기 ({{searchRowLimit}}/{{matchedInstanceCount}})', { count: Math.min(120, matchedInstances.length - searchRowLimit), searchRowLimit, matchedInstanceCount: matchedInstances.length })}
                      </button>
                    )}
                  </>
                )
              }
              if (cellPackStore) {
                /* Default Hierarchy Tree when search query is empty */
                const renderNode = (t: CellTreeNode): ReactNode => {
                  const hasKids = t.children.length > 0
                  const isExp = expandedPaths.has(t.node.path)
                  const prefixNode = hasKids ? (
                    <button
                      type="button"
                      className="fp-dc-exp"
                      aria-label={isExp ? i18n.t('접기') : i18n.t('펼치기')}
                      onClick={() => setExpandedPaths(prev => {
                        const next = new Set(prev)
                        if (next.has(t.node.path)) next.delete(t.node.path)
                        else next.add(t.node.path)
                        return next
                      })}
                    >
                      {isExp ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    </button>
                  ) : (
                    <span className="fp-dc-exp-sp" aria-hidden="true" />
                  )
                  return (
                    <div key={t.node.path}>
                      {renderPickRow({
                        path: t.node.path,
                        label: t.node.name,
                        title: t.node.path,
                        isMacro: false,
                        meta: t.subtreeCellCount.toLocaleString(),
                        paddingLeft: `${4 + Math.max(0, t.node.depth - 1) * 13}px`,
                        prefixNode,
                      })}
                      {hasKids && isExp && t.children.map(renderNode)}
                    </div>
                  )
                }
                const nodes = cellPackStore.treeRoots.map(renderNode)
                return nodes.length ? nodes : <div className="fp-dc-empty">{t('Instance 정보가 없습니다.')}</div>
              }
              return allInstances.length === 0 ? (
                <div className="fp-dc-empty">{t('Instance 정보가 없습니다.')}</div>
              ) : (
                allInstances.map(inst =>
                  renderPickRow({
                    path: inst.path,
                    label: inst.path,
                    title: inst.path,
                    isMacro: false,
                    meta: inst.cellCount.toLocaleString(),
                  }),
                )
              )
            }

            return matchedMacros.length === 0 ? (
              <div className="fp-dc-empty">{t('일치하는 Memory · Macro가 없습니다.')}</div>
            ) : (
              <>
                {matchedMacros.slice(0, searchRowLimit).map(({ macro: m }) =>
                  renderPickRow({
                    path: m.inst_name,
                    label: compiledPat ? m.inst_name : shortInstLabel(m.inst_name),
                    title: `${m.inst_name} (${m.master})`,
                    isMacro: true,
                    kindPill: m.kind,
                  }),
                )}
                {matchedMacros.length > searchRowLimit && (
                  <button
                    type="button"
                    className="fp-link-btn fp-dc-more-btn"
                    onClick={() => setSearchRowLimit(n => n + 120)}
                  >
                    {t('+ {{count}}개 더 보기 ({{searchRowLimit}}/{{matchedInstanceCount}})', { count: Math.min(120, matchedMacros.length - searchRowLimit), searchRowLimit, matchedInstanceCount: matchedMacros.length })}
                  </button>
                )}
              </>
            )
          })()}
        </div>
      </div>
      {copyMenu.portalNode}
    </div>
  )
}
