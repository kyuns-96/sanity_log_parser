/**
 * `sinks` sub-tab for `CtsAnalyzerDock`: filterable/sortable Sink Pins table,
 * quick-jump bar, and docked Root → Sink clock path breakdown inspector.
 */

import { Fragment, type Dispatch, type SetStateAction } from 'react'
import { ArrowDown, ArrowUp, Crosshair, Search, X } from 'lucide-react'
import {
  clockColorHex,
  depthColorHex,
  type CtsClockSummary,
  type CtsPathStage,
  type CtsPackStore,
  type CtsSinkRecord,
  type CtsViewState,
} from '../ctsPack'
import type { SinkFilterKind, SinkSortKey, SinkTableModelData } from './useCtsAnalyzerModel'
import { useTranslation } from 'react-i18next'

export interface CtsSinksPanelProps {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  hoveredSinkIdx: number | null
  onHoverSink: (sinkIdx: number | null) => void
  onFocusNodeInLayout?: (xUm: number, yUm: number) => void
  isDarkTheme: boolean
  sinkQuery: string
  onSinkQueryChange: (q: string) => void
  skewGroupFilter: string
  onSkewGroupFilterChange: (sg: string) => void
  sinkFilter: SinkFilterKind
  onSinkFilterChange: (f: SinkFilterKind) => void
  setRowLimit: Dispatch<SetStateAction<number>>
  sortKey: SinkSortKey
  sortDir: 'desc' | 'asc'
  onToggleSort: (key: SinkSortKey) => void
  sinkTableModel: SinkTableModelData
  selectedSink: CtsSinkRecord | null
  selectedSinkPath: CtsPathStage[]
  selectedSinkClockChain: CtsClockSummary[]
  sinkDepthRange: { min: number; max: number }
  treeDepthRange: { min: number; max: number }
  onSelectSink: (sinkIdx: number, focus?: boolean) => void
  onSelectClockId: (nextId: number | null) => void
}

