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

import { useMemo, useState, type ReactNode } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Crosshair,
  FolderPlus,
  Layers,
  RotateCcw,
  Search,
  Trash2,
  Ungroup,
  X,
} from 'lucide-react'
import type { EffectiveMacroBox, FloorplanScene } from './floorplanApi'
import type { CellPackStore, CellTreeNode } from './cellPack'
import { MODULE_PALETTE, moduleLayerFocusKey, type ModuleLayer } from './moduleContours'

interface DataChainStepWorkbenchProps {
  scene: FloorplanScene | null
  cellPackStore: CellPackStore | null
  macros: EffectiveMacroBox[]
  moduleLayers: ModuleLayer[]
  onModuleLayersChange: (next: ModuleLayer[]) => void
  onToggleAllInstances?: () => void
  selectedModule: string
  onFocusModule: (key: string) => void
  selectedInst: string
  selectedSet: Set<string>
  canWrite: boolean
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

interface CompiledPattern {
  raw: string
  hasWildcard: boolean
  regex: RegExp | null
  literalLen: number
  literalLower: string
}

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

function compileSearchPattern(rawQuery: string): CompiledPattern | null {
  const raw = rawQuery.trim()
  if (!raw) return null
  const hasWildcard = raw.includes('*') || raw.includes('?')
  if (hasWildcard) {
    // Convert glob (* -> .*, ? -> .) into anchored case-insensitive regex
    const body = raw
      .split(/([*?])/)
      .map(tok => (tok === '*' ? '.*' : tok === '?' ? '.' : escapeRegex(tok)))
      .join('')
    const literalLower = raw.replace(/[*?]+/g, '').toLowerCase()
    return {
      raw,
      hasWildcard: true,
      regex: new RegExp(`^${body}$`, 'i'),
      literalLen: Math.max(1, literalLower.length),
      literalLower,
    }
  }
  const literalLower = raw.toLowerCase()
  return {
    raw,
    hasWildcard: false,
    regex: null,
    literalLen: literalLower.length,
    literalLower,
  }
}

/**
 * Returns strict relevance score (> 0) if matched, or null if NOT matched.
 * Higher score = higher match ratio / tighter match on leaf name vs full path.
 */
function scoreMatch(fullPath: string, leafName: string, pat: CompiledPattern): number | null {
  const pathLow = fullPath.toLowerCase()
  const leafLow = leafName.toLowerCase()

  if (pat.hasWildcard && pat.regex) {
    if (pat.regex.test(leafName)) {
      const ratio = Math.min(1, pat.literalLen / Math.max(1, leafName.length))
      return 800 + ratio * 180 - fullPath.length * 0.05
    }
    if (pat.regex.test(fullPath)) {
      const ratio = Math.min(1, pat.literalLen / Math.max(1, fullPath.length))
      // Bonus if the literal core appears inside the leaf name itself
      const leafBonus = pat.literalLower && leafLow.includes(pat.literalLower) ? 120 : 0
      return 450 + leafBonus + ratio * 180 - fullPath.length * 0.05
    }
    return null
  }

  const q = pat.literalLower
  if (leafLow === q || pathLow === q) return 1000
  if (leafLow.startsWith(q)) {
    const ratio = q.length / Math.max(1, leafLow.length)
    return 820 + ratio * 150 - fullPath.length * 0.05
  }
  const leafIdx = leafLow.indexOf(q)
  if (leafIdx >= 0) {
    const ratio = q.length / Math.max(1, leafLow.length)
    const boundary = leafIdx === 0 || leafLow[leafIdx - 1] === '_' ? 35 : 0
    return 620 + boundary + ratio * 140 - leafIdx * 1.5 - fullPath.length * 0.05
  }
  if (pathLow.startsWith(q)) {
    const ratio = q.length / Math.max(1, pathLow.length)
    return 500 + ratio * 120 - fullPath.length * 0.05
  }
  const pathIdx = pathLow.indexOf(q)
  if (pathIdx >= 0) {
    const ratio = q.length / Math.max(1, pathLow.length)
    const prevCh = pathIdx > 0 ? pathLow[pathIdx - 1] : '/'
    const boundary = prevCh === '/' || prevCh === '_' ? 40 : 0
    return 300 + boundary + ratio * 120 - pathIdx * 0.5 - fullPath.length * 0.05
  }
  return null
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
  macros,
  moduleLayers,
  onModuleLayersChange,
  onToggleAllInstances,
  selectedModule,
  onFocusModule,
  selectedInst,
  selectedSet,
  canWrite,
}: DataChainStepWorkbenchProps) {
  const hasInstances = Boolean(cellPackStore || (scene?.module_regions?.length ?? 0) > 0)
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
            name: l.groupName || '그룹',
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
  }, [moduleLayers, draftGroups])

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
    const kept = moduleLayers.filter(l => !targetPaths.has(l.path))
    const added: ModuleLayer[] = activeSearchTargets.map(t => ({
      path: t.path,
      color: activeGroup.color,
      groupId: activeGroup.id,
      groupName: activeGroup.name,
      ...(t.isMacro ? { isMacro: true } : {}),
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

  function recolorGroup(groupId: string, color: string) {
    setDraftGroups(prev => prev.map(d => d.id === groupId ? { ...d, color } : d))
    onModuleLayersChange(moduleLayers.map(l => l.groupId === groupId ? { ...l, color } : l))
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

  return (
    <div className="fp-dc-wb">
      {/* Top compact action bar */}
      <div className="fp-dc-head">
        <span className="fp-dc-head-title">
          색칠 · 그룹
          {hasAnyColored && (
            <em className="fp-dc-badge">
              {groups.length > 0 ? `그룹 ${groups.length}` : ''}
              {groups.length > 0 && ungrouped.length > 0 ? ' · ' : ''}
              {ungrouped.length > 0 ? `개별 ${ungrouped.length}` : ''}
            </em>
          )}
        </span>
        <div className="fp-dc-actions">
          {canWrite && (
            <button type="button" className="fp-dc-btn is-primary" onClick={createNewGroup}>
              <FolderPlus size={12} aria-hidden="true" />새 그룹
            </button>
          )}
          {canWrite && cellPackStore && onToggleAllInstances && (
            <button type="button" className="fp-dc-btn" onClick={() => { setActiveGroupId(null); onToggleAllInstances() }}>
              <Layers size={12} aria-hidden="true" />전체 색칠
            </button>
          )}
          {canWrite && hasAnyColored && (
            <button type="button" className="fp-dc-btn is-ghost" onClick={clearAll} title="모든 색칠·그룹 해제">
              <RotateCcw size={11} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Compact Scrollable Active Groups & Colored Items (never bloats even with 100+ members) */}
      {hasAnyColored && (
        <div className="fp-dc-active-list">
          {groups.map((grp, gIdx) => {
            const isTarget = activeGroupId === grp.id
            const isExpanded = expandedGroupIds.has(grp.id)
            const focusKey = `grp:${grp.id}`
            const isFocused = selectedModule === focusKey
            const isEditing = editingGroup?.id === grp.id
            const showPalette = colorPickerKey === focusKey
            const canMoveUp = canWrite && gIdx > 0 && groups[gIdx - 1].isDraftOnly === grp.isDraftOnly
            const canMoveDown = canWrite && gIdx < groups.length - 1 && groups[gIdx + 1].isDraftOnly === grp.isDraftOnly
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
                    title="색상 변경"
                    aria-label={`${grp.name} 색상 변경`}
                    disabled={!canWrite}
                    onClick={() => setColorPickerKey(showPalette ? null : focusKey)}
                  />
                  <span className="fp-dc-order" title="Data Path 화살표 순서">{gIdx + 1}</span>
                  {canWrite && groups.length >= 2 && (
                    <span className="fp-dc-order-ctrl">
                      <button
                        type="button"
                        disabled={!canMoveUp}
                        title="순서 위로 (Data Path 앞 단계로)"
                        aria-label={`${grp.name} 순서 위로`}
                        onClick={() => moveGroupOrder(grp.id, -1)}
                      >
                        <ArrowUp size={9} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={!canMoveDown}
                        title="순서 아래로 (Data Path 다음 단계로)"
                        aria-label={`${grp.name} 순서 아래로`}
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
                      aria-label="그룹 이름 편집"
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
                      title="클릭하여 그룹 이름 변경"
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
                      title={isExpanded ? '포함 목록 접기' : '포함된 항목 목록 보기'}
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
                      title={isTarget ? '담기 모드 종료' : '아래 검색/목록 클릭 시 이 그룹에 바로 추가'}
                      onClick={() => setActiveGroupId(isTarget ? null : grp.id)}
                    >
                      {isTarget ? '담기 중' : '담기'}
                    </button>
                  )}

                  <div className="fp-dc-row-tools">
                    {canWrite && canvasSelectedMacros.length > 0 && (
                      <button
                        type="button"
                        className="fp-dc-mini-add"
                        title="도면에서 선택한 Memory/Macro를 이 그룹에 추가"
                        onClick={() => addCanvasSelectionToGroup(grp)}
                      >
                        +{canvasSelectedMacros.length}
                      </button>
                    )}
                    {grp.members.length > 0 && (
                      <button
                        type="button"
                        className={`fp-dc-icon${isFocused ? ' is-on' : ''}`}
                        title={isFocused ? '단독 강조 해제' : '이 그룹만 도면에서 강조'}
                        aria-label={`${grp.name} 도면 강조`}
                        onClick={() => onFocusModule(isFocused ? '' : focusKey)}
                      >
                        <Crosshair size={12} />
                      </button>
                    )}
                    {canWrite && grp.members.length > 1 && (
                      <button
                        type="button"
                        className="fp-dc-icon"
                        title="그룹 해제 (개별 색칠로 분리)"
                        aria-label={`${grp.name} 그룹 해제`}
                        onClick={() => ungroupMembers(grp.id)}
                      >
                        <Ungroup size={11} />
                      </button>
                    )}
                    {canWrite && (
                      <button
                        type="button"
                        className="fp-dc-icon is-danger"
                        title="그룹 삭제"
                        aria-label={`${grp.name} 삭제`}
                        onClick={() => deleteGroup(grp.id)}
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                </div>

                {showPalette && canWrite && (
                  <div className="fp-dc-palette" role="group" aria-label="그룹 색상 선택">
                    {MODULE_PALETTE.map(c => (
                      <button
                        key={c}
                        type="button"
                        className={`fp-dc-pal-dot${c === grp.color ? ' is-active' : ''}`}
                        style={{ background: c }}
                        aria-label={`색상 ${c}`}
                        onClick={() => recolorGroup(grp.id, c)}
                      />
                    ))}
                  </div>
                )}

                {/* Bounded scrollable member list ONLY when user expands the count pill */}
                {isExpanded && grp.members.length > 0 && (
                  <div className="fp-dc-member-drawer">
                    {grp.members.slice(0, drawerRowLimit).map(m => (
                      <div key={m.path} className="fp-dc-mdrawer-row" title={m.path}>
                        <span className="fp-dc-mdrawer-name">
                          {m.isMacro && <em className="fp-dc-mtag">M</em>}
                          <span>{m.path}</span>
                        </span>
                        {canWrite && (
                          <button
                            type="button"
                            className="fp-dc-icon"
                            aria-label={`${m.path} 제거`}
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
                        + {Math.min(100, grp.members.length - drawerRowLimit)}개 더 보기 (총 {grp.members.length}개)
                      </button>
                    )}
                  </div>
                )}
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
                    <div className={`fp-dc-single-row${isFocused ? ' is-focused' : ''}`}>
                      {canWrite && !activeGroup && (
                        <input
                          type="checkbox"
                          className="fp-dc-chk"
                          checked={isChecked}
                          aria-label={`${item.path} 그룹화 선택`}
                          onChange={() => toggleChecked(item.path, Boolean(item.isMacro))}
                        />
                      )}
                      <button
                        type="button"
                        className="fp-dc-swatch-btn"
                        style={{ background: item.color }}
                        title="색상 변경"
                        disabled={!canWrite}
                        onClick={() => setColorPickerKey(showPalette ? null : item.path)}
                      />
                      <button
                        type="button"
                        className="fp-dc-single-name"
                        title={`${item.path} — 클릭 시 도면에서 단독 강조`}
                        onClick={() => onFocusModule(isFocused ? '' : fKey)}
                      >
                        {item.isMacro && <em className="fp-dc-mtag">M</em>}
                        <span>{shortInstLabel(item.path)}</span>
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          className="fp-dc-icon"
                          aria-label={`${item.path} 색칠 해제`}
                          onClick={() => removeMember(item.path)}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                    {showPalette && canWrite && (
                      <div className="fp-dc-palette" role="group" aria-label="색상 선택">
                        {MODULE_PALETTE.map(c => (
                          <button
                            key={c}
                            type="button"
                            className={`fp-dc-pal-dot${c === item.color ? ' is-active' : ''}`}
                            style={{ background: c }}
                            aria-label={`색상 ${c}`}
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
          <span><b>{checkedItems.size}</b>개 선택</span>
          <div className="fp-dc-actions">
            <button
              type="button"
              className="fp-dc-btn is-primary"
              disabled={checkedItems.size < 2}
              onClick={groupCheckedItems}
            >
              <FolderPlus size={12} aria-hidden="true" />그룹으로 묶기
            </button>
            <button type="button" className="fp-dc-btn is-ghost" onClick={() => setCheckedItems(new Map())}>
              취소
            </button>
          </div>
        </div>
      )}

      {/* Instance / Memory Picker with Wildcard Search (*pattern*) & Batch Select */}
      <div className="fp-dc-picker-box">
        <div className="fp-dc-picker-bar">
          <div className="fp-seg is-small" role="tablist" aria-label="배치 대상 선택">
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
          <label className="fp-dc-search" title="* 와일드카드 지원 (예: *mem_top_qwe*) · Enter로 일치 항목 일괄 선택">
            <Search size={11} aria-hidden="true" />
            <input
              type="text"
              placeholder="*패턴* 검색…"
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
              <button type="button" className="fp-dc-clear-q" aria-label="검색어 지우기" onClick={() => setQuery('')}>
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
              <b>{activeGroup.name}</b>에 담기
            </span>
            <button type="button" className="fp-link-btn" onClick={() => setActiveGroupId(null)}>
              완료
            </button>
          </div>
        )}

        {/* Wildcard / Search Batch Selection Bar */}
        {compiledPat && activeSearchTargets.length > 0 && canWrite && (
          <div className="fp-dc-search-actions">
            <span>일치 <b>{activeSearchTargets.length}</b>개</span>
            <div className="fp-dc-actions">
              {activeGroup ? (
                <button
                  type="button"
                  className={`fp-dc-btn${allMatchedInActiveGroup ? '' : ' is-primary'}`}
                  onClick={applySearchToActiveGroup}
                >
                  {allMatchedInActiveGroup ? '모두 빼기' : `${activeGroup.name}에 모두 담기`}
                </button>
              ) : (
                <button
                  type="button"
                  className="fp-dc-btn is-primary"
                  onClick={groupSearchMatches}
                >
                  <FolderPlus size={11} aria-hidden="true" />일치 {activeSearchTargets.length}개 그룹화
                </button>
              )}
            </div>
          </div>
        )}

        <div className="fp-dc-picker-scroll">
          {effectivePickerTab === 'instance' ? (
            compiledPat ? (
              /* Strict Flat Relevance-Sorted Search Results (ZERO non-matching parents, DOM-capped for large chips) */
              matchedInstances.length === 0 ? (
                <div className="fp-dc-empty">일치하는 Instance가 없습니다.</div>
              ) : (
                <>
                  {matchedInstances.slice(0, searchRowLimit).map(inst => {
                    const layer = layerByPath.get(inst.path)
                    const inActive = Boolean(activeGroup && layer?.groupId === activeGroup.id)
                    const isChecked = checkedItems.has(inst.path)
                    return (
                      <div key={inst.path} className={`fp-dc-pick-row${layer ? ' is-painted' : ''}${inActive ? ' is-in-target' : ''}`}>
                        {canWrite && !activeGroup && (
                          <input
                            type="checkbox"
                            className="fp-dc-chk"
                            checked={isChecked}
                            aria-label={`${inst.path} 선택`}
                            onChange={() => toggleChecked(inst.path, false)}
                          />
                        )}
                        <button
                          type="button"
                          className="fp-dc-pick-btn"
                          disabled={!canWrite}
                          onClick={() => toggleItemInView(inst.path, false)}
                          title={inst.path}
                        >
                          <span
                            className="fp-dc-pick-dot"
                            style={layer ? { background: layer.color, borderColor: layer.color } : undefined}
                            aria-hidden="true"
                          >
                            {inActive && <Check size={8} color="#fff" strokeWidth={3} />}
                          </span>
                          <span className="fp-dc-pick-name">{inst.path}</span>
                          {layer?.groupName && (
                            <span className="fp-dc-pick-grp" style={{ color: layer.color, borderColor: layer.color }}>
                              {layer.groupName}
                            </span>
                          )}
                          <small className="fp-dc-pick-meta">{inst.cellCount.toLocaleString()}</small>
                        </button>
                      </div>
                    )
                  })}
                  {matchedInstances.length > searchRowLimit && (
                    <button
                      type="button"
                      className="fp-link-btn fp-dc-more-btn"
                      onClick={() => setSearchRowLimit(n => n + 120)}
                    >
                      + {Math.min(120, matchedInstances.length - searchRowLimit)}개 더 보기 ({searchRowLimit}/{matchedInstances.length})
                    </button>
                  )}
                </>
              )
            ) : cellPackStore ? (
              /* Default Hierarchy Tree when search query is empty */
              (() => {
                const renderNode = (t: CellTreeNode): ReactNode => {
                  const hasKids = t.children.length > 0
                  const isExp = expandedPaths.has(t.node.path)
                  const layer = layerByPath.get(t.node.path)
                  const inActive = Boolean(activeGroup && layer?.groupId === activeGroup.id)
                  const isChecked = checkedItems.has(t.node.path)
                  return (
                    <div key={t.node.path}>
                      <div
                        className={`fp-dc-pick-row${layer ? ' is-painted' : ''}${inActive ? ' is-in-target' : ''}`}
                        style={{ paddingLeft: `${4 + Math.max(0, t.node.depth - 1) * 13}px` }}
                      >
                        {canWrite && !activeGroup && (
                          <input
                            type="checkbox"
                            className="fp-dc-chk"
                            checked={isChecked}
                            aria-label={`${t.node.path} 선택`}
                            onChange={() => toggleChecked(t.node.path, false)}
                          />
                        )}
                        {hasKids ? (
                          <button
                            type="button"
                            className="fp-dc-exp"
                            aria-label={isExp ? '접기' : '펼치기'}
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
                        )}
                        <button
                          type="button"
                          className="fp-dc-pick-btn"
                          disabled={!canWrite}
                          onClick={() => toggleItemInView(t.node.path, false)}
                          title={t.node.path}
                        >
                          <span
                            className="fp-dc-pick-dot"
                            style={layer ? { background: layer.color, borderColor: layer.color } : undefined}
                            aria-hidden="true"
                          >
                            {inActive && <Check size={8} color="#fff" strokeWidth={3} />}
                          </span>
                          <span className="fp-dc-pick-name">{t.node.name}</span>
                          {layer?.groupName && (
                            <span className="fp-dc-pick-grp" style={{ color: layer.color, borderColor: layer.color }}>
                              {layer.groupName}
                            </span>
                          )}
                          <small className="fp-dc-pick-meta">{t.subtreeCellCount.toLocaleString()}</small>
                        </button>
                      </div>
                      {hasKids && isExp && t.children.map(renderNode)}
                    </div>
                  )
                }
                const nodes = cellPackStore.treeRoots.map(renderNode)
                return nodes.length ? nodes : <div className="fp-dc-empty">Instance 정보가 없습니다.</div>
              })()
            ) : (
              allInstances.length === 0 ? (
                <div className="fp-dc-empty">Instance 정보가 없습니다.</div>
              ) : (
                allInstances.map(inst => {
                  const layer = layerByPath.get(inst.path)
                  const inActive = Boolean(activeGroup && layer?.groupId === activeGroup.id)
                  const isChecked = checkedItems.has(inst.path)
                  return (
                    <div key={inst.path} className={`fp-dc-pick-row${layer ? ' is-painted' : ''}${inActive ? ' is-in-target' : ''}`}>
                      {canWrite && !activeGroup && (
                        <input
                          type="checkbox"
                          className="fp-dc-chk"
                          checked={isChecked}
                          aria-label={`${inst.path} 선택`}
                          onChange={() => toggleChecked(inst.path, false)}
                        />
                      )}
                      <button
                        type="button"
                        className="fp-dc-pick-btn"
                        disabled={!canWrite}
                        onClick={() => toggleItemInView(inst.path, false)}
                        title={inst.path}
                      >
                        <span
                          className="fp-dc-pick-dot"
                          style={layer ? { background: layer.color, borderColor: layer.color } : undefined}
                          aria-hidden="true"
                        >
                          {inActive && <Check size={8} color="#fff" strokeWidth={3} />}
                        </span>
                        <span className="fp-dc-pick-name">{inst.path}</span>
                        {layer?.groupName && (
                          <span className="fp-dc-pick-grp" style={{ color: layer.color, borderColor: layer.color }}>
                            {layer.groupName}
                          </span>
                        )}
                        <small className="fp-dc-pick-meta">{inst.cellCount.toLocaleString()}</small>
                      </button>
                    </div>
                  )
                })
              )
            )
          ) : (
            matchedMacros.length === 0 ? (
              <div className="fp-dc-empty">일치하는 Memory · Macro가 없습니다.</div>
            ) : (
              <>
                {matchedMacros.slice(0, searchRowLimit).map(({ macro: m }) => {
                  const layer = layerByPath.get(m.inst_name)
                  const inActive = Boolean(activeGroup && layer?.groupId === activeGroup.id)
                  const isChecked = checkedItems.has(m.inst_name)
                  return (
                    <div key={m.inst_name} className={`fp-dc-pick-row${layer ? ' is-painted' : ''}${inActive ? ' is-in-target' : ''}`}>
                      {canWrite && !activeGroup && (
                        <input
                          type="checkbox"
                          className="fp-dc-chk"
                          checked={isChecked}
                          aria-label={`${m.inst_name} 선택`}
                          onChange={() => toggleChecked(m.inst_name, true)}
                        />
                      )}
                      <button
                        type="button"
                        className="fp-dc-pick-btn"
                        disabled={!canWrite}
                        onClick={() => toggleItemInView(m.inst_name, true)}
                        title={`${m.inst_name} (${m.master})`}
                      >
                        <span
                          className="fp-dc-pick-dot"
                          style={layer ? { background: layer.color, borderColor: layer.color } : undefined}
                          aria-hidden="true"
                        >
                          {inActive && <Check size={8} color="#fff" strokeWidth={3} />}
                        </span>
                        <em className={`fp-dc-kind-pill is-${m.kind}`}>{m.kind === 'sram' ? 'SRAM' : m.kind.toUpperCase()}</em>
                        <span className="fp-dc-pick-name">{compiledPat ? m.inst_name : shortInstLabel(m.inst_name)}</span>
                        {layer?.groupName && (
                          <span className="fp-dc-pick-grp" style={{ color: layer.color, borderColor: layer.color }}>
                            {layer.groupName}
                          </span>
                        )}
                      </button>
                    </div>
                  )
                })}
                {matchedMacros.length > searchRowLimit && (
                  <button
                    type="button"
                    className="fp-link-btn fp-dc-more-btn"
                    onClick={() => setSearchRowLimit(n => n + 120)}
                  >
                    + {Math.min(120, matchedMacros.length - searchRowLimit)}개 더 보기 ({searchRowLimit}/{matchedMacros.length})
                  </button>
                )}
              </>
            )
          )}
        </div>
      </div>
    </div>
  )
}
