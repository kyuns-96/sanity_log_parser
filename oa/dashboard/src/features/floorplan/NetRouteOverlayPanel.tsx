import { memo, useMemo, useState } from 'react'
import { Crosshair, GitCompareArrows, Layers, Loader2, LocateFixed, Search, Sparkles, X } from 'lucide-react'
import type { NetRoutePackSummary } from './api/types'
import { metalColorHex } from './ctsPack'
import type {
  NetRouteDiffChangedNet,
  NetRouteOverlayMode,
  NetRouteRenderBuffer,
} from './netRoutePack'
import type { MatchedNetPin, MatchedNetPinsSummary } from './pinPack'
import { Trans, useTranslation } from 'react-i18next'

export interface NetRouteOverlayPanelProps {
  summary: NetRoutePackSummary
  mode: NetRouteOverlayMode
  onModeChange: (mode: NetRouteOverlayMode) => void
  onClose: () => void
  buffer: NetRouteRenderBuffer | null
  loading: boolean
  error: string | null
  /** True when viewport is wider than auto-LOD threshold in viewport mode. */
  zoomedOutForAutoLod: boolean
  viewportWidthUm: number
  viewportHeightUm: number
  lodMaxWidthUm: number
  onForceLoadViewport: () => void
  hasRoutingPack: boolean
  onSwitchToRoutingHeatmap: () => void
  /** Search controls */
  searchQuery: string
  onSearchQueryChange: (q: string) => void
  searchKind: 'prefix' | 'exact'
  onSearchKindChange: (kind: 'prefix' | 'exact') => void
  onRunSearch: (overrideQuery?: string, overrideKind?: 'prefix' | 'exact') => void
  /** ECO Diff controls */
  canRunDiff: boolean
  onReloadDiff: () => void
  showDiffContext: boolean
  onShowDiffContextChange: (v: boolean) => void
  /** GPU rendering controls */
  layerMask: number
  onLayerMaskChange: (mask: number) => void
  showVias: boolean
  onShowViasChange: (v: boolean) => void
  opacity: number
  onOpacityChange: (v: number) => void
  onFitBbox: (bbox: [number, number, number, number]) => void
  gpuDrawMs: number
  isWebGl2: boolean
  /** DAFPPIN1 real-time net↔pin matching */
  hasPinPack?: boolean
  matchedPins?: MatchedNetPinsSummary | null
  focusedMatchedPinId?: string | null
  onFocusMatchedPin?: (pin: MatchedNetPin) => void
}

function fmtCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  return n.toLocaleString()
}

