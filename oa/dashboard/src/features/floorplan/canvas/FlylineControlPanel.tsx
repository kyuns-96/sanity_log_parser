import { useState } from 'react'
import { ArrowRight, ChevronDown, ChevronUp, Layers, Lock, Unlock, X } from 'lucide-react'
import type {
  ConnectivityPackSummary,
  FlylineDirection,
  FlylineMode,
  FlylineQueryResponse,
} from '../api/types'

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

export function FlylineControlPanel({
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
  onClose,
}: FlylineControlPanelProps) {
  const [listExpanded, setListExpanded] = useState(false)

  return (
    <div
      className="fp-floating-panel fp-flyline-panel"
      style={{
        position: 'absolute',
        top: 10,
        right: 12,
        width: 320,
        maxHeight: '72%',
        zIndex: 28,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: '8px 10px',
        borderRadius: 8,
        background: 'var(--bg-card, rgba(15, 23, 42, 0.92))',
        border: '1px solid var(--border-subtle, rgba(148, 163, 184, 0.28))',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.25)',
        fontSize: 11,
        backdropFilter: 'blur(6px)',
      }}
      onPointerDown={e => e.stopPropagation()}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
          <span>Data Flyline</span>
          <span style={{ fontSize: 10, opacity: 0.7 }}>
            {summary.net_count.toLocaleString()} nets
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className={`btn btn-xs ${pinnedTargets ? 'btn-primary' : 'btn-ghost'}`}
            onClick={onTogglePinTargets}
            disabled={activeTargets.length === 0 && !pinnedTargets}
            title={pinnedTargets ? '대상 고정 해제 (클릭에 따라 자동 전환)' : '현재 대상 고정 (다른 셀/매크로를 봐도 Flyline 유지)'}
          >
            {pinnedTargets ? <Lock size={12} /> : <Unlock size={12} />}
          </button>
          <button type="button" className="btn btn-xs btn-ghost" onClick={onClose} title="Data Flyline 닫기">
            <X size={12} />
          </button>
        </div>
      </div>

      {/* Mode & Direction selectors */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
        <div className="btn-group" style={{ display: 'inline-flex', gap: 2 }}>
          {([
            ['through_combi', 'Through-Combi'],
            ['direct_1hop', '1-Hop'],
          ] as const).map(([m, label]) => (
            <button
              key={m}
              type="button"
              className={`btn btn-xs ${mode === m ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => onModeChange(m)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="btn-group" style={{ display: 'inline-flex', gap: 2 }}>
          {([
            ['both', 'Both'],
            ['fanin', 'In'],
            ['fanout', 'Out'],
          ] as const).map(([d, label]) => (
            <button
              key={d}
              type="button"
              className={`btn btn-xs ${direction === d ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => onDirectionChange(d)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Fanout threshold & Bundle */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ opacity: 0.78 }}>Max FO</span>
          <select
            value={maxFanout}
            onChange={e => onMaxFanoutChange(Number(e.target.value))}
            style={{ fontSize: 11, padding: '1px 4px', borderRadius: 4, background: 'var(--bg-subtle, transparent)', border: '1px solid var(--border-subtle, rgba(148,163,184,0.3))' }}
          >
            {[16, 32, 64, 128, 256, 512].map(v => (
              <option key={v} value={v}>{v}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={`btn btn-xs ${bundleByModule ? 'btn-primary' : 'btn-ghost'}`}
          onClick={() => onBundleByModuleChange(!bundleByModule)}
          title="모듈/매크로 단위로 선 묶기"
        >
          <Layers size={11} />
          <span>Bundle</span>
        </button>
      </div>

      {/* Legend */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 10, opacity: 0.85 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ width: 10, height: 2, background: '#38bdf8', display: 'inline-block' }} />
          Fanin (Driver→)
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ width: 10, height: 2, background: '#fb923c', display: 'inline-block' }} />
          Fanout (→Load)
        </span>
      </div>

      {/* Target & Stats status */}
      {activeTargets.length === 0 ? (
        <div style={{ padding: '6px 4px', opacity: 0.72, lineHeight: 1.4 }}>
          Memory(Macro), Flip-Flop, Latch, 또는 Combi 셀을 클릭하면 Data Flyline이 표시됩니다.
        </div>
      ) : loading ? (
        <div style={{ padding: '4px 2px', opacity: 0.8 }}>
          조회 중… ({activeTargets.length}개 대상)
        </div>
      ) : error ? (
        <div style={{ padding: '4px 2px', color: '#f87171' }}>{error}</div>
      ) : data ? (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px', fontSize: 10.5, borderTop: '1px solid var(--border-subtle, rgba(148,163,184,0.2))', paddingTop: 5 }}>
            <span>대상 <b>{data.resolved_targets.length}</b></span>
            <span style={{ color: '#38bdf8' }}>In <b>{data.stats.total_fanin}</b> ({data.stats.unique_fanin_endpoints})</span>
            <span style={{ color: '#fb923c' }}>Out <b>{data.stats.total_fanout}</b> ({data.stats.unique_fanout_endpoints})</span>
            <span>Max <b>{data.stats.max_distance_um.toFixed(1)}µm</b></span>
            <span>Avg <b>{data.stats.avg_distance_um.toFixed(1)}µm</b></span>
            {data.stats.skipped_high_fanout_nets > 0 && (
              <span style={{ opacity: 0.72 }}>HF제외 {data.stats.skipped_high_fanout_nets}</span>
            )}
          </div>

          {data.lines.length > 0 && (
            <div style={{ borderTop: '1px solid var(--border-subtle, rgba(148,163,184,0.2))', paddingTop: 4 }}>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                style={{ width: '100%', justifyContent: 'space-between', padding: '2px 4px' }}
                onClick={() => setListExpanded(v => !v)}
              >
                <span>원거리 상위 연결 ({Math.min(data.lines.length, 30)} / {data.stats.total_lines})</span>
                {listExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </button>
              {listExpanded && (
                <div style={{ maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 }}>
                  {data.lines.slice(0, 30).map((ln, idx) => {
                    const isIn = ln.direction === 'fanin'
                    const remoteName = isIn ? ln.src_name : ln.dst_name
                    const remoteKind = isIn ? ln.src_kind : ln.dst_kind
                    const pinLabel = isIn ? ln.dst_pin : ln.src_pin
                    const active = hoverIndex === idx
                    return (
                      <div
                        key={`${ln.direction}-${ln.src_name}-${ln.dst_name}-${idx}`}
                        onMouseEnter={() => onHoverIndexChange(idx)}
                        onMouseLeave={() => onHoverIndexChange(null)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 4,
                          padding: '2px 4px',
                          borderRadius: 4,
                          cursor: 'pointer',
                          background: active ? 'rgba(250, 204, 21, 0.16)' : 'transparent',
                        }}
                        title={`${ln.src_name}${ln.src_pin ? '/' + ln.src_pin : ''} -> ${ln.dst_name}${ln.dst_pin ? '/' + ln.dst_pin : ''} (${ln.net_name}, ${ln.hops} hop)`}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <span style={{ color: isIn ? '#38bdf8' : '#fb923c', fontWeight: 700, fontSize: 9.5 }}>
                            {isIn ? 'IN' : 'OUT'}
                          </span>
                          <span style={{ fontSize: 9, opacity: 0.72, padding: '0 3px', borderRadius: 3, border: '1px solid rgba(148,163,184,0.3)' }}>
                            {KIND_BADGE[remoteKind] || remoteKind}
                          </span>
                          {pinLabel && <span style={{ opacity: 0.7, fontSize: 9.5 }}>{pinLabel}</span>}
                          <ArrowRight size={9} style={{ flexShrink: 0, opacity: 0.5 }} />
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{shortLeaf(remoteName)}</span>
                        </span>
                        <span style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums', opacity: 0.85, fontSize: 10 }}>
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
}
