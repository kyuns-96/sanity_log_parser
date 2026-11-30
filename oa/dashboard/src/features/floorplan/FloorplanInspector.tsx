import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, FolderInput, GitBranch, Lock, Pencil, Plus, RotateCcw, Save, Search, Send, SlidersHorizontal, Trash2, Unlock, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { appUrl } from '@/lib/appUrl'
import {
  AHB_CHECKLIST_ITEM_ID,
  BIST_PALETTE,
  DEF_TO_ICC2,
  DEFAULT_CTS_CHECKLIST_ITEMS,
  DEFAULT_SUBBLOCK_CHECKLIST_ITEMS,
  DEFAULT_TOP_CHECKLIST_ITEMS,
  detectAhbSramsFromScene,
  evaluateSandboxState,
  orientedSize,
  type AhbSramEntry,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type DatapathFlow,
  type EffectiveMacroBox,
  type FloorplanMetricsData,
  type FloorplanScene,
  type MacroBox,
  type MacroOverride,
  type MetricSlice,
  type Orient,
  type PlacementProposal,
  type ReviewPin,
} from './floorplanApi'
import { DataChainStepWorkbench } from './DataChainStepWorkbench'
import type { ModuleLayer } from './moduleContours'
import type { CellPackStore, CellTreeNode } from './cellPack'
import {
  CTS_DEPTH_PALETTE,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  type CtsColorMode,
  type CtsPackStore,
  type CtsRouteColorMode,
  type CtsSinkRecord,
  type CtsViewState,
  clockColorHex,
  depthColorHex,
} from './ctsPack'
import {
  initMemoryGrouping,
  isMemory,
  memoryGroupStats,
  memoryMoves,
  nextGroupColor,
  nextGroupName,
  UNGROUPED_LABEL,
  type ColorBy,
  type MemoryGrouping,
  type MemoryGroupStat,
} from './memoryGroups'

interface FloorplanInspectorProps {
  scene: FloorplanScene | null
  cellPackStore?: CellPackStore | null
  ctsPackStore?: CtsPackStore | null
  ctsView?: CtsViewState
  onCtsViewChange?: (next: CtsViewState) => void
  ctsDockOpen?: boolean
  onToggleCtsDock?: () => void
  onFocusCtsPoint?: (xUm: number, yUm: number) => void
  onToggleAllInstances?: () => void
  isTop: boolean
  selectedInst: string
  onSelectInst: (inst: string) => void
  selectedModule: string
  onSelectModule: (mod: string) => void
  onFocusModule?: (key: string) => void
  moduleLayers: ModuleLayer[]
  onModuleLayersChange?: (next: ModuleLayer[]) => void
  onToggleModuleLayer: (path: string) => void
  onClearModuleLayers: () => void
  selectedBistGroup: string
  onSelectBistGroup: (grp: string) => void
  selectedSet: Set<string>
  onSelectedSetChange: (next: Set<string>) => void
  onColorByChange: (next: ColorBy) => void
  memoryGrouping: MemoryGrouping | null
  onMemoryGroupingChange: (next: MemoryGrouping) => void
  overrides: Map<string, MacroOverride>
  onOverridesChange: (next: Map<string, MacroOverride>) => void
  onEnsureSandboxMode: () => void
  onLoadProposalOverrides: (overrides: MacroOverride[]) => void
  onlyChangedTcl: boolean
  proposals: PlacementProposal[]
  metrics: FloorplanMetricsData | null
  availableUploads: { id: string; original_filename: string; process_label: string }[]
  selectedUploadId: string
  onSelectUploadId: (id: string) => void
  overallVerdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  onOverallVerdictChange: (v: 'PENDING' | 'PASS' | 'WARN' | 'ACTION') => void
  summaryNote: string
  onSummaryNoteChange: (note: string) => void
  checklistTemplate: ChecklistTemplateItem[]
  onSaveChecklistTemplate: (items: ChecklistTemplateItem[]) => Promise<void>
  checklistVerdicts: ChecklistVerdict[]
  onChecklistVerdictsChange: (items: ChecklistVerdict[]) => void
  reviewPins: ReviewPin[]
  onReviewPinsChange: (pins: ReviewPin[]) => void
  datapaths: DatapathFlow[]
  onDatapathsChange: (dps: DatapathFlow[]) => void
  ahbSramList?: AhbSramEntry[]
  onAhbSramListChange?: (list: AhbSramEntry[]) => void
  highlightAhbOnCanvas?: boolean
  onHighlightAhbOnCanvasChange?: (on: boolean) => void
  checklistViews?: Record<string, ChecklistViewConfig[]>
  activeChecklistView?: { itemId: string; viewId: string; itemNumber: number; itemTitle: string } | null
  onSelectChecklistView?: (itemId: string, viewId: string, itemNumber: number, itemTitle: string) => void
  onAddChecklistView?: (itemId: string, itemNumber: number, itemTitle: string) => void
  onRemoveChecklistView?: (itemId: string, viewId: string) => void
  onUpdateChecklistViewCaption?: (itemId: string, viewId: string, caption: string) => void
  onResetChecklistView?: (itemId: string, viewId: string, itemNumber: number, itemTitle: string) => void
  customViews?: ChecklistViewConfig[]
  activeCustomViewId?: string | null
  onSelectCustomView?: (viewId: string) => void
  onAddCustomView?: () => void
  onRemoveCustomView?: (viewId: string) => void
  onUpdateCustomViewCaption?: (viewId: string, caption: string) => void
  onSaveReview: () => Promise<void>
  onOpenConfluence?: () => void
  canWrite: boolean
  demo: boolean
}

const ALL_ORIENTS: Orient[] = ['N', 'FN', 'S', 'FS', 'W', 'E', 'FW', 'FE']

function summarizeViewConfig(v: ChecklistViewConfig): string {
  const parts: string[] = []
  if (v.cts?.enabled) {
    const modeMap: Record<CtsColorMode, string> = {
      depth: 'Depth별',
      latency: 'Latency',
      skew: 'Skew',
      slew: 'Slew',
      clock: 'Clock별',
      bound: 'Bound 이탈',
    }
    parts.push(`CTS ${modeMap[v.cts.colorBy] || v.cts.colorBy}`)
    if (v.cts.showTrunkRoutes || v.cts.showLeafRoutes) {
      parts.push(v.cts.routeColorBy === 'metal' ? 'Metal 배선' : 'Clock 배선')
    }
    if (v.cts.showBounds) parts.push('Bounds')
  } else {
    if (v.colorBy === 'bist') parts.push('BIST 그룹')
    else if (v.colorBy === 'memgroup') parts.push('Data Memory')
    else parts.push('Hard Macro')
  }
  if (v.moduleLayers.length > 0) parts.push(`Instance ${v.moduleLayers.length}`)
  if (v.highlightAhb) parts.push('AHB 외곽선')
  if (v.layers.datapaths) parts.push('Data-path')
  parts.push(`${Math.round((v.zoom || 1) * 100)}%`)
  return parts.join(' · ')
}

