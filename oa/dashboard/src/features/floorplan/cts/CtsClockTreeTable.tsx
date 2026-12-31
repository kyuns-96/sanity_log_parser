/**
 * Recursive collapsible multi-level Clock Tree Analysis table (`M → G → SG`)
 * with quick search, expand/collapse all, and rolled-up family Sink/Skew/OOB totals.
 */

import { Fragment, type Dispatch, type SetStateAction } from 'react'
import { ChevronDown, ChevronRight, Search } from 'lucide-react'
import { clockColorHex, type CtsPackStore, type CtsViewState } from '../ctsPack'
import type { OrderedClockItem, SkewGroupRowStat } from './useCtsAnalyzerModel'
import { useTranslation } from 'react-i18next'

export interface CtsClockTreeTableProps {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  isDarkTheme: boolean
  isPaneMode: boolean
  hasHierarchy: boolean
  masterCount: number
  generatedCount: number
  clockQuery: string
  onClockQueryChange: (q: string) => void
  expandedClocks: Record<number, boolean>
  setExpandedClocks: Dispatch<SetStateAction<Record<number, boolean>>>
  onExpandAll: () => void
  onCollapseAll: () => void
  visibleClockTreeRows: OrderedClockItem[]
  skewGroupsByClockId: Map<number, SkewGroupRowStat[]>
  skewGroupFilter: string
  onSkewGroupFilterChange: (sg: string) => void
  activeClockIds: Set<number> | null
  onSelectClockId: (nextId: number | null) => void
}

