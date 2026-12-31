/**
 * Category A2/A3 View Executor: Standard-cell filter/selection/highlight
 * and Unified Module/Macro/Cell Coloring & Group Management.
 */

import { clamp } from '@/lib/math'
import type { CellKindFilter, ResolvedCellNameEntry } from '../cellNamePack'
import type { EffectiveMacroBox } from '../floorplanApi'
import { parseMermaidDataPath, subgraphGroups } from '../mermaidDataPath'
import { MODULE_PALETTE, type ModuleLayer } from '../moduleContours'
import {
  paintModulePaths,
  selectModulePathsByColor,
  unpaintModulePaths,
} from '../paintHelpers'
import type { FloorplanAction, MacroHighlightKind } from '../floorplanCommandSchema'
import {
  SPATIAL_SIDE_KO_LABEL,
  compileWildcardMatcher,
  deduplicateAncestorPaths,
  filterMacrosByCriteria,
  findMatchingModulePaths,
  getEffectiveMacrosForPane,
  macroBoundsOf,
  normalizePathPattern,
  pointInBbox,
  resolveTargetPanes,
  type FloorplanCommandHost,
} from './engineTypesAndMatchers'
import i18n from '@/lib/i18n'

export type ViewCellsAndColoringActionType =
  | 'cells.set_filter'
  | 'cells.select'
  | 'cells.clear_highlight'
  | 'color.apply'
  | 'color.clear'
  | 'color.manage'

export type ViewCellsAndColoringAction = Extract<FloorplanAction, { type: ViewCellsAndColoringActionType }>

const CELLS_AND_COLORING_TYPES: ReadonlySet<FloorplanAction['type']> = new Set<ViewCellsAndColoringActionType>([
  'cells.set_filter',
  'cells.select',
  'cells.clear_highlight',
  'color.apply',
  'color.clear',
  'color.manage',
])

export function isViewCellsAndColoringAction(action: FloorplanAction): action is ViewCellsAndColoringAction {
  return CELLS_AND_COLORING_TYPES.has(action.type)
}