export function CtsSinksPanel({
  store,
  view,
  onViewChange,
  hoveredSinkIdx,
  onHoverSink,
  onFocusNodeInLayout,
  isDarkTheme,
  sinkQuery,
  onSinkQueryChange,
  skewGroupFilter,
  onSkewGroupFilterChange,
  sinkFilter,
  onSinkFilterChange,
  setRowLimit,
  sortKey,
  sortDir,
  onToggleSort,
  sinkTableModel,
  selectedSink,
  selectedSinkPath,
  selectedSinkClockChain,
  sinkDepthRange,
  treeDepthRange,
  onSelectSink,
  onSelectClockId,
}: CtsSinksPanelProps) {
  const { t } = useTranslation()
  const sortArrow = (k: SinkSortKey) => (
    sortKey === k
      ? (sortDir === 'desc' ? <ArrowDown size={10} aria-hidden="true" /> : <ArrowUp size={10} aria-hidden="true" />)
      : null
  )

  return (
    <div className={`fp-cts-panel-sinks${selectedSink ? ' has-detail' : ''}`}>
      <div className="fp-cts-sinks-toolbar is-sidebar">
        <div className="fp-cts-sinks-search-row is-sidebar">
          <label className="fp-cts-search-box is-grow">
            <Search size={12} aria-hidden="true" />
            <input
              type="text"
              placeholder={t('Instance / Macro / Clock / L6 검색…')}
              value={sinkQuery}
              onChange={e => onSinkQueryChange(e.target.value)}
            />
          </label>
          {store.index.skew_groups.length > 1 && (
            <select
              className="fp-cts-sg-select"
              aria-label={t('Skew Group 필터')}
              value={skewGroupFilter}
              onChange={e => onSkewGroupFilterChange(e.target.value)}
            >
              <option value="all">{t('SG: 전체')}</option>
              {store.index.skew_groups.map(sg => (
                <option key={sg} value={sg}>{sg}</option>
              ))}
            </select>
          )}
        </div>
        <div className="fp-cts-filter-chips" role="group" aria-label={t('Sink 상태 필터')}>
          {([
            ['all', t('전체 {{totalInView}}', { totalInView: sinkTableModel.totalInView.toLocaleString() })],
            ['oob', t('Bound 이탈 {{oob}}', { oob: sinkTableModel.counts.oob })],
            ['skew_outlier', t('Skew 이상 {{skewOut}}', { skewOut: sinkTableModel.counts.skewOut })],
            ['slew_viol', t('Slew 위반 {{slewViol}}', { slewViol: sinkTableModel.counts.slewViol })],
            ['macro', `Macro ${sinkTableModel.counts.macro}`],
            ['ff', `FF/Latch ${sinkTableModel.counts.ff.toLocaleString()}`],
          ] as [SinkFilterKind, string][]).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              className={`fp-cts-fchip${sinkFilter === k ? ' is-active' : ''}${k === 'oob' && sinkTableModel.counts.oob > 0 ? ' is-danger' : ''}`}
              onClick={() => { onSinkFilterChange(k); setRowLimit(150) }}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      <div className="fp-cts-sinks-scroll is-sidebar">
        <table className="fp-cts-sinks-tbl is-sidebar">
          <thead>
            <tr>
              <th><button type="button" onClick={() => onToggleSort('label')}>Sink Pin · Clock {sortArrow('label')}</button></th>
              <th className="is-num"><button type="button" onClick={() => onToggleSort('depth')}>Lvl {sortArrow('depth')}</button></th>
              <th className="is-num" title="Arrival Latency (ps)"><button type="button" onClick={() => onToggleSort('arrival')}>Arr(ps) {sortArrow('arrival')}</button></th>
              <th className="is-num" title="Skew (ps)"><button type="button" onClick={() => onToggleSort('skew_abs')}>Skew {sortArrow('skew_abs')}</button></th>
              <th className="is-num" title="Slew (ps)"><button type="button" onClick={() => onToggleSort('slew')}>Slew {sortArrow('slew')}</button></th>
            </tr>
          </thead>
          <tbody>
            {sinkTableModel.rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="fp-cts-empty-row">{t('조건에 맞는 Sink Pin이 없습니다.')}</td>
              </tr>
            ) : sinkTableModel.rows.map(row => {
              const isSel = view.selectedSinkIdx === row.sinkIdx
              const isHov = hoveredSinkIdx === row.sinkIdx
              return (
                <tr
                  key={row.sinkIdx}
                  className={`${isSel ? 'is-selected' : ''}${isHov ? ' is-hovered' : ''}${row.outOfBound ? ' is-oob' : ''}`}
                  onMouseEnter={() => onHoverSink(row.sinkIdx)}
                  onMouseLeave={() => onHoverSink(null)}
                  onClick={() => onSelectSink(row.sinkIdx, true)}
                  title={`${row.label} · ${row.clockName} · ${row.skewGroupName} · Bound: ${row.boundName} · (${row.xUm.toFixed(2)}, ${row.yUm.toFixed(2)}) µm`}
                >
                  <td className="is-pin-cell">
                    <div className="fp-cts-pin-main">
                      <span className="is-mono is-pin">{row.label}</span>
                      <span className={`fp-cts-kind-tag is-${row.kind === 'Macro CLK' ? 'macro' : 'ff'}`}>{row.kind === 'Macro CLK' ? 'Macro' : row.kind}</span>
                      {row.outOfBound && <span className="fp-cts-oob-tag">{t('이탈')}</span>}
                    </div>
                    <div className="fp-cts-pin-sub">
                      <i className="fp-cts-dot" style={{ background: clockColorHex(row.clockId, isDarkTheme) }} aria-hidden="true" />
                      <span>{row.clockName}</span>
                      {row.skewGroupName && row.skewGroupName !== 'default' && <span className="is-sep">· {row.skewGroupName}</span>}
                      {row.boundName && row.boundName !== '—' && <span className="is-sep">· {row.boundName}</span>}
                    </div>
                  </td>
                  <td className="is-num is-mono">
                    <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(row.depth, isDarkTheme, sinkDepthRange), color: depthColorHex(row.depth, isDarkTheme, sinkDepthRange) }}>
                      L{row.depth}
                    </span>
                  </td>
                  <td className="is-num is-mono"><b>{row.arrivalPs !== null ? row.arrivalPs.toFixed(1) : '—'}</b></td>
                  <td className={`is-num is-mono ${row.skewPs !== null ? (row.skewPs > 10 ? 'is-late' : row.skewPs < -10 ? 'is-early' : '') : ''}`}>
                    {row.skewPs !== null ? `${row.skewPs >= 0 ? '+' : ''}${row.skewPs.toFixed(1)}` : '—'}
                  </td>
                  <td className={`is-num is-mono ${row.slewViol ? 'is-danger' : ''}`}>
                    {row.slewPs !== null ? row.slewPs.toFixed(1) : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {sinkTableModel.matchedCount > sinkTableModel.rows.length && (
          <div className="fp-cts-load-more">
            <span>{t('{{rowCount}} / {{count}}개', { rowCount: sinkTableModel.rows.length.toLocaleString(), count: sinkTableModel.matchedCount.toLocaleString() })}</span>
            <button type="button" onClick={() => setRowLimit(n => n + 200)}>{t('+ 200개 더 보기')}</button>
          </div>
        )}
      </div>

      {/* Docked Selected Sink Pin Properties & Root → Sink Clock Path Breakdown */}
      {selectedSink ? (
        <div className="fp-cts-sink-detail-pane is-sidebar">
          <div className="fp-cts-detail-head">
            <div className="fp-cts-detail-title">
              <strong title={selectedSink.label}>{selectedSink.label}</strong>
              <div className="fp-cts-detail-tags">
                <span className="fp-cts-kind-tag">{selectedSink.kind} · {selectedSink.sinkRole}</span>
                {selectedSink.outOfBound && <span className="fp-cts-oob-tag">{t('Bound 이탈')}</span>}
                {selectedSink.skewOutlier && <span className="fp-cts-warn-tag">{t('Skew 이상')}</span>}
                {selectedSink.slewViol && <span className="fp-cts-warn-tag">{t('Slew 위반')}</span>}
              </div>
            </div>
            <div className="fp-row-btns">
              <button
                type="button"
                className="fp-cts-mini-btn"
                title={t('도면에서 이 Sink 위치로 포커스')}
                onClick={() => onFocusNodeInLayout?.(selectedSink.xUm, selectedSink.yUm)}
              >
                <Crosshair size={12} aria-hidden="true" />{t('포커스')}
              </button>
              <button
                type="button"
                className="fp-icon-btn"
                aria-label={t('Sink 선택 해제')}
                onClick={() => onViewChange({ ...view, selectedSinkIdx: null })}
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {selectedSinkClockChain.length > 1 && (
            <div className="fp-cts-clk-chain" aria-label={t('클럭 파생 계층 경로')}>
              {selectedSinkClockChain.map((ck, i) => (
                <Fragment key={ck.id}>
                  {i > 0 && <span className="fp-cts-chain-sep" aria-hidden="true">→</span>}
                  <button
                    type="button"
                    className="fp-cts-chain-pill"
                    onClick={() => onSelectClockId(ck.id)}
                    title={t('{{name}} 클럭 패밀리로 필터', { name: ck.name })}
                  >
                    <em className={`fp-cts-mg-badge ${store.isClockInferred(ck.id) ? 'is-g' : (store.isClockGenerated(ck.id) ? 'is-g' : 'is-m')}`}>
                      {store.isClockInferred(ck.id) ? 'I' : (store.isClockGenerated(ck.id) ? 'G' : 'M')}
                    </em>
                    {ck.name}
                    {ck.gen_rule ? <small>{ck.gen_rule}</small> : null}
                  </button>
                </Fragment>
              ))}
            </div>
          )}

          <div className="fp-cts-detail-grid">
            <div title={selectedSink.clockName}><span>Clock</span><strong><i className="fp-cts-dot" style={{ background: clockColorHex(selectedSink.clockId, isDarkTheme) }} />{selectedSink.clockName}</strong></div>
            <div title={selectedSink.skewGroupName}><span>Skew Group</span><strong>{selectedSink.skewGroupName}</strong></div>
            <div><span>Level</span><strong>L{selectedSink.depth}</strong></div>
            <div><span>Arrival</span><strong>{selectedSink.arrivalPs !== null ? `${selectedSink.arrivalPs} ps` : '—'}</strong></div>
            <div><span>Skew</span><strong>{selectedSink.skewPs !== null ? `${selectedSink.skewPs >= 0 ? '+' : ''}${selectedSink.skewPs} ps` : '—'}</strong></div>
            <div><span>Slew</span><strong>{selectedSink.slewPs !== null ? `${selectedSink.slewPs} ps` : '—'}</strong></div>
            <div title={selectedSink.boundName}><span>Bound</span><strong className={selectedSink.outOfBound ? 'is-danger' : ''}>{selectedSink.boundName}{selectedSink.outOfBound ? ` ${t('(이탈)')}` : ''}</strong></div>
            <div className="fp-cts-coord-cell" title={`(${selectedSink.xUm.toFixed(2)}, ${selectedSink.yUm.toFixed(2)}) µm`}><span>{t('좌표')}</span><strong>({selectedSink.xUm.toFixed(2)}, {selectedSink.yUm.toFixed(2)})</strong></div>
          </div>

          <div className="fp-cts-path-head">
            {t('Root → Sink 경로 ({{selectedSinkPathCount}}단계 · 클릭 시 포커스)', { selectedSinkPathCount: selectedSinkPath.length })}
          </div>
          <div className="fp-cts-path-scroll">
            <table className="fp-cts-path-tbl">
              <thead>
                <tr>
                  <th>Stage</th>
                  <th>Role</th>
                  <th className="is-num">Arrival</th>
                  <th className="is-num">+Δ</th>
                  <th className="is-num">Slew</th>
                </tr>
              </thead>
              <tbody>
                {selectedSinkPath.map((st, idx) => {
                  const nodeIdx = st.nodeId !== null ? store.nodeIdxById.get(st.nodeId) : undefined
                  const stageClkId = nodeIdx !== undefined ? store.nodes.clockId[nodeIdx] : selectedSink.clockId
                  const prevSt = idx > 0 ? selectedSinkPath[idx - 1] : null
                  const prevNodeIdx = prevSt && prevSt.nodeId !== null ? store.nodeIdxById.get(prevSt.nodeId) : undefined
                  const prevClkId = prevNodeIdx !== undefined ? store.nodes.clockId[prevNodeIdx] : stageClkId
                  const clkChanged = idx > 0 && stageClkId !== prevClkId
                  const isJoinTransition = Boolean(
                    clkChanged && (store.clockSetById.has(stageClkId) || (st.nodeId !== null && store.isSharedJoinNode(st.nodeId))),
                  )
                  return (
                    <tr
                      key={`${st.kind}-${st.idLabel}-${idx}`}
                      className={st.kind === 'sink' ? 'is-sink-stage' : undefined}
                      onClick={() => onFocusNodeInLayout?.(st.xUm, st.yUm)}
                      title={t('클릭 시 ({{xUm}}, {{yUm}}) µm 로 이동', { xUm: st.xUm.toFixed(1), yUm: st.yUm.toFixed(1) })}
                    >
                      <td className="is-mono">
                        <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(st.depth, isDarkTheme, treeDepthRange), color: depthColorHex(st.depth, isDarkTheme, treeDepthRange) }}>L{st.depth}</span>{' '}
                        {st.idLabel}
                        {clkChanged && (
                          <span
                            className="fp-cts-gen-tag"
                            title={isJoinTransition ? t('물리 배선 공유/합류 (clock_set · SDC 파생 계층 아님)') : undefined}
                            style={{
                              borderColor: clockColorHex(store.getPrimaryClockId(stageClkId), isDarkTheme),
                              color: clockColorHex(store.getPrimaryClockId(stageClkId), isDarkTheme),
                            }}
                          >
                            {isJoinTransition ? `JOIN · ${store.clockNameById.get(stageClkId)}` : store.clockNameById.get(stageClkId)}
                          </span>
                        )}
                      </td>
                      <td>{st.roleLabel}</td>
                      <td className="is-num is-mono">{st.arrivalPs !== null ? `${st.arrivalPs}` : '—'}</td>
                      <td className="is-num is-mono is-muted">{st.stageDelayPs !== null ? `+${st.stageDelayPs}` : '—'}</td>
                      <td className="is-num is-mono">{st.slewPs !== null ? `${st.slewPs}` : '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="fp-cts-quick-bar">
          <div className="fp-cts-quick-jumps">
            {sinkTableModel.worstLatIdx !== null && (
              <button type="button" onClick={() => onSelectSink(sinkTableModel.worstLatIdx!, true)}>
                {t('최대 Latency ({{maxLat}}ps)', { maxLat: sinkTableModel.maxLat?.toFixed(1) })}
              </button>
            )}
            {sinkTableModel.worstSkewIdx !== null && (
              <button type="button" onClick={() => onSelectSink(sinkTableModel.worstSkewIdx!, true)}>
                {t('최대 |Skew|')}
              </button>
            )}
            {sinkTableModel.firstOobIdx !== null && (
              <button type="button" className="is-danger" onClick={() => onSelectSink(sinkTableModel.firstOobIdx!, true)}>
                {t('Bound 이탈 ({{outOfBoundSinks}})', { outOfBoundSinks: sinkTableModel.counts.oob })}
              </button>
            )}
          </div>
          <small className="fp-cts-quick-hint">{t('행 또는 도면 Sink 클릭 시 Root → Sink 클럭 경로 표시')}</small>
        </div>
      )}
    </div>
  )
}