const KIND_LABELS: Record<MacroBox['kind'], string> = {
  sram: 'SRAM',
  ip: 'Hard IP',
  macro: 'Macro',
  subblock: 'Sub-block',
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function fmtMetric(v: unknown, suffix = ''): string {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  if (!Number.isFinite(n)) return `${String(v)}${suffix}`
  return `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}${suffix}`
}

export function FloorplanInspector({
  scene,
  cellPackStore = null,
  ctsPackStore = null,
  ctsView,
  onCtsViewChange,
  ctsDockOpen = false,
  onToggleCtsDock,
  onFocusCtsPoint,
  onToggleAllInstances,
  isTop,
  selectedInst,
  onSelectInst,
  selectedModule,
  onSelectModule,
  onFocusModule,
  moduleLayers,
  onModuleLayersChange,
  onToggleModuleLayer,
  onClearModuleLayers,
  selectedBistGroup,
  onSelectBistGroup,
  selectedSet,
  onSelectedSetChange,
  onColorByChange,
  memoryGrouping,
  onMemoryGroupingChange,
  overrides,
  onOverridesChange,
  onEnsureSandboxMode,
  onLoadProposalOverrides,
  onlyChangedTcl,
  proposals,
  metrics,
  availableUploads,
  selectedUploadId,
  onSelectUploadId,
  overallVerdict,
  onOverallVerdictChange,
  summaryNote,
  onSummaryNoteChange,
  checklistTemplate,
  onSaveChecklistTemplate,
  checklistVerdicts,
  onChecklistVerdictsChange,
  reviewPins,
  onReviewPinsChange,
  datapaths,
  onDatapathsChange,
  ahbSramList = [],
  onAhbSramListChange,
  highlightAhbOnCanvas = false,
  onHighlightAhbOnCanvasChange,
  checklistViews = {},
  activeChecklistView = null,
  onSelectChecklistView,
  onAddChecklistView,
  onRemoveChecklistView,
  onUpdateChecklistViewCaption,
  onResetChecklistView,
  customViews = [],
  activeCustomViewId = null,
  onSelectCustomView,
  onAddCustomView,
  onRemoveCustomView,
  onUpdateCustomViewCaption,
  onSaveReview,
  onOpenConfluence,
  canWrite,
  demo,
}: FloorplanInspectorProps) {
  const [tab, setTab] = useState<'layout' | 'cts' | 'metrics' | 'review'>('layout')
  const [macroKindFilter, setMacroKindFilter] = useState<'all' | MacroBox['kind'] | 'changed'>('all')
  const [macroQuery, setMacroQuery] = useState('')
  const [treeQuery, setTreeQuery] = useState('')
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => new Set())
  const [editingTpl, setEditingTpl] = useState(false)
  const [newItemTitle, setNewItemTitle] = useState('')
  const [newItemDesc, setNewItemDesc] = useState('')
  const [dpName, setDpName] = useState('')
  const [dpSequence, setDpSequence] = useState<string[]>([])
  const [savingRev, setSavingRev] = useState(false)
  const [ahbPasteOpen, setAhbPasteOpen] = useState(false)
  const [ahbPasteText, setAhbPasteText] = useState('')
  const [wizardStep, setWizardStep] = useState<number | 'summary'>(0)
  const [ctsClockQuery, setCtsClockQuery] = useState('')
  const [ctsExpandedClocks, setCtsExpandedClocks] = useState<Record<number, boolean>>({})

  useEffect(() => {
    if (!ctsPackStore) return
    const init: Record<number, boolean> = {}
    const maxAutoDepth = ctsPackStore.index.clocks.length <= 12 ? 1 : 0
    for (const ck of ctsPackStore.index.clocks) {
      const dep = ctsPackStore.clockDepthById.get(ck.id) ?? 0
      if ((ctsPackStore.childClockIdsById.get(ck.id)?.length ?? 0) > 0 && dep <= maxAutoDepth) {
        init[ck.id] = true
      }
    }
    setCtsExpandedClocks(init)
  }, [ctsPackStore])

  useEffect(() => {
    if (!ctsPackStore || ctsView?.clockId === null || ctsView?.clockId === undefined) return
    const chain = ctsPackStore.getClockAncestorChain(ctsView.clockId)
    if (chain.length <= 1) return
    setCtsExpandedClocks(prev => {
      let changed = false
      const next = { ...prev }
      for (let i = 0; i < chain.length - 1; i++) {
        if (!next[chain[i].id]) {
          next[chain[i].id] = true
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [ctsPackStore, ctsView?.clockId])

  const liveSandbox = useMemo(() => scene ? evaluateSandboxState(scene, overrides) : null, [scene, overrides])
  const selectedMacro: EffectiveMacroBox | null = useMemo(
    () => liveSandbox?.effectiveMacros.find(m => m.inst_name === selectedInst) || null,
    [liveSandbox, selectedInst],
  )

  const presentKinds = useMemo(() => {
    const s = new Set<MacroBox['kind']>()
    for (const m of scene?.macros || []) s.add(m.kind)
    return (['subblock', 'sram', 'ip', 'macro'] as const).filter(k => s.has(k))
  }, [scene?.macros])

  const filteredMacros = useMemo(() => {
    const list = liveSandbox?.effectiveMacros || []
    const q = macroQuery.trim().toLowerCase()
    return list.filter(m => {
      if (macroKindFilter === 'changed' && !m.changed) return false
      if (macroKindFilter !== 'all' && macroKindFilter !== 'changed' && m.kind !== macroKindFilter) return false
      if (selectedBistGroup && m.bist_group !== selectedBistGroup) return false
      if (q && !m.inst_name.toLowerCase().includes(q) && !m.master.toLowerCase().includes(q)) return false
      return true
    })
  }, [liveSandbox?.effectiveMacros, macroKindFilter, macroQuery, selectedBistGroup])

  function updateSingleMacro(m: EffectiveMacroBox, patch: Partial<MacroOverride>) {
    onEnsureSandboxMode()
    const next = new Map(overrides)
    const prev = next.get(m.inst_name)
    next.set(m.inst_name, {
      inst_name: m.inst_name,
      llx: m.llx,
      lly: m.lly,
      orient: m.orient,
      halo_um: prev?.halo_um ?? m.halo_um,
      locked: m.locked,
      ...patch,
    })
    onOverridesChange(next)
  }

  function resetSingleMacro(instName: string) {
    const next = new Map(overrides)
    next.delete(instName)
    onOverridesChange(next)
  }

  const activeMetricSlice: { label: string; slice: MetricSlice | null } = useMemo(() => {
    if (!metrics) return { label: '연결된 CSV 없음', slice: null }
    if (selectedModule) {
      const hit = metrics.instances.find(i => i.path === selectedModule || i.name === selectedModule)
      if (hit) return { label: `Instance: ${hit.path}`, slice: hit }
    }
    return { label: '블록 전체 (Root)', slice: metrics.root }
  }, [metrics, selectedModule])

  const [editingGroup, setEditingGroup] = useState<{ id: string; name: string } | null>(null)
  const memoryStats = useMemo(
    () => (memoryGrouping && liveSandbox && scene ? memoryGroupStats(memoryGrouping, liveSandbox.effectiveMacros, scene.die_bbox) : []),
    [memoryGrouping, liveSandbox, scene],
  )
  const memoryChanges = useMemo(() => (memoryGrouping ? memoryMoves(memoryGrouping) : []), [memoryGrouping])
  const ungroupedMemories = useMemo(
    () => (memoryGrouping && liveSandbox ? liveSandbox.effectiveMacros.filter(m => isMemory(m) && !memoryGrouping.assign[m.inst_name]) : []),
    [memoryGrouping, liveSandbox],
  )
  const selectedMemoryNames = useMemo(() => {
    const names = selectedSet.size ? [...selectedSet] : selectedInst ? [selectedInst] : []
    return names.filter(n => memoryGrouping && n in memoryGrouping.assign)
  }, [selectedSet, selectedInst, memoryGrouping])

  function showMemoryMembers(names: string[]) {
    onSelectedSetChange(new Set(names))
    onSelectInst(names[0] || '')
    onColorByChange('memgroup')
  }

  function moveSelectedMemories(groupId: string | null) {
    if (!memoryGrouping || !selectedMemoryNames.length) return
    const assign = { ...memoryGrouping.assign }
    for (const name of selectedMemoryNames) assign[name] = groupId
    onMemoryGroupingChange({ ...memoryGrouping, assign })
    onColorByChange('memgroup')
  }

  function addMemoryGroup() {
    if (!memoryGrouping) return
    const id = `mg-u${Date.now().toString(36)}`
    const group = { id, name: nextGroupName(memoryGrouping.groups), color: nextGroupColor(memoryGrouping.groups), origin: 'user' as const }
    const assign = { ...memoryGrouping.assign }
    for (const name of selectedMemoryNames) assign[name] = id
    onMemoryGroupingChange({ ...memoryGrouping, groups: [...memoryGrouping.groups, group], assign })
    setEditingGroup({ id, name: group.name })
    onColorByChange('memgroup')
  }

  function commitGroupName() {
    if (!memoryGrouping || !editingGroup) return
    const name = editingGroup.name.trim()
    if (name) {
      onMemoryGroupingChange({ ...memoryGrouping, groups: memoryGrouping.groups.map(g => (g.id === editingGroup.id ? { ...g, name } : g)) })
    }
    setEditingGroup(null)
  }

  function deleteMemoryGroup(groupId: string) {
    if (!memoryGrouping) return
    const assign = { ...memoryGrouping.assign }
    for (const [name, gid] of Object.entries(assign)) if (gid === groupId) assign[name] = null
    onMemoryGroupingChange({ ...memoryGrouping, groups: memoryGrouping.groups.filter(g => g.id !== groupId), assign })
  }

  function memoryGroupMeta(st: MemoryGroupStat) {
    const origin = st.group.origin === 'bist' ? 'BIST' : st.group.origin === 'hier' ? '계층' : '사용자'
    return `${st.members.length}개 · 최대 이격 ${st.maxSpanUm} µm · ${origin}`
  }

  const verdictMap = useMemo(() => new Map(checklistVerdicts.map(v => [v.item_id, v])), [checklistVerdicts])

  function updateChecklistItem(item: ChecklistTemplateItem, patch: Partial<ChecklistVerdict>) {
    const cur = verdictMap.get(item.id) || {
      item_id: item.id,
      title: item.title,
      description: item.description,
      verdict: 'PENDING' as const,
      comment: '',
      include_in_export: true,
    }
    const updated = { ...cur, title: item.title, description: item.description, ...patch }
    const rest = checklistVerdicts.filter(v => v.item_id !== item.id)
    onChecklistVerdictsChange([...rest, updated])
  }

  function addDatapathFlow() {
    if (!scene || dpSequence.length < 2) return
    const waypoints = dpSequence.map(token => {
      const [kind, id] = token.split(':', 2)
      if (kind === 'pin') {
        const p = scene.pins.find(x => x.name === id)
        return p ? { label: p.name, x: p.x, y: p.y } : null
      }
      if (kind === 'mod') {
        const mr = scene.module_regions.find(x => x.hier_path === id)
        return mr ? { label: mr.hier_path, x: mr.cx, y: mr.cy } : null
      }
      if (kind === 'mac') {
        const mac = liveSandbox?.effectiveMacros.find(x => x.inst_name === id)
        if (!mac) return null
        const [ow, oh] = orientedSize(mac.width, mac.height, mac.orient)
        return { label: mac.inst_name.split('/').pop() || mac.inst_name, x: Number((mac.llx + ow * 0.5).toFixed(1)), y: Number((mac.lly + oh * 0.5).toFixed(1)) }
      }
      const b = liveSandbox?.liveBist.find(x => x.bist_group === id)
      return b ? { label: b.bist_group, x: Number(((b.bbox_um[0] + b.bbox_um[2]) / 2).toFixed(1)), y: Number(((b.bbox_um[1] + b.bbox_um[3]) / 2).toFixed(1)) } : null
    }).filter((w): w is { label: string; x: number; y: number } => Boolean(w))
    if (waypoints.length < 2) return
    onDatapathsChange([
      ...datapaths,
      { id: `dp-${Date.now()}`, name: dpName.trim() || `Path #${datapaths.length + 1}`, color: '#2563eb', waypoints, note: '' },
    ])
    setDpName('')
    setDpSequence([])
  }

  const ctsActiveClockIds = useMemo(
    () => (ctsPackStore && ctsView ? ctsPackStore.resolveActiveClockIds(ctsView) : null),
    [ctsPackStore, ctsView],
  )

  const ctsHasHierarchy = useMemo(
    () => Boolean(ctsPackStore && ctsPackStore.index.clocks.some(c => (ctsPackStore.parentClockIdById.get(c.id) ?? null) !== null)),
    [ctsPackStore],
  )

  const ctsVisibleClockTree = useMemo(() => {
    if (!ctsPackStore) return [] as { id: number; depth: number; hasKids: boolean }[]
    const ordered: { id: number; depth: number; hasKids: boolean }[] = []
    const seen = new Set<number>()
    const walk = (cid: number, dep: number) => {
      if (seen.has(cid)) return
      seen.add(cid)
      const kids = ctsPackStore.childClockIdsById.get(cid) || []
      ordered.push({ id: cid, depth: dep, hasKids: kids.length > 0 })
      for (const ch of kids) walk(ch, dep + 1)
    }
    for (const rid of ctsPackStore.rootClockIds) walk(rid, 0)
    for (const ck of ctsPackStore.index.clocks) {
      if (!seen.has(ck.id)) walk(ck.id, 0)
    }

    const q = ctsClockQuery.trim().toLowerCase()
    if (q) {
      const keep = new Set<number>()
      for (const row of ordered) {
        const ck = ctsPackStore.clockById.get(row.id)
        if (!ck) continue
        if (`${ck.name} ${ck.gen_rule || ''}`.toLowerCase().includes(q)) {
          keep.add(ck.id)
          for (const anc of ctsPackStore.getClockAncestorChain(ck.id)) keep.add(anc.id)
        }
      }
      return ordered.filter(r => keep.has(r.id))
    }

    return ordered.filter(row => {
      if (row.depth === 0) return true
      const anc = ctsPackStore.getClockAncestorChain(row.id)
      for (let i = 0; i < anc.length - 1; i++) {
        if (!ctsExpandedClocks[anc[i].id]) return false
      }
      return true
    })
  }, [ctsPackStore, ctsClockQuery, ctsExpandedClocks])

  const filteredCtsMacroSinks = useMemo(() => {
    if (!ctsPackStore) return []
    if (ctsActiveClockIds === null) return ctsPackStore.index.macro_sinks
    return ctsPackStore.index.macro_sinks.filter(ms => ctsActiveClockIds.has(ms.clock_id))
  }, [ctsPackStore, ctsActiveClockIds])

  const topCriticalSinks = useMemo<CtsSinkRecord[]>(() => {
    if (!ctsPackStore) return []
    const s = ctsPackStore.sinks
    const idxs: number[] = []
    for (let i = 0; i < s.count; i++) {
      if (ctsActiveClockIds !== null && !ctsActiveClockIds.has(s.clockId[i])) continue
      idxs.push(i)
    }
    idxs.sort((a, b) => {
      const oa = (s.flags[a] & CTS_SINK_FLAG_OUT_OF_BOUND) ? 1 : 0
      const ob = (s.flags[b] & CTS_SINK_FLAG_OUT_OF_BOUND) ? 1 : 0
      if (oa !== ob) return ob - oa
      const aa = Number.isFinite(s.arrivalPs[a]) ? s.arrivalPs[a] : -1e9
      const ab = Number.isFinite(s.arrivalPs[b]) ? s.arrivalPs[b] : -1e9
      return ab - aa
    })
    const out: CtsSinkRecord[] = []
    for (let k = 0; k < Math.min(8, idxs.length); k++) {
      const rec = ctsPackStore.getSinkRecord(idxs[k])
      if (rec) out.push(rec)
    }
    return out
  }, [ctsPackStore, ctsActiveClockIds])

  const activeItems = checklistTemplate.filter(i => i.active)
  const completedCount = activeItems.filter(i => {
    const c = verdictMap.get(i.id)
    return Boolean(c && (c.verdict !== 'PENDING' || c.comment.trim()))
  }).length

  function goToChecklistStep(target: number | 'summary') {
    setWizardStep(target)
    if (target === 'summary') return
    const item = activeItems[target]
    if (!item || !onSelectChecklistView) return
    const views = checklistViews[item.id] || []
    const viewId = (activeChecklistView?.itemId === item.id ? activeChecklistView.viewId : views[0]?.id) || 'v1'
    onSelectChecklistView(item.id, viewId, target + 1, item.title)
  }

  // Keep wizard step index valid if template changes
  const safeWizardStep: number | 'summary' =
    wizardStep === 'summary'
      ? 'summary'
      : activeItems.length === 0
        ? 'summary'
        : Math.min(wizardStep, activeItems.length - 1)

  const vth = activeMetricSlice.slice?.vth || {}
  const slvt = num(vth.vt_slvt_pct), lvt = num(vth.vt_lvt_pct), rvt = num(vth.vt_rvt_pct), hvt = num(vth.vt_hvt_pct)
  const drv = activeMetricSlice.slice?.drive || {}
  const drvBins = Object.entries(drv.bins || {})
  const onlyChangedQs = onlyChangedTcl ? '&only_changed=true' : ''

  return (
    <aside className="fp-inspector" aria-label="Floorplan 검토 패널">
      <div className="fp-inspector-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'layout'} onClick={() => setTab('layout')}>
          {isTop ? 'Hard Macro' : 'Hard Macro · BIST'}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'cts'}
          onClick={() => {
            setTab('cts')
            if (ctsPackStore && ctsView && !ctsView.enabled && onCtsViewChange) {
              onCtsViewChange({ ...ctsView, enabled: true })
            }
          }}
        >
          CTS · Clock{ctsPackStore ? ` (${ctsPackStore.index.totals.clock_count})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'metrics'} onClick={() => setTab('metrics')}>
          Area · LVT
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'review'}
          onClick={() => {
            setTab('review')
            if (safeWizardStep !== 'summary' && activeItems[safeWizardStep]) {
              const it = activeItems[safeWizardStep]
              if (activeChecklistView?.itemId !== it.id) {
                goToChecklistStep(safeWizardStep)
              }
            }
          }}
        >
          체크리스트 ({completedCount}/{activeItems.length})
        </button>
      </div>

      {tab === 'layout' && (
        <div className="fp-tab-body">
          {selectedMacro && (
            <section className="fp-card fp-selected-macro" aria-label="선택 Hard Macro 배치 편집">
              <div className="fp-card-head">
                <strong>{selectedMacro.inst_name}</strong>
                <div className="fp-row-btns">
                  {selectedMacro.changed && <Badge variant="secondary">수정됨 Δ</Badge>}
                  <Badge variant="outline">{KIND_LABELS[selectedMacro.kind]} · {selectedMacro.orient} ({DEF_TO_ICC2[selectedMacro.orient]})</Badge>
                </div>
              </div>
              <small>
                Master: <code>{selectedMacro.master}</code> · 크기 <code>{orientedSize(selectedMacro.width, selectedMacro.height, selectedMacro.orient).join(' × ')} µm</code>
                {selectedMacro.polygon && selectedMacro.polygon.length >= 3 && <> · <strong>다각형 ({selectedMacro.polygon.length}꼭짓점)</strong></>}
                {selectedMacro.bist_group && <> · BIST <strong>{selectedMacro.bist_group}</strong></>}
              </small>
              {selectedMacro.attributes && Object.keys(selectedMacro.attributes).length > 0 && (
                <div className="fp-layer-chips">
                  {Object.entries(selectedMacro.attributes).map(([k, v]) => (
                    <Badge key={k} variant="outline">{k}: {String(v)}</Badge>
                  ))}
                </div>
              )}

              {canWrite ? (
                <div className="fp-macro-editor">
                  <div className="fp-macro-edit-grid">
                    <label>
                      <span>LLX (µm)</span>
                      <input
                        type="number"
                        step="0.5"
                        disabled={selectedMacro.locked}
                        value={selectedMacro.llx}
                        onChange={e => updateSingleMacro(selectedMacro, { llx: Number(e.target.value) || 0 })}
                      />
                    </label>
                    <label>
                      <span>LLY (µm)</span>
                      <input
                        type="number"
                        step="0.5"
                        disabled={selectedMacro.locked}
                        value={selectedMacro.lly}
                        onChange={e => updateSingleMacro(selectedMacro, { lly: Number(e.target.value) || 0 })}
                      />
                    </label>
                    <label>
                      <span>방향 (Orient)</span>
                      <select
                        disabled={selectedMacro.locked}
                        value={selectedMacro.orient}
                        onChange={e => updateSingleMacro(selectedMacro, { orient: e.target.value as Orient })}
                      >
                        {ALL_ORIENTS.map(o => <option key={o} value={o}>{o} ({DEF_TO_ICC2[o]})</option>)}
                      </select>
                    </label>
                  </div>

                  <div className="fp-halo-edit-row">
                    <span>Halo L/B/R/T (µm)</span>
                    <div className="fp-halo-inputs">
                      {(['L', 'B', 'R', 'T'] as const).map((side, idx) => (
                        <input
                          key={side}
                          type="number"
                          min={0}
                          step="1"
                          disabled={selectedMacro.locked}
                          aria-label={`Halo ${side}`}
                          title={`Halo ${side} (µm)`}
                          value={selectedMacro.halo_um[idx]}
                          onChange={e => {
                            const nextHalo = [...selectedMacro.halo_um] as [number, number, number, number]
                            nextHalo[idx] = Math.max(0, Number(e.target.value) || 0)
                            updateSingleMacro(selectedMacro, { halo_um: nextHalo })
                          }}
                        />
                      ))}
                    </div>
                  </div>

                  <div className="fp-macro-edit-actions">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => updateSingleMacro(selectedMacro, { locked: !selectedMacro.locked })}
                    >
                      {selectedMacro.locked ? <><Unlock size={12} />잠금 해제</> : <><Lock size={12} />위치 잠금</>}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={!overrides.has(selectedMacro.inst_name)}
                      onClick={() => resetSingleMacro(selectedMacro.inst_name)}
                    >
                      <RotateCcw size={12} />원위치 복원
                    </Button>
                  </div>
                </div>
              ) : (
                <small>좌표: <code>({selectedMacro.llx}, {selectedMacro.lly}) µm</code> · Halo: <code>{selectedMacro.halo_um.join('/')} µm</code></small>
              )}
            </section>
          )}

          {/* Unified Hard Macro List (Available in BOTH TOP and Sub-block) */}
          <section className="fp-card">
            <div className="fp-card-head">
              <h4>전체 Hard Macro 목록 ({filteredMacros.length}/{liveSandbox?.effectiveMacros.length || 0})</h4>
              {liveSandbox && liveSandbox.changedCount > 0 && (
                <span className="fp-pill is-ok">변경 {liveSandbox.changedCount}개</span>
              )}
            </div>
            <div className="fp-macro-filter-bar">
              <div className="fp-layer-chips">
                <button
                  type="button"
                  className={`fp-chip-toggle${macroKindFilter === 'all' ? ' is-on' : ''}`}
                  onClick={() => setMacroKindFilter('all')}
                >
                  전체
                </button>
                {presentKinds.map(k => (
                  <button
                    key={k}
                    type="button"
                    className={`fp-chip-toggle${macroKindFilter === k ? ' is-on' : ''}`}
                    onClick={() => setMacroKindFilter(k)}
                  >
                    {KIND_LABELS[k]}
                  </button>
                ))}
                {(liveSandbox?.changedCount || 0) > 0 && (
                  <button
                    type="button"
                    className={`fp-chip-toggle${macroKindFilter === 'changed' ? ' is-on' : ''}`}
                    onClick={() => setMacroKindFilter('changed')}
                  >
                    변경됨 Δ
                  </button>
                )}
              </div>
              <input
                type="text"
                className="fp-macro-search"
                placeholder="Hard Macro 이름 / 마스터 검색…"
                value={macroQuery}
                onChange={e => setMacroQuery(e.target.value)}
              />
            </div>

            <div className="fp-compact-list">
              {filteredMacros.map(m => (
                <button
                  key={m.inst_name}
                  type="button"
                  className={`fp-list-row${selectedInst === m.inst_name ? ' is-selected' : ''}`}
                  onClick={() => onSelectInst(m.inst_name)}
                >
                  <span className="fp-macro-row-title">
                    <span className={`fp-kind-tag kind-${m.kind}`}>{KIND_LABELS[m.kind]}</span>
                    <strong>{m.inst_name}</strong>
                    <small>({m.master})</small>
                    {m.locked && <small title="잠금">🔒</small>}
                    {m.changed && <span className="fp-delta-mark">Δ</span>}
                  </span>
                  <code>({m.llx}, {m.lly}) · {m.orient}</code>
                </button>
              ))}
              {!filteredMacros.length && <small className="text-muted">조건에 맞는 Hard Macro가 없습니다.</small>}
            </div>
          </section>

          {!isTop && liveSandbox && liveSandbox.liveBist.length > 0 && (
            <section className="fp-card">
              <div className="fp-card-head">
                <h4>Memory BIST Group 검토</h4>
                {selectedBistGroup && (
                  <button type="button" className="fp-link-btn" onClick={() => onSelectBistGroup('')}>필터 해제</button>
                )}
              </div>
              <div className="fp-bist-list">
                {liveSandbox.liveBist.map((b, idx) => {
                  const active = selectedBistGroup === b.bist_group
                  return (
                    <button
                      key={b.bist_group}
                      type="button"
                      className={`fp-bist-item${active ? ' is-selected' : ''}`}
                      onClick={() => onSelectBistGroup(active ? '' : b.bist_group)}
                    >
                      <span className="fp-color-dot" style={{ background: BIST_PALETTE[idx % BIST_PALETTE.length] }} />
                      <div className="fp-bist-meta">
                        <strong>{b.bist_group}</strong>
                        <small>{b.member_count}개 SRAM · 최대 이격 {b.max_manhattan_span_um} µm</small>
                      </div>
                      {b.dispersed_warning ? (
                        <span className="fp-pill is-warn"><AlertTriangle size={12} />분산 주의</span>
                      ) : (
                        <span className="fp-pill is-ok"><CheckCircle2 size={12} />응집 양호</span>
                      )}
                    </button>
                  )
                })}
              </div>
            </section>
          )}

          {!isTop && memoryGrouping && Object.keys(memoryGrouping.assign).length > 0 && (
            <section className="fp-card">
              <div className="fp-card-head">
                <h4>Data Memory 그룹 ({memoryGrouping.groups.length})</h4>
                <div className="fp-row-btns">
                  {canWrite && <button type="button" className="fp-link-btn" onClick={addMemoryGroup}><Plus size={12} />새 그룹</button>}
                  {memoryChanges.length > 0 && scene && (
                    <button type="button" className="fp-link-btn" onClick={() => onMemoryGroupingChange(initMemoryGrouping(scene))}>원래대로</button>
                  )}
                </div>
              </div>
              {canWrite && (
                <p className="fp-mg-hint">
                  {selectedMemoryNames.length
                    ? <>선택한 메모리 <b>{selectedMemoryNames.length}</b>개 — 그룹의 <FolderInput size={12} aria-hidden="true" /> 버튼으로 옮기거나 새 그룹을 만드세요.</>
                    : '도면에서 메모리를 선택(Shift+클릭·영역 드래그)한 뒤 그룹으로 옮길 수 있습니다.'}
                </p>
              )}
              <div className="fp-bist-list fp-mg-list">
                {memoryStats.map(st => {
                  const editing = editingGroup?.id === st.group.id
                  const canMoveHere = canWrite && selectedMemoryNames.some(n => memoryGrouping.assign[n] !== st.group.id)
                  return (
                    <div key={st.group.id} className="fp-mg-row">
                      {editing ? (
                        <div className="fp-mg-main">
                          <span className="fp-color-dot" style={{ background: st.group.color }} />
                          <input
                            className="fp-mg-name-input"
                            autoFocus
                            value={editingGroup.name}
                            maxLength={60}
                            aria-label="그룹 이름"
                            onChange={e => setEditingGroup({ id: st.group.id, name: e.target.value })}
                            onBlur={commitGroupName}
                            onKeyDown={e => {
                              if (e.key === 'Enter') commitGroupName()
                              if (e.key === 'Escape') setEditingGroup(null)
                            }}
                          />
                        </div>
                      ) : (
                        <button type="button" className="fp-mg-main" title="멤버를 도면에서 선택" onClick={() => showMemoryMembers(st.members.map(m => m.inst_name))}>
                          <span className="fp-color-dot" style={{ background: st.group.color }} />
                          <span className="fp-bist-meta">
                            <strong>{st.group.name}</strong>
                            <small>{memoryGroupMeta(st)}</small>
                          </span>
                          {(st.movedIn > 0 || st.movedOut > 0) && (
                            <span className="fp-mg-delta" title="처음 그룹 대비 들어온/나간 메모리">{st.movedIn > 0 && `+${st.movedIn}`}{st.movedIn > 0 && st.movedOut > 0 && ' '}{st.movedOut > 0 && `−${st.movedOut}`}</span>
                          )}
                          {st.dispersed && <span className="fp-pill is-warn"><AlertTriangle size={12} />분산</span>}
                        </button>
                      )}
                      {canWrite && !editing && (
                        <div className="fp-mg-actions">
                          <button type="button" className="fp-icon-btn" disabled={!canMoveHere} title="선택한 메모리를 이 그룹으로" aria-label={`선택한 메모리를 ${st.group.name}(으)로`} onClick={() => moveSelectedMemories(st.group.id)}><FolderInput size={14} /></button>
                          <button type="button" className="fp-icon-btn" title="이름 변경" aria-label={`${st.group.name} 이름 변경`} onClick={() => setEditingGroup({ id: st.group.id, name: st.group.name })}><Pencil size={13} /></button>
                          <button type="button" className="fp-icon-btn" title="그룹 삭제 (멤버는 미분류로)" aria-label={`${st.group.name} 삭제`} onClick={() => deleteMemoryGroup(st.group.id)}><Trash2 size={13} /></button>
                        </div>
                      )}
                    </div>
                  )
                })}
                {(ungroupedMemories.length > 0 || (canWrite && selectedMemoryNames.some(n => memoryGrouping.assign[n]))) && (
                  <div className="fp-mg-row is-ungrouped">
                    <button type="button" className="fp-mg-main" disabled={!ungroupedMemories.length} onClick={() => showMemoryMembers(ungroupedMemories.map(m => m.inst_name))}>
                      <span className="fp-color-dot fp-dot-empty" />
                      <span className="fp-bist-meta"><strong>{UNGROUPED_LABEL}</strong><small>{ungroupedMemories.length}개</small></span>
                    </button>
                    {canWrite && (
                      <div className="fp-mg-actions">
                        <button type="button" className="fp-icon-btn" disabled={!selectedMemoryNames.some(n => memoryGrouping.assign[n])} title="선택한 메모리를 그룹에서 빼기" aria-label="선택한 메모리를 미분류로" onClick={() => moveSelectedMemories(null)}><FolderInput size={14} /></button>
                      </div>
                    )}
                  </div>
                )}
              </div>
              {memoryChanges.length > 0 && (
                <details className="fp-mg-moves">
                  <summary>그룹 변경 {memoryChanges.length}건</summary>
                  <ul>
                    {memoryChanges.map(mv => (
                      <li key={mv.inst_name}>
                        <code title={mv.inst_name}>{mv.inst_name.split('/').pop()}</code>
                        <span>{mv.from}</span><span aria-hidden="true">→</span><strong>{mv.to}</strong>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </section>
          )}

          {!isTop && (
            <section className="fp-card">
              <div className="fp-card-head">
                <h4>Instance별 물리 위치 확인 (Std-cell 계층){moduleLayers.length > 0 && <span className="fp-mod-count">{moduleLayers.length}개 표시</span>}</h4>
                <div className="fp-row-btns">
                  {cellPackStore && onToggleAllInstances && (
                    <button type="button" className="fp-link-btn" onClick={onToggleAllInstances} title="모든 1단계 Instance를 서로 다른 색으로 한꺼번에 표시/해제 (Innovus color-by-hierarchy)">
                      전체 색칠
                    </button>
                  )}
                  {moduleLayers.length > 0 && <button type="button" className="fp-link-btn" onClick={onClearModuleLayers}>모두 해제</button>}
                </div>
              </div>
              {cellPackStore ? (
                <>
                  <input
                    type="search"
                    className="fp-macro-search"
                    placeholder="Instance 계층 검색…"
                    value={treeQuery}
                    onChange={e => setTreeQuery(e.target.value)}
                  />
                  <div className="fp-compact-list fp-tree-list">
                    {(() => {
                      const q = treeQuery.trim().toLowerCase()
                      const matches = (t: CellTreeNode): boolean =>
                        !q || t.node.path.toLowerCase().includes(q) || t.children.some(matches)
                      const fmtArea = (a: number) => (a >= 1_000_000 ? `${(a / 1_000_000).toFixed(2)} mm²` : a >= 1000 ? `${(a / 1000).toFixed(1)}k µm²` : `${Math.round(a)} µm²`)
                      const renderNode = (t: CellTreeNode): ReactNode => {
                        if (!matches(t)) return null
                        const hasChildren = t.children.length > 0
                        const isExpanded = Boolean(q) || expandedNodes.has(t.node.path)
                        const layer = moduleLayers.find(l => l.path === t.node.path)
                        const focused = Boolean(layer && selectedModule === t.node.path)
                        return (
                          <div key={t.node.path}>
                            <div
                              className={`fp-tree-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                              style={{ paddingLeft: `${Math.max(0, t.node.depth - 1) * 14 + 4}px`, ...(layer ? { borderColor: layer.color } : {}) }}
                            >
                              {hasChildren ? (
                                <button
                                  type="button"
                                  className="fp-tree-chevron"
                                  aria-label={isExpanded ? `${t.node.name} 접기` : `${t.node.name} 펼치기`}
                                  onClick={() => setExpandedNodes(prev => {
                                    const next = new Set(prev)
                                    if (next.has(t.node.path)) next.delete(t.node.path)
                                    else next.add(t.node.path)
                                    return next
                                  })}
                                >
                                  {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                </button>
                              ) : (
                                <span className="fp-tree-spacer" aria-hidden="true" />
                              )}
                              <button
                                type="button"
                                aria-pressed={Boolean(layer)}
                                className="fp-tree-btn"
                                onClick={() => onToggleModuleLayer(t.node.path)}
                                title={`${t.node.path} (${t.subtreeCellCount.toLocaleString()} cells · ${fmtArea(t.subtreeAreaUm2)})`}
                              >
                                <span className="fp-mod-name">
                                  <i className="fp-mod-swatch" style={layer ? { background: layer.color, borderColor: layer.color } : undefined} aria-hidden="true" />
                                  <strong>{t.node.name}</strong>
                                </span>
                                <small className="fp-tree-meta">{t.subtreeCellCount.toLocaleString()} · {fmtArea(t.subtreeAreaUm2)}</small>
                              </button>
                            </div>
                            {hasChildren && isExpanded && t.children.map(renderNode)}
                          </div>
                        )
                      }
                      const rendered = cellPackStore.treeRoots.map(renderNode).filter(Boolean)
                      return rendered.length ? rendered : <small className="text-muted">일치하는 계층이 없습니다.</small>
                    })()}
                  </div>
                </>
              ) : (
                <div className="fp-compact-list">
                  {(scene?.module_regions || []).map(mr => {
                    const layer = moduleLayers.find(l => l.path === mr.hier_path)
                    const focused = Boolean(layer && selectedModule === mr.hier_path)
                    return (
                      <button
                        key={mr.hier_path}
                        type="button"
                        aria-pressed={Boolean(layer)}
                        className={`fp-list-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                        style={layer ? { borderColor: layer.color } : undefined}
                        onClick={() => onToggleModuleLayer(mr.hier_path)}
                        title={layer ? '도면에서 숨기기' : '도면에 표시 (여러 개 동시 표시 가능)'}
                      >
                        <span className="fp-mod-name">
                          <i className="fp-mod-swatch" style={layer ? { background: layer.color, borderColor: layer.color } : undefined} aria-hidden="true" />
                          <strong>{mr.hier_path}</strong> <small>{mr.cell_count.toLocaleString()} cells · {mr.area_um2 >= 1000 ? `${(mr.area_um2 / 1000).toFixed(1)}k` : Math.round(mr.area_um2)} µm²</small>
                        </span>
                        <code>중심 ({mr.cx}, {mr.cy})</code>
                      </button>
                    )
                  })}
                  {!(scene?.module_regions.length) && <small className="text-muted">모듈 영역 요약이 없습니다.</small>}
                </div>
              )}
            </section>
          )}

          {scene && (
            <section className="fp-card">
              <div className="fp-card-head">
                <h4>Data-path 경로선 검토 ({datapaths.length})</h4>
              </div>
              {datapaths.map(dp => (
                <div key={dp.id} className="fp-dp-row">
                  <span><strong>{dp.name}</strong>: {dp.waypoints.map(w => w.label).join(' → ')}</span>
                  {canWrite && (
                    <button type="button" className="fp-icon-btn" onClick={() => onDatapathsChange(datapaths.filter(x => x.id !== dp.id))} aria-label="경로 삭제">
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              ))}
              {canWrite && (
                <div className="fp-dp-builder">
                  <div className="fp-dp-row">
                    <input type="text" placeholder="경로 이름 (예: Main Pipe)" value={dpName} onChange={e => setDpName(e.target.value)} />
                    <select
                      value=""
                      onChange={e => { if (e.target.value) setDpSequence(prev => [...prev, e.target.value]) }}
                    >
                      <option value="">+ 경유 지점 추가</option>
                      {scene.pins.slice(0, 30).map(p => <option key={`pin:${p.name}`} value={`pin:${p.name}`}>Pin: {p.name}</option>)}
                      {(liveSandbox?.effectiveMacros || []).map(m => <option key={`mac:${m.inst_name}`} value={`mac:${m.inst_name}`}>Macro: {m.inst_name}</option>)}
                      {scene.module_regions.map(m => <option key={`mod:${m.hier_path}`} value={`mod:${m.hier_path}`}>Inst: {m.hier_path}</option>)}
                      {scene.bist_summary.map(b => <option key={`bist:${b.bist_group}`} value={`bist:${b.bist_group}`}>BIST: {b.bist_group}</option>)}
                    </select>
                    <Button variant="outline" size="sm" disabled={dpSequence.length < 2} onClick={addDatapathFlow}>추가</Button>
                  </div>
                  {dpSequence.length > 0 && (
                    <small className="fp-dp-draft">
                      선택 순서: {dpSequence.map(s => s.split(':')[1]).join(' → ')}{' '}
                      <button type="button" className="fp-link-btn" onClick={() => setDpSequence([])}>비우기</button>
                    </small>
                  )}
                </div>
              )}
            </section>
          )}

          {proposals.length > 0 && (
            <section className="fp-card">
              <div className="fp-card-head">
                <h4>저장된 Hard Macro 배치 제안안 ({proposals.length})</h4>
              </div>
              <div className="fp-compact-list">
                {proposals.map(prop => (
                  <div key={prop.id} className="fp-proposal-row">
                    <div>
                      <strong>{prop.title}</strong>
                      <small>변경 {prop.changed_count}개 · 충돌 {prop.overlap_count}건</small>
                    </div>
                    <div className="fp-row-btns">
                      <Button variant="outline" size="sm" onClick={() => onLoadProposalOverrides(prop.overrides)}>캔버스 적용</Button>
                      {!demo && (
                        <>
                          <a className="fp-dl-link" href={appUrl(`/api/floorplan/proposals/${prop.id}/export?fmt=innovus${onlyChangedQs}`)}>Innovus</a>
                          <a className="fp-dl-link" href={appUrl(`/api/floorplan/proposals/${prop.id}/export?fmt=icc2${onlyChangedQs}`)}>ICC2</a>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {tab === 'cts' && (
        <div className="fp-tab-body">
          {!ctsPackStore || !ctsView || !onCtsViewChange ? (
            <section className="fp-card">
              <h4><GitBranch size={14} aria-hidden="true" /> CTS · Clock Tree Analyzer</h4>
              <small className="fp-muted-note">
                이 버전에 적재된 CTS Clock Tree 팩(<code>DAFPCTS1</code>)이 없습니다. VWP에서 <code>--cts-dump</code>(ICC2/Fusion Compiler · Innovus) 또는 <code>+ USE CLOCK</code> 포함 DEF로 수집하면 Depth별 색칠 · Sink-Pin · Clock Routing · Floorplan Bound 이탈 분석이 자동으로 활성화됩니다.
              </small>
            </section>
          ) : (
            <>
              <section className="fp-card">
                <div className="fp-card-head">
                  <div>
                    <h4><GitBranch size={14} aria-hidden="true" /> Clock Tree Analyzer</h4>
                    <small className="fp-card-sub">
                      {ctsPackStore.index.source_tool.toUpperCase()}
                      {ctsPackStore.index.corner ? ` · ${ctsPackStore.index.corner}` : ''}
                      {` · ${ctsPackStore.index.routing_mode.toUpperCase()} Routing`}
                    </small>
                  </div>
                  <div className="fp-row-btns">
                    <button
                      type="button"
                      className={`fp-chip-toggle${ctsView.enabled ? ' is-on' : ''}`}
                      aria-pressed={ctsView.enabled}
                      onClick={() => onCtsViewChange({ ...ctsView, enabled: !ctsView.enabled })}
                    >
                      {ctsView.enabled ? '오버레이 켜짐' : '오버레이 끄기'}
                    </button>
                    {onToggleCtsDock && (
                      <Button size="sm" variant="outline" onClick={onToggleCtsDock}>
                        {ctsDockOpen ? 'Sink Pins 닫기' : 'Sink Pins 창'}
                      </Button>
                    )}
                  </div>
                </div>

                <div className="fp-cts-stat-grid">
                  <div><span>Clocks</span><strong>{ctsPackStore.index.totals.clock_count}</strong></div>
                  <div><span>Sinks</span><strong>{ctsPackStore.index.totals.sink_count.toLocaleString()}</strong></div>
                  <div><span>Clock Cells</span><strong>{ctsPackStore.index.totals.node_count.toLocaleString()}</strong></div>
                  <div><span>배선 선분</span><strong>{ctsPackStore.index.totals.route_seg_count.toLocaleString()}</strong></div>
                  <div><span>Max Depth</span><strong>L{ctsPackStore.index.totals.max_depth}</strong></div>
                  <div>
                    <span>Bound 이탈</span>
                    <strong className={ctsPackStore.index.totals.out_of_bound_sinks > 0 ? 'is-danger' : ''}>
                      {ctsPackStore.index.totals.out_of_bound_sinks}
                    </strong>
                  </div>
                </div>
              </section>

              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>
                    Clock 계층 ({ctsPackStore.index.clocks.length}
                    {ctsHasHierarchy ? ` · M${ctsPackStore.rootClockIds.length}` : ''})
                  </h4>
                  {ctsHasHierarchy && (
                    <div className="fp-cts-tree-head-ctrl">
                      <button
                        type="button"
                        className="fp-link-btn"
                        onClick={() => {
                          const anyCollapsed = ctsPackStore.index.clocks.some(
                            c => (ctsPackStore.childClockIdsById.get(c.id)?.length ?? 0) > 0 && !ctsExpandedClocks[c.id],
                          )
                          if (anyCollapsed) {
                            const next: Record<number, boolean> = {}
                            for (const c of ctsPackStore.index.clocks) {
                              if ((ctsPackStore.childClockIdsById.get(c.id)?.length ?? 0) > 0) next[c.id] = true
                            }
                            setCtsExpandedClocks(next)
                          } else {
                            setCtsExpandedClocks({})
                          }
                        }}
                      >
                        {ctsPackStore.index.clocks.some(
                          c => (ctsPackStore.childClockIdsById.get(c.id)?.length ?? 0) > 0 && !ctsExpandedClocks[c.id],
                        ) ? '모두 펼침' : '모두 접기'}
                      </button>
                    </div>
                  )}
                </div>

                {ctsHasHierarchy && (
                  <label className="fp-tpl-check fp-cts-derived-chk">
                    <input
                      type="checkbox"
                      checked={ctsView.includeDerivedClocks !== false}
                      onChange={e => onCtsViewChange({ ...ctsView, enabled: true, includeDerivedClocks: e.target.checked })}
                    />
                    <span>하위 Generated 클럭 함께 표시 (M → G → G)</span>
                  </label>
                )}

                {ctsPackStore.index.clocks.length > 4 && (
                  <label className="fp-cts-tree-search">
                    <Search size={11} aria-hidden="true" />
                    <input
                      type="text"
                      placeholder="클럭 이름 검색…"
                      value={ctsClockQuery}
                      onChange={e => setCtsClockQuery(e.target.value)}
                    />
                  </label>
                )}

                <div className="fp-cts-tree-list" role="tree" aria-label="Clock 계층 목록">
                  <button
                    type="button"
                    className={`fp-cts-tree-row is-all${ctsView.clockId === null ? ' is-active' : ''}`}
                    onClick={() => onCtsViewChange({ ...ctsView, enabled: true, clockId: null, selectedNodeId: null, selectedSinkIdx: null, latencyRangePs: null, skewRangePs: null })}
                  >
                    <span className="fp-cts-tree-row-left">
                      <strong>전체 Clock ({ctsPackStore.index.clocks.length})</strong>
                    </span>
                    <span className="fp-cts-tree-metrics">
                      {ctsPackStore.index.totals.sink_count.toLocaleString()} sinks
                    </span>
                  </button>
                  {ctsVisibleClockTree.map(row => {
                    const ck = ctsPackStore.clockById.get(row.id)
                    if (!ck) return null
                    const fam = ctsPackStore.clockFamilyTotalsById.get(ck.id)
                    const isGen = ctsPackStore.isClockGenerated(ck.id)
                    const isSel = ctsView.clockId === ck.id
                    const inFam = ctsActiveClockIds !== null && ctsActiveClockIds.has(ck.id) && !isSel
                    const isExp = Boolean(ctsExpandedClocks[ck.id])
                    const sinksNum = row.hasKids && fam ? fam.familySinks : ck.sink_count
                    const skewVal = row.hasKids && fam ? fam.globalSkew : ck.global_skew_ps
                    const oobVal = row.hasKids && fam ? fam.familyOob : ck.out_of_bound_sinks
                    return (
                      <div
                        key={ck.id}
                        role="treeitem"
                        aria-selected={isSel}
                        className={`fp-cts-tree-row${isSel ? ' is-active' : inFam ? ' is-in-family' : ''}`}
                        style={{ paddingLeft: `${6 + row.depth * 13}px` }}
                        onClick={() => onCtsViewChange({
                          ...ctsView,
                          enabled: true,
                          clockId: ck.id,
                          selectedNodeId: null,
                          selectedSinkIdx: null,
                          latencyRangePs: null,
                          skewRangePs: null,
                        })}
                        title={row.hasKids && fam
                          ? `${ck.name} · 직접 ${ck.sink_count} / 하위 ${fam.descendantCount}개 포함 ${fam.familySinks.toLocaleString()} sinks · L${fam.minDepth}~L${fam.maxDepth}`
                          : `${ck.name} · ${ck.sink_count.toLocaleString()} sinks · L${ck.min_depth}~L${ck.max_depth}`}
                      >
                        <span className="fp-cts-tree-row-left">
                          {row.hasKids ? (
                            <button
                              type="button"
                              className="fp-cts-exp-btn"
                              aria-label={isExp ? '하위 접기' : '하위 펼치기'}
                              onClick={e => {
                                e.stopPropagation()
                                setCtsExpandedClocks(prev => ({ ...prev, [ck.id]: !prev[ck.id] }))
                              }}
                            >
                              {isExp ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                            </button>
                          ) : (
                            <span className="fp-cts-exp-spacer" aria-hidden="true" />
                          )}
                          <em className={`fp-cts-mg-badge ${isGen ? 'is-g' : 'is-m'}`}>{isGen ? 'G' : 'M'}</em>
                          <i className="fp-cts-dot" style={{ background: clockColorHex(ck.id) }} aria-hidden="true" />
                          <strong className="fp-cts-tree-name">{ck.name}</strong>
                          {ck.gen_rule && <span className="fp-cts-rule-tag">{ck.gen_rule}</span>}
                          {row.hasKids && !isExp && fam && <span className="fp-cts-sub-cnt">+{fam.descendantCount}</span>}
                        </span>
                        <span className="fp-cts-tree-metrics">
                          <span>{sinksNum.toLocaleString()}</span>
                          {skewVal !== null && <b>{skewVal.toFixed(0)}ps</b>}
                          {oobVal > 0 && <em className="is-oob">!{oobVal}</em>}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </section>

              <section className="fp-card">
                <h4>Sink 셀 윤곽선 · 표시 설정</h4>
                <div className="fp-cts-ctrl-label">Sink 셀 컬러 기준</div>
                <div className="fp-cts-mode-grid" role="group" aria-label="CTS 컬러링 기준">
                  {([
                    ['depth', 'Depth별'],
                    ['latency', 'Latency(ps)'],
                    ['skew', 'Skew(ps)'],
                    ['slew', 'Slew(ps)'],
                    ['clock', 'Clock별'],
                    ['bound', 'Bound 이탈'],
                  ] as const).map(([mode, lbl]) => (
                    <button
                      key={mode}
                      type="button"
                      className={ctsView.colorBy === mode ? 'is-active' : undefined}
                      onClick={() => onCtsViewChange({ ...ctsView, enabled: true, colorBy: mode })}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>

                <div className="fp-cts-toggle-grid">
                  {([
                    ['showSinks', 'Sink 셀 윤곽선'],
                    ['showMacroSinks', 'Hard Macro CLK 윤곽선'],
                    ['showBounds', 'Floorplan Bounds'],
                    ['showClockCells', 'Clock Cells (BUF/ICG)'],
                    ['showTrunkRoutes', 'Trunk/Branch 배선'],
                    ['showLeafRoutes', 'Leaf 배선 (FULL)'],
                    ['highlightNdrShield', 'NDR · Shield 강조'],
                  ] as const).map(([key, lbl]) => (
                    <label key={key} className="fp-tpl-check">
                      <input
                        type="checkbox"
                        checked={Boolean(ctsView[key])}
                        onChange={e => onCtsViewChange({ ...ctsView, enabled: true, [key]: e.target.checked })}
                      />
                      <span>{lbl}</span>
                    </label>
                  ))}
                </div>

                {(ctsView.showTrunkRoutes || ctsView.showLeafRoutes) && (
                  <>
                    <div className="fp-cts-ctrl-label">Clock Routing 배선 색칠 기준</div>
                    <div className="fp-cts-mode-grid is-4" role="group" aria-label="배선 색칠 기준">
                      {([
                        ['depth', 'Depth별'],
                        ['metal', 'Metal별'],
                        ['clock', 'Clock별'],
                        ['trunk_leaf', 'Trunk/Leaf'],
                      ] as const).map(([mode, lbl]) => (
                        <button
                          key={mode}
                          type="button"
                          className={ctsView.routeColorBy === mode ? 'is-active' : undefined}
                          onClick={() => onCtsViewChange({ ...ctsView, enabled: true, routeColorBy: mode as CtsRouteColorMode })}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                <div className="fp-cts-ctrl-label">Depth (Level) 필터</div>
                <div className="fp-cts-depth-chips">
                  <button
                    type="button"
                    className={ctsView.selectedDepth === null ? 'is-active' : undefined}
                    onClick={() => onCtsViewChange({ ...ctsView, enabled: true, selectedDepth: null })}
                  >
                    전체
                  </button>
                  {Array.from({ length: Math.min(CTS_DEPTH_PALETTE.length, ctsPackStore.index.totals.max_depth + 1) }, (_, d) => (
                    <button
                      key={d}
                      type="button"
                      className={ctsView.selectedDepth === d ? 'is-active' : undefined}
                      onClick={() => onCtsViewChange({ ...ctsView, enabled: true, selectedDepth: ctsView.selectedDepth === d ? null : d })}
                    >
                      <i style={{ background: depthColorHex(d) }} aria-hidden="true" />L{d}
                    </button>
                  ))}
                </div>
              </section>

              {topCriticalSinks.length > 0 && (
                <section className="fp-card">
                  <div className="fp-card-head">
                    <h4>주요 Sink Pins (이탈 · 최대 지연)</h4>
                    {onToggleCtsDock && (
                      <button type="button" className="fp-link-btn" onClick={onToggleCtsDock}>
                        전체 {ctsPackStore.index.totals.sink_count.toLocaleString()}개 창 열기
                      </button>
                    )}
                  </div>
                  <div className="fp-cts-macro-list">
                    {topCriticalSinks.map(sk => {
                      const isSel = ctsView.selectedSinkIdx === sk.sinkIdx
                      return (
                        <button
                          key={sk.sinkIdx}
                          type="button"
                          className={`fp-cts-macro-row${isSel ? ' is-active' : ''}`}
                          onClick={() => {
                            onCtsViewChange({ ...ctsView, enabled: true, showSinks: true, selectedSinkIdx: sk.sinkIdx })
                            onFocusCtsPoint?.(sk.xUm, sk.yUm)
                          }}
                        >
                          <span>
                            <code>{sk.label}</code>
                            {sk.outOfBound && <span className="fp-cts-oob-tag">이탈</span>}
                          </span>
                          <span>
                            L{sk.depth}
                            {sk.arrivalPs !== null ? ` · ${sk.arrivalPs}ps` : ''}
                            {sk.skewPs !== null ? ` (${sk.skewPs >= 0 ? '+' : ''}${sk.skewPs})` : ''}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </section>
              )}

              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>Floorplan Bounds ({ctsPackStore.index.bounds.length})</h4>
                  {ctsView.selectedBoundId !== null && (
                    <button type="button" className="fp-link-btn" onClick={() => onCtsViewChange({ ...ctsView, selectedBoundId: null })}>
                      전체 Bound
                    </button>
                  )}
                </div>
                {ctsPackStore.index.bounds.length === 0 ? (
                  <small className="fp-muted-note">등록된 Floorplan Bound(REGIONS/GROUPS · movebound)가 없습니다.</small>
                ) : (
                  <div className="fp-cts-bound-list">
                    {ctsPackStore.index.bounds.map(b => {
                      const active = ctsView.selectedBoundId === b.id
                      return (
                        <button
                          key={b.id}
                          type="button"
                          className={`fp-cts-bound-row${active ? ' is-active' : ''}`}
                          onClick={() => onCtsViewChange({
                            ...ctsView,
                            enabled: true,
                            showBounds: true,
                            colorBy: 'bound',
                            selectedBoundId: active ? null : b.id,
                          })}
                        >
                          <div className="fp-cts-clk-row-top">
                            <span><strong>{b.name}</strong> <Badge variant="outline">{b.bound_type.toUpperCase()}</Badge></span>
                            {b.violation_sink_count > 0 ? (
                              <span className="fp-pill is-danger">이탈 {b.violation_sink_count}</span>
                            ) : (
                              <span className="fp-pill is-ok">정상</span>
                            )}
                          </div>
                          <small>
                            Sink {b.sink_count.toLocaleString()} · Clock Cell {b.clock_cell_count}
                            {b.member_patterns.length > 0 ? ` · ${b.member_patterns.slice(0, 2).join(', ')}` : ''}
                          </small>
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>

              {filteredCtsMacroSinks.length > 0 && (
                <section className="fp-card">
                  <h4>Hard Macro CLK Pins ({filteredCtsMacroSinks.length})</h4>
                  <div className="fp-cts-macro-list">
                    {filteredCtsMacroSinks.slice(0, 40).map((ms, idx) => (
                      <button
                        key={`${ms.macro_inst}-${ms.pin_name}-${idx}`}
                        type="button"
                        className="fp-cts-macro-row"
                        onClick={() => onSelectInst(ms.macro_inst)}
                      >
                        <code>{ms.macro_inst}/{ms.pin_name}</code>
                        <span>
                          L{ms.depth}
                          {ms.arrival_ps !== null ? ` · ${ms.arrival_ps}ps` : ''}
                          {ms.skew_ps !== null ? ` (${ms.skew_ps >= 0 ? '+' : ''}${ms.skew_ps})` : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'metrics' && (
        <div className="fp-tab-body">
          <section className="fp-card">
            <div className="fp-card-head">
              <strong>{activeMetricSlice.label}</strong>
              {availableUploads.length > 0 && (
                <select className="fp-upload-select" value={selectedUploadId} onChange={e => onSelectUploadId(e.target.value)}>
                  {availableUploads.map(u => <option key={u.id} value={u.id}>{u.process_label} · {u.original_filename}</option>)}
                </select>
              )}
            </div>
            {metrics && metrics.instances.length > 0 && (
              <select className="fp-inst-select" value={selectedModule} onChange={e => onSelectModule(e.target.value)}>
                <option value="">블록 전체 (Root 요약)</option>
                {metrics.instances.map(inst => (
                  <option key={inst.path} value={inst.path}>{'  '.repeat(Math.max(0, inst.depth - 1))}{inst.path}</option>
                ))}
              </select>
            )}
          </section>

          {activeMetricSlice.slice ? (
            <>
              <section className="fp-card">
                <h4>Area · Gate Count</h4>
                <div className="fp-metric-grid">
                  <div><span>Total Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.total_area, ' µm²')}</strong></div>
                  <div><span>Logic Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.logic_area, ' µm²')}</strong></div>
                  <div><span>SRAM Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.sram_area, ' µm²')}</strong></div>
                  <div><span>CTS 비중</span><strong>{fmtMetric(activeMetricSlice.slice.area.cts_area_pct, '%')}</strong></div>
                  {activeMetricSlice.slice.area.gate_count != null && (
                    <div className="col-span-2"><span>환산 Gate Count</span><strong>{fmtMetric(activeMetricSlice.slice.area.gate_count, ' G')}</strong></div>
                  )}
                </div>
              </section>

              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>Vth (LVT Ratio) 분포</h4>
                  <strong>SLVT+LVT {(slvt + lvt).toFixed(1)}%</strong>
                </div>
                <div className="fp-vth-bar" aria-label="Vth 비율 바">
                  {slvt > 0 && <span style={{ width: `${slvt}%`, background: '#dc2626' }} title={`SLVT ${slvt}%`} />}
                  {lvt > 0 && <span style={{ width: `${lvt}%`, background: '#f59e0b' }} title={`LVT ${lvt}%`} />}
                  {rvt > 0 && <span style={{ width: `${rvt}%`, background: '#2563eb' }} title={`RVT ${rvt}%`} />}
                  {hvt > 0 && <span style={{ width: `${hvt}%`, background: '#16a34a' }} title={`HVT ${hvt}%`} />}
                </div>
                <div className="fp-vth-legend">
                  <span><i style={{ background: '#dc2626' }} />SLVT {fmtMetric(vth.vt_slvt_pct, '%')}</span>
                  <span><i style={{ background: '#f59e0b' }} />LVT {fmtMetric(vth.vt_lvt_pct, '%')}</span>
                  <span><i style={{ background: '#2563eb' }} />RVT {fmtMetric(vth.vt_rvt_pct, '%')}</span>
                  <span><i style={{ background: '#16a34a' }} />HVT {fmtMetric(vth.vt_hvt_pct, '%')}</span>
                </div>
              </section>

              <section className="fp-card">
                <h4>Drive Strength 분포</h4>
                <div className="fp-metric-grid cols-3">
                  <div><span>sub-1x (&lt;D1)</span><strong>{fmtMetric(drv.drv_sub1x_pct, '%')}</strong></div>
                  <div><span>D1 – D3</span><strong>{fmtMetric(drv.drv_d1_d3_pct, '%')}</strong></div>
                  <div><span>D4+ 고구동</span><strong>{fmtMetric(drv.drv_d4_plus_pct, '%')}</strong></div>
                </div>
                {drvBins.length > 0 && (
                  <div className="fp-drive-bars">
                    {drvBins.map(([bin, pct]) => {
                      const val = num(pct)
                      return (
                        <div key={bin} className="fp-drive-row">
                          <code>{bin}</code>
                          <div className="fp-drive-track"><span style={{ width: `${Math.min(100, val * 2)}%` }} /></div>
                          <span>{fmtMetric(pct, '%')}</span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            </>
          ) : (
            <p className="text-muted">이 블록에 연결된 Area/Power CSV가 있으면 Area · LVT · Drive 분포가 자동 표시됩니다.</p>
          )}
        </div>
      )}

      {tab === 'review' && (
        <div className="fp-tab-body fp-wiz-body">
          {/* Compact Top Stepper */}
          <section className="fp-card fp-wiz-head-card">
            <div className="fp-wiz-top-row">
              <span className="fp-wiz-progress">
                <strong>체크리스트</strong>
                <span>{completedCount}/{activeItems.length}</span>
              </span>
              <div className="fp-row-btns">
                {canWrite && (
                  <button
                    type="button"
                    className="fp-wiz-tool-btn"
                    disabled={savingRev}
                    title="리뷰 저장"
                    onClick={async () => {
                      setSavingRev(true)
                      try { await onSaveReview() } finally { setSavingRev(false) }
                    }}
                  >
                    <Save size={12} aria-hidden="true" />저장
                  </button>
                )}
                {canWrite && (
                  <button
                    type="button"
                    className={`fp-wiz-tool-btn${editingTpl ? ' is-active' : ''}`}
                    title="체크리스트 항목 관리"
                    onClick={() => setEditingTpl(v => !v)}
                  >
                    <SlidersHorizontal size={12} aria-hidden="true" />설정
                  </button>
                )}
                {onOpenConfluence && (
                  <button
                    type="button"
                    className="fp-wiz-tool-btn is-accent"
                    title="Confluence 미리보기 · 내보내기"
                    onClick={onOpenConfluence}
                  >
                    <Send size={12} aria-hidden="true" />내보내기
                  </button>
                )}
              </div>
            </div>

            {/* 1 -> 2 -> 3 -> ... -> 요약 Stepper */}
            <div className="fp-wiz-stepper" role="tablist" aria-label="체크리스트 단계">
              {activeItems.map((item, idx) => {
                const v = verdictMap.get(item.id)?.verdict || 'PENDING'
                const isCur = safeWizardStep === idx
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={isCur}
                    title={`${idx + 1}. ${item.title}`}
                    className={`fp-wiz-step-pill is-v-${v.toLowerCase().replace('/', '')}${isCur ? ' is-current' : ''}`}
                    onClick={() => goToChecklistStep(idx)}
                  >
                    <i className="fp-wiz-vdot" aria-hidden="true" />
                    <span>{idx + 1}</span>
                  </button>
                )
              })}
              <button
                type="button"
                role="tab"
                aria-selected={safeWizardStep === 'summary'}
                title="종합 판정 · Confluence 내보내기"
                className={`fp-wiz-step-pill is-summary${safeWizardStep === 'summary' ? ' is-current' : ''}`}
                onClick={() => goToChecklistStep('summary')}
              >
                요약
              </button>
            </div>

            {/* Optional collapsible template settings drawer (hidden by default) */}
            {editingTpl && canWrite && (
              <div className="fp-tpl-editor">
                <div className="fp-dp-row">
                  <input type="text" placeholder="새 항목명" value={newItemTitle} onChange={e => setNewItemTitle(e.target.value)} />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!newItemTitle.trim()}
                    onClick={() => {
                      const next: ChecklistTemplateItem[] = [
                        ...checklistTemplate,
                        { id: `custom_${Date.now()}`, title: newItemTitle.trim(), description: newItemDesc.trim(), active: true },
                      ]
                      setNewItemTitle(''); setNewItemDesc('')
                      void onSaveChecklistTemplate(next)
                    }}
                  >
                    <Plus size={13} />추가
                  </Button>
                </div>
                <div className="fp-tpl-toggle-list">
                  {checklistTemplate.map(item => (
                    <label key={item.id} className="fp-tpl-check">
                      <input
                        type="checkbox"
                        checked={item.active}
                        onChange={e => {
                          const next = checklistTemplate.map(x => x.id === item.id ? { ...x, active: e.target.checked } : x)
                          void onSaveChecklistTemplate(next)
                        }}
                      />
                      <span>{item.title}</span>
                    </label>
                  ))}
                </div>
                <div className="fp-row-btns">
                  {ctsPackStore && DEFAULT_CTS_CHECKLIST_ITEMS.some(ci => !checklistTemplate.some(t => t.id === ci.id && t.active)) && (
                    <button
                      type="button"
                      className="fp-link-btn"
                      onClick={() => {
                        const existingIds = new Set(checklistTemplate.map(t => t.id))
                        const merged = [
                          ...checklistTemplate.map(t => (DEFAULT_CTS_CHECKLIST_ITEMS.some(c => c.id === t.id) ? { ...t, active: true } : t)),
                          ...DEFAULT_CTS_CHECKLIST_ITEMS.filter(c => !existingIds.has(c.id)),
                        ]
                        void onSaveChecklistTemplate(merged)
                      }}
                    >
                      + CTS 4항목 추가
                    </button>
                  )}
                  <button
                    type="button"
                    className="fp-link-btn"
                    onClick={() => void onSaveChecklistTemplate((isTop ? DEFAULT_TOP_CHECKLIST_ITEMS : DEFAULT_SUBBLOCK_CHECKLIST_ITEMS).map(x => ({ ...x })))}
                  >
                    <RotateCcw size={11} />기본 복원
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Active Single Step View */}
          {safeWizardStep !== 'summary' && activeItems[safeWizardStep] ? (() => {
            const idx = safeWizardStep
            const item = activeItems[idx]
            const cur = verdictMap.get(item.id)
            const v = cur?.verdict || 'PENDING'
            const included = cur?.include_in_export !== false
            const isDataChainItem = item.id === 'chk_data_chain_mem'
            const isAhbItem = item.id === AHB_CHECKLIST_ITEM_ID
            const itemViews = checklistViews[item.id] || []
            const isActiveCard = activeChecklistView?.itemId === item.id
            const activeViewObj = (isActiveCard ? itemViews.find(vw => vw.id === activeChecklistView?.viewId) : null) || itemViews[0]
            const allMacros = liveSandbox?.effectiveMacros || []
            const macroByInst = new Map(allMacros.map(m => [m.inst_name, m]))
            const macroByShort = new Map(allMacros.map(m => [m.inst_name.split('/').pop() || m.inst_name, m]))
            const existingAhbSet = new Set(ahbSramList.map(e => e.inst_name))
            const candidateMacros = [
              ...allMacros.filter(m => m.kind === 'sram' && !existingAhbSet.has(m.inst_name)),
              ...allMacros.filter(m => m.kind !== 'sram' && !existingAhbSet.has(m.inst_name)),
            ]
            const attrDetectedAhb = isAhbItem ? detectAhbSramsFromScene(scene).filter(e => !existingAhbSet.has(e.inst_name)) : []
            const isLast = idx === activeItems.length - 1

            return (
              <section className="fp-card fp-wiz-step-card">
                <div className="fp-wiz-step-head">
                  <span className="fp-wiz-step-kicker">STEP {idx + 1} / {activeItems.length}</span>
                  <h4>{item.title}</h4>
                </div>

                {/* 1-click Segmented Verdict Bar */}
                <div className="fp-wiz-verdict-bar" role="group" aria-label="항목 판정">
                  {(['PASS', 'WARN', 'ACTION', 'N/A'] as const).map(opt => (
                    <button
                      key={opt}
                      type="button"
                      disabled={!canWrite}
                      className={`fp-verdict-btn is-${opt.toLowerCase().replace('/', '')}${v === opt ? ' is-active' : ''}`}
                      onClick={() => updateChecklistItem(item, { verdict: v === opt ? 'PENDING' : opt })}
                    >
                      {opt}
                    </button>
                  ))}
                </div>

                {/* Step 1 Dedicated Workbench: Data Chain Instance · Memory Grouping & Coloring */}
                {isDataChainItem && onModuleLayersChange && (
                  <DataChainStepWorkbench
                    scene={scene}
                    cellPackStore={cellPackStore}
                    macros={allMacros}
                    moduleLayers={moduleLayers}
                    onModuleLayersChange={onModuleLayersChange}
                    onToggleAllInstances={onToggleAllInstances}
                    selectedModule={selectedModule}
                    onFocusModule={key => (onFocusModule ? onFocusModule(key) : onSelectModule(key))}
                    selectedInst={selectedInst}
                    selectedSet={selectedSet}
                    canWrite={canWrite}
                  />
                )}

                {/* Step 4 Dedicated AHB SRAM Picker */}
                {isAhbItem && onAhbSramListChange && (
                  <div className="fp-ahb-box">
                    <div className="fp-ahb-head">
                      <span>
                        <strong>AHB Access SRAM</strong>{' '}
                        <span className={`fp-pill ${ahbSramList.length > 0 ? 'is-ok' : 'is-warn'}`}>
                          {ahbSramList.length}개
                        </span>
                      </span>
                      {onHighlightAhbOnCanvasChange && (
                        <button
                          type="button"
                          className={`fp-chip-toggle${highlightAhbOnCanvas ? ' is-on' : ''}`}
                          aria-pressed={highlightAhbOnCanvas}
                          disabled={ahbSramList.length === 0}
                          onClick={() => onHighlightAhbOnCanvasChange(!highlightAhbOnCanvas)}
                        >
                          외곽선 강조
                        </button>
                      )}
                    </div>
                    {canWrite && (
                      <div className="fp-dp-row">
                        <select
                          value=""
                          aria-label="AHB Access 필요 SRAM 선택 추가"
                          onChange={e => {
                            const inst = e.target.value
                            if (!inst) return
                            const m = macroByInst.get(inst)
                            onAhbSramListChange([...ahbSramList, { inst_name: inst, master: m?.master || '', note: '' }])
                          }}
                        >
                          <option value="">+ SRAM / Macro 추가…</option>
                          {candidateMacros.map(m => (
                            <option key={m.inst_name} value={m.inst_name}>
                              [{KIND_LABELS[m.kind]}] {m.inst_name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="fp-chk-cap-btn"
                          onClick={() => setAhbPasteOpen(open => !open)}
                        >
                          {ahbPasteOpen ? '닫기' : '붙여넣기'}
                        </button>
                      </div>
                    )}
                    {canWrite && attrDetectedAhb.length > 0 && (
                      <button
                        type="button"
                        className="fp-link-btn"
                        onClick={() => onAhbSramListChange([...ahbSramList, ...attrDetectedAhb])}
                      >
                        + 감지된 AHB SRAM {attrDetectedAhb.length}개 불러오기
                      </button>
                    )}
                    {canWrite && ahbPasteOpen && (
                      <div className="fp-ahb-paste">
                        <textarea
                          rows={2}
                          placeholder="SRAM 인스턴스명 (줄바꿈/쉼표 구분)"
                          value={ahbPasteText}
                          onChange={e => setAhbPasteText(e.target.value)}
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!ahbPasteText.trim()}
                          onClick={() => {
                            const tokens = ahbPasteText.split(/[\r\n,\t;]+/).map(s => s.trim()).filter(Boolean)
                            const next = [...ahbSramList]
                            const seen = new Set(next.map(x => x.inst_name))
                            for (const raw of tokens) {
                              const hit = macroByInst.get(raw) || macroByShort.get(raw.split('/').pop() || raw)
                              const key = hit ? hit.inst_name : raw
                              if (seen.has(key)) continue
                              seen.add(key)
                              next.push({ inst_name: key, master: hit?.master || '', note: '' })
                            }
                            onAhbSramListChange(next)
                            setAhbPasteText('')
                            setAhbPasteOpen(false)
                          }}
                        >
                          <Plus size={12} />반영
                        </Button>
                      </div>
                    )}
                    {ahbSramList.length > 0 && (
                      <div className="fp-ahb-list">
                        {ahbSramList.map((entry, eIdx) => {
                          const hit = macroByInst.get(entry.inst_name) || macroByShort.get(entry.inst_name.split('/').pop() || entry.inst_name)
                          return (
                            <div key={`${entry.inst_name}-${eIdx}`} className="fp-ahb-row">
                              <div className="fp-ahb-row-top">
                                <button
                                  type="button"
                                  className="fp-ahb-inst-btn"
                                  disabled={!hit}
                                  onClick={() => hit && onSelectInst(hit.inst_name)}
                                >
                                  <code>{entry.inst_name}</code>
                                </button>
                                {!hit && <span className="fp-pill is-warn">미매칭</span>}
                                {canWrite && (
                                  <button
                                    type="button"
                                    className="fp-icon-btn"
                                    aria-label={`${entry.inst_name} 삭제`}
                                    onClick={() => onAhbSramListChange(ahbSramList.filter((_, i) => i !== eIdx))}
                                  >
                                    <X size={12} />
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Compact Screenshot View Strip */}
                {itemViews.length > 0 && activeViewObj && (
                  <div className="fp-wiz-view-box">
                    <div className="fp-view-tabs">
                      {itemViews.map((vw, vIdx) => {
                        const selected = isActiveCard && activeChecklistView?.viewId === vw.id
                        return (
                          <span key={vw.id} className={`fp-view-chip${selected ? ' is-active' : ''}`}>
                            <button
                              type="button"
                              className="fp-view-chip-btn"
                              onClick={() => onSelectChecklistView?.(item.id, vw.id, idx + 1, item.title)}
                            >
                              뷰 {vIdx + 1}
                            </button>
                            {itemViews.length > 1 && canWrite && onRemoveChecklistView && (
                              <button
                                type="button"
                                className="fp-view-chip-x"
                                aria-label={`뷰 ${vIdx + 1} 삭제`}
                                onClick={() => onRemoveChecklistView(item.id, vw.id)}
                              >
                                <X size={10} />
                              </button>
                            )}
                          </span>
                        )
                      })}
                      {canWrite && onAddChecklistView && itemViews.length < 6 && (
                        <button
                          type="button"
                          className="fp-view-add-btn"
                          onClick={() => onAddChecklistView(item.id, idx + 1, item.title)}
                        >
                          <Plus size={11} />뷰
                        </button>
                      )}
                      {onResetChecklistView && (
                        <button
                          type="button"
                          className="fp-icon-btn"
                          title="뷰 초기화"
                          aria-label="뷰 초기화"
                          onClick={() => onResetChecklistView(item.id, activeViewObj.id, idx + 1, item.title)}
                        >
                          <RotateCcw size={11} />
                        </button>
                      )}
                      <label className="fp-tpl-check fp-wiz-inc-chk">
                        <input
                          type="checkbox"
                          disabled={!canWrite}
                          checked={included}
                          onChange={e => updateChecklistItem(item, { include_in_export: e.target.checked })}
                        />
                        <span>포함</span>
                      </label>
                    </div>
                    <input
                      type="text"
                      className="fp-wiz-caption-in"
                      disabled={!canWrite}
                      aria-label="스크린샷 제목"
                      placeholder="스크린샷 제목"
                      value={activeViewObj.caption}
                      onChange={e => onUpdateChecklistViewCaption?.(item.id, activeViewObj.id, e.target.value)}
                    />
                  </div>
                )}

                {/* Compact Memo Input */}
                <textarea
                  rows={2}
                  className="fp-wiz-memo"
                  disabled={!canWrite}
                  placeholder="검토 메모 · 요청 사항"
                  value={cur?.comment || ''}
                  onChange={e => updateChecklistItem(item, { comment: e.target.value })}
                />

                {/* Clean Previous / Next Step Navigation */}
                <div className="fp-wiz-nav-bar">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={idx === 0}
                    onClick={() => goToChecklistStep(Math.max(0, idx - 1))}
                  >
                    <ChevronLeft size={13} />이전
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => goToChecklistStep(isLast ? 'summary' : idx + 1)}
                  >
                    {isLast ? '요약 · 내보내기' : `다음 (${idx + 2}번)`}
                    <ChevronRight size={13} />
                  </Button>
                </div>
              </section>
            )
          })() : (
            /* Final Summary & Export Step */
            <>
              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>항목별 점검 요약 ({completedCount}/{activeItems.length})</h4>
                  {onOpenConfluence && (
                    <Button size="sm" onClick={onOpenConfluence}>
                      <Send size={12} />Confluence 내보내기
                    </Button>
                  )}
                </div>
                <div className="fp-wiz-summary-list">
                  {activeItems.map((item, idx) => {
                    const cur = verdictMap.get(item.id)
                    const v = cur?.verdict || 'PENDING'
                    const viewCnt = Math.max(1, checklistViews[item.id]?.length || 1)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="fp-wiz-sum-row"
                        onClick={() => goToChecklistStep(idx)}
                      >
                        <span className="fp-wiz-sum-left">
                          <span className="fp-wiz-sum-num">{idx + 1}</span>
                          <span className="fp-wiz-sum-title">{item.title}</span>
                        </span>
                        <span className="fp-wiz-sum-right">
                          <small>{viewCnt}장</small>
                          <em className={`fp-wiz-vbadge is-v-${v.toLowerCase().replace('/', '')}`}>
                            {v === 'PENDING' ? '미검토' : v}
                          </em>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </section>

              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>종합 판정</h4>
                  {canWrite && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={savingRev}
                      onClick={async () => {
                        setSavingRev(true)
                        try { await onSaveReview() } finally { setSavingRev(false) }
                      }}
                    >
                      <Save size={12} />저장
                    </Button>
                  )}
                </div>
                <div className="fp-verdict-pills">
                  {(['PENDING', 'PASS', 'WARN', 'ACTION'] as const).map(v => (
                    <button
                      key={v}
                      type="button"
                      disabled={!canWrite}
                      className={`fp-verdict-btn is-${v.toLowerCase()}${overallVerdict === v ? ' is-active' : ''}`}
                      onClick={() => onOverallVerdictChange(v)}
                    >
                      {v}
                    </button>
                  ))}
                </div>
                <textarea
                  rows={2}
                  disabled={!canWrite}
                  placeholder="종합 리뷰 요약 및 후속 조치"
                  value={summaryNote}
                  onChange={e => onSummaryNoteChange(e.target.value)}
                />
              </section>

              {onAddCustomView && (
                <section className="fp-card">
                  <div className="fp-card-head">
                    <h4>추가 뷰 ({customViews.length})</h4>
                    {canWrite && customViews.length < 16 && (
                      <button type="button" className="fp-view-add-btn" onClick={onAddCustomView}>
                        <Plus size={11} />현재 화면 추가
                      </button>
                    )}
                  </div>
                  {customViews.length > 0 && (() => {
                    const activeCv = customViews.find(v => v.id === activeCustomViewId) || customViews[customViews.length - 1]
                    return (
                      <div className="fp-view-strip">
                        <div className="fp-view-tabs">
                          {customViews.map((vw, vIdx) => (
                            <span key={vw.id} className={`fp-view-chip${activeCustomViewId === vw.id ? ' is-active' : ''}`}>
                              <button
                                type="button"
                                className="fp-view-chip-btn"
                                title={summarizeViewConfig(vw)}
                                onClick={() => onSelectCustomView?.(vw.id)}
                              >
                                뷰 {vIdx + 1}
                              </button>
                              {canWrite && onRemoveCustomView && (
                                <button type="button" className="fp-view-chip-x" aria-label={`추가 뷰 ${vIdx + 1} 삭제`} onClick={() => onRemoveCustomView(vw.id)}>
                                  <X size={10} />
                                </button>
                              )}
                            </span>
                          ))}
                        </div>
                        {activeCv && (
                          <input
                            type="text"
                            className="fp-wiz-caption-in"
                            disabled={!canWrite}
                            placeholder="추가 뷰 제목"
                            value={activeCv.caption}
                            onChange={e => onUpdateCustomViewCaption?.(activeCv.id, e.target.value)}
                          />
                        )}
                      </div>
                    )
                  })()}
                </section>
              )}

              {reviewPins.length > 0 && (
                <section className="fp-card">
                  <h4>도면 핀 코멘트 ({reviewPins.length})</h4>
                  <div className="fp-pin-list">
                    {reviewPins.map(pin => (
                      <div key={pin.id} className={`fp-pin-item${pin.resolved ? ' is-resolved' : ''}`}>
                        <div className="fp-check-top">
                          <span>
                            <strong>#{pin.number}</strong> <Badge variant="outline">{pin.severity}</Badge> <code>({pin.x}, {pin.y})</code>
                          </span>
                          {canWrite && (
                            <div className="fp-row-btns">
                              <label className="fp-tpl-check">
                                <input
                                  type="checkbox"
                                  checked={pin.resolved}
                                  onChange={e => onReviewPinsChange(reviewPins.map(p => p.id === pin.id ? { ...p, resolved: e.target.checked } : p))}
                                />
                                <span>해결</span>
                              </label>
                              <button
                                type="button"
                                className="fp-icon-btn"
                                onClick={() => onReviewPinsChange(reviewPins.filter(p => p.id !== pin.id).map((p, i) => ({ ...p, number: i + 1 })))}
                                aria-label="핀 삭제"
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          )}
                        </div>
                        <input
                          type="text"
                          disabled={!canWrite}
                          value={pin.title}
                          onChange={e => onReviewPinsChange(reviewPins.map(p => p.id === pin.id ? { ...p, title: e.target.value } : p))}
                          placeholder="이슈 제목"
                        />
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {activeItems.length > 0 && (
                <div className="fp-wiz-nav-bar">
                  <Button size="sm" variant="outline" onClick={() => goToChecklistStep(activeItems.length - 1)}>
                    <ChevronLeft size={13} />{activeItems.length}번으로
                  </Button>
                  {onOpenConfluence && (
                    <Button size="sm" onClick={onOpenConfluence}>
                      <Send size={12} />Confluence 미리보기
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </aside>
  )
}