export async function executeViewCellsAndColoringAction(
  host: FloorplanCommandHost,
  action: ViewCellsAndColoringAction,
  record: (ok: boolean, detail: string) => void,
): Promise<void> {
  switch (action.type) {
    case 'cells.set_filter': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        if (p.setCellKindFilter) {
          p.setCellKindFilter(action.kind)
          cnt++
        }
      }
      record(cnt > 0, i18n.t('셀 종류 필터 → {{kind}}', { kind: action.kind.toUpperCase() }))
      return
    }

    case 'cells.select': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        return
      }
      if (action.mode === 'clear') {
        pane.setSelectedModules?.([])
        const res = pane.canvasHandle.controlCellsSelection({ mode: 'clear', selectMode: action.selectMode })
        record(res.ok, i18n.t('셀·모듈 선택 해제'))
        return
      }
      const isModuleScope = action.scope === 'module' || Boolean(action.modules?.length || action.allTopModules)
      if (isModuleScope) {
        const matchedPaths: string[] = []
        const bboxes: [number, number, number, number][] = []
        const seen = new Set<string>()
        const pushHit = (path: string, bbox?: [number, number, number, number]) => {
          if (seen.has(path)) return
          seen.add(path)
          matchedPaths.push(path)
          if (bbox) bboxes.push(bbox)
        }
        if (action.allTopModules) {
          if (pane.cellPackStore) {
            const d1 = pane.cellPackStore.treeRoots.filter(r => r.node.depth === 1)
            const roots = d1.length ? d1 : pane.cellPackStore.treeRoots
            for (const r of roots) {
              const anc = pane.cellPackStore.anchorForPath(r.node.path)
              pushHit(r.node.path, anc?.bbox)
            }
          } else if (pane.scene?.module_regions?.length) {
            for (const mr of pane.scene.module_regions.slice(0, 16)) {
              pushHit(mr.hier_path, [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y])
            }
          }
        } else {
          const pats = action.modules?.length
            ? action.modules
            : (action.names?.length ? action.names : (action.pattern ? [action.pattern] : []))
          for (const pat of pats) {
            for (const h of findMatchingModulePaths(pane, [pat])) {
              pushHit(h.path, h.bbox)
            }
          }
        }
        if (!matchedPaths.length) {
          record(false, i18n.t('조건과 일치하는 모듈(Instance 계층)을 찾지 못했습니다.'))
          return
        }
        const nextSelected = action.mode === 'add'
          ? Array.from(new Set([...(pane.selectedModules || []), ...matchedPaths]))
          : matchedPaths
        pane.canvasHandle.controlCellsSelection({ mode: 'clear' })
        pane.setSelectedModules?.(nextSelected)
        if (action.focus && bboxes.length > 0) {
          let x0 = Infinity
          let y0 = Infinity
          let x1 = -Infinity
          let y1 = -Infinity
          for (const b of bboxes) {
            if (b[0] < x0) x0 = b[0]
            if (b[1] < y0) y0 = b[1]
            if (b[2] > x1) x1 = b[2]
            if (b[3] > y1) y1 = b[3]
          }
          if (Number.isFinite(x0) && x1 > x0 && y1 > y0) {
            pane.canvasHandle.focusBbox([x0, y0, x1, y1], 0.22)
          }
        }
        record(true, i18n.t('모듈 {{count}}개 선택', { count: nextSelected.length }))
        return
      }
      const entries: ResolvedCellNameEntry[] = []
      const nameStore = pane.cellNamePackStore
      const limit = clamp(action.limit ?? 50, 1, 200)
      if (nameStore) {
        const kindFilter: CellKindFilter = action.cellType === 'normal'
          ? 'std'
          : (action.cellType === 'ff' || action.cellType === 'lat' || action.cellType === 'seq' ? action.cellType : 'all')
        if (action.names?.length) {
          for (const nm of action.names) {
            const hits = await nameStore.searchCells(nm, { limit: 12, kindFilter })
            const exact = hits.items.find(h => h.fullPath.toLowerCase() === nm.toLowerCase()) || hits.items[0]
            if (exact && !entries.some(e => e.fullPath === exact.fullPath)) entries.push(exact)
            if (entries.length >= limit) break
          }
        } else if (action.pattern || action.bbox || action.cellType) {
          const queryStr = (action.pattern || '').replace(/^\*+|\*+$/g, '')
          const hits = await nameStore.searchCells(queryStr, { limit: Math.min(500, limit * 3), kindFilter })
          const matcher = action.pattern ? compileWildcardMatcher(action.pattern) : null
          for (const h of hits.items) {
            if (matcher && !matcher(h.fullPath)) continue
            if (action.bbox && !pointInBbox(h.x, h.y, action.bbox)) continue
            entries.push(h)
            if (entries.length >= limit) break
          }
        }
      }
      if (!entries.length && (action.names?.length || action.pattern || action.bbox)) {
        record(false, i18n.t('조건과 일치하는 표준셀을 찾지 못했습니다 (DAFPNAME 필요).'))
        return
      }
      pane.setSelectedModules?.([])
      const res = pane.canvasHandle.controlCellsSelection({
        mode: action.mode || 'replace',
        entries,
        focus: action.focus,
        selectMode: action.selectMode,
      })
      record(res.ok, res.detail)
      return
    }

    case 'cells.clear_highlight': {
      const targets = resolveTargetPanes(host, action.pane)
      for (const p of targets) {
        p.setHighlightedCell?.(null)
        p.setSelectedModules?.([])
        p.canvasHandle?.controlCellsSelection({ mode: 'clear' })
      }
      record(targets.length > 0, i18n.t('셀·모듈 강조 및 선택 해제'))
      return
    }

    /* ── A3. Unified Coloring & Group Management ── */
    case 'color.apply': {
      const fillTag = action.fillStyle === 'fill' ? ` ${i18n.t('[채우기]')}` : action.fillStyle === 'outline' ? ` ${i18n.t('[윤곽선]')}` : ''
      const fillOverride = action.fillStyle ? { fillStyle: action.fillStyle } : {}

      // 1) Color all top-level modules
      if (action.target === 'all_modules') {
        const targets = resolveTargetPanes(host, action.pane)
        let cnt = 0
        for (const p of targets) {
          if (p.cellPackStore) {
            const depth1 = p.cellPackStore.treeRoots.filter(r => r.node.depth === 1)
            const roots = depth1.length ? depth1 : p.cellPackStore.treeRoots
            if (roots.length) {
              p.setModuleLayers(roots.map((r, idx) => ({
                path: r.node.path,
                color: MODULE_PALETTE[idx % MODULE_PALETTE.length],
                ...fillOverride,
              })))
              p.setSelectedModule('')
              cnt++
            }
          } else if (p.scene?.module_regions?.length) {
            p.setModuleLayers(p.scene.module_regions.slice(0, 16).map((mr, idx) => ({
              path: mr.hier_path,
              color: MODULE_PALETTE[idx % MODULE_PALETTE.length],
              ...fillOverride,
            })))
            p.setSelectedModule('')
            cnt++
          }
        }
        record(cnt > 0, i18n.t('최상위 모듈 전체 색칠 ({{count}}개 창){{fillTag}}', { count: cnt, fillTag }))
        return
      }

      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.scene) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        return
      }

      // 2) Paint currently selected target(s): unified across Modules, Hard Macros, and Individual STD-cells
      if (action.target === 'selected') {
        const selMods = pane.selectedModules || []
        const selMacros = pane.isPrimary && host.selectedSet.size > 0
          ? Array.from(host.selectedSet)
          : (pane.selectedInst ? [pane.selectedInst] : [])
        const baseLayers = action.clearPrevious ? [] : pane.moduleLayers
        if (selMods.length > 0) {
          const paintColor = action.color || MODULE_PALETTE[0]
          pane.setModuleLayers(
            paintModulePaths(baseLayers, selMods, paintColor, {
              distinctColors: action.distinctColors,
              fillStyle: action.fillStyle,
            }),
          )
          if (action.focusFirst && pane.canvasHandle) {
            const firstAnc = pane.cellPackStore?.anchorForPath(selMods[0])
            const firstHt = pane.cellNamePackStore?.hierTree
            const firstHid = !firstAnc && firstHt ? firstHt.findIdByPath(selMods[0]) : -1
            const firstMr = pane.scene?.module_regions.find(r => r.hier_path === selMods[0])
            const b: [number, number, number, number] | undefined =
              firstAnc?.bbox
              || (firstHt && firstHid >= 0 ? firstHt.getBboxUm(firstHid) : undefined)
              || (firstMr ? [firstMr.p10_x, firstMr.p10_y, firstMr.p90_x, firstMr.p90_y] : undefined)
            if (b) pane.canvasHandle.focusBbox(b, 0.22)
          }
          record(true, i18n.t('선택 모듈 {{count}}개 색칠{{paintColor}}{{fillTag}}', { count: selMods.length, paintColor: action.distinctColors ? ` ${i18n.t('(개별 색)')}` : ` (${paintColor})`, fillTag }))
          return
        }
        if (!pane.canvasHandle) {
          record(false, i18n.t('대상 캔버스 없음'))
          return
        }
        const aux = pane.canvasHandle.getCanvasAuxState()
        if (aux.selectedCellsCount > 0) {
          if (action.clearPrevious) {
            pane.canvasHandle.controlCellsPaint({ action: 'clear_all' })
          }
          const res = pane.canvasHandle.controlCellsPaint({
            action: 'paint',
            color: action.color,
            fillStyle: action.fillStyle,
            focus: action.focusFirst,
          })
          record(res.ok, res.detail)
          return
        }
        if (selMacros.length > 0) {
          const paintColor = action.color || MODULE_PALETTE[0]
          pane.setModuleLayers(
            paintModulePaths(baseLayers, selMacros, paintColor, {
              distinctColors: action.distinctColors,
              fillStyle: action.fillStyle,
              isMacro: true,
            }),
          )
          record(true, i18n.t('선택 매크로 {{count}}개 색칠{{paintColor}}{{fillTag}}', { count: selMacros.length, paintColor: action.distinctColors ? ` ${i18n.t('(개별 색)')}` : ` (${paintColor})`, fillTag }))
          return
        }
        record(false, i18n.t('색칠할 선택 대상(모듈·매크로·셀)이 없습니다. 먼저 대상을 선택하거나 color.apply에 패턴/조건을 지정하세요.'))
        return
      }

      // Helper: resolve and paint individual STD-cells via DAFPNAME + 2D overlay
      const paintIndividualStdCells = async (
        patterns: string[],
        kindFilter: CellKindFilter,
        bbox?: [number, number, number, number],
      ): Promise<{ matched: number; ok: boolean; detail: string }> => {
        if (!pane.canvasHandle) return { matched: 0, ok: false, detail: i18n.t('대상 캔버스 없음') }
        const nameStore = pane.cellNamePackStore
        if (!nameStore) return { matched: 0, ok: false, detail: i18n.t('표준셀 이름 팩(DAFPNAME)이 로드되지 않았습니다.') }
        const limit = clamp(action.limit ?? 50, 1, 200)
        const entries: ResolvedCellNameEntry[] = []
        const seen = new Set<string>()
        const pushEntry = (e: ResolvedCellNameEntry) => {
          if (seen.has(e.fullPath) || entries.length >= limit) return
          seen.add(e.fullPath)
          entries.push(e)
        }
        if (patterns.length > 0) {
          for (const pat of patterns) {
            const cleanQ = pat.replace(/^\*+|\*+$/g, '')
            const hasWildcard = pat.includes('*') || pat.includes('?')
            const hits = await nameStore.searchCells(cleanQ, { limit: hasWildcard ? Math.min(500, limit * 3) : 16, kindFilter })
            const matcher = hasWildcard ? compileWildcardMatcher(pat) : null
            if (!hasWildcard) {
              const exact = hits.items.find(h => h.fullPath.toLowerCase() === pat.toLowerCase())
              if (exact && (!bbox || pointInBbox(exact.x, exact.y, bbox))) {
                pushEntry(exact)
                continue
              }
            }
            for (const h of hits.items) {
              if (matcher && !matcher(h.fullPath)) continue
              if (bbox && !pointInBbox(h.x, h.y, bbox)) continue
              pushEntry(h)
              if (entries.length >= limit) break
            }
            if (entries.length >= limit) break
          }
        } else {
          const hits = await nameStore.searchCells('', { limit: Math.min(500, limit * 3), kindFilter })
          for (const h of hits.items) {
            if (bbox && !pointInBbox(h.x, h.y, bbox)) continue
            pushEntry(h)
            if (entries.length >= limit) break
          }
        }
        if (!entries.length) return { matched: 0, ok: false, detail: i18n.t('조건과 일치하는 표준셀을 찾지 못했습니다.') }
        if (action.clearPrevious) {
          pane.canvasHandle.controlCellsPaint({ action: 'clear_all' })
        }
        pane.canvasHandle.controlCellsSelection({ mode: 'replace', entries, focus: false })
        const paintColor = action.color || MODULE_PALETTE[0]
        const res = pane.canvasHandle.controlCellsPaint({
          action: 'paint',
          color: paintColor,
          fillStyle: action.fillStyle,
          focus: action.focusFirst,
        })
        return { matched: entries.length, ok: res.ok, detail: res.detail }
      }

      const rawPatterns = action.patterns?.length ? action.patterns : (action.module ? [action.module] : [])

      // 3) Explicit individual STD-cell target (cell / ff / lat / seq / std)
      if (action.target === 'cell' || action.target === 'ff' || action.target === 'lat' || action.target === 'seq' || action.target === 'std') {
        const kf: CellKindFilter = action.target === 'cell' ? 'all' : action.target
        const res = await paintIndividualStdCells(rawPatterns, kf, action.bbox)
        record(res.ok, res.detail)
        return
      }

      const allMacros = getEffectiveMacrosForPane(host, pane)
      const macroKindFilter: MacroHighlightKind | undefined =
        action.target === 'macro' || action.target === 'sram' || action.target === 'non_sram' || action.target === 'all'
          ? action.target
          : undefined
      const isMacroTarget = macroKindFilter !== undefined
      const hasMacroOnlyFilter = Boolean(isMacroTarget || action.master || action.bistGroup)
      const hasSpatialOnlyFilter = Boolean((action.side || action.bbox) && !rawPatterns.length && action.target !== 'module')

      let moduleHits: { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }[] = []
      const macroHitMap = new Map<string, EffectiveMacroBox>()

      if (hasMacroOnlyFilter || hasSpatialOnlyFilter) {
        for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
          patterns: action.patterns,
          kind: macroKindFilter,
          side: action.side,
          bbox: action.bbox,
          master: action.master,
          bistGroup: action.bistGroup,
          module: action.module,
        }).slice(0, 500)) {
          macroHitMap.set(m.inst_name, m)
        }
      } else if (action.target === 'module') {
        const collectedModules = new Map<string, { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }>()
        for (const pat of rawPatterns) {
          for (const h of findMatchingModulePaths(pane, [pat])) {
            collectedModules.set(h.path, h)
          }
        }
        moduleHits = deduplicateAncestorPaths(Array.from(collectedModules.values()))
          .sort((a, b) => b.areaUm2 - a.areaUm2 || b.cellCount - a.cellCount)
          .slice(0, 32)
      } else {
        // target === 'auto' (or omitted): exact macro -> module hierarchy -> macro wildcard -> individual std-cell fallback
        const exactMacroByLower = new Map(allMacros.map(m => [normalizePathPattern(m.inst_name).toLowerCase(), m]))
        const nonExactPatterns: string[] = []
        for (const pat of rawPatterns) {
          const exactM = exactMacroByLower.get(normalizePathPattern(pat).toLowerCase())
          if (exactM) {
            macroHitMap.set(exactM.inst_name, exactM)
          } else {
            nonExactPatterns.push(pat)
          }
        }
        if (nonExactPatterns.length > 0) {
          const unmatchedForMacro: string[] = []
          const collectedModules = new Map<string, { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }>()
          for (const pat of nonExactPatterns) {
            const patMods = findMatchingModulePaths(pane, [pat])
            if (patMods.length > 0) {
              for (const h of patMods) collectedModules.set(h.path, h)
            } else {
              unmatchedForMacro.push(pat)
            }
          }
          moduleHits = deduplicateAncestorPaths(Array.from(collectedModules.values()))
            .sort((a, b) => b.areaUm2 - a.areaUm2 || b.cellCount - a.cellCount)
            .slice(0, 32)
          if (unmatchedForMacro.length > 0) {
            for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
              patterns: unmatchedForMacro,
              side: action.side,
              bbox: action.bbox,
            }).slice(0, 500)) {
              macroHitMap.set(m.inst_name, m)
            }
          }
        }
      }

      const macroHits = Array.from(macroHitMap.values())

      // Auto fallback to individual STD-cell paint when no macro/module matched
      if (!moduleHits.length && !macroHits.length && !hasMacroOnlyFilter && action.target !== 'module' && pane.cellNamePackStore && (rawPatterns.length > 0 || action.bbox)) {
        const cellRes = await paintIndividualStdCells(rawPatterns, 'all', action.bbox)
        if (cellRes.matched > 0) {
          record(cellRes.ok, cellRes.detail)
          return
        }
      }

      if (!moduleHits.length && !macroHits.length) {
        const conds = [
          action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
          action.target && action.target !== 'auto' && action.target !== 'all' ? action.target.toUpperCase() : '',
          action.master ? `master=${action.master}` : '',
          rawPatterns.length ? rawPatterns.slice(0, 3).join(', ') : '',
        ].filter(Boolean).join(' · ')
        record(false, i18n.t('조건({{conds}})과 일치하는 매크로·모듈 또는 셀이 없습니다.', { conds: conds || i18n.t('전체') }))
        return
      }

      const base = action.clearPrevious ? [] : [...pane.moduleLayers]
      const replacePaths = new Set([...moduleHits.map(h => h.path), ...macroHits.map(m => m.inst_name)])
      const nextLayers = base.filter(l => !replacePaths.has(l.path))
      const used = new Set(nextLayers.map(l => l.color))
      const sharedColor = action.color || MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[nextLayers.length % MODULE_PALETTE.length]
      const explicitGroup = Boolean(action.groupName)
      const gid = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`

      let ci = nextLayers.length
      for (const h of moduleHits) {
        nextLayers.push({
          path: h.path,
          color: explicitGroup ? sharedColor : (action.color || MODULE_PALETTE[ci % MODULE_PALETTE.length]),
          ...(explicitGroup ? { groupId: gid, groupName: action.groupName } : {}),
          ...(rawPatterns[0] ? { matchPattern: rawPatterns[0] } : {}),
          ...fillOverride,
        })
        ci++
      }

      if (macroHits.length > 0) {
        const macColor = explicitGroup
          ? sharedColor
          : (action.color || MODULE_PALETTE.find(c => !new Set(nextLayers.map(l => l.color)).has(c)) || MODULE_PALETTE[ci % MODULE_PALETTE.length])
        const kindLabel = action.target === 'sram'
          ? 'SRAM'
          : action.target === 'non_sram'
            ? i18n.t('비-SRAM 매크로')
            : i18n.t('매크로')
        const defaultMacGroup = [
          action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
          kindLabel,
          action.master || action.bistGroup || action.module || (!action.side && rawPatterns.length === 1 ? rawPatterns[0] : ''),
        ].filter(Boolean).join(' ') || i18n.t('선택 매크로')
        const macGroupName = action.groupName || defaultMacGroup
        const macGid = explicitGroup ? gid : `grp_mac_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
        const shouldGroupMacros = !action.distinctColors && (explicitGroup || macroHits.length > 1 || hasMacroOnlyFilter || hasSpatialOnlyFilter)
        macroHits.forEach((m, idx) => {
          nextLayers.push({
            path: m.inst_name,
            color: action.distinctColors ? MODULE_PALETTE[(ci + idx) % MODULE_PALETTE.length] : macColor,
            isMacro: true,
            ...(shouldGroupMacros ? { groupId: macGid, groupName: macGroupName } : {}),
            ...(rawPatterns[0] ? { matchPattern: rawPatterns[0] } : {}),
            ...fillOverride,
          })
        })
      }

      pane.setModuleLayers(nextLayers)

      if (action.focusFirst && pane.canvasHandle) {
        if (moduleHits[0]?.bbox) {
          pane.canvasHandle.focusBbox(moduleHits[0].bbox, 0.25)
        } else if (macroHits.length > 0) {
          let minX = Infinity
          let minY = Infinity
          let maxX = -Infinity
          let maxY = -Infinity
          for (const m of macroHits) {
            const b = macroBoundsOf(m)
            if (b[0] < minX) minX = b[0]
            if (b[1] < minY) minY = b[1]
            if (b[2] > maxX) maxX = b[2]
            if (b[3] > maxY) maxY = b[3]
          }
          if (Number.isFinite(minX)) pane.canvasHandle.focusBbox([minX, minY, maxX, maxY], 0.2)
        }
      }

      const summaryParts: string[] = []
      if (moduleHits.length > 0) summaryParts.push(i18n.t('모듈 {{count}}개', { count: moduleHits.length }))
      if (macroHits.length > 0) summaryParts.push(i18n.t('매크로 {{count}}개', { count: macroHits.length }))
      const groupPrefix = action.groupName ? `'${action.groupName}' (` : ''
      const groupSuffix = action.groupName ? ')' : ''
      record(true, i18n.t('{{groupPrefix}}{{summaryParts}}{{groupSuffix}} 색칠{{fillTag}}', { groupPrefix, summaryParts: summaryParts.join(' · '), groupSuffix, fillTag }))
      return
    }

    case 'color.clear': {
      const scope = action.scope || 'all'
      const targets = resolveTargetPanes(host, action.pane)
      if (scope === 'selected') {
        const pane = targets[0]
        if (!pane) {
          record(false, i18n.t('대상 창 없음'))
          return
        }
        const selMods = pane.selectedModules || []
        if (selMods.length > 0) {
          pane.setModuleLayers(unpaintModulePaths(pane.moduleLayers, selMods))
          record(true, i18n.t('선택 모듈 {{count}}개 색칠 해제', { count: selMods.length }))
          return
        }
        const aux = pane.canvasHandle?.getCanvasAuxState()
        if (pane.canvasHandle && aux && aux.selectedCellsCount > 0) {
          const res = pane.canvasHandle.controlCellsPaint({ action: 'unpaint' })
          record(res.ok, res.detail)
          return
        }
        const selMacros = pane.isPrimary && host.selectedSet.size > 0
          ? Array.from(host.selectedSet)
          : (pane.selectedInst ? [pane.selectedInst] : [])
        if (selMacros.length > 0) {
          pane.setModuleLayers(unpaintModulePaths(pane.moduleLayers, selMacros))
          record(true, i18n.t('선택 매크로 {{count}}개 색칠 해제', { count: selMacros.length }))
          return
        }
        record(false, i18n.t('색칠을 해제할 선택 대상(모듈·매크로·셀)이 없습니다.'))
        return
      }
      if (scope === 'color') {
        const targetColor = (action.color || '').trim().toLowerCase()
        if (!targetColor) {
          record(false, i18n.t('해제할 색상이 필요합니다.'))
          return
        }
        for (const p of targets) {
          p.setModuleLayers(p.moduleLayers.filter(l => l.color.trim().toLowerCase() !== targetColor))
          p.canvasHandle?.controlCellsPaint({ action: 'clear_color', color: action.color })
        }
        record(targets.length > 0, i18n.t('색상({{color}}) 색칠 해제', { color: action.color }))
        return
      }
      for (const p of targets) {
        if (scope === 'all' || scope === 'modules') {
          p.setModuleLayers([])
          p.setSelectedModule('')
        }
        if (scope === 'all' || scope === 'cells') {
          p.canvasHandle?.controlCellsPaint({ action: 'clear_all' })
        }
      }
      const detail = scope === 'modules'
        ? i18n.t('모듈·매크로 색칠 초기화')
        : scope === 'cells'
          ? i18n.t('개별 셀 색칠 초기화')
          : i18n.t('모든 색칠 초기화')
      record(targets.length > 0, detail)
      return
    }

    case 'color.manage': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane) {
        record(false, i18n.t('대상 창 없음'))
        return
      }
      if (action.operation === 'select_color' || action.operation === 'focus_selected') {
        if (!pane.canvasHandle) {
          record(false, i18n.t('대상 캔버스 없음'))
          return
        }
        if (action.operation === 'select_color' && action.color) {
          const { modules, macros } = selectModulePathsByColor(pane.moduleLayers, action.color)
          if (modules.length > 0) {
            pane.canvasHandle.controlCellsSelection({ mode: 'clear' })
            pane.setSelectedModules?.(modules)
            if (action.focus) {
              const firstAnc = pane.cellPackStore?.anchorForPath(modules[0])
              const firstMr = pane.scene?.module_regions.find(r => r.hier_path === modules[0])
              const b: [number, number, number, number] | undefined = firstAnc?.bbox || (firstMr ? [firstMr.p10_x, firstMr.p10_y, firstMr.p90_x, firstMr.p90_y] : undefined)
              if (b) pane.canvasHandle.focusBbox(b, 0.22)
            }
            record(true, i18n.t('색상({{color}}) 모듈 {{count}}개 선택', { color: action.color, count: modules.length }))
            return
          }
          if (macros.length > 0) {
            pane.canvasHandle.controlCellsSelection({ mode: 'clear' })
            pane.setSelectedModules?.([])
            if (pane.isPrimary) host.setSelectedSet(new Set(macros))
            pane.setSelectedInst(macros[0])
            record(true, i18n.t('색상({{color}}) 매크로 {{count}}개 선택', { color: action.color, count: macros.length }))
            return
          }
        }
        if (action.operation === 'focus_selected') {
          const selMods = pane.selectedModules || []
          if (selMods.length > 0) {
            let x0 = Infinity
            let y0 = Infinity
            let x1 = -Infinity
            let y1 = -Infinity
            for (const p of selMods) {
              const mr = pane.scene?.module_regions.find(r => r.hier_path === p)
              const b: [number, number, number, number] | undefined = pane.cellPackStore?.anchorForPath(p)?.bbox || (mr ? [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y] : undefined)
              if (!b) continue
              if (b[0] < x0) x0 = b[0]
              if (b[1] < y0) y0 = b[1]
              if (b[2] > x1) x1 = b[2]
              if (b[3] > y1) y1 = b[3]
            }
            if (Number.isFinite(x0) && x1 > x0 && y1 > y0) {
              pane.canvasHandle.focusBbox([x0, y0, x1, y1], 0.22)
              record(true, i18n.t('선택 모듈 {{count}}개 포커스', { count: selMods.length }))
              return
            }
          }
        }
        const res = pane.canvasHandle.controlCellsPaint({
          action: action.operation,
          color: action.color,
          focus: action.focus,
        })
        record(res.ok, res.detail)
        return
      }
      if (action.operation === 'reset_offsets') {
        pane.canvasHandle?.resetFlowOffsets()
        record(true, i18n.t('모듈·그룹 라벨/흐름선 위치 초기화'))
        return
      }
      const targetStr = (action.target || '').trim()
      // The title of a Mermaid subgraph stands for every block in it, except when renaming.
      const inSubgraph = new Set(targetStr && action.operation !== 'rename' && host.mermaidSource && pane.isPrimary
        ? subgraphGroups(parseMermaidDataPath(host.mermaidSource))
          .filter(sg => sg.title.toLowerCase() === targetStr.toLowerCase()).flatMap(sg => sg.groupIds)
        : [])
      if (action.operation === 'set_style') {
        if (!action.fillStyle) {
          record(false, i18n.t('적용할 스타일(outline 또는 fill)이 필요합니다.'))
          return
        }
        if (!pane.moduleLayers.length) {
          record(false, i18n.t('스타일을 변경할 색칠 레이어가 없습니다.'))
          return
        }
        const applyAll = !targetStr || targetStr === '*' || targetStr.toLowerCase() === 'all' || targetStr === '전체'
        const m = applyAll ? null : compileWildcardMatcher(targetStr)
        const matchesStyle = (l: ModuleLayer) => applyAll
          || l.path.toLowerCase() === targetStr.toLowerCase()
          || (l.groupName && l.groupName.toLowerCase() === targetStr.toLowerCase())
          || (l.groupId && (l.groupId === targetStr || inSubgraph.has(l.groupId)))
          || Boolean(m && (m(l.path) || (l.groupName && m(l.groupName))))
        const matchedCount = pane.moduleLayers.filter(matchesStyle).length
        if (!matchedCount) {
          record(false, i18n.t('대상 \'{{targetStr}}\'을 찾지 못했습니다.', { targetStr }))
          return
        }
        pane.setModuleLayers(pane.moduleLayers.map(l => (matchesStyle(l) ? { ...l, fillStyle: action.fillStyle } : l)))
        record(true, i18n.t('{{targetStr}} 스타일 → {{fillStyle}}', { targetStr: applyAll ? i18n.t('전체 색칠 레이어') : `'${targetStr}'`, fillStyle: action.fillStyle === 'fill' ? i18n.t('전체 채우기') : i18n.t('윤곽선만') }))
        return
      }
      if (!targetStr) {
        record(false, i18n.t('대상 모듈 또는 그룹 이름이 필요합니다.'))
        return
      }
      const m = compileWildcardMatcher(targetStr)
      const matchesLayer = (l: ModuleLayer) =>
        l.path.toLowerCase() === targetStr.toLowerCase()
        || (l.groupName && l.groupName.toLowerCase() === targetStr.toLowerCase())
        || (l.groupId && (l.groupId === targetStr || inSubgraph.has(l.groupId)))
        || m(l.path)
        || Boolean(l.groupName && m(l.groupName))
      const matchedCount = pane.moduleLayers.filter(matchesLayer).length
      if (!matchedCount) {
        record(false, i18n.t('모듈 또는 그룹 \'{{targetStr}}\'을 찾지 못했습니다.', { targetStr }))
        return
      }
      if (action.operation === 'remove') {
        pane.setModuleLayers(pane.moduleLayers.filter(l => !matchesLayer(l)))
        record(true, i18n.t('\'{{targetStr}}\' ({{count}}개 레이어) 제거', { targetStr, count: matchedCount }))
      } else if (action.operation === 'recolor') {
        const color = action.color || MODULE_PALETTE[0]
        pane.setModuleLayers(pane.moduleLayers.map(l => (matchesLayer(l) ? { ...l, color } : l)))
        record(true, i18n.t('\'{{targetStr}}\' 색상 → {{color}}', { targetStr, color }))
      } else if (action.operation === 'rename') {
        const newName = (action.newName || '').trim()
        if (!newName) {
          record(false, i18n.t('새 그룹 이름이 필요합니다.'))
          return
        }
        const gid = `grp_${Date.now().toString(36)}`
        pane.setModuleLayers(pane.moduleLayers.map(l => (matchesLayer(l) ? { ...l, groupId: l.groupId || gid, groupName: newName } : l)))
        record(true, i18n.t('\'{{targetStr}}\' 이름 → \'{{newName}}\'', { targetStr, newName }))
      } else if (action.operation === 'ungroup') {
        pane.setModuleLayers(pane.moduleLayers.map(l => {
          if (!matchesLayer(l)) return l
          const rest = { ...l }
          delete rest.groupId
          delete rest.groupName
          return rest
        }))
        record(true, i18n.t('\'{{targetStr}}\' 그룹 해제', { targetStr }))
      }
      return
    }

    default: {
      const exhaustive: never = action
      void exhaustive
    }
  }
}
