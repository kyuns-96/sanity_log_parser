import { useDeferredValue, useMemo, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, Crosshair, Gauge, LoaderCircle, Search, X } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import type { CellTreeNode } from '../cellPack'
import type { EffectiveMacroBox } from '../floorplanApi'
import { InstanceUtilPanel } from '../InstanceUtilPanel'
import type { ModuleLayer } from '../moduleContours'
import { clickModuleWithAutoColor, selectModulesDistinctAutoColor, unpaintModulePaths } from '../paintHelpers'
import {
  PMK_KIND_META,
  PMK_KIND_ORDER,
  type PmkKind,
  type PmkViewState,
} from '../pmkPack'
import { fmtAreaUm2, HierPathText, KIND_LABELS, SelectedModulesPaintBar } from './InspectorPrimitives'
import type { FloorplanInspectorProps, OpenCopyMenuFn, SandboxEvaluation } from './inspectorTypes'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export function InspectorLayoutHierarchySection({
  inspectorProps,
  hierSep,
  cellNameSep,
  liveSandbox,
  moduleLayerByPath,
  treeQuery,
  onTreeQueryChange,
  treeSearchLimit,
  onTreeSearchLimitChange,
  expandedChildLimits,
  onExpandedChildLimitsChange,
  expandedNodes,
  onExpandedNodesChange,
  pmkQuery,
  onPmkQueryChange,
  focusBboxOnCanvas,
  focusMacroOnCanvas,
  onHandoffQueryToCellSearch,
  openCopyMenu,
}: {
  inspectorProps: FloorplanInspectorProps
  hierSep: string
  cellNameSep: string
  liveSandbox: SandboxEvaluation | null
  moduleLayerByPath: Map<string, ModuleLayer>
  treeQuery: string
  onTreeQueryChange: (next: string) => void
  treeSearchLimit: number
  onTreeSearchLimitChange: (updater: (prev: number) => number) => void
  expandedChildLimits: Record<string, number>
  onExpandedChildLimitsChange: (updater: (prev: Record<string, number>) => Record<string, number>) => void
  expandedNodes: Set<string>
  onExpandedNodesChange: (updater: (prev: Set<string>) => Set<string>) => void
  pmkQuery: string
  onPmkQueryChange: (next: string) => void
  focusBboxOnCanvas: (bbox: [number, number, number, number], pad?: number) => void
  focusMacroOnCanvas: (m: EffectiveMacroBox, toggle?: boolean) => void
  onHandoffQueryToCellSearch: (rawQuery: string) => void
  openCopyMenu: OpenCopyMenuFn
}) {
  const { t } = useTranslation()
  const {
    scene,
    isTop,
    cellPackStore = null,
    cellPackLoading = false,
    cellNamePackStore = null,
    cellKindFilter = 'all',
    onCellKindFilterChange,
    selectedInst,
    selectedSet,
    selectedModule,
    selectedModules = [],
    onSelectedModulesChange,
    onFocusModule,
    moduleLayers,
    onModuleLayersChange,
    onToggleModuleLayer,
    onClearModuleLayers,
    onToggleAllInstances,
    pmkPackStore = null,
    pmkPackSummary = null,
    pmkPackLoading = false,
    pmkView,
    onPmkViewChange,
    instanceUtilPath = null,
    instanceUtilResult = null,
    instanceUtilOptions,
    onInspectInstanceUtil,
    onInstanceUtilOptionsChange,
    selectedInstanceClusterId = null,
    onSelectInstanceCluster,
    showInstanceTerritory = false,
    onShowInstanceTerritoryChange,
    showInstanceOutliers = false,
    onShowInstanceOutliersChange,
    onFocusScanBbox,
    onFocusUtilBbox,
    onFocusUtilPoint,
    onPinClusterAsUtilProbe,
    onFocusCtsPoint,
  } = inspectorProps

  const hasBboxFocusTarget = Boolean(onFocusScanBbox || onFocusUtilBbox)
  const deferredTreeQuery = useDeferredValue(treeQuery)
  const deferredPmkQuery = useDeferredValue(pmkQuery)

  const selectedModuleSet = useMemo(() => new Set(selectedModules), [selectedModules])

  const selectedModPaintStats = useMemo(() => {
    let anyPainted = false
    let uniformColor: string | null = null
    let init = false
    for (const p of selectedModules) {
      const l = moduleLayerByPath.get(p)
      if (l) {
        anyPainted = true
        const c = l.color.toLowerCase()
        if (!init) {
          uniformColor = c
          init = true
        } else if (uniformColor !== c) {
          uniformColor = null
        }
      } else {
        uniformColor = null
        init = true
      }
    }
    return { anyPainted, uniformColor }
  }, [selectedModules, moduleLayerByPath])

  const topLevelModulePaths = useMemo(() => {
    if (cellPackStore) {
      const d1 = cellPackStore.treeRoots.filter(r => r.node.depth === 1)
      const roots = d1.length ? d1 : cellPackStore.treeRoots
      return roots.map(r => r.node.path)
    }
    return (scene?.module_regions || []).slice(0, 16).map(mr => mr.hier_path)
  }, [cellPackStore, scene?.module_regions])

  const handleToggleModuleSelection = (path: string, isolate = false) => {
    if (!onModuleLayersChange || !onSelectedModulesChange) {
      onToggleModuleLayer(path)
      return
    }
    const { nextLayers, nextSelected } = clickModuleWithAutoColor(moduleLayers, path, { isolate })
    onModuleLayersChange(nextLayers)
    onSelectedModulesChange(nextSelected)
  }

  const handleToggleModuleCheckbox = (path: string) => {
    if (onSelectedModulesChange && moduleLayerByPath.has(path) && !selectedModuleSet.has(path)) {
      onSelectedModulesChange([...selectedModules, path])
      return
    }
    handleToggleModuleSelection(path, false)
  }

  const focusTreeModuleOnCanvas = (modPath: string) => {
    if (!moduleLayerByPath.has(modPath)) {
      onToggleModuleLayer(modPath)
    } else {
      onFocusModule?.(modPath)
    }
    const anchor = cellPackStore?.anchorForPath(modPath)
    if (anchor?.bbox) {
      focusBboxOnCanvas(anchor.bbox, 0.25)
      return
    }
    const ht = cellNamePackStore?.hierTree
    if (ht) {
      const hid = ht.findIdByPath(modPath)
      if (hid >= 0) {
        focusBboxOnCanvas(ht.getBboxUm(hid), 0.25)
        return
      }
    }
    const deep = cellNamePackStore?.getDeepModuleCells(modPath)
    if (deep && deep.count > 0) {
      focusBboxOnCanvas(deep.bboxUm, 0.25)
      return
    }
    const mr = scene?.module_regions.find(r => r.hier_path === modPath)
    if (mr) focusBboxOnCanvas([mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y], 0.25)
  }

  const flatCellTreeNodes = useMemo(() => {
    if (!cellPackStore) {
      return [] as {
        node: CellTreeNode['node']
        pathLower: string
        nameLower: string
        subtreeCellCount: number
        subtreeAreaUm2: number
      }[]
    }
    const out: {
      node: CellTreeNode['node']
      pathLower: string
      nameLower: string
      subtreeCellCount: number
      subtreeAreaUm2: number
    }[] = []
    const walk = (nodes: CellTreeNode[]) => {
      for (let i = 0; i < nodes.length; i++) {
        const t = nodes[i]
        out.push({
          node: t.node,
          pathLower: t.node.path.toLowerCase(),
          nameLower: t.node.name.toLowerCase(),
          subtreeCellCount: t.subtreeCellCount,
          subtreeAreaUm2: t.subtreeAreaUm2,
        })
        if (t.children.length > 0) walk(t.children)
      }
    }
    walk(cellPackStore.treeRoots)
    return out
  }, [cellPackStore])

  const fullHierTree = cellNamePackStore?.hierTree ?? null

  const matchedTreeSearch = useMemo(() => {
    const rawQ = deferredTreeQuery.trim()
    if (!rawQ) return null
    if (fullHierTree) {
      const res = fullHierTree.searchNodes(rawQ, { limit: Math.max(256, treeSearchLimit + 64) })
      return {
        isFullTree: true,
        totalMatches: res.totalMatches,
        items: res.items.map(hit => {
          const cp = cellPackStore?.treeByPath.get(hit.path)
          return {
            path: hit.path,
            name: hit.name,
            depth: hit.depth,
            subtreeCellCount: hit.cellCount,
            subtreeAreaUm2: cp ? cp.subtreeAreaUm2 : null,
            ffCount: hit.ffCount,
            inCellPack: Boolean(cp),
          }
        }),
      }
    }
    const q = rawQ.toLowerCase()
    const hasWildcard = q.includes('*') || q.includes('?')
    const fullRe = hasWildcard
      ? new RegExp(`^${rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
      : null
    const partRe = hasWildcard
      ? new RegExp(rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'), 'i')
      : null
    const hits: { entry: (typeof flatCellTreeNodes)[number]; score: number }[] = []
    for (let i = 0; i < flatCellTreeNodes.length; i++) {
      const entry = flatCellTreeNodes[i]
      let score = 0
      if (hasWildcard && fullRe && partRe) {
        if (fullRe.test(entry.node.name)) score = 300
        else if (partRe.test(entry.node.name)) score = 200
        else if (fullRe.test(entry.node.path) || partRe.test(entry.node.path)) score = 100
        else continue
      } else {
        if (entry.nameLower === q) score = 400
        else if (entry.nameLower.startsWith(q)) score = 300
        else if (entry.nameLower.includes(q)) score = 200
        else if (entry.pathLower.includes(q)) score = 100
        else continue
      }
      hits.push({ entry, score })
    }
    hits.sort(
      (a, b) =>
        (b.score - a.score)
        || (a.entry.node.path.length - b.entry.node.path.length)
        || (b.entry.subtreeCellCount - a.entry.subtreeCellCount),
    )
    return {
      isFullTree: false,
      totalMatches: hits.length,
      items: hits.map(({ entry }) => ({
        path: entry.node.path,
        name: entry.node.name,
        depth: entry.node.depth,
        subtreeCellCount: entry.subtreeCellCount,
        subtreeAreaUm2: entry.subtreeAreaUm2,
        ffCount: entry.node.ff_count ?? 0,
        inCellPack: true,
      })),
    }
  }, [fullHierTree, cellPackStore, flatCellTreeNodes, deferredTreeQuery, treeSearchLimit])

  const treeMatchedMacros = useMemo(() => {
    const rawQ = deferredTreeQuery.trim()
    if (!rawQ) return [] as EffectiveMacroBox[]
    const list = liveSandbox?.effectiveMacros || []
    if (!list.length) return [] as EffectiveMacroBox[]
    const q = rawQ.toLowerCase()
    const hasWildcard = q.includes('*') || q.includes('?')
    const partRe = hasWildcard
      ? new RegExp(rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'), 'i')
      : null
    const matched: EffectiveMacroBox[] = []
    for (let i = 0; i < list.length; i++) {
      const m = list[i]
      const ok = hasWildcard && partRe
        ? (partRe.test(m.inst_name) || partRe.test(m.master))
        : (m.inst_name.toLowerCase().includes(q) || m.master.toLowerCase().includes(q))
      if (ok) {
        matched.push(m)
        if (matched.length >= 8) break
      }
    }
    return matched
  }, [liveSandbox?.effectiveMacros, deferredTreeQuery])

  const pmkSearchMatches = useMemo(() => {
    const q = deferredPmkQuery.trim()
    if (!scene || !pmkPackSummary || pmkPackSummary.cell_count <= 0 || !onPmkViewChange) return null
    if (!pmkView?.enabled || !pmkPackStore || !q) return null
    return pmkPackStore.queryCells({
      types: pmkView.types.length > 0 ? pmkView.types : undefined,
      pattern: q,
      limit: 40,
    })
  }, [scene, pmkPackSummary, onPmkViewChange, pmkView?.enabled, pmkView?.types, pmkPackStore, deferredPmkQuery])

  const hasPmk = Boolean(scene && pmkPackSummary && pmkPackSummary.cell_count > 0 && onPmkViewChange)
  if (isTop && !hasPmk) return null

  const pmkState: PmkViewState = pmkView ?? { enabled: false, types: [], opacity: 0.9 }
  const presentPmkKinds = hasPmk && pmkPackSummary
    ? PMK_KIND_ORDER.filter(knd => (pmkPackSummary.type_counts?.[knd] ?? 0) > 0)
    : []
  const activePmkSet = new Set<PmkKind>(pmkState.types.length > 0 ? pmkState.types : presentPmkKinds)
  const togglePmkKind = (kind: PmkKind) => {
    if (!onPmkViewChange) return
    if (!pmkState.enabled || pmkState.types.length === 0) {
      onPmkViewChange({ ...pmkState, enabled: true, types: [kind] })
      return
    }
    const next = pmkState.types.includes(kind)
      ? pmkState.types.filter(t => t !== kind)
      : [...pmkState.types, kind]
    onPmkViewChange({
      ...pmkState,
      enabled: true,
      types: next.length === 0 || next.length >= presentPmkKinds.length ? [] : next,
    })
  }

  return (
    <section className="fp-card">
      <div className="fp-card-head">
        <h4>
          {!isTop ? (
            <>
              {t('Instance · Module 선택 및 색칠')}
            </>
          ) : (
            <>
              {t('Instance별 물리 위치 확인 (PMK · Low-Power)')}
              {pmkPackSummary && <span className="fp-mod-count">{pmkPackSummary.cell_count.toLocaleString()}</span>}
            </>
          )}
        </h4>
        <div className="fp-row-btns">
          {!isTop ? (
            <>
              {topLevelModulePaths.length > 0 && onModuleLayersChange && onSelectedModulesChange ? (
                  <button
                    type="button"
                    className="fp-link-btn"
                    disabled={topLevelModulePaths.every(p => moduleLayerByPath.has(p))}
                    onClick={() => {
                      const res = selectModulesDistinctAutoColor(moduleLayers, topLevelModulePaths)
                      onModuleLayersChange(res.nextLayers)
                      onSelectedModulesChange(res.nextSelected)
                    }}
                    title={t('모든 1단계 Module을 서로 다른 색과 라벨로 한꺼번에 표시합니다')}
                  >
                    {t('최상위 전체 색칠')}
                  </button>
              ) : cellPackStore && onToggleAllInstances ? (
                <button type="button" className="fp-link-btn" onClick={onToggleAllInstances} title={t('모든 1단계 Instance를 서로 다른 색으로 한꺼번에 표시/해제')}>
                  {t('전체 색칠')}
                </button>
              ) : null}
              <button
                type="button"
                className="fp-link-btn"
                disabled={!moduleLayers.length}
                title={moduleLayers.length ? t('색칠한 모듈 {{count}}개를 모두 해제합니다', { count: moduleLayers.length }) : undefined}
                onClick={() => {
                  onClearModuleLayers()
                  onInspectInstanceUtil?.(null)
                }}
              >
                {t('모두 해제')}
              </button>
            </>
          ) : (
            <>
              {pmkState.enabled && pmkState.types.length > 0 && onPmkViewChange && (
                <button
                  type="button"
                  className="fp-link-btn"
                  onClick={() => onPmkViewChange({ ...pmkState, types: [] })}
                >
                  {t('전체 타입')}
                </button>
              )}
              {onPmkViewChange && (
                <button
                  type="button"
                  className={`fp-chip-toggle${pmkState.enabled ? ' is-on' : ''}`}
                  aria-pressed={pmkState.enabled}
                  onClick={() => onPmkViewChange({ ...pmkState, enabled: !pmkState.enabled })}
                >
                  <StableLabel reserve={t('표시 중')}>{pmkState.enabled ? t('표시 중') : t('표시')}</StableLabel>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {!isTop && (cellPackStore ? (
        <>
          {(cellPackStore.hasCellKinds || cellNamePackStore) && onCellKindFilterChange && (() => {
            const totals = cellNamePackStore?.index.totals
            const cpTotals = cellPackStore.index.totals
            const totalCnt = totals?.cell_count ?? cpTotals.cell_count
            const ffCnt = totals?.ff_count ?? (cpTotals.ff_count ?? 0)
            const latCnt = totals?.lat_count ?? (cpTotals.lat_count ?? 0)
            const clkCnt = cpTotals.clk_count ?? 0
            const hasClockAttr = cellPackStore.hasCellAttrs
            const combCnt = Math.max(0, totalCnt - ffCnt - latCnt - clkCnt)
            const stdCnt = totals?.std_count ?? Math.max(0, totalCnt - ffCnt - latCnt)
            return (
              <div className="fp-cell-kind-bar" role="group" aria-label={t('Cell 종류 필터')}>
                <button
                  type="button"
                  className={`fp-cell-kind-chip${cellKindFilter === 'all' ? ' is-active' : ''}`}
                  aria-pressed={cellKindFilter === 'all'}
                  onClick={() => onCellKindFilterChange('all')}
                >
                  {t('전체')} <b>{totalCnt.toLocaleString()}</b>
                </button>
                {hasClockAttr ? (
                  <button
                    type="button"
                    className={`fp-cell-kind-chip is-std${cellKindFilter === 'comb' ? ' is-active' : ''}`}
                    aria-pressed={cellKindFilter === 'comb'}
                    title={t('순수 조합 로직 셀 (Clock · FF · Latch 제외)')}
                    onClick={() => onCellKindFilterChange('comb')}
                  >
                    Combi <b>{combCnt.toLocaleString()}</b>
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`fp-cell-kind-chip is-std${cellKindFilter === 'std' ? ' is-active' : ''}`}
                    aria-pressed={cellKindFilter === 'std'}
                    onClick={() => onCellKindFilterChange('std')}
                  >
                    {t('일반')} <b>{stdCnt.toLocaleString()}</b>
                  </button>
                )}
                <button
                  type="button"
                  className={`fp-cell-kind-chip is-ff${cellKindFilter === 'ff' ? ' is-active' : ''}`}
                  aria-pressed={cellKindFilter === 'ff'}
                  onClick={() => onCellKindFilterChange('ff')}
                >
                  FF <b>{ffCnt.toLocaleString()}</b>
                </button>
                <button
                  type="button"
                  className={`fp-cell-kind-chip is-lat${cellKindFilter === 'lat' ? ' is-active' : ''}`}
                  aria-pressed={cellKindFilter === 'lat'}
                  onClick={() => onCellKindFilterChange('lat')}
                >
                  LAT <b>{latCnt.toLocaleString()}</b>
                </button>
                <button
                  type="button"
                  className={`fp-cell-kind-chip is-seq${cellKindFilter === 'seq' ? ' is-active' : ''}`}
                  aria-pressed={cellKindFilter === 'seq'}
                  title={t('Sequential 전체 (FF + Latch)')}
                  onClick={() => onCellKindFilterChange('seq')}
                >
                  FF+LAT <b>{(ffCnt + latCnt).toLocaleString()}</b>
                </button>
                {hasClockAttr && (
                  <button
                    type="button"
                    className={`fp-cell-kind-chip${cellKindFilter === 'clk' ? ' is-active' : ''}`}
                    aria-pressed={cellKindFilter === 'clk'}
                    title={t('Clock 버퍼·인버터·ICG 셀')}
                    onClick={() => onCellKindFilterChange('clk')}
                  >
                    Clock{clkCnt > 0 ? <> <b>{clkCnt.toLocaleString()}</b></> : null}
                  </button>
                )}
              </div>
            )
          })()}

          <input
            type="search"
            className="fp-macro-search"
            placeholder={t('Module · Instance 계층 검색… (* 와일드카드)')}
            value={treeQuery}
            onChange={e => onTreeQueryChange(e.target.value)}
          />

          <div className="fp-compact-list fp-tree-list">
            {(() => {
              if (matchedTreeSearch !== null) {
                const trimmedTreeQ = deferredTreeQuery.trim()
                const shown = matchedTreeSearch.items.slice(0, treeSearchLimit)
                const totalHits = matchedTreeSearch.totalMatches
                const depthCaption = matchedTreeSearch.isFullTree && fullHierTree
                  ? t('전체 계층(최대 depth {{maxDepth}})', { maxDepth: fullHierTree.maxDepth })
                  : t('상위 계층(depth ≤ {{hierDepth}})', { hierDepth: cellPackStore.index.hier_depth })
                return (
                  <>
                    {totalHits > 0 ? (
                      <div className="fp-tree-search-bar">
                        <small className="fp-muted-note">
                          {t('{{depthCaption}} {{count}}건 일치{{shownCount}}', { depthCaption, count: totalHits.toLocaleString(), shownCount: totalHits > shown.length ? ` ${t('· 상위 {{count}}건 표시', { count: shown.length })}` : '' })}
                        </small>
                        {onModuleLayersChange && onSelectedModulesChange && (
                          <button
                            type="button"
                            className="fp-link-btn"
                            onClick={() => {
                              const res = selectModulesDistinctAutoColor(moduleLayers, matchedTreeSearch.items.slice(0, 64).map(m => m.path))
                              onModuleLayersChange(res.nextLayers)
                              onSelectedModulesChange(res.nextSelected)
                            }}
                          >
                            {t('일치 {{count}}개 색칠', { count: Math.min(64, matchedTreeSearch.items.length) })}
                          </button>
                        )}
                      </div>
                    ) : (
                      <small className="text-muted-foreground">
                        {t('{{depthCaption}}에 일치하는 모듈이 없습니다.', { depthCaption })}
                      </small>
                    )}
                    {shown.map(item => {
                      const layer = moduleLayerByPath.get(item.path)
                      const isSel = selectedModuleSet.has(item.path)
                      const focused = Boolean(isSel || (layer && selectedModule === item.path))
                      const metaStr = item.subtreeAreaUm2 !== null
                        ? `${item.subtreeCellCount.toLocaleString()} · ${fmtAreaUm2(item.subtreeAreaUm2)}`
                        : (item.ffCount > 0
                            ? `${item.subtreeCellCount.toLocaleString()} · FF ${item.ffCount.toLocaleString()}`
                            : `${item.subtreeCellCount.toLocaleString()} cells`)
                      return (
                        <div
                          key={item.path}
                          className={`fp-tree-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                          style={layer ? { borderLeftColor: layer.color, borderLeftWidth: 3 } : undefined}
                          onContextMenu={e =>
                            openCopyMenu(e, {
                              fullPath: item.path,
                              leafName: item.name,
                              separator: cellNameSep,
                              badge: 'MOD',
                            })
                          }
                        >
                          {onSelectedModulesChange && (
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={isSel}
                              aria-label={t('{{name}} 다중 선택', { name: item.name })}
                              className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
                              onClick={e => {
                                e.stopPropagation()
                                handleToggleModuleCheckbox(item.path)
                              }}
                            >
                              {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                            </button>
                          )}
                          <button
                            type="button"
                            aria-pressed={isSel}
                            className="fp-tree-btn"
                            onClick={e => handleToggleModuleSelection(item.path, e.altKey)}
                            title={t('{{path}} ({{metaStr}}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사', { path: item.path, metaStr })}
                          >
                            <span className="fp-mod-name">
                              {layer && (
                                <i className="fp-mod-swatch is-vivid" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
                              )}
                              <HierPathText path={item.path} />
                            </span>
                            <small className="fp-tree-meta">{metaStr}</small>
                          </button>
                          {layer && onModuleLayersChange && (
                            <button
                              type="button"
                              className="fp-tree-unpaint-btn"
                              aria-label={t('{{name}} 색칠 지우기', { name: item.name })}
                              title={t('이 모듈 색칠 지우기')}
                              onClick={e => {
                                e.stopPropagation()
                                onModuleLayersChange(unpaintModulePaths(moduleLayers, [item.path]))
                                if (selectedModuleSet.has(item.path)) {
                                  onSelectedModulesChange?.(selectedModules.filter(p => p !== item.path))
                                }
                              }}
                            >
                              <X size={11} aria-hidden="true" />
                            </button>
                          )}
                          <button
                            type="button"
                            className="fp-tree-util-btn"
                            aria-label={t('{{name}} 위치 확대', { name: item.name })}
                            title={t('{{path}} 영역으로 도면 확대', { path: item.path })}
                            onClick={e => {
                              e.stopPropagation()
                              focusTreeModuleOnCanvas(item.path)
                            }}
                          >
                            <Crosshair size={12} aria-hidden="true" />
                          </button>
                          {onInspectInstanceUtil && item.inCellPack && (
                            <button
                              type="button"
                              className={`fp-tree-util-btn${instanceUtilPath === item.path ? ' is-active' : ''}`}
                              aria-pressed={instanceUtilPath === item.path}
                              aria-label={t('{{name}} 영역 STD Utilization 분석', { name: item.name })}
                              title={t('{{path}} 영역의 STD Utilization 분석 (구역 분리 · 떨어진 셀 자동 제외)', { path: item.path })}
                              onClick={e => {
                                e.stopPropagation()
                                onInspectInstanceUtil(instanceUtilPath === item.path ? null : item.path)
                              }}
                            >
                              <Gauge size={12} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      )
                    })}
                    {totalHits > shown.length && (
                      <button
                        type="button"
                        className="fp-link-btn"
                        style={{ padding: '4px 6px', justifyContent: 'center' }}
                        onClick={() => onTreeSearchLimitChange(n => n + 100)}
                      >
                        {t('+ {{count}}개 더 보기 ({{searchRowLimit}}/{{matchedInstanceCount}})', { count: Math.min(100, totalHits - shown.length), searchRowLimit: shown.length, matchedInstanceCount: totalHits.toLocaleString() })}
                      </button>
                    )}
                    {treeMatchedMacros.length > 0 && (
                      <>
                        <div className="fp-cell-search-subhead">
                          <span>{t('Hard Macro 일치 ({{treeMatchedMacroCount}}{{treeMatchedMacroCount2}})', { treeMatchedMacroCount: treeMatchedMacros.length, treeMatchedMacroCount2: treeMatchedMacros.length >= 8 ? '+' : '' })}</span>
                        </div>
                        {treeMatchedMacros.map(m => (
                          <button
                            key={`tm-${m.inst_name}`}
                            type="button"
                            className={`fp-list-row fp-macro-list-row${(selectedInst === m.inst_name || selectedSet.has(m.inst_name)) ? ' is-selected' : ''}`}
                            title={t('{{instName}}\nMaster: {{master}}\n클릭: 선택·확대 · Shift/Ctrl+클릭: 다중 선택 · 우클릭: 경로·이름 복사', { instName: m.inst_name, master: m.master })}
                            onClick={e => focusMacroOnCanvas(m, e.shiftKey || e.ctrlKey || e.metaKey)}
                            onContextMenu={e =>
                              openCopyMenu(e, {
                                fullPath: m.inst_name,
                                separator: hierSep,
                                badge: KIND_LABELS[m.kind],
                              })
                            }
                          >
                            <span className="fp-macro-row-top">
                              <span className={`fp-kind-tag kind-${m.kind}`}>{KIND_LABELS[m.kind]}</span>
                              <HierPathText path={m.inst_name} />
                            </span>
                            <span className="fp-macro-row-sub">
                              <small className="fp-macro-row-master">{m.master}</small>
                              <code className="fp-coord-val">({m.llx}, {m.lly})</code>
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                    {cellNamePackStore && trimmedTreeQ && (
                      <button
                        type="button"
                        className="fp-cell-search-handoff-btn"
                        onClick={() => onHandoffQueryToCellSearch(trimmedTreeQ)}
                      >
                        <span>
                          <Search size={11} aria-hidden="true" style={{ display: 'inline', marginRight: 4, verticalAlign: '-1px' }} />
                          {t('개별 Cell · 깊은 계층에서 “{{trimmedTreeQ}}” 전체 검색', { trimmedTreeQ })}
                        </span>
                        <ChevronRight size={13} aria-hidden="true" />
                      </button>
                    )}
                  </>
                )
              }

              if (fullHierTree && fullHierTree.rootIds.length > 0) {
                const renderHierChildren = (parentKey: string, kidIds: number[]): ReactNode => {
                  const cap = expandedChildLimits[parentKey] ?? 100
                  const visible = kidIds.length > cap ? kidIds.slice(0, cap) : kidIds
                  return (
                    <>
                      {visible.map(renderHierNode)}
                      {kidIds.length > visible.length && (
                        <button
                          type="button"
                          className="fp-link-btn"
                          style={{ padding: '3px 6px 3px 22px' }}
                          onClick={() =>
                            onExpandedChildLimitsChange(prev => ({
                              ...prev,
                              [parentKey]: (prev[parentKey] ?? 100) + 100,
                            }))
                          }
                        >
                          {t('+ {{count}}개 하위 Instance 더 보기 ({{visibleCount}}/{{kidIdCount}})', { count: Math.min(100, kidIds.length - visible.length), visibleCount: visible.length, kidIdCount: kidIds.length.toLocaleString() })}
                        </button>
                      )}
                    </>
                  )
                }

                const renderHierNode = (nid: number): ReactNode => {
                  const path = fullHierTree.getPath(nid)
                  const name = fullHierTree.names[nid]
                  const depth = fullHierTree.depths[nid]
                  const cellCount = fullHierTree.cellCounts[nid]
                  const ffCount = fullHierTree.ffCounts[nid]
                  const hasChildren = fullHierTree.hasChildren(nid)
                  const isExpanded = expandedNodes.has(path)
                  const layer = moduleLayerByPath.get(path)
                  const isSel = selectedModuleSet.has(path)
                  const focused = Boolean(isSel || (layer && selectedModule === path))
                  const cpEntry = cellPackStore.treeByPath.get(path)
                  const ffAreaPct = cpEntry && cpEntry.hasSubtreeKindAreas && cpEntry.subtreeAreaUm2 > 0
                    ? Math.round((cpEntry.subtreeFfAreaUm2 / cpEntry.subtreeAreaUm2) * 100)
                    : null
                  const metaStr = cpEntry
                    ? `${cellCount.toLocaleString()} · ${fmtAreaUm2(cpEntry.subtreeAreaUm2)}${ffAreaPct !== null && ffAreaPct > 0 ? ` · FF ${ffAreaPct}%` : ''}`
                    : (ffCount > 0 ? `${cellCount.toLocaleString()} · FF ${ffCount.toLocaleString()}` : `${cellCount.toLocaleString()}`)
                  return (
                    <div key={path} className="fp-tree-node">
                      <div
                        className={`fp-tree-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                        style={{
                          paddingLeft: `${Math.min(7, Math.max(0, depth - 1)) * 11 + 4}px`,
                          ...(layer ? { borderLeftColor: layer.color, borderLeftWidth: 3 } : {}),
                        }}
                        onContextMenu={e =>
                          openCopyMenu(e, {
                            fullPath: path,
                            leafName: name,
                            separator: cellNameSep,
                            badge: 'MOD',
                          })
                        }
                      >
                        {hasChildren ? (
                          <button
                            type="button"
                            className="fp-tree-chevron"
                            aria-label={isExpanded ? t('{{name}} 접기', { name }) : t('{{name}} 펼치기', { name })}
                            onClick={() => onExpandedNodesChange(prev => {
                              const next = new Set(prev)
                              if (next.has(path)) next.delete(path)
                              else next.add(path)
                              return next
                            })}
                          >
                            {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          </button>
                        ) : (
                          <span className="fp-tree-spacer" aria-hidden="true" />
                        )}
                        {onSelectedModulesChange && (
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={isSel}
                            aria-label={t('{{name}} 다중 선택', { name })}
                            className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
                            onClick={e => {
                              e.stopPropagation()
                              handleToggleModuleCheckbox(path)
                            }}
                          >
                            {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                          </button>
                        )}
                        <button
                          type="button"
                          aria-pressed={isSel}
                          className="fp-tree-btn"
                          onClick={e => handleToggleModuleSelection(path, e.altKey)}
                          title={t('{{path}} ({{cellCount}} cells{{subtreeAreaUm2}}{{ffCount}}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사', { path, cellCount: cellCount.toLocaleString(), subtreeAreaUm2: cpEntry ? ` · ${fmtAreaUm2(cpEntry.subtreeAreaUm2)}` : '', ffCount: ffCount > 0 ? ` · FF ${ffCount.toLocaleString()}` : '' })}
                        >
                          <span className="fp-mod-name">
                            {layer && (
                              <i className="fp-mod-swatch is-vivid" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
                            )}
                            <strong>{name}</strong>
                          </span>
                          <small className="fp-tree-meta">{metaStr}</small>
                        </button>
                        {layer && onModuleLayersChange && (
                          <button
                            type="button"
                            className="fp-tree-unpaint-btn"
                            aria-label={t('{{name}} 색칠 지우기', { name })}
                            title={t('이 모듈 색칠 지우기')}
                            onClick={e => {
                              e.stopPropagation()
                              onModuleLayersChange(unpaintModulePaths(moduleLayers, [path]))
                              if (selectedModuleSet.has(path)) {
                                onSelectedModulesChange?.(selectedModules.filter(p => p !== path))
                              }
                            }}
                          >
                            <X size={11} aria-hidden="true" />
                          </button>
                        )}
                        <button
                          type="button"
                          className="fp-tree-util-btn"
                          aria-label={t('{{name}} 위치 확대', { name })}
                          title={t('{{path}} 영역으로 도면 확대', { path })}
                          onClick={e => {
                            e.stopPropagation()
                            focusTreeModuleOnCanvas(path)
                          }}
                        >
                          <Crosshair size={12} aria-hidden="true" />
                        </button>
                        {onInspectInstanceUtil && cpEntry && (
                          <button
                            type="button"
                            className={`fp-tree-util-btn${instanceUtilPath === path ? ' is-active' : ''}`}
                            aria-pressed={instanceUtilPath === path}
                            aria-label={t('{{name}} 영역 STD Utilization 분석', { name })}
                            title={t('{{path}} 영역의 STD Utilization 분석 (구역 분리 · 떨어진 셀 자동 제외)', { path })}
                            onClick={e => {
                              e.stopPropagation()
                              onInspectInstanceUtil(instanceUtilPath === path ? null : path)
                            }}
                          >
                            <Gauge size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      {hasChildren && isExpanded && renderHierChildren(path, fullHierTree.getChildren(nid))}
                    </div>
                  )
                }
                return renderHierChildren('__root__', fullHierTree.rootIds)
              }

              const renderChildren = (parentKey: string, kids: CellTreeNode[]): ReactNode => {
                const cap = expandedChildLimits[parentKey] ?? 100
                const visible = kids.length > cap ? kids.slice(0, cap) : kids
                return (
                  <>
                    {visible.map(renderNode)}
                    {kids.length > visible.length && (
                      <button
                        type="button"
                        className="fp-link-btn"
                        style={{ padding: '3px 6px 3px 22px' }}
                        onClick={() =>
                          onExpandedChildLimitsChange(prev => ({
                            ...prev,
                            [parentKey]: (prev[parentKey] ?? 100) + 100,
                          }))
                        }
                      >
                        {t('+ {{count}}개 하위 Instance 더 보기 ({{visibleCount}}/{{kidIdCount}})', { count: Math.min(100, kids.length - visible.length), visibleCount: visible.length, kidIdCount: kids.length.toLocaleString() })}
                      </button>
                    )}
                  </>
                )
              }

              const renderNode = (t: CellTreeNode): ReactNode => {
                const hasChildren = t.children.length > 0
                const isExpanded = expandedNodes.has(t.node.path)
                const layer = moduleLayerByPath.get(t.node.path)
                const isSel = selectedModuleSet.has(t.node.path)
                const focused = Boolean(isSel || (layer && selectedModule === t.node.path))
                return (
                  <div key={t.node.path} className="fp-tree-node">
                    <div
                      className={`fp-tree-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                      style={{
                        paddingLeft: `${Math.min(4, Math.max(0, t.node.depth - 1)) * 12 + 4}px`,
                        ...(layer ? { borderLeftColor: layer.color, borderLeftWidth: 3 } : {}),
                      }}
                      onContextMenu={e =>
                        openCopyMenu(e, {
                          fullPath: t.node.path,
                          leafName: t.node.name,
                          separator: hierSep,
                          badge: 'MOD',
                        })
                      }
                    >
                      {hasChildren ? (
                        <button
                          type="button"
                          className="fp-tree-chevron"
                          aria-label={isExpanded ? i18n.t('{{name}} 접기', { name: t.node.name }) : i18n.t('{{name}} 펼치기', { name: t.node.name })}
                          onClick={() => onExpandedNodesChange(prev => {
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
                      {onSelectedModulesChange && (
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={isSel}
                          aria-label={i18n.t('{{name}} 다중 선택', { name: t.node.name })}
                          className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
                          onClick={e => {
                            e.stopPropagation()
                            handleToggleModuleCheckbox(t.node.path)
                          }}
                        >
                          {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-pressed={isSel}
                        className="fp-tree-btn"
                        onClick={e => handleToggleModuleSelection(t.node.path, e.altKey)}
                        title={i18n.t('{{path}} ({{subtreeCellCount}} cells · {{subtreeAreaUm2}}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사', { path: t.node.path, subtreeCellCount: t.subtreeCellCount.toLocaleString(), subtreeAreaUm2: fmtAreaUm2(t.subtreeAreaUm2) })}
                      >
                        <span className="fp-mod-name">
                          {layer && (
                            <i className="fp-mod-swatch is-vivid" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
                          )}
                          <strong>{t.node.name}</strong>
                        </span>
                        <small className="fp-tree-meta">{t.subtreeCellCount.toLocaleString()} · {fmtAreaUm2(t.subtreeAreaUm2)}</small>
                      </button>
                      {layer && onModuleLayersChange && (
                        <button
                          type="button"
                          className="fp-tree-unpaint-btn"
                          aria-label={i18n.t('{{name}} 색칠 지우기', { name: t.node.name })}
                          title={i18n.t('이 모듈 색칠 지우기')}
                          onClick={e => {
                            e.stopPropagation()
                            onModuleLayersChange(unpaintModulePaths(moduleLayers, [t.node.path]))
                            if (selectedModuleSet.has(t.node.path)) {
                              onSelectedModulesChange?.(selectedModules.filter(p => p !== t.node.path))
                            }
                          }}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      )}
                      {onInspectInstanceUtil && (
                        <button
                          type="button"
                          className={`fp-tree-util-btn${instanceUtilPath === t.node.path ? ' is-active' : ''}`}
                          aria-pressed={instanceUtilPath === t.node.path}
                          aria-label={i18n.t('{{name}} 영역 STD Utilization 분석', { name: t.node.name })}
                          title={i18n.t('{{path}} 영역의 STD Utilization 분석 (구역 분리 · 떨어진 셀 자동 제외)', { path: t.node.path })}
                          onClick={e => {
                            e.stopPropagation()
                            onInspectInstanceUtil(instanceUtilPath === t.node.path ? null : t.node.path)
                          }}
                        >
                          <Gauge size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    {hasChildren && isExpanded && renderChildren(t.node.path, t.children)}
                  </div>
                )
              }
              return cellPackStore.treeRoots.length
                ? renderChildren('__root__', cellPackStore.treeRoots)
                : <small className="text-muted-foreground">{t('일치하는 계층이 없습니다.')}</small>
            })()}
          </div>
          {selectedModules.length > 0 && onModuleLayersChange && (
            <SelectedModulesPaintBar
              selectedModules={selectedModules}
              moduleLayers={moduleLayers}
              anyPainted={selectedModPaintStats.anyPainted}
              uniformColor={selectedModPaintStats.uniformColor}
              allowExtendedControls
              onModuleLayersChange={onModuleLayersChange}
              onSelectedModulesChange={onSelectedModulesChange}
            />
          )}
        </>
      ) : cellPackLoading ? (
        <div className="fp-inline-loading" role="status">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          <span>{t('Std-Cell 계층 데이터를 DB에서 불러오는 중…')}</span>
        </div>
      ) : (
        <>
          <div className="fp-compact-list">
            {(scene?.module_regions || []).slice(0, treeSearchLimit).map(mr => {
              const layer = moduleLayerByPath.get(mr.hier_path)
              const isSel = selectedModuleSet.has(mr.hier_path)
              const focused = Boolean(isSel || (layer && selectedModule === mr.hier_path))
              const areaText = mr.area_um2 >= 1000 ? `${(mr.area_um2 / 1000).toFixed(1)}k` : `${Math.round(mr.area_um2)}`
              return (
                <div
                  key={mr.hier_path}
                  className="fp-mod-fallback-row"
                  onContextMenu={e =>
                    openCopyMenu(e, {
                      fullPath: mr.hier_path,
                      separator: hierSep,
                      badge: 'MOD',
                    })
                  }
                >
                  <button
                    type="button"
                    aria-pressed={isSel}
                    className={`fp-list-row fp-macro-list-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                    style={layer ? { borderLeftColor: layer.color, borderLeftWidth: 3 } : undefined}
                    onClick={e => handleToggleModuleSelection(mr.hier_path, e.altKey)}
                    title={t('{{hierPath}}\n{{cellCount}} cells · {{areaText}} µm² · 중심 ({{value}}, {{value2}}) µm — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사', { hierPath: mr.hier_path, cellCount: mr.cell_count.toLocaleString(), areaText, value: mr.cx, value2: mr.cy })}
                  >
                    <span className="fp-macro-row-top">
                      {layer && (
                        <i className="fp-mod-swatch is-vivid" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
                      )}
                      <HierPathText path={mr.hier_path} />
                    </span>
                    <span className="fp-macro-row-sub">
                      <small className="fp-macro-row-master">{mr.cell_count.toLocaleString()} cells · {areaText} µm²</small>
                      <code className="fp-coord-val">({mr.cx}, {mr.cy})</code>
                    </span>
                  </button>
                  {onInspectInstanceUtil && (
                    <button
                      type="button"
                      className={`fp-tree-util-btn${instanceUtilPath === mr.hier_path ? ' is-active' : ''}`}
                      aria-pressed={instanceUtilPath === mr.hier_path}
                      aria-label={t('{{name}} 영역 STD Utilization 분석', { name: mr.hier_path })}
                      title={t('{{hierPath}} 영역의 STD Utilization 분석', { hierPath: mr.hier_path })}
                      onClick={() => onInspectInstanceUtil(instanceUtilPath === mr.hier_path ? null : mr.hier_path)}
                    >
                      <Gauge size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )
            })}
            {(scene?.module_regions.length || 0) > treeSearchLimit && (
              <button
                type="button"
                className="fp-link-btn"
                style={{ padding: '4px 6px', justifyContent: 'center' }}
                onClick={() => onTreeSearchLimitChange(n => n + 100)}
              >
                {t('+ {{count}}개 더 보기 ({{searchRowLimit}}/{{matchedInstanceCount}})', { count: Math.min(100, (scene?.module_regions.length || 0) - treeSearchLimit), searchRowLimit: treeSearchLimit, matchedInstanceCount: (scene?.module_regions.length || 0).toLocaleString() })}
              </button>
            )}
            {!(scene?.module_regions.length) && <small className="text-muted-foreground">{t('모듈 영역 요약이 없습니다.')}</small>}
          </div>
          {selectedModules.length > 0 && onModuleLayersChange && (
            <SelectedModulesPaintBar
              selectedModules={selectedModules}
              moduleLayers={moduleLayers}
              anyPainted={selectedModPaintStats.anyPainted}
              uniformColor={selectedModPaintStats.uniformColor}
              allowExtendedControls={false}
              onModuleLayersChange={onModuleLayersChange}
              onSelectedModulesChange={onSelectedModulesChange}
            />
          )}
        </>
      ))}

      {!isTop && instanceUtilResult && instanceUtilOptions && onInstanceUtilOptionsChange && onInspectInstanceUtil && (
        <InstanceUtilPanel
          result={instanceUtilResult}
          options={instanceUtilOptions}
          onOptionsChange={onInstanceUtilOptionsChange}
          selectedClusterId={selectedInstanceClusterId}
          onSelectCluster={id => onSelectInstanceCluster?.(id)}
          showTerritory={showInstanceTerritory}
          onShowTerritoryChange={show => onShowInstanceTerritoryChange?.(show)}
          showOutliers={showInstanceOutliers}
          onShowOutliersChange={show => onShowInstanceOutliersChange?.(show)}
          onFocusBbox={bbox => onFocusUtilBbox?.(bbox)}
          onFocusPoint={(x, y) => onFocusUtilPoint?.(x, y)}
          onPinClusterAsProbe={(cl, instName) => onPinClusterAsUtilProbe?.(cl, instName)}
          onClose={() => onInspectInstanceUtil(null)}
        />
      )}

      {hasPmk && pmkPackSummary && onPmkViewChange && (
        <div className={`fp-pmk-subsection${!isTop ? ' has-divider' : ''}`} aria-label={t('PMK Low-Power 셀 오버레이')}>
          {!isTop && (
            <div className="fp-pmk-subhead">
              <span className="fp-pmk-subtitle">
                PMK · Low-Power
                <span className="fp-mod-count">{pmkPackSummary.cell_count.toLocaleString()}</span>
              </span>
              <div className="fp-row-btns">
                {pmkState.enabled && pmkState.types.length > 0 && (
                  <button
                    type="button"
                    className="fp-link-btn"
                    onClick={() => onPmkViewChange({ ...pmkState, types: [] })}
                  >
                    {t('전체 타입')}
                  </button>
                )}
                <button
                  type="button"
                  className={`fp-chip-toggle${pmkState.enabled ? ' is-on' : ''}`}
                  aria-pressed={pmkState.enabled}
                  onClick={() => onPmkViewChange({ ...pmkState, enabled: !pmkState.enabled })}
                >
                  <StableLabel reserve={t('표시 중')}>{pmkState.enabled ? t('표시 중') : t('표시')}</StableLabel>
                </button>
              </div>
            </div>
          )}
          {pmkPackLoading && (
            <div className="fp-inline-loading" role="status">
              <LoaderCircle size={13} className="spin" aria-hidden="true" />
              <span>{t('PMK 셀 팩을 불러오는 중…')}</span>
            </div>
          )}
          <div className="fp-cell-kind-bar" role="group" aria-label={t('PMK 타입별 필터')}>
            {presentPmkKinds.map(kind => {
              const meta = PMK_KIND_META[kind]
              const cnt = pmkPackSummary.type_counts?.[kind] ?? 0
              const area = pmkPackSummary.type_summaries?.find(s => s.kind === kind)?.area_um2 ?? 0
              const active = pmkState.enabled && activePmkSet.has(kind)
              return (
                <button
                  key={kind}
                  type="button"
                  className={`fp-cell-kind-chip${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  title={t('{{label}} · {{count}}개 ({{area}} µm²)', { label: meta.label, count: cnt.toLocaleString(), area: area.toFixed(1) })}
                  onClick={() => togglePmkKind(kind)}
                  style={{ borderColor: active ? meta.color : undefined }}
                >
                  <span className="fp-pmk-swatch" style={{ background: meta.color }} aria-hidden="true" />
                  {meta.shortLabel} <b>{cnt.toLocaleString()}</b>
                </button>
              )
            })}
          </div>
          {pmkState.enabled && pmkPackStore && (
            <div className="fp-pmk-search">
              <input
                type="search"
                className="fp-macro-search"
                placeholder={t('PMK 인스턴스 검색 (예: iso, ls, psw)…')}
                value={pmkQuery}
                onChange={e => onPmkQueryChange(e.target.value)}
              />
              {pmkSearchMatches && (
                <div className="fp-compact-list fp-pmk-search-list">
                  {pmkSearchMatches.items.length === 0 ? (
                    <small className="text-muted-foreground">{t('일치하는 PMK 셀이 없습니다.')}</small>
                  ) : (
                    pmkSearchMatches.items.map(cell => {
                      const meta = PMK_KIND_META[cell.kind]
                      return (
                        <button
                          key={`${cell.kind}:${cell.name}`}
                          type="button"
                          className="fp-list-row fp-macro-list-row"
                          title={t('{{label}}\n{{name}}\n({{cell}}, {{cell2}}) µm\n우클릭: 경로·이름 복사', { label: meta.label, name: cell.name, cell: cell.x.toFixed(1), cell2: cell.y.toFixed(1) })}
                          onClick={() => {
                            const pad = Math.max(8, Math.max(cell.w, cell.h) * 4)
                            if (hasBboxFocusTarget) {
                              focusBboxOnCanvas([cell.x - pad, cell.y - pad, cell.x + cell.w + pad, cell.y + cell.h + pad], 0.3)
                            } else {
                              onFocusCtsPoint?.(cell.x + cell.w * 0.5, cell.y + cell.h * 0.5)
                            }
                          }}
                          onContextMenu={e =>
                            openCopyMenu(e, {
                              fullPath: cell.name,
                              separator: hierSep,
                              badge: meta.shortLabel,
                            })
                          }
                        >
                          <span className="fp-pmk-match-row">
                            <span className="fp-pmk-swatch" style={{ background: meta.color }} aria-hidden="true" />
                            <b className="fp-pmk-match-kind">{meta.shortLabel}</b>
                            <span className="fp-pmk-match-name">{cell.name}</span>
                          </span>
                        </button>
                      )
                    })
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
