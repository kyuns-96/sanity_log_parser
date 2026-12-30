/**
 * Right-Navigation Clock Tree Analyzer Panel (`Sink Pins` & `Clock Tree` sub-tabs).
 *
 * Modularized under `./cts/` with `useCtsAnalyzerModel`, `CtsSinksPanel`,
 * `CtsDomainGraphCard`, `CtsLatencyTreePlot`, and `CtsClockTreeTable`.
 */

import {
  BarChart3,
  Columns2,
  Link2,
  ListTree,
  Maximize2,
  Minimize2,
  Minus,
  Network,
  Plus,
  RotateCcw,
  Rows2,
  Scan,
} from 'lucide-react'
import { CTS_ROLE_LABELS, type CtsPackStore, type CtsViewState } from './ctsPack'
import type { CellPackStore } from './cellPack'
import type { CellNamePackStore } from './cellNamePack'
import {
  TREE_MIN_ZOOM,
  useCtsAnalyzerModel,
  type CtsDockTab,
  type CtsPanelTab,
  type CtsTreeGraphMode,
} from './cts/useCtsAnalyzerModel'
import { CtsSinksPanel } from './cts/CtsSinksPanel'
import { CtsDomainGraphCard } from './cts/CtsDomainGraphCard'
import { CtsLatencyTreePlot } from './cts/CtsLatencyTreePlot'
import { CtsClockTreeTable } from './cts/CtsClockTreeTable'
import { useTranslation } from 'react-i18next'

export type { CtsDockTab, CtsPanelTab, CtsTreeGraphMode }

export interface CtsAnalyzerDockProps {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  dockTab: CtsDockTab
  onDockTabChange: (tab: CtsDockTab) => void
  hoveredNodeId: number | null
  onHoverNode: (nodeId: number | null) => void
  hoveredSinkIdx: number | null
  onHoverSink: (sinkIdx: number | null) => void
  onFocusNodeInLayout?: (xUm: number, yUm: number) => void
  /** `'sidebar'` = right inspector panel (default), `'pane'` = full-height split viewport pane */
  layoutMode?: 'sidebar' | 'pane'
  /** Optional initial graph mode (e.g. `'latency'` when opened directly in a split pane) */
  initialGraphMode?: CtsTreeGraphMode
  /** Sidebar quick-split action to open CTS Tree in a large left/right or top/bottom split pane */
  onOpenInSplit?: (axis: 'row' | 'col', mode?: CtsTreeGraphMode) => void
  /** Optional cross-probing badge label when a split CTS Tree pane is linked to a layout pane */
  linkedLayoutLabel?: string
  cellPackStore?: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
}