export function CtsClockTreeTable({
  store,
  view,
  onViewChange,
  isDarkTheme,
  isPaneMode,
  hasHierarchy,
  masterCount,
  generatedCount,
  clockQuery,
  onClockQueryChange,
  expandedClocks,
  setExpandedClocks,
  onExpandAll,
  onCollapseAll,
  visibleClockTreeRows,
  skewGroupsByClockId,
  skewGroupFilter,
  onSkewGroupFilterChange,
  activeClockIds,
  onSelectClockId,
}: CtsClockTreeTableProps) {
  const { t } = useTranslation()
  return (
    <div className={`fp-cts-cta-card${isPaneMode ? ' is-pane' : ''}`}>
      <div className="fp-cts-pane-meta is-cta-bar">
        <div className="fp-cts-cta-bar-left">
          <strong>{t('Clock 계층 ({{masterCount}})', { masterCount: hasHierarchy ? `M${masterCount} · G${generatedCount}` : `${store.index.clocks.length}` })}</strong>
        </div>
        <div className="fp-cts-cta-bar-right">
          <label className="fp-cts-search-box is-mini">
            <Search size={11} aria-hidden="true" />
            <input
              type="text"
              placeholder={t('클럭 검색…')}
              value={clockQuery}
              onChange={e => onClockQueryChange(e.target.value)}
            />
          </label>
          <button type="button" className="fp-cts-tiny-btn" onClick={onExpandAll} title={t('모든 클럭 계층 펼치기')}>{t('펼침')}</button>
          <button type="button" className="fp-cts-tiny-btn" onClick={onCollapseAll} title={t('Root Master만 보이도록 접기')}>{t('접기')}</button>
        </div>
      </div>
      <div className="fp-cts-sinks-scroll is-cta-scroll">
        <table className="fp-cts-sinks-tbl fp-cts-cta-tbl">
          <thead>
            <tr>
              <th>{t('Clock 계층 (M → G → SG)')}</th>
              <th className="is-num">Sinks</th>
              <th className="is-num">Lvl</th>
              <th className="is-num">Latency</th>
              <th className="is-num">Skew</th>
              <th className="is-num">{t('이탈')}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              className={`is-all-clk-row${view.clockId === null ? ' is-selected' : ''}`}
              onClick={() => onSelectClockId(null)}
              title={store.duplicateSinkCount > 0 ? t('전체 고유 Sink Pin (중복 {{count}}건 제외)', { count: store.duplicateSinkCount.toLocaleString() }) : t('전체 고유 Sink Pin')}
            >
              <td className="is-mono"><b>{t('전체 Clock ({{clockCount}})', { clockCount: store.index.clocks.length })}</b></td>
              <td className="is-num is-mono"><b>{store.uniqueSinkCount.toLocaleString()}</b></td>
              <td className="is-num is-mono is-muted">L0~{store.index.totals.max_depth}</td>
              <td className="is-num is-mono is-muted">—</td>
              <td className="is-num is-mono">{store.index.totals.global_worst_skew_ps !== null ? store.index.totals.global_worst_skew_ps.toFixed(1) : '—'}</td>
              <td className={`is-num is-mono ${store.uniqueOobSinkCount > 0 ? 'is-danger' : 'is-muted'}`}>
                {store.uniqueOobSinkCount}
              </td>
            </tr>
            {visibleClockTreeRows.length === 0 ? (
              <tr>
                <td colSpan={6} className="fp-cts-empty-row">{t('일치하는 클럭이 없습니다.')}</td>
              </tr>
            ) : visibleClockTreeRows.map(item => {
              const { clock: ck, depth, isGenerated, childIds, family } = item
              const skewGroups = skewGroupsByClockId.get(ck.id) || []
              const hasKids = childIds.length > 0
              const hasDagKids = family.descendantCount > 0
              const canExpand = hasKids || skewGroups.length > 1
              const isExp = Boolean(expandedClocks[ck.id])
              const isClkActive = view.clockId === ck.id && skewGroupFilter === 'all'
              const inActiveFam = activeClockIds !== null && activeClockIds.has(ck.id) && view.clockId !== ck.id
              const displaySinks = hasDagKids ? family.familySinks : family.directSinks
              const displayMinD = hasDagKids ? family.minDepth : ck.min_depth
              const displayMaxD = hasDagKids ? family.maxDepth : ck.max_depth
              const displayMinL = hasDagKids ? family.minLat : ck.min_latency_ps
              const displayMaxL = hasDagKids ? family.maxLat : ck.max_latency_ps
              const displaySkew = hasDagKids ? family.globalSkew : ck.global_skew_ps
              const displayOob = hasDagKids ? family.familyOob : family.directOob
              const parentIds = store.parentClockIdsById.get(ck.id) || []
              const sharedPeerIds = store.getSharedPeerClockIds(ck.id)
              const isInf = store.isClockInferred(ck.id)
              const multiParentLabel = parentIds.length > 1
                ? ` ${t('· SDC 다중 부모({{parentIds}})', { parentIds: parentIds.map(pid => store.clockNameById.get(pid) || `clk_${pid}`).join(', ') })}`
                : ''
              const sharedPeerLabel = sharedPeerIds.length > 0
                ? ` ${t('· 물리 공유/합류({{sharedPeerIds}})', { sharedPeerIds: sharedPeerIds.map(pid => store.clockNameById.get(pid) || `clk_${pid}`).join(', ') })}`
                : ''

              return (
                <Fragment key={`clk-node-${ck.id}`}>
                  <tr
                    className={`${isClkActive ? 'is-selected' : inActiveFam ? 'is-in-family' : ''}`}
                    onClick={() => onSelectClockId(ck.id)}
                    title={hasDagKids
                      ? t('{{name}}{{multiParentLabel}}{{sharedPeerLabel}} · 직접 {{directSinks}} / 하위 {{count}}개 포함 고유 {{familySinks}} sinks', { name: ck.name, multiParentLabel, sharedPeerLabel, directSinks: family.directSinks.toLocaleString(), count: family.descendantCount, familySinks: family.familySinks.toLocaleString() })
                      : t('{{name}}{{multiParentLabel}}{{sharedPeerLabel}} · 고유 {{directSinks}} sinks', { name: ck.name, multiParentLabel, sharedPeerLabel, directSinks: family.directSinks.toLocaleString() })}
                  >
                    <td className="is-mono is-cta-name" style={{ paddingLeft: `${5 + depth * 12}px` }}>
                      {canExpand ? (
                        <button
                          type="button"
                          className="fp-cts-exp-btn"
                          aria-label={isExp ? t('하위 접기') : t('하위 펼치기')}
                          onClick={e => {
                            e.stopPropagation()
                            setExpandedClocks(prev => ({ ...prev, [ck.id]: !prev[ck.id] }))
                          }}
                        >
                          {isExp ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        </button>
                      ) : (
                        <span className="fp-cts-exp-spacer" aria-hidden="true" />
                      )}
                      <em className={`fp-cts-mg-badge ${isInf ? 'is-g' : (isGenerated ? 'is-g' : 'is-m')}`}>{isInf ? 'I' : (isGenerated ? 'G' : 'M')}</em>
                      <i className="fp-cts-dot" style={{ background: clockColorHex(ck.id, isDarkTheme) }} aria-hidden="true" />
                      <b className="fp-cts-clk-lbl">{ck.name}</b>
                      {ck.gen_rule && <span className="fp-cts-rule-tag">{ck.gen_rule}</span>}
                      {parentIds.length > 1 && <span className="fp-cts-rule-tag" title={multiParentLabel.slice(3)}>MUX×{parentIds.length}</span>}
                      {sharedPeerIds.length > 0 && (
                        <span className="fp-cts-rule-tag" title={t('물리 배선 공유/합류 (clock_set · 계층 부모 아님): {{sharedPeerIds}}', { sharedPeerIds: sharedPeerIds.map(pid => store.clockNameById.get(pid) || `clk_${pid}`).join(', ') })}>
                          JOIN×{sharedPeerIds.length}
                        </span>
                      )}
                      {hasKids && !isExp && <span className="fp-cts-sub-cnt">+{family.descendantCount}</span>}
                    </td>
                    <td className="is-num is-mono">{displaySinks.toLocaleString()}</td>
                    <td className="is-num is-mono is-muted">{displayMinD}~{displayMaxD}</td>
                    <td className="is-num is-mono">
                      {displayMinL !== null && displayMaxL !== null
                        ? `${Math.round(displayMinL)}~${Math.round(displayMaxL)}`
                        : '—'}
                    </td>
                    <td className="is-num is-mono"><b>{displaySkew !== null ? displaySkew.toFixed(1) : '—'}</b></td>
                    <td className={`is-num is-mono ${displayOob > 0 ? 'is-danger' : 'is-muted'}`}>
                      {displayOob}
                    </td>
                  </tr>
                  {!hasKids && isExp && skewGroups.length > 1 && skewGroups.map(sg => {
                    const isSgAct = view.clockId === ck.id && skewGroupFilter === sg.name
                    return (
                      <tr
                        key={`sg-${ck.id}-${sg.sgId}`}
                        className={`is-sg-row${isSgAct ? ' is-selected' : ''}`}
                        onClick={() => {
                          onSkewGroupFilterChange(isSgAct ? 'all' : sg.name)
                          onViewChange({ ...view, clockId: ck.id, selectedNodeId: null, selectedSinkIdx: null })
                        }}
                        title={t('클릭 시 해당 Skew Group 기준으로 Latency Graph 및 Sink Pins 필터링')}
                      >
                        <td className="is-mono is-cta-sg" style={{ paddingLeft: `${20 + depth * 12}px` }}>
                          <em className="fp-cts-mg-badge is-sg">SG</em>
                          {sg.name}
                        </td>
                        <td className="is-num is-mono">{sg.sinkCount.toLocaleString()}</td>
                        <td className="is-num is-mono is-muted">L{sg.minDepth}~{sg.maxDepth}</td>
                        <td className="is-num is-mono is-muted">
                          {sg.minLat !== null && sg.maxLat !== null ? `${Math.round(sg.minLat)}~${Math.round(sg.maxLat)}` : '—'}
                        </td>
                        <td className="is-num is-mono">{sg.skewPs !== null ? sg.skewPs.toFixed(1) : '—'}</td>
                        <td className={`is-num is-mono ${sg.oobCount > 0 ? 'is-danger' : 'is-muted'}`}>{sg.oobCount}</td>
                      </tr>
                    )
                  })}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
