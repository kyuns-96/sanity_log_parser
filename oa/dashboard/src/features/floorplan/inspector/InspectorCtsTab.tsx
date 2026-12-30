import { useEffect, useMemo } from 'react'
import { ChevronDown, ChevronRight, GitBranch, ListFilter, LoaderCircle, Maximize2, Minimize2, Route, Search, SlidersHorizontal } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Badge } from '@/components/ui/badge'
import { CtsAnalyzerDock, type CtsPanelTab } from '../CtsAnalyzerDock'
import { computeClockLongestPaths } from '../canvas/ctsLongestPath'
import { CtsTargetClockPickerBody } from '../canvas/CtsTargetClockMenu'
import { resolveLegacyCtsSinkNames, useCtsFallbackSinkNameVersion } from '../ctsLegacySinkNames'
import {
  CTS_SINK_FLAG_OUT_OF_BOUND,
  clockColorHex,
  depthColorHex,
  type CtsRouteColorMode,
  type CtsSinkRecord,
} from '../ctsPack'
import { HierPathText } from './InspectorPrimitives'
import type { FloorplanInspectorProps } from './inspectorTypes'
import { Trans, useTranslation } from 'react-i18next'

export function InspectorCtsTab({
  inspectorProps,
  isDarkTheme,
  activeCtsSubTab,
  onCtsSubTabChange,
  ctsClockQuery,
  onCtsClockQueryChange,
  ctsExpandedClocks,
  onCtsExpandedClocksChange,
  selectMacroFromInspector,
}: {
  inspectorProps: FloorplanInspectorProps
  isDarkTheme: boolean
  activeCtsSubTab: CtsPanelTab
  onCtsSubTabChange: (next: CtsPanelTab) => void
  ctsClockQuery: string
  onCtsClockQueryChange: (next: string) => void
  ctsExpandedClocks: Record<number, boolean>
  onCtsExpandedClocksChange: (updater: Record<number, boolean> | ((prev: Record<number, boolean>) => Record<number, boolean>)) => void
  selectMacroFromInspector: (instName: string, toggle?: boolean) => void
}) {
  const { t } = useTranslation()
  const {
    ctsPackStore = null,
    ctsPackLoading = false,
    ctsView,
    onCtsViewChange,
    cellPackStore = null,
    cellNamePackStore = null,
    ctsHoveredNodeId = null,
    onCtsHoverNode,
    ctsHoveredSinkIdx = null,
    onCtsHoverSink,
    inspectorWide = false,
    onToggleInspectorWide,
    onFocusCtsPoint,
    onOpenCtsTreeInSplit,
  } = inspectorProps

  const activeCtsSinkBadgeCount = useMemo(() => {
    if (!ctsPackStore) return 0
    if (!ctsView || ctsView.clockId === null) return ctsPackStore.uniqueSinkCount
    const ck = ctsPackStore.clockById.get(ctsView.clockId)
    if (!ck) return ctsPackStore.uniqueSinkCount
    const fam = ctsPackStore.clockFamilyTotalsById.get(ck.id)
    if (ctsView.includeDerivedClocks !== false) {
      return fam ? fam.familySinks : ck.sink_count
    }
    return fam ? fam.directSinks : ck.sink_count
  }, [ctsPackStore, ctsView])

  const ctsActiveClockIds = useMemo(
    () => (ctsPackStore && ctsView ? ctsPackStore.resolveActiveClockIds(ctsView) : null),
    [ctsPackStore, ctsView],
  )

  const ctsLongestPaths = useMemo(
    () => computeClockLongestPaths(ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme),
    [ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme],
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
      const kids = ctsPackStore.primaryChildClockIdsById.get(cid) || []
      ordered.push({ id: cid, depth: dep, hasKids: kids.length > 0 })
      for (const ch of kids) walk(ch, dep + 1)
    }
    for (const rid of ctsPackStore.rootClockIds) walk(rid, 0)
    for (const cid of ctsPackStore.orderedClockIds) {
      if (!seen.has(cid)) walk(cid, 0)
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
    const src = ctsActiveClockIds === null
      ? ctsPackStore.index.macro_sinks
      : ctsPackStore.index.macro_sinks.filter(ms => ctsActiveClockIds.has(ms.clock_id))
    const byKey = new Map<string, (typeof src)[number]>()
    for (const ms of src) {
      const k = `${ms.macro_inst}\0${(ms.pin_name || 'CLK').toUpperCase()}`
      const prev = byKey.get(k)
      if (!prev) {
        byKey.set(k, ms)
        continue
      }
      const dCand = ctsPackStore.clockDepthById.get(ctsPackStore.getPrimaryClockId(ms.clock_id)) ?? 0
      const dPrev = ctsPackStore.clockDepthById.get(ctsPackStore.getPrimaryClockId(prev.clock_id)) ?? 0
      const better = dCand !== dPrev
        ? dCand > dPrev
        : (ms.out_of_bound !== prev.out_of_bound
            ? ms.out_of_bound
            : (ms.arrival_ps ?? -1e9) > (prev.arrival_ps ?? -1e9))
      if (better) byKey.set(k, ms)
    }
    return Array.from(byKey.values())
  }, [ctsPackStore, ctsActiveClockIds])

  const ctsFallbackNameVer = useCtsFallbackSinkNameVersion(ctsPackStore)

  const topCriticalSinks = useMemo<CtsSinkRecord[]>(() => {
    if (!ctsPackStore) return []
    const s = ctsPackStore.sinks
    const bestByPhys = new Map<number, number>()
    for (let i = 0; i < s.count; i++) {
      if (ctsActiveClockIds !== null && !ctsActiveClockIds.has(s.clockId[i])) continue
      const pid = ctsPackStore.sinkPhysicalId[i]
      const prev = bestByPhys.get(pid)
      if (prev === undefined || ctsPackStore.isBetterSinkRepresentative(i, prev)) {
        bestByPhys.set(pid, i)
      }
    }
    const idxs = Array.from(bestByPhys.values())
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
  }, [ctsPackStore, ctsActiveClockIds, ctsFallbackNameVer])

  useEffect(() => {
    if (!ctsPackStore || ctsPackStore.hasSinkNames || !cellNamePackStore || topCriticalSinks.length === 0) return
    const ctrl = new AbortController()
    void resolveLegacyCtsSinkNames(
      ctsPackStore,
      cellNamePackStore,
      cellPackStore,
      topCriticalSinks.map(s => s.sinkIdx),
      { maxBatch: 8, signal: ctrl.signal },
    )
    return () => ctrl.abort()
  }, [ctsPackStore, cellNamePackStore, cellPackStore, topCriticalSinks])

  if (!ctsPackStore || !ctsView || !onCtsViewChange) {
    return (
      <div className="fp-tab-body">
        <section className="fp-card">
          <h4><GitBranch size={14} aria-hidden="true" /> CTS · Clock Tree Analyzer</h4>
          {ctsPackLoading ? (
            <div className="fp-inline-loading" role="status">
              <LoaderCircle size={15} className="spin" aria-hidden="true" />
              <span>{t('CTS Clock Tree 데이터를 DB에서 불러오는 중…')}</span>
            </div>
          ) : (
            <small className="fp-muted-note">
              <Trans t={t} i18nKey="이 버전에 적재된 CTS Clock Tree 팩(<code>DAFPCTS1</code>)이 없습니다. VWP에서 <code2>--cts-dump</code2>(ICC2/Fusion Compiler · Innovus) 또는 <code3>+ USE CLOCK</code3> 포함 DEF로 수집하면 Depth별 색칠 · Sink-Pin · Clock Routing · Floorplan Bound 이탈 분석이 자동으로 활성화됩니다." components={{ code: <code />, code2: <code />, code3: <code /> }} />
            </small>
          )}
        </section>
      </div>
    )
  }

  return (
    <div className="fp-cts-tab-shell">
      <div className="fp-cts-subbar">
        <div className="fp-cts-subtabs" role="tablist" aria-label={t('CTS 분석 보기')}>
          <button
            type="button"
            role="tab"
            aria-selected={activeCtsSubTab === 'overview'}
            onClick={() => onCtsSubTabChange('overview')}
          >
            <SlidersHorizontal size={12} aria-hidden="true" />
            <span>{t('개요·설정')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeCtsSubTab === 'sinks'}
            onClick={() => onCtsSubTabChange('sinks')}
          >
            <ListFilter size={12} aria-hidden="true" />
            <span>Sink Pins</span>
            <span className="fp-cts-subtab-cnt">{activeCtsSinkBadgeCount.toLocaleString()}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeCtsSubTab === 'tree'}
            onClick={() => onCtsSubTabChange('tree')}
          >
            <GitBranch size={12} aria-hidden="true" />
            <span>Clock Tree</span>
          </button>
        </div>
        {onToggleInspectorWide && (
          <button
            type="button"
            className={`fp-cts-wide-toggle${inspectorWide ? ' is-wide' : ''}`}
            aria-pressed={inspectorWide}
            title={inspectorWide ? t('패널 기본 폭으로 복원 (경계선 드래그로 자유 조절 가능)') : t('패널 넓은 폭으로 확장 (경계선 드래그로 자유 조절 가능)')}
            onClick={onToggleInspectorWide}
          >
            {inspectorWide ? <Minimize2 size={12} aria-hidden="true" /> : <Maximize2 size={12} aria-hidden="true" />}
            <span>{inspectorWide ? t('기본') : t('넓게')}</span>
          </button>
        )}
      </div>

      {activeCtsSubTab === 'overview' ? (
        <div className="fp-tab-body">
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
                  <StableLabel reserve={t('오버레이 켜짐')}>{ctsView.enabled ? t('오버레이 켜짐') : t('오버레이 꺼짐')}</StableLabel>
                </button>
              </div>
            </div>

            <div className="fp-cts-stat-grid">
              <div><span>Clocks</span><strong>{ctsPackStore.index.totals.clock_count}</strong></div>
              <div title={ctsPackStore.duplicateSinkCount > 0 ? t('고유 Sink Pin 수 (중복 {{count}}건 제외)', { count: ctsPackStore.duplicateSinkCount.toLocaleString() }) : t('고유 Sink Pin 수')}>
                <span>Sinks</span>
                <strong>{ctsPackStore.uniqueSinkCount.toLocaleString()}</strong>
              </div>
              <div><span>Clock Cells</span><strong>{ctsPackStore.index.totals.node_count.toLocaleString()}</strong></div>
              <div><span>{t('배선 선분')}</span><strong>{ctsPackStore.index.totals.route_seg_count.toLocaleString()}</strong></div>
              <div><span>Max Depth</span><strong>L{ctsPackStore.index.totals.max_depth}</strong></div>
              <div>
                <span>{t('Bound 이탈')}</span>
                <strong className={ctsPackStore.uniqueOobSinkCount > 0 ? 'is-danger' : ''}>
                  {ctsPackStore.uniqueOobSinkCount}
                </strong>
              </div>
            </div>
          </section>

          <section className="fp-card">
            <div className="fp-card-head">
              <h4>
                {t('Clock 계층 ({{clockCount}}{{rootClockIdCount}})', { clockCount: ctsPackStore.index.clocks.length, rootClockIdCount: ctsHasHierarchy ? ` · M${ctsPackStore.rootClockIds.length}` : '' })}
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
                        onCtsExpandedClocksChange(next)
                      } else {
                        onCtsExpandedClocksChange({})
                      }
                    }}
                  >
                    {ctsPackStore.index.clocks.some(
                      c => (ctsPackStore.primaryChildClockIdsById.get(c.id)?.length ?? 0) > 0 && !ctsExpandedClocks[c.id],
                    ) ? t('모두 펼침') : t('모두 접기')}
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
                <span>{t('하위 Generated 클럭 함께 표시 (M → G → G)')}</span>
              </label>
            )}

            {ctsPackStore.index.clocks.length > 4 && (
              <label className="fp-cts-tree-search">
                <Search size={11} aria-hidden="true" />
                <input
                  type="text"
                  placeholder={t('클럭 이름 검색…')}
                  value={ctsClockQuery}
                  onChange={e => onCtsClockQueryChange(e.target.value)}
                />
              </label>
            )}

            <div className="fp-cts-tree-list" role="tree" aria-label={t('Clock 계층 목록')}>
              <button
                type="button"
                className={`fp-cts-tree-row is-all${ctsView.clockId === null ? ' is-active' : ''}`}
                onClick={() => onCtsViewChange({ ...ctsView, enabled: true, clockId: null, selectedNodeId: null, selectedSinkIdx: null, latencyRangePs: null, skewRangePs: null })}
                title={ctsPackStore.duplicateSinkCount > 0 ? t('전체 고유 Sink Pin (중복 {{count}}건 제외)', { count: ctsPackStore.duplicateSinkCount.toLocaleString() }) : t('전체 고유 Sink Pin')}
              >
                <span className="fp-cts-tree-row-left">
                  <strong>{t('전체 Clock ({{clockCount}})', { clockCount: ctsPackStore.index.clocks.length })}</strong>
                </span>
                <span className="fp-cts-tree-metrics">
                  {ctsPackStore.uniqueSinkCount.toLocaleString()} sinks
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
                const directNum = fam ? fam.directSinks : ck.sink_count
                const hasDagKids = fam ? fam.descendantCount > 0 : row.hasKids
                const sinksNum = hasDagKids && fam ? fam.familySinks : directNum
                const skewVal = hasDagKids && fam ? fam.globalSkew : ck.global_skew_ps
                const oobVal = hasDagKids && fam ? fam.familyOob : (fam ? fam.directOob : ck.out_of_bound_sinks)
                const parentIds = ctsPackStore.parentClockIdsById.get(ck.id) || []
                const multiParentLabel = parentIds.length > 1
                  ? ` ${t('· MUX 공유 부모({{parentIds}})', { parentIds: parentIds.map(pid => ctsPackStore.clockNameById.get(pid) || `clk_${pid}`).join(', ') })}`
                  : ''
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
                    title={hasDagKids && fam
                      ? t('{{name}}{{multiParentLabel}} · 직접 {{directNum}} / 하위 {{count}}개 포함 고유 {{familySinks}} sinks · L{{minDepth}}~L{{maxDepth}}', { name: ck.name, multiParentLabel, directNum: directNum.toLocaleString(), count: fam.descendantCount, familySinks: fam.familySinks.toLocaleString(), minDepth: fam.minDepth, maxDepth: fam.maxDepth })
                      : t('{{name}}{{multiParentLabel}} · 고유 {{directNum}} sinks · L{{minDepth}}~L{{maxDepth}}', { name: ck.name, multiParentLabel, directNum: directNum.toLocaleString(), minDepth: ck.min_depth, maxDepth: ck.max_depth })}
                  >
                    <span className="fp-cts-tree-row-left">
                      {row.hasKids ? (
                        <button
                          type="button"
                          className="fp-cts-exp-btn"
                          aria-label={isExp ? t('하위 접기') : t('하위 펼치기')}
                          onClick={e => {
                            e.stopPropagation()
                            onCtsExpandedClocksChange(prev => ({ ...prev, [ck.id]: !prev[ck.id] }))
                          }}
                        >
                          {isExp ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        </button>
                      ) : (
                        <span className="fp-cts-exp-spacer" aria-hidden="true" />
                      )}
                      <em className={`fp-cts-mg-badge ${ctsPackStore.isClockInferred(ck.id) ? 'is-g' : (isGen ? 'is-g' : 'is-m')}`}>
                        {ctsPackStore.isClockInferred(ck.id) ? 'I' : (isGen ? 'G' : 'M')}
                      </em>
                      <i className="fp-cts-dot" style={{ background: clockColorHex(ck.id, isDarkTheme) }} aria-hidden="true" />
                      <strong className="fp-cts-tree-name">{ck.name}</strong>
                      {ck.gen_rule && <span className="fp-cts-rule-tag">{ck.gen_rule}</span>}
                      {parentIds.length > 1 && <span className="fp-cts-rule-tag" title={multiParentLabel.slice(3)}>MUX×{parentIds.length}</span>}
                      {ctsPackStore.getSharedPeerClockIds(ck.id).length > 0 && (
                        <span
                          className="fp-cts-rule-tag"
                          title={t('물리 배선 공유/합류 (clock_set · 계층 부모 아님): {{sharedPeerIds}}', { sharedPeerIds: ctsPackStore.getSharedPeerClockIds(ck.id).map(pid => ctsPackStore.clockNameById.get(pid) || `clk_${pid}`).join(', ') })}
                        >
                          JOIN×{ctsPackStore.getSharedPeerClockIds(ck.id).length}
                        </span>
                      )}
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
            <div className="fp-card-head">
              <h4>
                <Route size={13} aria-hidden="true" /> Target Clock Longest Path
              </h4>
              {ctsLongestPaths.length > 0 && (
                <span className="fp-pill is-ok">{t('{{count}}개 선택', { count: ctsLongestPaths.length })}</span>
              )}
            </div>
            <CtsTargetClockPickerBody
              store={ctsPackStore}
              view={ctsView}
              onViewChange={onCtsViewChange}
              isDarkTheme={isDarkTheme}
              longestPaths={ctsLongestPaths}
              onFocusClockPath={cid => {
                const target = ctsLongestPaths.find(p => p.clockId === cid)
                if (target) {
                  const midX = (target.bbox[0] + target.bbox[2]) * 0.5
                  const midY = (target.bbox[1] + target.bbox[3]) * 0.5
                  onFocusCtsPoint?.(midX, midY)
                }
              }}
              compact
            />
          </section>

          <section className="fp-card">
            <h4>{t('Sink 셀 윤곽선 · 표시 설정')}</h4>
            <div className="fp-cts-ctrl-label">{t('Sink 셀 컬러 기준')}</div>
            <div className="fp-cts-mode-grid is-4" role="group" aria-label={t('CTS 컬러링 기준')}>
              {([
                ['skew', 'Skew(ps)'],
                ['latency', 'Latency(ps)'],
                ['subtree', t('Branch별')],
                ['icg', t('ICG별')],
                ['depth', t('Depth별')],
                ['slew', 'Slew(ps)'],
                ['clock', t('Clock별')],
                ['bound', t('Bound 이탈')],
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

            {ctsView.colorBy === 'subtree' && (
              <>
                <div className="fp-cts-ctrl-label">{t('Subtree 분기 수')}</div>
                <div className="fp-cts-depth-chips" role="group" aria-label={t('Subtree 분기 분할 수')}>
                  {([8, 12, 20] as const).map(cnt => {
                    const curBuckets = ctsView.subtreeBuckets ?? 12
                    return (
                      <button
                        key={cnt}
                        type="button"
                        className={curBuckets === cnt ? 'is-active' : undefined}
                        onClick={() => onCtsViewChange({ ...ctsView, enabled: true, colorBy: 'subtree', subtreeBuckets: cnt })}
                      >
                        {t('{{count}}분기', { count: cnt })}
                      </button>
                    )
                  })}
                </div>
              </>
            )}

            <div className="fp-cts-toggle-grid">
              {([
                ['showSinks', t('Sink 셀 윤곽선')],
                ['showMacroSinks', 'SRAM · Hard Macro CLK'],
                ['showBounds', 'Floorplan Bounds'],
                ['showClockCells', 'Clock Cells (BUF/ICG)'],
                ['showTrunkRoutes', t('Trunk/Branch 배선')],
                ['showLeafRoutes', t('Leaf 배선 (FULL)')],
                ['highlightNdrShield', t('NDR · Shield 강조')],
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
                <div className="fp-cts-ctrl-label">{t('Clock Routing 배선 색칠 기준')}</div>
                <div className="fp-cts-mode-grid is-4" role="group" aria-label={t('배선 색칠 기준')}>
                  {([
                    ['depth', t('Depth별')],
                    ['metal', t('Metal별')],
                    ['clock', t('Clock별')],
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

            {(() => {
              const dScale = ctsPackStore.resolveDepthScale(ctsView)
              const sinkDepthRange = { min: dScale.scaleMin, max: dScale.scaleMax }
              const chips = ctsView.selectedDepth !== null && !dScale.chipDepths.includes(ctsView.selectedDepth)
                ? [...dScale.chipDepths, ctsView.selectedDepth].sort((a, b) => a - b)
                : dScale.chipDepths
              const rangeNote = dScale.scaleMin !== dScale.scaleMax
                ? `L${dScale.scaleMin}~L${dScale.scaleMax}`
                : `L${dScale.scaleMin}`
              const outlierNote = (dScale.absMin < dScale.scaleMin || dScale.absMax > dScale.scaleMax)
                ? ` ${t('(전체 L{{absMin}}~L{{absMax}})', { absMin: dScale.absMin, absMax: dScale.absMax })}`
                : ''
              return (
                <>
                  <div className="fp-cts-ctrl-label" title={t('실제 Sink 분포 기준 자동 스케일: {{rangeNote}}{{outlierNote}}', { rangeNote, outlierNote })}>
                    {t('Depth (Level) 필터 · {{rangeNote}}', { rangeNote })}
                  </div>
                  <div className="fp-cts-depth-chips">
                    <button
                      type="button"
                      className={ctsView.selectedDepth === null ? 'is-active' : undefined}
                      onClick={() => onCtsViewChange({ ...ctsView, enabled: true, selectedDepth: null })}
                    >
                      {t('전체')}
                    </button>
                    {chips.map(d => (
                      <button
                        key={d}
                        type="button"
                        className={ctsView.selectedDepth === d ? 'is-active' : undefined}
                        title={`L${d}: ${dScale.depthCounts[d].toLocaleString()} sinks`}
                        onClick={() => onCtsViewChange({ ...ctsView, enabled: true, selectedDepth: ctsView.selectedDepth === d ? null : d })}
                      >
                        <i style={{ background: depthColorHex(d, isDarkTheme, sinkDepthRange) }} aria-hidden="true" />L{d}
                      </button>
                    ))}
                  </div>
                </>
              )
            })()}
          </section>

          {topCriticalSinks.length > 0 && (
            <section className="fp-card">
              <div className="fp-card-head">
                <h4>{t('주요 Sink Pins (이탈 · 최대 지연)')}</h4>
                <button type="button" className="fp-link-btn" onClick={() => onCtsSubTabChange('sinks')}>
                  {t('전체 {{count}}개 보기 →', { count: activeCtsSinkBadgeCount.toLocaleString() })}
                </button>
              </div>
              <div className="fp-cts-macro-list">
                {topCriticalSinks.map(sk => {
                  const isSel = ctsView.selectedSinkIdx === sk.sinkIdx
                  const metricText = `L${sk.depth}${sk.arrivalPs !== null ? ` · ${sk.arrivalPs}ps` : ''}${sk.skewPs !== null ? ` (${sk.skewPs >= 0 ? '+' : ''}${sk.skewPs})` : ''}`
                  return (
                    <button
                      key={sk.sinkIdx}
                      type="button"
                      className={`fp-cts-macro-row${isSel ? ' is-active' : ''}`}
                      title={`${sk.label} · ${metricText}${sk.outOfBound ? ` ${t('· Bound 이탈')}` : ''}`}
                      onClick={() => {
                        onCtsViewChange({ ...ctsView, enabled: true, showSinks: true, selectedSinkIdx: sk.sinkIdx })
                        onFocusCtsPoint?.(sk.xUm, sk.yUm)
                        onCtsSubTabChange('sinks')
                      }}
                    >
                      <span className="fp-cts-macro-left">
                        <HierPathText path={sk.label} className="is-compact" tailSegments={2} />
                        {sk.outOfBound && <span className="fp-cts-oob-tag">{t('이탈')}</span>}
                      </span>
                      <span className="fp-cts-macro-metrics">{metricText}</span>
                    </button>
                  )
                })}
              </div>
            </section>
          )}

          <section className="fp-card">
            <div className="fp-card-head">
              <h4>Floorplan Bounds ({ctsPackStore.index.bounds.length})</h4>
              <button type="button" disabled={ctsView.selectedBoundId === null} className="fp-link-btn" onClick={() => onCtsViewChange({ ...ctsView, selectedBoundId: null })}>
                {t('전체 Bound')}
              </button>
            </div>
            {ctsPackStore.index.bounds.length === 0 ? (
              <small className="fp-muted-note">{t('등록된 Floorplan Bound(REGIONS/GROUPS · movebound)가 없습니다.')}</small>
            ) : (
              <div className="fp-cts-bound-list">
                {ctsPackStore.index.bounds.map(b => {
                  const active = ctsView.selectedBoundId === b.id
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={`fp-cts-bound-row${active ? ' is-active' : ''}`}
                      title={`${b.name} [${b.bound_type.toUpperCase()}] · Sink ${b.sink_count.toLocaleString()} · Clock Cell ${b.clock_cell_count}${b.member_patterns.length > 0 ? ` · ${b.member_patterns.join(', ')}` : ''}`}
                      onClick={() => onCtsViewChange({
                        ...ctsView,
                        enabled: true,
                        showBounds: true,
                        colorBy: 'bound',
                        selectedBoundId: active ? null : b.id,
                      })}
                    >
                      <div className="fp-cts-clk-row-top">
                        <span><strong className="fp-cts-bound-name">{b.name}</strong> <Badge variant="outline">{b.bound_type.toUpperCase()}</Badge></span>
                        {b.violation_sink_count > 0 ? (
                          <span className="fp-pill is-danger">{t('이탈 {{outlierCount}}', { outlierCount: b.violation_sink_count })}</span>
                        ) : (
                          <span className="fp-pill is-ok">{t('정상')}</span>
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
                {filteredCtsMacroSinks.slice(0, 40).map((ms, idx) => {
                  const fullPin = `${ms.macro_inst}/${ms.pin_name}`
                  const metricText = `L${ms.depth}${ms.arrival_ps !== null ? ` · ${ms.arrival_ps}ps` : ''}${ms.skew_ps !== null ? ` (${ms.skew_ps >= 0 ? '+' : ''}${ms.skew_ps})` : ''}`
                  return (
                    <button
                      key={`${ms.macro_inst}-${ms.pin_name}-${idx}`}
                      type="button"
                      className="fp-cts-macro-row"
                      title={`${fullPin} · ${metricText}`}
                      onClick={e => selectMacroFromInspector(ms.macro_inst, e.shiftKey || e.ctrlKey || e.metaKey)}
                    >
                      <span className="fp-cts-macro-left">
                        <HierPathText path={fullPin} className="is-compact" tailSegments={2} />
                      </span>
                      <span className="fp-cts-macro-metrics">{metricText}</span>
                    </button>
                  )
                })}
              </div>
            </section>
          )}
        </div>
      ) : (
        <CtsAnalyzerDock
          store={ctsPackStore}
          view={ctsView}
          onViewChange={onCtsViewChange}
          dockTab={activeCtsSubTab}
          onDockTabChange={next => onCtsSubTabChange(next)}
          hoveredNodeId={ctsHoveredNodeId}
          onHoverNode={onCtsHoverNode || (() => {})}
          hoveredSinkIdx={ctsHoveredSinkIdx}
          onHoverSink={onCtsHoverSink || (() => {})}
          onFocusNodeInLayout={onFocusCtsPoint}
          onOpenInSplit={onOpenCtsTreeInSplit}
          cellPackStore={cellPackStore}
          cellNamePackStore={cellNamePackStore}
        />
      )}
    </div>
  )
}