export const NetRouteOverlayPanel = memo(function NetRouteOverlayPanel({
  summary,
  mode,
  onModeChange,
  onClose,
  buffer,
  loading,
  error,
  zoomedOutForAutoLod,
  viewportWidthUm,
  viewportHeightUm,
  lodMaxWidthUm,
  onForceLoadViewport,
  hasRoutingPack,
  onSwitchToRoutingHeatmap,
  searchQuery,
  onSearchQueryChange,
  searchKind,
  onSearchKindChange,
  onRunSearch,
  canRunDiff,
  onReloadDiff,
  showDiffContext,
  onShowDiffContextChange,
  layerMask,
  onLayerMaskChange,
  showVias,
  onShowViasChange,
  opacity,
  onOpacityChange,
  onFitBbox,
  gpuDrawMs,
  isWebGl2,
  hasPinPack = false,
  matchedPins = null,
  focusedMatchedPinId = null,
  onFocusMatchedPin,
}: NetRouteOverlayPanelProps) {
  const { t } = useTranslation()
  const [diffFilter, setDiffFilter] = useState('')
  const [diffStatusFilter, setDiffStatusFilter] = useState<'all' | 'added' | 'modified' | 'removed'>('all')

  const metalLayers = useMemo(() => {
    if (buffer?.meta.metal_layers?.length) return buffer.meta.metal_layers
    if (summary.metal_layers?.length) return summary.metal_layers
    return ['M1', 'M2', 'M3', 'M4', 'M5', 'M6']
  }, [buffer?.meta.metal_layers, summary.metal_layers])

  const allLayersMask = useMemo(() => {
    let m = 0
    for (let i = 0; i < Math.min(24, metalLayers.length); i++) m |= 1 << i
    return m || 0xffffff
  }, [metalLayers.length])

  const filteredChangedNets = useMemo<NetRouteDiffChangedNet[]>(() => {
    const list = buffer?.meta.changed_nets || []
    if (!list.length) return []
    const q = diffFilter.trim().toLowerCase()
    return list.filter(item => {
      if (diffStatusFilter !== 'all' && item.status !== diffStatusFilter) return false
      if (q && !item.name.toLowerCase().includes(q)) return false
      return true
    })
  }, [buffer?.meta.changed_nets, diffFilter, diffStatusFilter])

  const toggleLayerBit = (idx: number) => {
    if (idx < 0 || idx >= 24) return
    onLayerMaskChange(layerMask ^ (1 << idx))
  }

  return (
    <div
      className="fp-netroute-hud"
      role="region"
      aria-label={t('Data Routes (DAFPNET1) 제어 패널')}
      onMouseDown={e => e.stopPropagation()}
      onWheel={e => e.stopPropagation()}
    >
      <div className="fp-netroute-hud-head">
        <div className="fp-netroute-hud-title">
          <Layers size={14} aria-hidden="true" />
          <span>Data Routes</span>
          <span className="fp-netroute-pill">{fmtCompact(summary.net_count)} nets</span>
          <span className="fp-netroute-pill">{fmtCompact(summary.segment_count)} segs</span>
        </div>
        <button type="button" className="fp-netroute-close" aria-label={t('Data Routes 닫기')} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      {/* Mode selector */}
      <div className="fp-netroute-tabs" role="tablist" aria-label={t('배선 표시 모드')}>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'viewport'}
          className={`fp-netroute-tab${mode === 'viewport' ? ' is-active' : ''}`}
          onClick={() => onModeChange('viewport')}
        >
          <Crosshair size={12} aria-hidden="true" />
          Viewport
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'search'}
          className={`fp-netroute-tab${mode === 'search' ? ' is-active' : ''}`}
          onClick={() => onModeChange('search')}
        >
          <Search size={12} aria-hidden="true" />
          {t('Net 검색')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'diff'}
          className={`fp-netroute-tab${mode === 'diff' ? ' is-active' : ''}`}
          onClick={() => onModeChange('diff')}
        >
          <GitCompareArrows size={12} aria-hidden="true" />
          ECO Diff
        </button>
      </div>

      {/* Mode-specific body */}
      {mode === 'viewport' && (
        <div className="fp-netroute-section">
          <div className="fp-netroute-row-between">
            <span className="fp-netroute-muted">
              {t('현재 화면: {{viewportWidthUm}}×{{viewportHeightUm}} µm', { viewportWidthUm: Math.round(viewportWidthUm), viewportHeightUm: Math.round(viewportHeightUm) })}
            </span>
            {loading && (
              <span className="fp-netroute-loading">
                <Loader2 size={12} className="fp-spin" /> {t('로딩 중')}
              </span>
            )}
          </div>
          {zoomedOutForAutoLod ? (
            <div className="fp-netroute-lod-notice">
              <p>
                <Trans t={t} i18nKey="자동 배선 로드는 <strong>{{lodMaxWidthUm}} µm</strong> 이하로 줌인할 때 활성화됩니다. 전체 칩에서는 <code>DAFPRTG1</code> 혼잡도 히트맵을 권장합니다." values={{ lodMaxWidthUm: Math.round(lodMaxWidthUm) }} components={{ strong: <strong />, code: <code /> }} />
              </p>
              <div className="fp-netroute-btn-row">
                <button type="button" className="fp-netroute-btn is-primary" onClick={onForceLoadViewport} disabled={loading}>
                  <Sparkles size={12} /> {t('현재 영역 강제 로드')}
                </button>
                {hasRoutingPack && (
                  <button type="button" className="fp-netroute-btn" onClick={onSwitchToRoutingHeatmap}>
                    {t('Routing 히트맵 켜기')}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="fp-netroute-hint">
              {t('줌인 영역 이동 시 8×8 타일 프루닝 + LRU 캐시로 자동 갱신됩니다.')}
            </div>
          )}
        </div>
      )}

      {mode === 'search' && (
        <div className="fp-netroute-section">
          <form
            className="fp-netroute-search-form"
            onSubmit={e => {
              e.preventDefault()
              onRunSearch()
            }}
          >
            <input
              type="text"
              className="fp-netroute-input"
              value={searchQuery}
              onChange={e => onSearchQueryChange(e.target.value)}
              placeholder={searchKind === 'prefix' ? t('계층 프리픽스 (예: u_core/u_pipe0/)') : t('정확한 넷 이름 (쉼표 구분)')}
              aria-label={t('검색할 넷 이름 또는 프리픽스')}
            />
            <button type="submit" className="fp-netroute-btn is-primary" disabled={loading || !searchQuery.trim()}>
              {loading ? <Loader2 size={12} className="fp-spin" /> : <Search size={12} />}
              {t('조회')}
            </button>
          </form>
          <div className="fp-netroute-row-between">
            <div className="fp-netroute-seg-toggle">
              <button
                type="button"
                className={searchKind === 'prefix' ? 'is-on' : ''}
                onClick={() => onSearchKindChange('prefix')}
              >
                Prefix
              </button>
              <button
                type="button"
                className={searchKind === 'exact' ? 'is-on' : ''}
                onClick={() => onSearchKindChange('exact')}
              >
                Exact
              </button>
            </div>
            {buffer?.meta.data_bbox_um && (
              <button
                type="button"
                className="fp-netroute-btn"
                onClick={() => onFitBbox(buffer.meta.data_bbox_um!)}
                title={t('조회된 배선 영역으로 카메라 이동')}
              >
                <LocateFixed size={12} /> Fit
              </button>
            )}
          </div>
          {buffer && buffer.meta.mode === 'routes' && (buffer.meta.sample_nets?.length ?? 0) > 0 && (
            <div className="fp-netroute-sample-list" aria-label={t('조회된 넷 목록')}>
              {buffer.meta.sample_nets!.slice(0, 40).map(nm => (
                <button
                  key={nm}
                  type="button"
                  className="fp-netroute-net-item"
                  title={t('{{value}} 단일 넷으로 포커스', { value: nm })}
                  onClick={() => {
                    onSearchKindChange('exact')
                    onSearchQueryChange(nm)
                    onRunSearch(nm, 'exact')
                  }}
                >
                  {nm}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {mode === 'diff' && (
        <div className="fp-netroute-section">
          {!canRunDiff ? (
            <div className="fp-netroute-lod-notice">
              <p>
                <Trans t={t} i18nKey="상단에서 <code>DAFPNET1</code>이 포함된 <strong>비교 버전(Compare)</strong>을 선택하면 변경된 청크만 풀어 ECO 배선 Diff를 즉시 표시합니다." components={{ code: <code />, strong: <strong /> }} />
              </p>
            </div>
          ) : (
            <>
              <div className="fp-netroute-row-between">
                <div className="fp-netroute-diff-badges">
                  <button
                    type="button"
                    className={`fp-netroute-badge is-added${diffStatusFilter === 'added' ? ' is-selected' : ''}`}
                    onClick={() => setDiffStatusFilter(s => (s === 'added' ? 'all' : 'added'))}
                  >
                    +{buffer?.meta.summary?.added_nets ?? 0}
                  </button>
                  <button
                    type="button"
                    className={`fp-netroute-badge is-mod${diffStatusFilter === 'modified' ? ' is-selected' : ''}`}
                    onClick={() => setDiffStatusFilter(s => (s === 'modified' ? 'all' : 'modified'))}
                  >
                    ~{buffer?.meta.summary?.modified_nets ?? 0}
                  </button>
                  <button
                    type="button"
                    className={`fp-netroute-badge is-removed${diffStatusFilter === 'removed' ? ' is-selected' : ''}`}
                    onClick={() => setDiffStatusFilter(s => (s === 'removed' ? 'all' : 'removed'))}
                  >
                    -{buffer?.meta.summary?.removed_nets ?? 0}
                  </button>
                </div>
                <div className="fp-netroute-btn-row">
                  {buffer?.meta.data_bbox_um && (
                    <button type="button" className="fp-netroute-btn" onClick={() => onFitBbox(buffer.meta.data_bbox_um!)}>
                      <LocateFixed size={12} /> Fit
                    </button>
                  )}
                  <button type="button" className="fp-netroute-btn" onClick={onReloadDiff} disabled={loading}>
                    {loading ? <Loader2 size={12} className="fp-spin" /> : t('갱신')}
                  </button>
                </div>
              </div>

              {buffer?.meta.dedup_ratio_pct !== undefined && (
                <div className="fp-netroute-hint">
                  {t('SHA-256 동일 청크')} <strong>{t('{{count}}개 스킵', { count: buffer.meta.chunks_unchanged_skipped ?? 0 })}</strong>
                  {' '}({buffer.meta.dedup_ratio_pct}% dedup)
                </div>
              )}

              <div className="fp-netroute-diff-legend">
                <span><i style={{ background: '#10b981' }} />Added</span>
                <span><i style={{ background: '#06b6d4' }} />Mod New</span>
                <span><i style={{ background: '#f97316' }} />Mod Old</span>
                <span><i style={{ background: '#ef4444' }} />Removed</span>
                <label className="fp-netroute-check-inline">
                  <input
                    type="checkbox"
                    checked={showDiffContext}
                    onChange={e => onShowDiffContextChange(e.target.checked)}
                  />
                  {t('맥락 배선')}
                </label>
              </div>

              <input
                type="text"
                className="fp-netroute-input"
                value={diffFilter}
                onChange={e => setDiffFilter(e.target.value)}
                placeholder={t('변경 넷 필터...')}
                aria-label={t('변경 넷 필터')}
              />

              <div className="fp-netroute-diff-list" aria-label={t('ECO 변경 넷 목록')}>
                {filteredChangedNets.length === 0 ? (
                  <div className="fp-netroute-muted">
                    {loading ? t('ECO Diff 계산 중...') : t('표시할 변경 넷이 없습니다.')}
                  </div>
                ) : (
                  filteredChangedNets.slice(0, 120).map(item => (
                    <button
                      key={`${item.status}:${item.name}`}
                      type="button"
                      className="fp-netroute-diff-item"
                      disabled={!item.bbox_um}
                      onClick={() => item.bbox_um && onFitBbox(item.bbox_um)}
                      title={t('{{name}} 위치로 줌인 ({{beforeSegments}} → {{afterSegments}} segs)', { name: item.name, beforeSegments: item.before_segments, afterSegments: item.after_segments })}
                    >
                      <span className={`fp-netroute-dot is-${item.status}`} />
                      <span className="fp-netroute-diff-name">{item.name}</span>
                      <span className="fp-netroute-diff-cnt">
                        {item.before_segments}→{item.after_segments}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      )}

      {error && (
        <div className="fp-netroute-error" role="alert">
          {error}
        </div>
      )}

      {/* Metal layer GPU bitmask chips */}
      <div className="fp-netroute-section">
        <div className="fp-netroute-row-between">
          <span className="fp-netroute-label">{t('Metal Layers (GPU 즉시 전환)')}</span>
          <div className="fp-netroute-mini-actions">
            <button type="button" onClick={() => onLayerMaskChange(allLayersMask)}>All</button>
            <button type="button" onClick={() => onLayerMaskChange(0)}>None</button>
          </div>
        </div>
        <div className="fp-netroute-layer-chips">
          {metalLayers.slice(0, 24).map((lname, idx) => {
            const on = (layerMask & (1 << idx)) !== 0
            const color = metalColorHex(lname, idx)
            return (
              <button
                key={lname}
                type="button"
                className={`fp-netroute-layer-chip${on ? ' is-on' : ''}`}
                aria-pressed={on}
                style={on ? { borderColor: color, boxShadow: `inset 0 0 0 1px ${color}` } : undefined}
                onClick={() => toggleLayerBit(idx)}
              >
                <span className="fp-netroute-swatch" style={{ background: color }} />
                {lname}
              </button>
            )
          })}
        </div>
      </div>

      {/* DAFPPIN1 Net↔Pin real-time spatial match section */}
      {hasPinPack && buffer && (
        <div className="fp-netroute-section fp-netroute-pin-matches" aria-label={t('연결 핀 매칭 (DAFPPIN1)')}>
          <div className="fp-netroute-row-between">
            <span className="fp-netroute-label">{t('연결 핀 매칭 (DAFPPIN1)')}</span>
            <span className="fp-netroute-pill">
              {matchedPins ? `${matchedPins.totalMatchedPins} pins` : '0 pins'}
            </span>
          </div>
          {matchedPins && matchedPins.totalMatchedPins > 0 ? (
            <>
              <div className="fp-netroute-pin-badges">
                <span className="fp-pin-match-badge is-out">Driver {matchedPins.driverCount}</span>
                <span className="fp-pin-match-badge is-in">Load {matchedPins.loadCount}</span>
                {matchedPins.clockCount > 0 && (
                  <span className="fp-pin-match-badge is-clk">CLK {matchedPins.clockCount}</span>
                )}
                {matchedPins.macroPinCount > 0 && (
                  <span className="fp-pin-match-badge is-macro">Macro {matchedPins.macroPinCount}</span>
                )}
              </div>
              <div className="fp-netroute-pin-list" role="list" aria-label={t('매칭된 드라이버·로드 핀 목록')}>
                {matchedPins.items.slice(0, 48).map(mp => (
                  <button
                    key={mp.id}
                    type="button"
                    role="listitem"
                    className={`fp-netroute-pin-row${focusedMatchedPinId === mp.id ? ' is-focused' : ''}`}
                    title={t('{{instLabel}} / {{pinName}} ({{direction}} · {{layer}} · via {{viaCount}}) 위치로 이동', { instLabel: mp.instLabel, pinName: mp.pinName, direction: mp.direction, layer: mp.layer, viaCount: mp.viaCount })}
                    onClick={() => onFocusMatchedPin?.(mp)}
                  >
                    <span className={`fp-pin-dir-pill ${mp.use === 'CLOCK' ? 'is-clk' : mp.direction === 'OUTPUT' ? 'is-out' : mp.direction === 'INPUT' ? 'is-in' : 'is-io'}`}>
                      {mp.use === 'CLOCK' ? 'CLK' : mp.direction === 'OUTPUT' ? 'OUT' : mp.direction === 'INPUT' ? 'IN' : 'IO'}
                    </span>
                    <span className="fp-netroute-pin-inst">{mp.instLabel}</span>
                    <span className="fp-netroute-pin-name">/{mp.pinName}</span>
                    <span className="fp-netroute-pin-layer">{mp.layer}</span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="fp-netroute-hint">
              {t('줌인 영역의 배선 Via/엔드포인트와 셀·매크로 물리 핀이 자동 매칭됩니다.')}
            </div>
          )}
        </div>
      )}

      {/* Display options */}
      <div className="fp-netroute-controls-row">
        <label className="fp-netroute-check-inline">
          <input
            type="checkbox"
            checked={showVias}
            onChange={e => onShowViasChange(e.target.checked)}
          />
          Vias
        </label>
        <label className="fp-netroute-opacity">
          <span>{t('투명도')}</span>
          <input
            type="range"
            min={20}
            max={100}
            step={5}
            value={Math.round(opacity * 100)}
            onChange={e => onOpacityChange(Number(e.target.value) / 100)}
          />
          <span>{Math.round(opacity * 100)}%</span>
        </label>
      </div>

      {/* Live performance telemetry */}
      <div className="fp-netroute-telemetry" aria-label={t('배선 렌더링 성능 지표')}>
        <span>{isWebGl2 ? 'WebGL2' : '2D'}</span>
        <span>{fmtCompact(buffer?.segCount ?? 0)} segs</span>
        <span>{fmtCompact(buffer?.viaCount ?? 0)} vias</span>
        <span>
          {buffer ? `${buffer.chunksRead}/${buffer.chunksTotal} ck` : '0 ck'}
        </span>
        {buffer && (
          <span title={`Fetch ${buffer.fetchMs.toFixed(1)}ms · Parse ${buffer.parseMs.toFixed(2)}ms · GPU ${gpuDrawMs.toFixed(2)}ms`}>
            {buffer.fetchMs > 0 ? `${Math.round(buffer.fetchMs)}ms` : 'local'} · {gpuDrawMs.toFixed(1)}ms GPU
          </span>
        )}
        {buffer?.truncated && <span className="fp-netroute-trunc">{t('Cap 도달')}</span>}
      </div>
    </div>
  )
})
