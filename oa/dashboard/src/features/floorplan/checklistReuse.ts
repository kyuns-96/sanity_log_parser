/**
 * Cross-project Floorplan Checklist & View Settings Reuse Engine.
 *
 * Provides:
 *  - Shared wildcard (`*`, `?`) / substring matcher used by both Step 1 Data Chain Workbench
 *    and cross-project rule re-evaluation.
 *  - Export sanitization & rule extraction (`extractGroupRulesFromLayers`, `enrichViewForExport`).
 *  - 3-stage smart re-binding for target projects:
 *      1) Saved wildcard/substring `groupRules` re-evaluation
 *      2) Exact instance/macro path match
 *      3) Tail-2 / leaf segment fallback match
 *    plus CTS clock/bound name re-binding and die-dependent camera/offset reset.
 *  - Template merge vs replace logic with verdict-loss detection.
 *  - Portable JSON preset bundle export & validated import.
 */

import type {
  AhbSramEntry,
  ChecklistTemplateItem,
  ChecklistVerdict,
  ChecklistViewConfig,
  FloorplanScene,
} from './floorplanApi'
import type { CellPackStore, CellTreeNode } from './cellPack'
import { DEFAULT_CTS_VIEW_STATE, type CtsPackStore, type CtsViewState } from './ctsPack'
import type { ModuleLayer } from './moduleContours'
import i18n from '@/lib/i18n'

export const CHECKLIST_JSON_BUNDLE_SCHEMA = 'design_atlas.fp_checklist_preset.v1' as const

export interface DataChainGroupRule {
  groupId: string
  groupName: string
  color: string
  order: number
  patterns: string[]
  target: 'instance' | 'macro' | 'both'
  paths?: { path: string; isMacro?: boolean }[]
}

export interface ChecklistCopiedFrom {
  source_kind: 'project' | 'preset' | 'json'
  source_label: string
  source_ref?: string | null
  copied_at?: string | null
}

export interface ChecklistReuseSummary {
  view_item_count: number
  total_view_count: number
  data_chain_group_count: number
  pattern_rule_count: number
  custom_view_count: number
  ahb_sram_count: number
}

export interface ReusableProjectVersionSummary {
  fp_version_id: string
  block_id: string
  block_name: string
  fp_ver: string
  design_stage?: string
  step?: string
  net_ver?: string
  revision?: string
  layout?: string
  eco_num?: string
  scope_kind: 'top' | 'subblock'
  summary: ChecklistReuseSummary
  updated_at?: string | null
  updated_by?: string
}

export interface ReusableProjectSource {
  project_id: string
  project_name: string
  is_baseline: boolean
  is_current: boolean
  has_custom_template: boolean
  template_updated_at?: string | null
  template_updated_by?: string
  checklist_template: {
    top_items: ChecklistTemplateItem[]
    subblock_items: ChecklistTemplateItem[]
    copied_from?: ChecklistCopiedFrom | null
  }
  versions: ReusableProjectVersionSummary[]
}

export interface ReusableSourcesResponse {
  projects: ReusableProjectSource[]
  baseline_project_id: string | null
}

export interface ReusableReviewSettingsResponse {
  source_meta: {
    project_id: string
    project_name: string
    block_id: string
    block_name: string
    fp_version_id: string
    fp_ver: string
    scope_kind: 'top' | 'subblock'
  }
  checklist_template: {
    top_items: ChecklistTemplateItem[]
    subblock_items: ChecklistTemplateItem[]
    copied_from?: ChecklistCopiedFrom | null
  }
  checklist_views: Record<string, ChecklistViewConfig[]>
  custom_views: ChecklistViewConfig[]
  ahb_sram_list: AhbSramEntry[]
  summary: ChecklistReuseSummary
}

export type ChecklistPresetScope = 'personal' | 'shared'

export interface ChecklistPreset {
  id: string
  scope: ChecklistPresetScope
  name: string
  description: string
  scope_kind: 'both' | 'top' | 'subblock'
  checklist_template: {
    top_items: ChecklistTemplateItem[]
    subblock_items: ChecklistTemplateItem[]
  } | null
  checklist_views: Record<string, ChecklistViewConfig[]>
  custom_views: ChecklistViewConfig[]
  ahb_sram_list: AhbSramEntry[]
  summary: ChecklistReuseSummary
  design_stripped: boolean
  source_project_name?: string
  source_block_name?: string
  created_by: string
  updated_by: string
  created_at: string
  updated_at: string
}

export interface ChecklistPresetsResponse {
  personal: ChecklistPreset[]
  shared: ChecklistPreset[]
  can_manage_shared: boolean
  personal_revision: number
  shared_revision: number
}

export interface ChecklistJsonBundle {
  schema: typeof CHECKLIST_JSON_BUNDLE_SCHEMA
  exported_at: string
  source_label: string
  scope_kind: 'both' | 'top' | 'subblock'
  checklist_template?: {
    top_items: ChecklistTemplateItem[]
    subblock_items: ChecklistTemplateItem[]
  } | null
  checklist_views?: Record<string, ChecklistViewConfig[]>
  custom_views?: ChecklistViewConfig[]
  ahb_sram_list?: AhbSramEntry[]
}