export function CtsAnalyzerDock({
  store,
  view,
  onViewChange,
  dockTab,
  onDockTabChange,
  hoveredNodeId,
  onHoverNode,
  hoveredSinkIdx,
  onHoverSink,
  onFocusNodeInLayout,
  layoutMode = 'sidebar',
  initialGraphMode,
  onOpenInSplit,
  linkedLayoutLabel,
  cellPackStore = null,
  cellNamePackStore = null,
}: CtsAnalyzerDockProps) {
  const { t } = useTranslation()
  const isPaneMode = layoutMode === 'pane'
  const m = useCtsAnalyzerModel({
    store,
    view,
    onViewChange,
    dockTab,
    hoveredNodeId,
    onFocusNodeInLayout,
    isPaneMode,
    initialGraphMode,
    cellPackStore,
    cellNamePackStore,
  })

  return (
    <section
      className={`fp-cts-panel is-${dockTab}${isPaneMode ? ' is-pane' : ''}`}
      aria-label={dockTab === 'sinks' ? t('Sink Pins 탐색 패널') : t('Clock Tree 분석 패널')}
    >
      <div className={`fp-cts-panel-head${isPaneMode ? ' is-pane' : ''}`}>
        <div className="fp-cts-panel-clk-row">
          <select
            className="fp-cts-clk-select"
            aria-label={t('클럭 계층 필터')}
            value={view.clockId === null ? 'all' : String(view.clockId)}
            onChange={e => m.selectClockId(e.target.value === 'all' ? null : Number(e.target.value))}
          >
            <option value="all">
              {t('전체 Clock ({{count}}개 · {{uniqueSinkCount}} sinks)', { count: store.index.clocks.length, uniqueSinkCount: store.uniqueSinkCount.toLocaleString() })}
            </option>
            {m.orderedClocks.map(item => {
              const isInf = store.isClockInferred(item.clock.id)
              const tag = isInf
                ? `[I${item.clock.gen_rule ? ` ${item.clock.gen_rule}` : ''}]`
                : item.isGenerated
                  ? `[G${item.clock.gen_rule ? ` ${item.clock.gen_rule}` : ''}]`
                  : '[M]'
              const countText = item.family.descendantCount > 0
                ? t('{{familySinks}} · 하위 {{descendantCount}}', { familySinks: item.family.familySinks.toLocaleString(), descendantCount: item.family.descendantCount })
                : `${item.family.directSinks.toLocaleString()}`
              return (
                <option key={item.clock.id} value={String(item.clock.id)}>
                  {`${item.selectPrefix}${tag} ${item.clock.name} (${countText})`}
                </option>
              )
            })}
          </select>
          {m.hasHierarchy && (dockTab === 'tree' || (view.clockId !== null && (m.activeClockFamily?.descendantCount ?? 0) > 0)) && (
            <label className="fp-cts-inline-chk" title={t('선택한 클럭에서 파생된 하위 Generated Clock까지 함께 포함')}>
              <input
                type="checkbox"
                checked={m.includeDerived}
                onChange={e => onViewChange({ ...view, includeDerivedClocks: e.target.checked })}
              />
              <span>{t('하위 포함')}</span>
            </label>
          )}
          {isPaneMode && linkedLayoutLabel && (
            <span className="fp-cts-status-pill is-info" title={t('같은 버전 도면 창과 노드·Sink 선택/포커스가 실시간 연동됩니다')}>
              <Link2 size={10} aria-hidden="true" style={{ marginRight: 3 }} />
              {linkedLayoutLabel}
            </span>
          )}
          <button type="button" disabled={!m.hasFilters} className="fp-cts-reset-btn" onClick={m.resetAllFilters}>
            <RotateCcw size={11} aria-hidden="true" />{t('해제')}
          </button>
        </div>

        {(store.index.corner || m.headerStat) && (
          <div className="fp-cts-panel-kpis">
            {store.index.corner && (
              <span className="fp-cts-corner-pill" title={t('활성 PVT Corner')}>
                <b>{store.index.corner}</b>
              </span>
            )}
            {m.headerStat && (
              <>
                <span>Lvl <b>L{m.headerStat.minDepth}~L{m.headerStat.maxDepth}</b></span>
                {m.headerStat.minLat !== null && m.headerStat.maxLat !== null && (
                  <span>Lat <b>{Math.round(m.headerStat.minLat)}~{Math.round(m.headerStat.maxLat)}ps</b></span>
                )}
                {m.headerStat.skew !== null && (
                  <span>Skew <b>{m.headerStat.skew}ps</b></span>
                )}
                {m.headerStat.oob > 0 && (
                  <span className="is-danger">{t('이탈')} <b>{m.headerStat.oob}</b></span>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {dockTab === 'sinks' ? (
        <CtsSinksPanel
          store={store}
          view={view}
          onViewChange={onViewChange}
          hoveredSinkIdx={hoveredSinkIdx}
          onHoverSink={onHoverSink}
          onFocusNodeInLayout={onFocusNodeInLayout}
          isDarkTheme={m.isDarkTheme}
          sinkQuery={m.sinkQuery}
          onSinkQueryChange={m.setSinkQuery}
          skewGroupFilter={m.skewGroupFilter}
          onSkewGroupFilterChange={m.setSkewGroupFilter}
          sinkFilter={m.sinkFilter}
          onSinkFilterChange={m.setSinkFilter}
          setRowLimit={m.setRowLimit}
          sortKey={m.sortKey}
          sortDir={m.sortDir}
          onToggleSort={m.toggleSort}
          sinkTableModel={m.sinkTableModel}
          selectedSink={m.selectedSink}
          selectedSinkPath={m.selectedSinkPath}
          selectedSinkClockChain={m.selectedSinkClockChain}
          sinkDepthRange={m.sinkDepthRange}
          treeDepthRange={m.treeDepthRange}
          onSelectSink={m.selectSink}
          onSelectClockId={m.selectClockId}
        />
      ) : (
        <div className={`fp-cts-panel-tree${isPaneMode ? ' is-pane' : ''}`}>
          <div className={`fp-cts-graph-card${isPaneMode ? ' is-pane' : ''}`}>
            <div className="fp-cts-graph-head">
              <div className="fp-seg is-small" role="group" aria-label={t('Clock Tree 그래프 모드')}>
                <button type="button" aria-pressed={m.graphMode === 'hierarchy'} onClick={() => m.setGraphMode('hierarchy')}>
                  <Network size={11} aria-hidden="true" /> {t('계층도')}
                </button>
                <button type="button" aria-pressed={m.graphMode === 'latency'} onClick={() => m.setGraphMode('latency')}>Latency</button>
                <button type="button" aria-pressed={m.graphMode === 'levels'} onClick={() => m.setGraphMode('levels')}>Level</button>
                <button type="button" aria-pressed={m.graphMode === 'hist'} onClick={() => m.setGraphMode('hist')}>
                  <BarChart3 size={11} aria-hidden="true" /> {t('히스토그램')}
                </button>
              </div>
              <div className="fp-cts-graph-tools">
                {(m.graphMode === 'latency' || m.graphMode === 'levels') && (
                  <label className="fp-cts-inline-chk">
                    <input type="checkbox" checked={m.showSinkBands} onChange={e => m.setShowSinkBands(e.target.checked)} />
                    <span>{t('Sink 분포')}</span>
                  </label>
                )}
                {m.graphMode !== 'hist' && (
                  <div className="fp-cts-zoom-mini" role="group" aria-label={t('그래프 줌 컨트롤')}>
                    <button
                      type="button"
                      aria-label={t('그래프 축소')}
                      title={t('축소 (휠 아래)')}
                      disabled={m.graphCam.zoom <= TREE_MIN_ZOOM + 1e-3}
                      onClick={() => m.zoomGraphByCenter(0.78)}
                    >
                      <Minus size={11} />
                    </button>
                    <button
                      type="button"
                      className="fp-cts-zoom-pct"
                      title={t('클릭: 전체 맞춤 (100%)')}
                      onClick={m.resetGraphView}
                    >
                      {Math.round(m.graphCam.zoom * 100)}%
                    </button>
                    <button
                      type="button"
                      aria-label={t('그래프 확대')}
                      title={t('확대 (휠 위)')}
                      disabled={m.graphCam.zoom >= m.maxGraphZoom - 1e-3}
                      onClick={() => m.zoomGraphByCenter(1.28)}
                    >
                      <Plus size={11} />
                    </button>
                    <button type="button" aria-label={t('전체 맞춤')} title={t('전체 맞춤 (Fit)')} onClick={m.resetGraphView}>
                      <Scan size={11} />
                    </button>
                    {!isPaneMode && (
                      <button
                        type="button"
                        aria-label={m.isGraphExpanded ? t('그래프 높이 축소') : t('그래프 높이 확대')}
                        title={m.isGraphExpanded ? t('기본 높이로 복원') : t('그래프 영역 세로 확장')}
                        onClick={() => m.setIsGraphExpanded(v => !v)}
                      >
                        {m.isGraphExpanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
                      </button>
                    )}
                  </div>
                )}
                {!isPaneMode && onOpenInSplit && (
                  <div className="fp-cts-zoom-mini" role="group" aria-label={t('분할 창에서 CTS Tree 크게 보기')}>
                    <button
                      type="button"
                      aria-label={t('좌우 분할로 CTS Tree 크게 보기')}
                      title={t('좌우 분할로 CTS Tree 크게 보기')}
                      onClick={() => onOpenInSplit('row', m.graphMode)}
                    >
                      <Columns2 size={11} />
                    </button>
                    <button
                      type="button"
                      aria-label={t('상하 분할로 CTS Tree 크게 보기')}
                      title={t('상하 분할로 CTS Tree 크게 보기')}
                      onClick={() => onOpenInSplit('col', m.graphMode)}
                    >
                      <Rows2 size={11} />
                    </button>
                  </div>
                )}
                {isPaneMode && (
                  <button
                    type="button"
                    className={`fp-cts-tiny-btn is-pane-tbl-btn${m.showPaneClockTable ? ' is-active' : ''}`}
                    aria-pressed={m.showPaneClockTable}
                    title={m.showPaneClockTable ? t('하단 Clock 계층 표 숨기기') : t('하단 Clock 계층 표 펼치기')}
                    onClick={() => m.setShowPaneClockTable(v => !v)}
                  >
                    <ListTree size={11} aria-hidden="true" />
                    <span>{t('계층 표')}</span>
                  </button>
                )}
                {m.graphMode === 'hist' && (
                  <div className="fp-seg is-small" role="group" aria-label={t('히스토그램 기준')}>
                    <button type="button" aria-pressed={m.histMetric === 'latency'} onClick={() => m.setHistMetric('latency')}>Latency</button>
                    <button type="button" aria-pressed={m.histMetric === 'skew'} onClick={() => m.setHistMetric('skew')}>Skew</button>
                    <button type="button" aria-pressed={m.histMetric === 'depth'} onClick={() => m.setHistMetric('depth')}>Depth</button>
                  </div>
                )}
              </div>
            </div>

            <div className="fp-cts-graph-readout is-sidebar">
              {m.graphMode === 'hierarchy' ? (
                view.clockId !== null && m.activeClock ? (
                  <>
                    <button
                      type="button"
                      className="fp-cts-mini-btn"
                      onClick={() => m.setGraphMode('latency')}
                      title={t('선택한 클럭 패밀리의 셀 단위 Latency Graph 보기')}
                    >
                      {m.activeClock.name} Latency Graph →
                    </button>
                    <button type="button" className="fp-cts-tiny-btn" onClick={() => m.selectClockId(null)}>
                      {t('전체 보기')}
                    </button>
                  </>
                ) : (
                  <span className="fp-cts-graph-hint">{t('휠 줌 · 드래그 이동 · 클릭 필터 · 더블클릭 Latency')}</span>
                )
              ) : m.hoveredInfo ? (
                <>
                  <span className="fp-cts-node-readout">
                    <b>N#{m.hoveredInfo.nodeId} · {CTS_ROLE_LABELS[m.hoveredInfo.role] || 'Cell'}</b> · {store.clockNameById.get(m.hoveredInfo.clockId)} · L{m.hoveredInfo.depth}
                    {Number.isFinite(m.hoveredInfo.arrivalPs)
                      ? ` · ${m.hoveredInfo.arrivalPs.toFixed(1)}ps`
                      : Number.isFinite(m.hoveredInfo.plotArrivalPs)
                        ? ` ${t('· ~{{plotArrivalPs}}ps(보간)', { plotArrivalPs: m.hoveredInfo.plotArrivalPs.toFixed(1) })}`
                        : ''}
                    {m.hoveredInfo.stageDelayPs !== null ? ` (+${m.hoveredInfo.stageDelayPs})` : ''}
                    {` · Sink ${m.hoveredInfo.sinkCount.toLocaleString()}`}
                    {m.hoveredInfo.prunedChildCount > 0
                      ? ` ${t('· +{{count}}분기 생략{{prunedSinkCount}}', { count: m.hoveredInfo.prunedChildCount, prunedSinkCount: m.hoveredInfo.prunedSinkCount > 0 ? `(${m.hoveredInfo.prunedSinkCount.toLocaleString()}s)` : '' })}`
                      : ''}
                  </span>
                  {view.selectedNodeId !== null && (
                    <button
                      type="button"
                      className="fp-cts-mini-btn"
                      onClick={() => onDockTabChange('sinks')}
                      title={t('선택한 클럭 셀의 하위 Sink Pins 목록으로 이동')}
                    >
                      {t('하위 Sink →')}
                    </button>
                  )}
                </>
              ) : m.graphMode === 'hist' ? (
                <span className="fp-cts-graph-hint">{t('막대 클릭 → 해당 구간 Sink 도면 필터')}</span>
              ) : (
                <>
                  <span className="fp-cts-graph-hint">
                    {m.activeClock && (
                      <strong className="fp-cts-graph-clk-tag">
                        {m.activeClock.name}
                        {m.includeDerived && (m.activeClockFamily?.descendantCount ?? 0) > 0 ? ` +${m.activeClockFamily!.descendantCount}` : ''}
                      </strong>
                    )}
                    {' '}{t('휠 줌 · 드래그 이동 · 노드/Sink 클릭 추적')}
                  </span>
                  <div className="fp-cts-graph-badges">
                    {m.graphMode === 'latency' && m.treeGraph.timingStatus === 'none' && (
                      <span
                        className="fp-cts-status-pill is-warn"
                        title={t('현재 CTS 팩에 Arrival(ps) 타이밍 데이터가 없어 Level 기준으로 표시 중입니다. EDA CTS 덤프(arrival_ps) 연동 시 실제 Latency(ps) 위치로 표시됩니다.')}
                      >
                        {t('Timing(ps) 없음 · Level 기준')}
                      </span>
                    )}
                    {m.graphMode === 'latency' && m.treeGraph.timingStatus === 'sink_only' && (
                      <span
                        className="fp-cts-status-pill is-info"
                        title={t('클럭 셀의 개별 Arrival(ps)이 없어 하위 Sink의 실제 Latency(ps) 기준으로 셀 위치를 보간해 표시합니다.')}
                      >
                        {t('셀 Arrival 미포함 · Sink 기준 보간')}
                      </span>
                    )}
                    {m.graphMode === 'latency' && m.treeGraph.timingStatus === 'partial' && (
                      <span
                        className="fp-cts-status-pill is-info"
                        title={t('전체 표시 셀 {{nodeCount}}개 중 {{timedNodeCount}}개는 실제 Arrival(ps), 나머지는 인접 셀·Sink 기준 보간 위치입니다.', { nodeCount: m.treeGraph.nodes.length, timedNodeCount: m.treeGraph.timedNodeCount })}
                      >
                        {t('일부 셀 보간 ({{timedNodeCount}}/{{nodeCount}})', { timedNodeCount: m.treeGraph.timedNodeCount, nodeCount: m.treeGraph.nodes.length })}
                      </span>
                    )}
                    {m.treeGraph.isPruned && (
                      <span
                        className="fp-cts-status-pill is-muted"
                        title={t('대규모 클럭 트리의 최악·최소 Latency, Bound 이탈, 선택 경로를 우선 보존하고 나머지 하위 Sink 분포를 상위 분기 노드에 집계했습니다.')}
                      >
                        {t('대표 {{nodeCount}}/{{totalNodesInScope}}셀', { nodeCount: m.treeGraph.nodes.length, totalNodesInScope: m.treeGraph.totalNodesInScope.toLocaleString() })}
                      </span>
                    )}
                  </div>
                </>
              )}
            </div>

            {m.graphMode === 'hierarchy' ? (
              <CtsDomainGraphCard
                view={view}
                activeClockIds={m.activeClockIds}
                isDarkTheme={m.isDarkTheme}
                isPaneMode={isPaneMode}
                isGraphExpanded={m.isGraphExpanded}
                isPanningGraph={m.isPanningGraph}
                graphBoxRef={m.graphBoxRef}
                didPanRef={m.didPanRef}
                graphCam={m.graphCam}
                domainTreeGraph={m.domainTreeGraph}
                domainFitTransform={m.domainFitTransform}
                onPointerDown={m.handleGraphPointerDown}
                onPointerMove={m.handleGraphPointerMove}
                onPointerEnd={m.handleGraphPointerEnd}
                onResetGraphView={m.resetGraphView}
                onSelectClockId={m.selectClockId}
                onSetGraphMode={m.setGraphMode}
              />
            ) : m.graphMode === 'hist' ? (
              m.histData.length === 0 ? (
                <div className="fp-cts-empty-hist">
                  {m.histMetric === 'depth' ? t('Depth 데이터가 없습니다.') : t('Timing(ps) 데이터 없음 — EDA CTS 덤프 연동 시 표시됩니다.')}
                </div>
              ) : (
                <div className={`fp-cts-hist-wrap ${isPaneMode ? 'is-pane' : 'is-sidebar'}`}>
                  <div className="fp-cts-hist-bars" role="group" aria-label={t('{{histMetric}} 히스토그램', { histMetric: m.histMetric })}>
                    {m.histData.map((b, i) => {
                      const pct = Math.max(b.count > 0 ? 6 : 0, Math.round((b.count / m.maxHistCount) * 100))
                      return (
                        <button
                          key={i}
                          type="button"
                          className={`fp-cts-hbar${b.active ? ' is-active' : ''}`}
                          title={t('{{label}}: {{count}} sinks — 클릭하여 도면 필터링', { label: b.label, count: b.count.toLocaleString() })}
                          onClick={() => {
                            if (m.histMetric === 'depth') {
                              onViewChange({ ...view, clockId: m.effectiveClockId, selectedDepth: b.active ? null : b.lo, selectedSinkIdx: null })
                            } else if (m.histMetric === 'skew') {
                              onViewChange({ ...view, clockId: m.effectiveClockId, colorBy: 'skew', skewRangePs: b.active ? null : [b.lo, b.hi], latencyRangePs: null, selectedSinkIdx: null })
                            } else {
                              onViewChange({ ...view, clockId: m.effectiveClockId, colorBy: 'latency', latencyRangePs: b.active ? null : [b.lo, b.hi], skewRangePs: null, selectedSinkIdx: null })
                            }
                          }}
                        >
                          <span className="fp-cts-hbar-fill" style={{ height: `${pct}%`, background: b.color }} />
                          {m.histMetric === 'depth' && <span className="fp-cts-hbar-lbl">{b.label}</span>}
                        </button>
                      )
                    })}
                  </div>
                  <div className="fp-cts-hist-foot">
                    <span>{m.histData[0]?.label}</span>
                    <span>
                      {view.latencyRangePs
                        ? t('필터: {{latencyRangePs}}~{{latencyRangePs2}} ps', { latencyRangePs: Math.round(view.latencyRangePs[0]), latencyRangePs2: Math.round(view.latencyRangePs[1]) })
                        : view.skewRangePs
                          ? t('필터: {{latencyRangePs}}~{{latencyRangePs2}} ps', { latencyRangePs: Math.round(view.skewRangePs[0]), latencyRangePs2: Math.round(view.skewRangePs[1]) })
                          : view.selectedDepth !== null
                            ? t('필터: Depth L{{selectedDepth}}', { selectedDepth: view.selectedDepth })
                            : t('총 {{familySinks}} sinks ({{graphClockIdCount}} clocks)', { familySinks: (m.graphClockIds.size > 1 ? (m.activeClockFamily?.familySinks || 0) : (m.activeClockFamily?.directSinks ?? m.activeClock?.sink_count ?? 0)).toLocaleString(), graphClockIdCount: m.graphClockIds.size })}
                    </span>
                    <span>{m.histData[m.histData.length - 1]?.label}</span>
                  </div>
                </div>
              )
            ) : (
              <CtsLatencyTreePlot
                store={store}
                view={view}
                onViewChange={onViewChange}
                onDockTabChange={onDockTabChange}
                hoveredNodeId={hoveredNodeId}
                onHoverNode={onHoverNode}
                onFocusNodeInLayout={onFocusNodeInLayout}
                isDarkTheme={m.isDarkTheme}
                isPaneMode={isPaneMode}
                isGraphExpanded={m.isGraphExpanded}
                isPanningGraph={m.isPanningGraph}
                showSinkBands={m.showSinkBands}
                svgClipId={m.svgClipId}
                graphBoxRef={m.graphBoxRef}
                didPanRef={m.didPanRef}
                treeGraph={m.treeGraph}
                treeProjection={m.treeProjection}
                ancestorSet={m.ancestorSet}
                subtreeSet={m.subtreeSet}
                nodeColor={m.nodeColor}
                onPointerDown={m.handleGraphPointerDown}
                onPointerMove={m.handleGraphPointerMove}
                onPointerEnd={m.handleGraphPointerEnd}
                onResetGraphView={m.resetGraphView}
                onSelectSink={m.selectSink}
              />
            )}
          </div>

          {(!isPaneMode || m.showPaneClockTable) && (
            <CtsClockTreeTable
              store={store}
              view={view}
              onViewChange={onViewChange}
              isDarkTheme={m.isDarkTheme}
              isPaneMode={isPaneMode}
              hasHierarchy={m.hasHierarchy}
              masterCount={m.masterCount}
              generatedCount={m.generatedCount}
              clockQuery={m.clockQuery}
              onClockQueryChange={m.setClockQuery}
              expandedClocks={m.expandedClocks}
              setExpandedClocks={m.setExpandedClocks}
              onExpandAll={m.expandAllClocks}
              onCollapseAll={m.collapseAllClocks}
              visibleClockTreeRows={m.visibleClockTreeRows}
              skewGroupsByClockId={m.skewGroupsByClockId}
              skewGroupFilter={m.skewGroupFilter}
              onSkewGroupFilterChange={m.setSkewGroupFilter}
              activeClockIds={m.activeClockIds}
              onSelectClockId={m.selectClockId}
            />
          )}
        </div>
      )}
    </section>
  )
}
