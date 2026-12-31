import { memo, useState } from 'react'
import { ArrowRight, ChevronDown, ChevronUp, CircuitBoard, Layers, Lock, Unlock, X } from 'lucide-react'
import type {
  ConnectivityPackSummary,
  FlylineDirection,
  FlylineMode,
  FlylineQueryResponse,
} from '../api/types'
import { Trans, useTranslation } from 'react-i18next'

export interface FlylineControlPanelProps {
  summary: ConnectivityPackSummary
  mode: FlylineMode
  onModeChange: (m: FlylineMode) => void
  direction: FlylineDirection
  onDirectionChange: (d: FlylineDirection) => void
  maxFanout: number
  onMaxFanoutChange: (v: number) => void
  bundleByModule: boolean
  onBundleByModuleChange: (v: boolean) => void
  pinnedTargets: string[] | null
  onTogglePinTargets: () => void
  activeTargets: string[]
  data: FlylineQueryResponse | null
  loading: boolean
  error: string | null
  hoverIndex: number | null
  onHoverIndexChange: (idx: number | null) => void
  onOpenSchematicSplit?: (target?: string) => void
  onClose: () => void
}

function shortLeaf(name: string): string {
  const parts = name.split('/')
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : name
}

const KIND_BADGE: Record<string, string> = {
  macro: 'MEM',
  ff: 'FF',
  lat: 'LAT',
  std: 'COMB',
  port: 'PORT',
}

const MAX_FANOUT_OPTIONS = [512, 1024, 2048, 4096, 8192] as const