export interface CompiledPattern {
  raw: string
  hasWildcard: boolean
  regex: RegExp | null
  literalLen: number
  literalLower: string
}

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

export function compileSearchPattern(rawQuery: string): CompiledPattern | null {
  const raw = rawQuery.trim()
  if (!raw) return null
  const hasWildcard = raw.includes('*') || raw.includes('?')
  if (hasWildcard) {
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
export function scoreMatch(fullPath: string, leafName: string, pat: CompiledPattern): number | null {
  const pathLow = fullPath.toLowerCase()
  const leafLow = leafName.toLowerCase()

  if (pat.hasWildcard && pat.regex) {
    if (pat.regex.test(leafName)) {
      const ratio = Math.min(1, pat.literalLen / Math.max(1, leafName.length))
      return 800 + ratio * 180 - fullPath.length * 0.05
    }
    if (pat.regex.test(fullPath)) {
      const ratio = Math.min(1, pat.literalLen / Math.max(1, fullPath.length))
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

function splitSegments(path: string): string[] {
  return path.split('/').filter(Boolean)
}

function leafOf(path: string): string {
  const segs = splitSegments(path)
  return segs[segs.length - 1] || path
}

function tail2Of(path: string): string {
  const segs = splitSegments(path)
  return segs.length >= 2 ? segs.slice(-2).join('/') : (segs[0] || path)
}

/** Extract Data Chain group rules from current moduleLayers (preserving group order, colors, and search patterns). */
export function extractGroupRulesFromLayers(
  layers: ModuleLayer[],
  includePaths = true,
): DataChainGroupRule[] {
  const order: string[] = []
  const buckets = new Map<string, {
    groupId: string
    groupName: string
    color: string
    patterns: string[]
    hasInst: boolean
    hasMacro: boolean
    paths: { path: string; isMacro?: boolean }[]
  }>()

  for (const l of layers) {
    if (!l.groupId) continue
    let b = buckets.get(l.groupId)
    if (!b) {
      b = {
        groupId: l.groupId,
        groupName: l.groupName || i18n.t('그룹'),
        color: l.color,
        patterns: [],
        hasInst: false,
        hasMacro: false,
        paths: [],
      }
      buckets.set(l.groupId, b)
      order.push(l.groupId)
    }
    if (l.matchPattern && !b.patterns.includes(l.matchPattern) && b.patterns.length < 20) {
      b.patterns.push(l.matchPattern)
    }
    if (l.isMacro) b.hasMacro = true
    else b.hasInst = true
    if (includePaths && b.paths.length < 200) {
      b.paths.push(l.isMacro ? { path: l.path, isMacro: true } : { path: l.path })
    }
  }

  return order.map((gid, idx) => {
    const b = buckets.get(gid)!
    const target: DataChainGroupRule['target'] =
      b.hasInst && !b.hasMacro ? 'instance' : b.hasMacro && !b.hasInst ? 'macro' : 'both'
    return {
      groupId: b.groupId,
      groupName: b.groupName,
      color: b.color,
      order: idx,
      patterns: b.patterns,
      target,
      ...(includePaths && b.paths.length ? { paths: b.paths } : {}),
    }
  })
}

/**
 * Enrich a ChecklistViewConfig before saving to a preset or exporting to JSON:
 *  - Extracts `groupRules` from `moduleLayers` (falling back to any already-stored `groupRules`)
 *  - Resolves `cts.clockName` and `cts.boundName` from `ctsPackStore`
 *  - Optionally strips project-specific paths/selections/camera for shared/org presets
 */
export function enrichViewForExport(
  cfg: ChecklistViewConfig,
  opts: { ctsPackStore?: CtsPackStore | null; stripDesignSpecific?: boolean } = {},
): ChecklistViewConfig {
  const strip = Boolean(opts.stripDesignSpecific)
  const derivedRules = extractGroupRulesFromLayers(cfg.moduleLayers || [], !strip)
  const baseRules = derivedRules.length > 0 ? derivedRules : (cfg.groupRules || [])
  const groupRules = baseRules
    .map((r, idx) => ({
      groupId: r.groupId,
      groupName: r.groupName,
      color: r.color,
      order: idx,
      patterns: [...(r.patterns || [])],
      target: r.target || 'both',
      ...(!strip && r.paths?.length ? { paths: r.paths.map(p => ({ ...p })) } : {}),
    }))
    .filter(r => !strip || r.patterns.length > 0)

  let cts: CtsViewState | undefined
  if (cfg.cts) {
    const clkName = cfg.cts.clockName
      || (cfg.cts.clockId !== null && cfg.cts.clockId !== undefined
        ? opts.ctsPackStore?.clockById.get(cfg.cts.clockId)?.name || null
        : null)
    const bndName = cfg.cts.boundName
      || (cfg.cts.selectedBoundId !== null && cfg.cts.selectedBoundId !== undefined
        ? opts.ctsPackStore?.index.bounds.find(b => b.id === cfg.cts!.selectedBoundId)?.name || null
        : null)
    const lpIds = Array.isArray(cfg.cts.longestPathClockIds) ? cfg.cts.longestPathClockIds : []
    const lpNames = cfg.cts.longestPathClockNames?.length
      ? [...cfg.cts.longestPathClockNames]
      : lpIds
        .map(id => opts.ctsPackStore?.clockById.get(id)?.name)
        .filter((nm): nm is string => Boolean(nm))
    cts = {
      ...DEFAULT_CTS_VIEW_STATE,
      ...cfg.cts,
      clockId: strip ? null : cfg.cts.clockId,
      clockName: strip ? null : clkName,
      longestPathClockIds: strip ? [] : [...lpIds],
      longestPathClockNames: strip ? [] : lpNames,
      showLongestPathGenPoints: cfg.cts.showLongestPathGenPoints !== false,
      showLongestPathSinks: cfg.cts.showLongestPathSinks !== false,
      selectedBoundId: strip ? null : cfg.cts.selectedBoundId,
      boundName: strip ? null : bndName,
      selectedNodeId: null,
      selectedSinkIdx: null,
      latencyRangePs: null,
      skewRangePs: null,
    }
  }

  return {
    ...cfg,
    layers: { ...(cfg.layers || {}) },
    moduleLayers: strip ? [] : (cfg.moduleLayers || []).map(l => ({ ...l })),
    ...(groupRules.length ? { groupRules } : { groupRules: undefined }),
    selectedModule: strip ? '' : (cfg.selectedModule || ''),
    selectedInst: strip ? '' : (cfg.selectedInst || ''),
    selectedBistGroup: strip ? '' : (cfg.selectedBistGroup || ''),
    zoom: strip ? 1 : (cfg.zoom ?? 1),
    panX: strip ? 0 : (cfg.panX ?? 0),
    panY: strip ? 0 : (cfg.panY ?? 0),
    groupPillOffsets: {},
    groupFlowArcOffsets: {},
    ...(cts ? { cts } : {}),
  }
}

export function summarizeChecklistViewsClient(
  checklistViews: Record<string, ChecklistViewConfig[]>,
  customViews: ChecklistViewConfig[],
  ahbSramList: AhbSramEntry[],
): ChecklistReuseSummary {
  let totalViews = 0
  const groupIds = new Set<string>()
  let patternCount = 0
  for (const list of Object.values(checklistViews || {})) {
    totalViews += list.length
    for (const v of list) {
      for (const r of v.groupRules || []) {
        groupIds.add(r.groupId || r.groupName)
        patternCount += r.patterns?.length || 0
      }
      for (const l of v.moduleLayers || []) {
        if (l.groupId) groupIds.add(l.groupId)
      }
    }
  }
  return {
    view_item_count: Object.keys(checklistViews || {}).length,
    total_view_count: totalViews,
    data_chain_group_count: groupIds.size,
    pattern_rule_count: patternCount,
    custom_view_count: (customViews || []).length,
    ahb_sram_count: (ahbSramList || []).length,
  }
}

export interface TargetDesignIndex {
  instances: { path: string; leaf: string }[]
  macros: { path: string; leaf: string; master: string }[]
  instExact: Map<string, string>
  instExactLower: Map<string, string>
  instByTail2: Map<string, string[]>
  instByLeaf: Map<string, string[]>
  macroExact: Map<string, { path: string; master: string }>
  macroExactLower: Map<string, { path: string; master: string }>
  macroByTail2: Map<string, { path: string; master: string }[]>
  macroByLeaf: Map<string, { path: string; master: string }[]>
  bistGroups: Set<string>
}

export function buildTargetDesignIndex(
  scene: FloorplanScene | null,
  cellPackStore: CellPackStore | null,
): TargetDesignIndex {
  const instances: { path: string; leaf: string }[] = []
  const seenInst = new Set<string>()
  if (cellPackStore) {
    const walk = (nodes: CellTreeNode[]) => {
      for (const t of nodes) {
        if (!seenInst.has(t.node.path)) {
          seenInst.add(t.node.path)
          instances.push({ path: t.node.path, leaf: t.node.name || leafOf(t.node.path) })
        }
        if (t.children.length) walk(t.children)
      }
    }
    walk(cellPackStore.treeRoots)
  } else if (scene?.module_regions?.length) {
    for (const mr of scene.module_regions) {
      if (!seenInst.has(mr.hier_path)) {
        seenInst.add(mr.hier_path)
        instances.push({ path: mr.hier_path, leaf: leafOf(mr.hier_path) })
      }
    }
  }

  const instExact = new Map<string, string>()
  const instExactLower = new Map<string, string>()
  const instByTail2 = new Map<string, string[]>()
  const instByLeaf = new Map<string, string[]>()
  for (const inst of instances) {
    instExact.set(inst.path, inst.path)
    instExactLower.set(inst.path.toLowerCase(), inst.path)
    const t2 = tail2Of(inst.path).toLowerCase()
    const l = inst.leaf.toLowerCase()
    const a2 = instByTail2.get(t2) || []
    a2.push(inst.path)
    instByTail2.set(t2, a2)
    const al = instByLeaf.get(l) || []
    al.push(inst.path)
    instByLeaf.set(l, al)
  }

  const macros: { path: string; leaf: string; master: string }[] = []
  const macroExact = new Map<string, { path: string; master: string }>()
  const macroExactLower = new Map<string, { path: string; master: string }>()
  const macroByTail2 = new Map<string, { path: string; master: string }[]>()
  const macroByLeaf = new Map<string, { path: string; master: string }[]>()
  for (const m of scene?.macros || []) {
    const leaf = leafOf(m.inst_name)
    const info = { path: m.inst_name, master: m.master }
    macros.push({ path: m.inst_name, leaf, master: m.master })
    macroExact.set(m.inst_name, info)
    macroExactLower.set(m.inst_name.toLowerCase(), info)
    const t2 = tail2Of(m.inst_name).toLowerCase()
    const l = leaf.toLowerCase()
    const a2 = macroByTail2.get(t2) || []
    a2.push(info)
    macroByTail2.set(t2, a2)
    const al = macroByLeaf.get(l) || []
    al.push(info)
    macroByLeaf.set(l, al)
  }

  const bistGroups = new Set((scene?.bist_summary || []).map(b => b.bist_group))
  return {
    instances,
    macros,
    instExact,
    instExactLower,
    instByTail2,
    instByLeaf,
    macroExact,
    macroExactLower,
    macroByTail2,
    macroByLeaf,
    bistGroups,
  }
}

function resolveSinglePath(
  srcPath: string,
  isMacro: boolean,
  index: TargetDesignIndex,
): { targetPath: string; how: 'exact' | 'suffix' } | null {
  if (isMacro) {
    const ex = index.macroExact.get(srcPath) || index.macroExactLower.get(srcPath.toLowerCase())
    if (ex) return { targetPath: ex.path, how: 'exact' }
    const t2 = index.macroByTail2.get(tail2Of(srcPath).toLowerCase())
    if (t2 && t2.length === 1) return { targetPath: t2[0].path, how: 'suffix' }
    const lf = index.macroByLeaf.get(leafOf(srcPath).toLowerCase())
    if (lf && lf.length === 1) return { targetPath: lf[0].path, how: 'suffix' }
    return null
  }
  const ex = index.instExact.get(srcPath) || index.instExactLower.get(srcPath.toLowerCase())
  if (ex) return { targetPath: ex, how: 'exact' }
  const t2 = index.instByTail2.get(tail2Of(srcPath).toLowerCase())
  if (t2 && t2.length === 1) return { targetPath: t2[0], how: 'suffix' }
  const lf = index.instByLeaf.get(leafOf(srcPath).toLowerCase())
  if (lf && lf.length === 1) return { targetPath: lf[0], how: 'suffix' }
  return null
}

export interface RebindReport {
  templateApplied: boolean
  templateAdded: number
  templateUpdated: number
  templateKept: number
  viewItemsApplied: number
  viewsApplied: number
  customViewsApplied: number
  groupsTotal: number
  groupsMatched: number
  matchedByRule: number
  matchedByExact: number
  matchedBySuffix: number
  unmatchedLayers: number
  unmatchedLayerSamples: string[]
  ctsClocksMatched: number
  ctsClocksMissed: number
  ctsBoundsMatched: number
  ctsBoundsMissed: number
  ahbApplied: boolean
  ahbMatched: number
  ahbUnmatched: number
}

export function createEmptyRebindReport(): RebindReport {
  return {
    templateApplied: false,
    templateAdded: 0,
    templateUpdated: 0,
    templateKept: 0,
    viewItemsApplied: 0,
    viewsApplied: 0,
    customViewsApplied: 0,
    groupsTotal: 0,
    groupsMatched: 0,
    matchedByRule: 0,
    matchedByExact: 0,
    matchedBySuffix: 0,
    unmatchedLayers: 0,
    unmatchedLayerSamples: [],
    ctsClocksMatched: 0,
    ctsClocksMissed: 0,
    ctsBoundsMatched: 0,
    ctsBoundsMissed: 0,
    ahbApplied: false,
    ahbMatched: 0,
    ahbUnmatched: 0,
  }
}

export function rebindViewConfigForTarget(
  src: ChecklistViewConfig,
  index: TargetDesignIndex,
  ctsPackStore: CtsPackStore | null,
  opts: { preserveCamera: boolean },
  report: RebindReport,
): ChecklistViewConfig {
  const newLayers: ModuleLayer[] = []
  const usedPaths = new Set<string>()
  const rulesToPreserve: DataChainGroupRule[] = []

  // Group rules: prefer explicit groupRules, else derive from src.moduleLayers
  const sourceRules: DataChainGroupRule[] =
    src.groupRules && src.groupRules.length > 0
      ? src.groupRules.map((r, i) => ({ ...r, order: i }))
      : extractGroupRulesFromLayers(src.moduleLayers || [], true)

  // Map source grouped paths by groupId for Stage 2/3 fallback
  const groupedPathsById = new Map<string, { path: string; isMacro?: boolean; matchPattern?: string }[]>()
  for (const l of src.moduleLayers || []) {
    if (!l.groupId) continue
    const arr = groupedPathsById.get(l.groupId) || []
    arr.push({ path: l.path, isMacro: l.isMacro, matchPattern: l.matchPattern })
    groupedPathsById.set(l.groupId, arr)
  }

  const pushUnmatched = (label: string) => {
    report.unmatchedLayers += 1
    if (report.unmatchedLayerSamples.length < 8 && !report.unmatchedLayerSamples.includes(label)) {
      report.unmatchedLayerSamples.push(label)
    }
  }

  for (const rule of sourceRules) {
    report.groupsTotal += 1
    let groupMatchedAny = false

    // Stage 1: Re-evaluate saved wildcard/substring patterns on target project
    for (const rawPat of rule.patterns || []) {
      const compiled = compileSearchPattern(rawPat)
      if (!compiled) continue
      const hits: { path: string; isMacro: boolean; score: number }[] = []
      if (rule.target === 'instance' || rule.target === 'both') {
        for (const inst of index.instances) {
          const sc = scoreMatch(inst.path, inst.leaf, compiled)
          if (sc !== null) hits.push({ path: inst.path, isMacro: false, score: sc })
        }
      }
      if (rule.target === 'macro' || rule.target === 'both') {
        for (const mac of index.macros) {
          const sc = scoreMatch(mac.path, mac.leaf, compiled)
          if (sc !== null) hits.push({ path: mac.path, isMacro: true, score: sc })
        }
      }
      hits.sort((a, b) => b.score - a.score || a.path.length - b.path.length)
      for (const hit of hits.slice(0, 200)) {
        if (usedPaths.has(hit.path)) continue
        usedPaths.add(hit.path)
        newLayers.push({
          path: hit.path,
          color: rule.color,
          groupId: rule.groupId,
          groupName: rule.groupName,
          ...(hit.isMacro ? { isMacro: true } : {}),
          matchPattern: rawPat,
        })
        report.matchedByRule += 1
        groupMatchedAny = true
      }
    }

    // Stage 2 & 3: Exact path -> tail2/leaf suffix fallback for explicitly listed paths
    const fallbackPaths: { path: string; isMacro?: boolean; isPin?: boolean; matchPattern?: string }[] =
      groupedPathsById.get(rule.groupId) || rule.paths || []
    for (const item of fallbackPaths) {
      if (item.isPin || item.path.toLowerCase().startsWith('pin:')) {
        if (!usedPaths.has(item.path)) {
          usedPaths.add(item.path)
          newLayers.push({
            path: item.path,
            color: rule.color,
            groupId: rule.groupId,
            groupName: rule.groupName,
            isPin: true,
            ...(item.matchPattern ? { matchPattern: item.matchPattern } : {}),
          })
          report.matchedByRule += 1
        }
        groupMatchedAny = true
        continue
      }
      const res = resolveSinglePath(item.path, Boolean(item.isMacro), index)
      if (res) {
        if (!usedPaths.has(res.targetPath)) {
          usedPaths.add(res.targetPath)
          newLayers.push({
            path: res.targetPath,
            color: rule.color,
            groupId: rule.groupId,
            groupName: rule.groupName,
            ...(item.isMacro ? { isMacro: true } : {}),
            ...(item.matchPattern ? { matchPattern: item.matchPattern } : {}),
          })
          if (res.how === 'exact') report.matchedByExact += 1
          else report.matchedBySuffix += 1
        }
        groupMatchedAny = true
      } else if (!rule.patterns?.length) {
        pushUnmatched(item.path)
      }
    }

    if (groupMatchedAny) report.groupsMatched += 1
    else if (rule.patterns?.length) pushUnmatched(`${rule.groupName} (${rule.patterns.join(', ')})`)

    rulesToPreserve.push({
      ...rule,
      patterns: [...(rule.patterns || [])],
    })
  }

  // Ungrouped single moduleLayers: Stage 2 (exact) -> Stage 3 (suffix/leaf)
  for (const l of src.moduleLayers || []) {
    if (l.groupId) continue
    const res = resolveSinglePath(l.path, Boolean(l.isMacro), index)
    if (res) {
      if (!usedPaths.has(res.targetPath)) {
        usedPaths.add(res.targetPath)
        newLayers.push({
          path: res.targetPath,
          color: l.color,
          ...(l.isMacro ? { isMacro: true } : {}),
          ...(l.fillStyle ? { fillStyle: l.fillStyle } : {}),
        })
        if (res.how === 'exact') report.matchedByExact += 1
        else report.matchedBySuffix += 1
      }
    } else {
      pushUnmatched(l.path)
    }
  }

  // Re-bind CTS clockId & selectedBoundId by name (never carry raw integer IDs blindly across projects)
  let nextCts: CtsViewState | undefined
  if (src.cts) {
    let clockId: number | null = null
    let clockName: string | null = src.cts.clockName || null
    if (clockName && ctsPackStore) {
      const exactClk = ctsPackStore.index.clocks.find(c => c.name === clockName)
        || ctsPackStore.index.clocks.find(c => c.name.toLowerCase() === clockName!.toLowerCase())
      if (exactClk) {
        clockId = exactClk.id
        clockName = exactClk.name
        report.ctsClocksMatched += 1
      } else {
        report.ctsClocksMissed += 1
      }
    }
    let selectedBoundId: number | null = null
    let boundName: string | null = src.cts.boundName || null
    if (boundName && ctsPackStore) {
      const exactBnd = ctsPackStore.index.bounds.find(b => b.name === boundName)
        || ctsPackStore.index.bounds.find(b => b.name.toLowerCase() === boundName!.toLowerCase())
      if (exactBnd) {
        selectedBoundId = exactBnd.id
        boundName = exactBnd.name
        report.ctsBoundsMatched += 1
      } else {
        report.ctsBoundsMissed += 1
      }
    }
    const reboundLongestIds: number[] = []
    const reboundLongestNames: string[] = []
    if (ctsPackStore && Array.isArray(src.cts.longestPathClockNames) && src.cts.longestPathClockNames.length > 0) {
      for (const cname of src.cts.longestPathClockNames) {
        const hit = ctsPackStore.index.clocks.find(c => c.name === cname)
          || ctsPackStore.index.clocks.find(c => c.name.toLowerCase() === cname.toLowerCase())
        if (hit && !reboundLongestIds.includes(hit.id)) {
          reboundLongestIds.push(hit.id)
          reboundLongestNames.push(hit.name)
          report.ctsClocksMatched += 1
        } else if (!hit) {
          report.ctsClocksMissed += 1
        }
      }
    }
    nextCts = {
      ...DEFAULT_CTS_VIEW_STATE,
      ...src.cts,
      clockId,
      clockName,
      longestPathClockIds: reboundLongestIds,
      longestPathClockNames: reboundLongestNames,
      showLongestPathGenPoints: src.cts.showLongestPathGenPoints !== false,
      showLongestPathSinks: src.cts.showLongestPathSinks !== false,
      selectedBoundId,
      boundName,
      selectedNodeId: null,
      selectedSinkIdx: null,
      latencyRangePs: null,
      skewRangePs: null,
    }
  }

  // Re-bind optional single selections
  let selectedInst = ''
  if (src.selectedInst) {
    const m = resolveSinglePath(src.selectedInst, true, index)
    if (m) selectedInst = m.targetPath
  }
  let selectedModule = ''
  if (src.selectedModule) {
    if (src.selectedModule.startsWith('grp:')) {
      const gid = src.selectedModule.slice(4)
      if (newLayers.some(l => l.groupId === gid)) selectedModule = src.selectedModule
    } else {
      const m = resolveSinglePath(src.selectedModule, false, index)
      if (m) selectedModule = m.targetPath
    }
  }
  const selectedBistGroup = src.selectedBistGroup && index.bistGroups.has(src.selectedBistGroup)
    ? src.selectedBistGroup
    : ''

  return {
    ...src,
    layers: { ...(src.layers || {}) },
    moduleLayers: newLayers,
    ...(rulesToPreserve.length ? { groupRules: rulesToPreserve } : {}),
    selectedInst,
    selectedModule,
    selectedBistGroup,
    zoom: opts.preserveCamera ? (src.zoom ?? 1) : 1,
    panX: opts.preserveCamera ? (src.panX ?? 0) : 0,
    panY: opts.preserveCamera ? (src.panY ?? 0) : 0,
    groupPillOffsets: {},
    groupFlowArcOffsets: {},
    ...(nextCts ? { cts: nextCts } : {}),
  }
}

export function rebindAhbSramList(
  srcList: AhbSramEntry[],
  index: TargetDesignIndex,
  report: RebindReport,
): AhbSramEntry[] {
  const out: AhbSramEntry[] = []
  const seen = new Set<string>()
  report.ahbApplied = true
  for (const entry of srcList) {
    const raw = (entry.inst_name || '').trim()
    if (!raw) continue
    const hit = resolveSinglePath(raw, true, index)
    if (hit) {
      const info = index.macroExact.get(hit.targetPath)
      if (!seen.has(hit.targetPath)) {
        seen.add(hit.targetPath)
        out.push({
          inst_name: hit.targetPath,
          master: info?.master || entry.master || '',
          note: entry.note || '',
        })
        report.ahbMatched += 1
      }
    } else if (!seen.has(raw)) {
      seen.add(raw)
      out.push({ inst_name: raw, master: entry.master || '', note: entry.note || '' })
      report.ahbUnmatched += 1
    }
  }
  return out
}

export function mergeChecklistTemplates(
  current: ChecklistTemplateItem[],
  incoming: ChecklistTemplateItem[],
  mode: 'merge' | 'replace',
  existingVerdicts: ChecklistVerdict[] = [],
): {
  items: ChecklistTemplateItem[]
  added: number
  updated: number
  kept: number
  removedWithVerdictIds: string[]
} {
  const cleanIncoming = incoming.map(x => ({
    id: x.id,
    title: x.title.trim(),
    description: x.description || '',
    active: x.active !== false,
  }))
  const nonEmptyVerdicts = new Set(
    existingVerdicts
      .filter(v => v.verdict !== 'PENDING' || (v.comment || '').trim().length > 0)
      .map(v => v.item_id),
  )

  if (mode === 'replace') {
    const nextIds = new Set(cleanIncoming.map(i => i.id))
    const removedWithVerdictIds = current
      .filter(c => !nextIds.has(c.id) && nonEmptyVerdicts.has(c.id))
      .map(c => c.id)
    const curIds = new Set(current.map(c => c.id))
    let added = 0
    let updated = 0
    for (const item of cleanIncoming) {
      if (curIds.has(item.id)) updated += 1
      else added += 1
    }
    return { items: cleanIncoming, added, updated, kept: 0, removedWithVerdictIds }
  }

  // Merge mode: preserve existing items & verdicts, append missing items (preserving custom IDs)
  const existingById = new Map(current.map(c => [c.id, { ...c }]))
  const existingTitles = new Set(current.map(c => c.title.trim().toLowerCase()))
  const merged: ChecklistTemplateItem[] = current.map(c => ({ ...c }))
  let added = 0
  let updated = 0
  for (const item of cleanIncoming) {
    if (existingById.has(item.id)) {
      // Activate if incoming has it active and existing had it inactive? Keep user's existing active toggle,
      // only fill empty description so nothing unexpected flips.
      const curIdx = merged.findIndex(m => m.id === item.id)
      if (curIdx >= 0 && !merged[curIdx].description && item.description) {
        merged[curIdx] = { ...merged[curIdx], description: item.description }
        updated += 1
      }
      continue
    }
    if (existingTitles.has(item.title.toLowerCase())) continue
    merged.push(item)
    existingTitles.add(item.title.toLowerCase())
    added += 1
  }
  return { items: merged, added, updated, kept: current.length, removedWithVerdictIds: [] }
}

export function buildJsonPresetBundle(params: {
  sourceLabel: string
  scopeKind: 'both' | 'top' | 'subblock'
  includeTemplate: boolean
  includeViews: boolean
  includeAhb: boolean
  stripDesignSpecific?: boolean
  checklistTemplate: { top_items: ChecklistTemplateItem[]; subblock_items: ChecklistTemplateItem[] }
  checklistViews: Record<string, ChecklistViewConfig[]>
  customViews: ChecklistViewConfig[]
  ahbSramList: AhbSramEntry[]
  ctsPackStore?: CtsPackStore | null
}): ChecklistJsonBundle {
  const strip = Boolean(params.stripDesignSpecific)
  const viewsOut: Record<string, ChecklistViewConfig[]> = {}
  if (params.includeViews) {
    for (const [itemId, list] of Object.entries(params.checklistViews || {})) {
      viewsOut[itemId] = list.map(v => enrichViewForExport(v, { ctsPackStore: params.ctsPackStore, stripDesignSpecific: strip }))
    }
  }
  const customOut = params.includeViews
    ? (params.customViews || []).map(v => enrichViewForExport(v, { ctsPackStore: params.ctsPackStore, stripDesignSpecific: strip }))
    : []
  const ahbOut = params.includeAhb && !strip ? (params.ahbSramList || []).map(a => ({ ...a })) : []

  return {
    schema: CHECKLIST_JSON_BUNDLE_SCHEMA,
    exported_at: new Date().toISOString(),
    source_label: params.sourceLabel,
    scope_kind: params.scopeKind,
    checklist_template: params.includeTemplate
      ? {
          top_items: params.checklistTemplate.top_items.map(x => ({ ...x })),
          subblock_items: params.checklistTemplate.subblock_items.map(x => ({ ...x })),
        }
      : null,
    checklist_views: viewsOut,
    custom_views: customOut,
    ahb_sram_list: ahbOut,
  }
}

export function parseJsonPresetBundle(rawText: string): ChecklistJsonBundle {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error(i18n.t('올바른 JSON 형식이 아닙니다.'))
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(i18n.t('최상위 JSON 객체가 필요합니다.'))
  }
  const obj = parsed as Record<string, unknown>
  if (obj.schema && obj.schema !== CHECKLIST_JSON_BUNDLE_SCHEMA) {
    throw new Error(i18n.t('지원하지 않는 스키마입니다: {{schema}}', { schema: String(obj.schema) }))
  }

  const sanitizeItems = (raw: unknown): ChecklistTemplateItem[] => {
    if (!Array.isArray(raw)) return []
    const out: ChecklistTemplateItem[] = []
    const seen = new Set<string>()
    for (const row of raw) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      const id = typeof r.id === 'string' ? r.id.trim().slice(0, 80) : ''
      const title = typeof r.title === 'string' ? r.title.trim().slice(0, 200) : ''
      if (!id || !title || seen.has(id)) continue
      seen.add(id)
      out.push({
        id,
        title,
        description: typeof r.description === 'string' ? r.description.trim().slice(0, 600) : '',
        active: r.active !== false,
      })
    }
    return out
  }

  let tpl: { top_items: ChecklistTemplateItem[]; subblock_items: ChecklistTemplateItem[] } | null = null
  if (obj.checklist_template && typeof obj.checklist_template === 'object') {
    const t = obj.checklist_template as Record<string, unknown>
    const topItems = sanitizeItems(t.top_items)
    const subItems = sanitizeItems(t.subblock_items)
    if (topItems.length || subItems.length) {
      tpl = { top_items: topItems, subblock_items: subItems }
    }
  }

  const views: Record<string, ChecklistViewConfig[]> = {}
  if (obj.checklist_views && typeof obj.checklist_views === 'object' && !Array.isArray(obj.checklist_views)) {
    for (const [k, v] of Object.entries(obj.checklist_views as Record<string, unknown>)) {
      if (Array.isArray(v) && v.length) {
        views[k] = v.filter((x): x is ChecklistViewConfig => Boolean(x && typeof x === 'object'))
      }
    }
  }
  const customViews: ChecklistViewConfig[] = Array.isArray(obj.custom_views)
    ? obj.custom_views.filter((x): x is ChecklistViewConfig => Boolean(x && typeof x === 'object'))
    : []
  const ahbList: AhbSramEntry[] = Array.isArray(obj.ahb_sram_list)
    ? obj.ahb_sram_list
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && typeof (x as Record<string, unknown>).inst_name === 'string'))
        .map(x => ({
          inst_name: String(x.inst_name).trim(),
          master: typeof x.master === 'string' ? x.master : '',
          note: typeof x.note === 'string' ? x.note : '',
        }))
        .filter(x => x.inst_name.length > 0)
    : []

  if (!tpl && !Object.keys(views).length && !customViews.length && !ahbList.length) {
    throw new Error(i18n.t('가져올 체크리스트 항목이나 뷰 설정이 JSON에 포함되어 있지 않습니다.'))
  }

  const rawScope = obj.scope_kind
  const scopeKind: 'both' | 'top' | 'subblock' =
    rawScope === 'top' || rawScope === 'subblock' || rawScope === 'both' ? rawScope : 'both'

  return {
    schema: CHECKLIST_JSON_BUNDLE_SCHEMA,
    exported_at: typeof obj.exported_at === 'string' ? obj.exported_at : new Date().toISOString(),
    source_label: typeof obj.source_label === 'string' && obj.source_label.trim() ? obj.source_label.trim() : i18n.t('JSON 파일'),
    scope_kind: scopeKind,
    checklist_template: tpl,
    checklist_views: views,
    custom_views: customViews,
    ahb_sram_list: ahbList,
  }
}

export function formatRebindSummary(report: RebindReport): string {
  const parts: string[] = []
  if (report.templateApplied) {
    const tParts: string[] = []
    if (report.templateAdded) tParts.push(i18n.t('+{{templateAdded}} 추가', { templateAdded: report.templateAdded }))
    if (report.templateUpdated) tParts.push(i18n.t('{{templateUpdated}} 갱신', { templateUpdated: report.templateUpdated }))
    if (!tParts.length) tParts.push(i18n.t('변경 없음'))
    parts.push(i18n.t('체크리스트 항목 ({{tParts}})', { tParts: tParts.join(', ') }))
  }
  if (report.viewsApplied > 0 || report.customViewsApplied > 0) {
    const vText = report.viewsApplied > 0 ? i18n.t('항목 뷰 {{count}}개', { count: report.viewsApplied }) : ''
    const cText = report.customViewsApplied > 0 ? i18n.t('추가 뷰 {{count}}개', { count: report.customViewsApplied }) : ''
    parts.push([vText, cText].filter(Boolean).join(' · '))
  }
  if (report.groupsTotal > 0 || report.matchedByRule + report.matchedByExact + report.matchedBySuffix > 0) {
    const totalMatched = report.matchedByRule + report.matchedByExact + report.matchedBySuffix
    const how: string[] = []
    if (report.matchedByRule) how.push(i18n.t('패턴 {{matchedByRule}}', { matchedByRule: report.matchedByRule }))
    if (report.matchedByExact) how.push(i18n.t('정확 {{matchedByExact}}', { matchedByExact: report.matchedByExact }))
    if (report.matchedBySuffix) how.push(i18n.t('이름유사 {{matchedBySuffix}}', { matchedBySuffix: report.matchedBySuffix }))
    const groupInfo = report.groupsTotal > 0 ? `${i18n.t('그룹 {{groupsMatched}}/{{groupsTotal}} ·', { groupsMatched: report.groupsMatched, groupsTotal: report.groupsTotal })} ` : ''
    const miss = report.unmatchedLayers > 0 ? ` ${i18n.t('· 미매칭 {{unmatchedLayers}}', { unmatchedLayers: report.unmatchedLayers })}` : ''
    parts.push(i18n.t('Data Chain ({{groupInfo}}매칭 {{totalMatched}}{{how}}{{miss}})', { groupInfo, totalMatched, how: how.length ? ` [${how.join('/')}]` : '', miss }))
  }
  if (report.ctsClocksMatched + report.ctsClocksMissed + report.ctsBoundsMatched + report.ctsBoundsMissed > 0) {
    const cParts: string[] = []
    if (report.ctsClocksMatched) cParts.push(i18n.t('Clock {{ctsClocksMatched}} 매칭', { ctsClocksMatched: report.ctsClocksMatched }))
    if (report.ctsClocksMissed) cParts.push(i18n.t('Clock {{ctsClocksMissed}} 미매칭', { ctsClocksMissed: report.ctsClocksMissed }))
    if (report.ctsBoundsMatched) cParts.push(i18n.t('Bound {{ctsBoundsMatched}} 매칭', { ctsBoundsMatched: report.ctsBoundsMatched }))
    if (report.ctsBoundsMissed) cParts.push(i18n.t('Bound {{ctsBoundsMissed}} 미매칭', { ctsBoundsMissed: report.ctsBoundsMissed }))
    parts.push(`CTS (${cParts.join(', ')})`)
  }
  if (report.ahbApplied) {
    const miss = report.ahbUnmatched > 0 ? ` ${i18n.t('· 미매칭 {{unmatchedLayers}}', { unmatchedLayers: report.ahbUnmatched })}` : ''
    parts.push(i18n.t('AHB SRAM ({{ahbMatched}} 매칭{{miss}})', { ahbMatched: report.ahbMatched, miss }))
  }
  return parts.join(' | ') || i18n.t('설정을 적용했습니다.')
}