export const FlylineControlPanel = memo(function FlylineControlPanel({
  summary,
  mode,
  onModeChange,
  direction,
  onDirectionChange,
  maxFanout,
  onMaxFanoutChange,
  bundleByModule,
  onBundleByModuleChange,
  pinnedTargets,
  onTogglePinTargets,
  activeTargets,
  data,
  loading,
  error,
  hoverIndex,
  onHoverIndexChange,
  onOpenSchematicSplit,
  onClose,
}: FlylineControlPanelProps) {
  const { t } = useTranslation()
  const [listExpanded, setListExpanded] = useState(false)
  const fanoutOptions = MAX_FANOUT_OPTIONS.includes(maxFanout as (typeof MAX_FANOUT_OPTIONS)[number])
    ? MAX_FANOUT_OPTIONS
    : [...MAX_FANOUT_OPTIONS, maxFanout].sort((a, b) => a - b)

  return (
    <div
      className="fp-floating-panel fp-flyline-panel"
      role="region"
      aria-label={t('Data Flyline 제어 패널')}
      onPointerDown={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onWheel={e => e.stopPropagation()}
    >
      <div className="fp-flyline-head">
        <div className="fp-flyline-title">
          <span>Data Flyline</span>
          <span className="fp-flyline-pill">
            {summary.net_count.toLocaleString()} nets
          </span>
        </div>
        <div className="fp-flyline-head-actions">
          {onOpenSchematicSplit && (
            <button
              type="button"
              className="fp-flyline-icon-btn"
              onClick={() => onOpenSchematicSplit(activeTargets[0])}
              title={t('우측 분할에서 Verdi 스타일 Schematic Trace 열기 (셀·넷 양방향 연동)')}
              aria-label={t('Schematic Trace 분할 열기')}
            >
              <CircuitBoard size={12} />
            </button>
          )}
          <button
            type="button"
            className={`fp-flyline-icon-btn${pinnedTargets ? ' is-active' : ''}`}
            aria-pressed={Boolean(pinnedTargets)}
            onClick={onTogglePinTargets}
            disabled={activeTargets.length === 0 && !pinnedTargets}
            title={pinnedTargets ? t('대상 고정 해제 (클릭에 따라 자동 전환)') : t('현재 대상 고정 (다른 셀/매크로를 봐도 Flyline 유지)')}
          >
            {pinnedTargets ? <Lock size={12} /> : <Unlock size={12} />}
          </button>
          <button
            type="button"
            className="fp-flyline-icon-btn"
            aria-label={t('Data Flyline 닫기')}
            onClick={onClose}
            title={t('Data Flyline 닫기')}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Mode & Direction selectors */}
      <div className="fp-flyline-controls-row">
        <div className="fp-flyline-seg" role="group" aria-label={t('추적 모드')}>
          {([
            ['through_combi', 'Through-Combi'],
            ['direct_1hop', '1-Hop'],
          ] as const).map(([m, label]) => (
            <button
              key={m}
              type="button"
              className={`fp-flyline-seg-btn${mode === m ? ' is-active' : ''}`}
              aria-pressed={mode === m}
              onClick={() => onModeChange(m)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="fp-flyline-seg" role="group" aria-label={t('방향 필터')}>
          {([
            ['both', 'Both'],
            ['fanin', 'In'],
            ['fanout', 'Out'],
          ] as const).map(([d, label]) => (
            <button
              key={d}
              type="button"
              className={`fp-flyline-seg-btn${direction === d ? ' is-active' : ''}`}
              aria-pressed={direction === d}
              onClick={() => onDirectionChange(d)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Fanout threshold & Bundle */}
      <div className="fp-flyline-controls-row">
        <label className="fp-flyline-field">
          <span>Max FO</span>
          <select
            className="fp-flyline-select"
            value={maxFanout}
            onChange={e => onMaxFanoutChange(Number(e.target.value))}
          >
            {fanoutOptions.map(v => (
              <option key={v} value={v}>{v}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={`fp-flyline-btn${bundleByModule ? ' is-active' : ''}`}
          aria-pressed={bundleByModule}
          onClick={() => onBundleByModuleChange(!bundleByModule)}
          title={t('모듈/매크로 단위로 선 묶기')}
        >
          <Layers size={11} />
          <span>Bundle</span>
        </button>
      </div>

      {/* Legend */}
      <div className="fp-flyline-legend">
        <span className="fp-flyline-legend-item">
          <span className="fp-flyline-swatch is-in" aria-hidden="true" />
          Fanin (Driver→)
        </span>
        <span className="fp-flyline-legend-item">
          <span className="fp-flyline-swatch is-out" aria-hidden="true" />
          Fanout (→Load)
        </span>
      </div>

      {/* Target & Stats status */}
      {activeTargets.length === 0 ? (
        <div className="fp-flyline-hint">
          {t('Memory(Macro), Flip-Flop, Latch, 또는 Combi 셀을 클릭하면 Data Flyline이 표시됩니다. (Shift/Ctrl+클릭·드래그로 다중 선택)')}
        </div>
      ) : loading ? (
        <div className="fp-flyline-loading">
          {t('조회 중… ({{count}}개 대상)', { count: activeTargets.length })}
        </div>
      ) : error ? (
        <div className="fp-flyline-error">{error}</div>
      ) : data ? (
        <>
          <div className="fp-flyline-stats">
            <span><Trans t={t} i18nKey="대상 <b>{{resolvedTargetCount}}</b>" values={{ resolvedTargetCount: data.resolved_targets.length }} components={{ b: <b /> }} /></span>
            <span className="is-in">In <b>{data.stats.total_fanin}</b> ({data.stats.unique_fanin_endpoints})</span>
            <span className="is-out">Out <b>{data.stats.total_fanout}</b> ({data.stats.unique_fanout_endpoints})</span>
            <span>Max <b>{data.stats.max_distance_um.toFixed(1)}µm</b></span>
            <span>Avg <b>{data.stats.avg_distance_um.toFixed(1)}µm</b></span>
            {data.stats.truncated && (
              <span className="is-muted" title={t('대상별 균등 배분으로 상위 원거리 연결 표시 중')}>
                <Trans t={t} i18nKey="표시 <b>{{shownLines}}</b>/{{totalLines}}" values={{ shownLines: data.stats.shown_lines, totalLines: data.stats.total_lines }} components={{ b: <b /> }} />
              </span>
            )}
            {data.stats.skipped_high_fanout_nets > 0 && (
              <span className="is-muted">{t('HF제외 {{skippedHighFanoutNets}}', { skippedHighFanoutNets: data.stats.skipped_high_fanout_nets })}</span>
            )}
          </div>

          {data.lines.length > 0 && (
            <div className="fp-flyline-list-wrap">
              <button
                type="button"
                className="fp-flyline-list-toggle"
                aria-expanded={listExpanded}
                onClick={() => setListExpanded(v => !v)}
              >
                <span>{t('원거리 상위 연결 ({{lineCount}} / {{totalLines}})', { lineCount: Math.min(data.lines.length, 30), totalLines: data.stats.total_lines })}</span>
                {listExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </button>
              {listExpanded && (
                <div className="fp-flyline-list">
                  {data.lines.slice(0, 30).map((ln, idx) => {
                    const isIn = ln.direction === 'fanin'
                    const remoteName = isIn ? ln.src_name : ln.dst_name
                    const remoteKind = isIn ? ln.src_kind : ln.dst_kind
                    const pinLabel = isIn ? ln.dst_pin : ln.src_pin
                    const active = hoverIndex === idx
                    return (
                      <div
                        key={`${ln.direction}-${ln.src_name}-${ln.dst_name}-${idx}`}
                        className={`fp-flyline-row${active ? ' is-active' : ''}`}
                        onMouseEnter={() => onHoverIndexChange(idx)}
                        onMouseLeave={() => onHoverIndexChange(null)}
                        title={`${ln.src_name}${ln.src_pin ? '/' + ln.src_pin : ''} -> ${ln.dst_name}${ln.dst_pin ? '/' + ln.dst_pin : ''} (${ln.net_name}, ${ln.hops} hop)`}
                      >
                        <span className="fp-flyline-row-main">
                          <span className={`fp-flyline-dir ${isIn ? 'is-in' : 'is-out'}`}>
                            {isIn ? 'IN' : 'OUT'}
                          </span>
                          <span className="fp-flyline-kind">
                            {KIND_BADGE[remoteKind] || remoteKind}
                          </span>
                          {pinLabel && <span className="fp-flyline-pin">{pinLabel}</span>}
                          <ArrowRight size={9} className="fp-flyline-arrow" aria-hidden="true" />
                          <span className="fp-flyline-name">{shortLeaf(remoteName)}</span>
                        </span>
                        <span className="fp-flyline-dist">
                          {ln.distance_um.toFixed(0)}µm · {ln.hops}h
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </>
      ) : null}
    </div>
  )
})
