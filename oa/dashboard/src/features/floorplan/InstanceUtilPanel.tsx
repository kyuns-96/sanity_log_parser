import { useState } from 'react'
import { ChevronDown, ChevronRight, Crosshair, Gauge, Pin, SlidersHorizontal, X } from 'lucide-react'
import {
  utilSeverityTone,
  type InstanceStdUtilResult,
  type InstanceUtilCluster,
  type InstanceUtilOptions,
} from './stdUtilization'
import { UtilTermTip } from './UtilTermTip'
import { useTranslation } from 'react-i18next'

export interface InstanceUtilPanelProps {
  result: InstanceStdUtilResult
  options: InstanceUtilOptions
  onOptionsChange: (patch: Partial<InstanceUtilOptions>) => void
  selectedClusterId: number | null
  onSelectCluster: (clusterId: number | null) => void
  showTerritory: boolean
  onShowTerritoryChange: (show: boolean) => void
  showOutliers: boolean
  onShowOutliersChange: (show: boolean) => void
  onFocusBbox: (bbox: [number, number, number, number]) => void
  onFocusPoint: (x: number, y: number) => void
  onPinClusterAsProbe: (cluster: InstanceUtilCluster, instanceName: string) => void
  onClose: () => void
}

const RADIUS_PRESETS = [6, 12, 20, 30] as const
const OUTLIER_SHARE_PRESETS = [1, 2, 5] as const

function fmtArea(um2: number): string {
  if (um2 >= 1_000_000) return `${(um2 / 1_000_000).toFixed(2)} mm²`
  if (um2 >= 10_000) return `${(um2 / 1000).toFixed(1)}k µm²`
  if (um2 >= 100) return `${Math.round(um2).toLocaleString()} µm²`
  return `${um2.toFixed(1)} µm²`
}

function fmtPct(v: number | null): string {
  return v === null || !Number.isFinite(v) ? '—' : `${v.toFixed(1)}%`
}

export function InstanceUtilPanel({
  result,
  options,
  onOptionsChange,
  selectedClusterId,
  onSelectCluster,
  showTerritory,
  onShowTerritoryChange,
  showOutliers,
  onShowOutliersChange,
  onFocusBbox,
  onFocusPoint,
  onPinClusterAsProbe,
  onClose,
}: InstanceUtilPanelProps) {
  const { t } = useTranslation()
  const [outliersExpanded, setOutliersExpanded] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const s = result.summary
  const tone = utilSeverityTone(s.effectiveTotalUtilPct)
  const selfBarPct = s.effectiveSelfUtilPct !== null ? Math.min(100, s.effectiveSelfUtilPct) : 0
  const otherBarPct = s.effectiveOtherUtilPct !== null ? Math.min(100 - selfBarPct, s.effectiveOtherUtilPct) : 0
  const freeBarPct = Math.max(0, 100 - selfBarPct - otherBarPct)
  const modeShortLabel = options.territoryMode === 'bbox' ? t('사각 박스') : t('실제 윤곽')
  const advSummary = [
    t('구역 {{clusterCount}}', { clusterCount: result.clusters.length }),
    ...(result.outliers.length > 0 ? [t('이탈 {{outlierCount}}', { outlierCount: result.outliers.length })] : []),
    modeShortLabel,
    `${options.mergeRadiusUm}µm`,
  ].join(' · ')

  return (
    <div className="fp-inst-util-panel" data-testid="instance-util-panel">
      <div className="fp-inst-util-head">
        <div className="fp-inst-util-title">
          <Gauge size={13} aria-hidden="true" />
          <strong title={result.path}>{result.name}</strong>
          <span className="fp-inst-util-sub">{t('영역 STD Util')}</span>
        </div>
        <div className="fp-inst-util-head-actions">
          {s.includedClusterCount > 0 && (
            <button
              type="button"
              className="fp-icon-btn"
              title={t('전체 유효 구역 범위로 확대')}
              aria-label={t('{{name}} 영역 포커스', { name: result.name })}
              onClick={() => onFocusBbox(s.bbox)}
            >
              <Crosshair size={12} />
            </button>
          )}
          <button
            type="button"
            className="fp-icon-btn"
            title={t('Instance STD Util 분석 닫기')}
            aria-label={t('Instance STD Util 분석 닫기')}
            onClick={onClose}
          >
            <X size={12} />
          </button>
        </div>
      </div>

      <div className="fp-inst-util-path" title={result.path}>
        <code>{result.path}</code>
        <span>{result.totalInstanceCells.toLocaleString()} cells · {fmtArea(result.totalInstanceAreaUm2)}</span>
      </div>

      {result.loading && (
        <div className="fp-inst-util-loading">{t('셀 배치 데이터 불러오는 중…')}</div>
      )}

      {/* Main KPI Card: Effective STD Util = Self + Other */}
      <div className="fp-inst-util-kpi">
        <div className={`fp-inst-util-kpi-main is-${tone}`}>
          <span><UtilTermTip termKey="effective">Effective STD Util</UtilTermTip></span>
          <strong>{fmtPct(s.effectiveTotalUtilPct)}</strong>
        </div>
        <div className="fp-inst-util-kpi-breakdown">
          <span><i className="fp-swatch-self" /><UtilTermTip termKey="selfUtil">{t('자체')}</UtilTermTip> <b>{fmtPct(s.effectiveSelfUtilPct)}</b></span>
          <span><i className="fp-swatch-other" /><UtilTermTip termKey="otherUtil">{t('타 인스턴스')}</UtilTermTip> <b>{fmtPct(s.effectiveOtherUtilPct)}</b></span>
          <span><UtilTermTip termKey="gross">Gross</UtilTermTip> <b>{fmtPct(s.grossTotalUtilPct)}</b></span>
          <span><UtilTermTip termKey="purity">{t('자체 비중')}</UtilTermTip> <b>{fmtPct(s.selfPurityPct)}</b></span>
        </div>
      </div>

      {/* Stacked utilization bar: Self / Other / Free */}
      <div
        className="fp-inst-util-bar"
        title={t('자체 {{effectiveSelfUtilPct}} + 타 인스턴스 {{effectiveOtherUtilPct}} + 여유 {{freeBarPct}}%', { effectiveSelfUtilPct: fmtPct(s.effectiveSelfUtilPct), effectiveOtherUtilPct: fmtPct(s.effectiveOtherUtilPct), freeBarPct: freeBarPct.toFixed(1) })}
      >
        <span className="is-self" style={{ width: `${selfBarPct.toFixed(1)}%` }} />
        <span className="is-other" style={{ width: `${otherBarPct.toFixed(1)}%` }} />
        <span className="is-free" style={{ width: `${freeBarPct.toFixed(1)}%` }} />
      </div>

      <div className="fp-inst-util-areas">
        <span><UtilTermTip termKey="placeable">Placeable</UtilTermTip> <b>{fmtArea(s.placeableAreaUm2)}</b></span>
        <span title={t('구역 내 전체 STD 셀 면적 합계')}>{t('총 STD')} <b>{fmtArea(s.totalStdAreaUm2)}</b></span>
        <span title={t('이 인스턴스 소속 STD 셀 면적')}>{t('자체 STD')} <b>{fmtArea(s.selfStdAreaUm2)}</b></span>
      </div>

      {s.kindBreakdown && (() => {
        const kb = s.kindBreakdown
        const combW = kb.combUtilPct !== null ? Math.min(100, kb.combUtilPct) : 0
        const ffW = kb.ffUtilPct !== null ? Math.min(100 - combW, kb.ffUtilPct) : 0
        const clkW = kb.clkUtilPct !== null ? Math.min(100 - combW - ffW, kb.clkUtilPct) : 0
        const latW = kb.latUtilPct !== null ? Math.min(100 - combW - ffW - clkW, kb.latUtilPct) : 0
        return (
          <div
            className="fp-inst-util-kind"
            style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed var(--line, rgba(148,163,184,0.28))', fontSize: 11 }}
            title={
              kb.source === 'kind_raster'
                ? t('구역 내 Combi / F/F / Clock 배치 밀도 분해 (Placeable 면적 대비)')
                : t('인스턴스 계층 소속 Combi / F/F / Clock 면적 분해')
            }
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, gap: 6 }}>
              <span style={{ color: 'var(--muted)', fontWeight: 600 }}>{t('Combi · F/F 분해')}</span>
              <span style={{ fontFamily: 'var(--mono)', fontSize: 10.5 }}>
                {t('F/F 비중')} <b>{fmtPct(kb.ffAreaSharePct)}</b>
              </span>
            </div>
            <div
              style={{
                display: 'flex',
                height: 5,
                borderRadius: 999,
                overflow: 'hidden',
                background: 'var(--bg-subtle, rgba(148,163,184,0.18))',
                marginBottom: 4,
              }}
            >
              {combW > 0 && <span style={{ width: `${combW.toFixed(1)}%`, background: '#3b82f6' }} title={`Combi Util ${fmtPct(kb.combUtilPct)}`} />}
              {ffW > 0 && <span style={{ width: `${ffW.toFixed(1)}%`, background: '#ec4899' }} title={`F/F Util ${fmtPct(kb.ffUtilPct)}`} />}
              {latW > 0 && <span style={{ width: `${latW.toFixed(1)}%`, background: '#a855f7' }} title={`Latch Util ${fmtPct(kb.latUtilPct)}`} />}
              {clkW > 0 && <span style={{ width: `${clkW.toFixed(1)}%`, background: '#14b8a6' }} title={`Clock Util ${fmtPct(kb.clkUtilPct)}`} />}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 8px', fontSize: 10.5 }}>
              <span><i style={{ display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: '#3b82f6', marginRight: 3 }} />Combi <b>{fmtPct(kb.combUtilPct)}</b></span>
              <span><i style={{ display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: '#ec4899', marginRight: 3 }} />F/F <b>{fmtPct(kb.ffUtilPct)}</b></span>
              {kb.clkAreaUm2 > 0 && (
                <span><i style={{ display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: '#14b8a6', marginRight: 3 }} />Clk <b>{fmtPct(kb.clkUtilPct)}</b></span>
              )}
              {kb.latAreaUm2 > 0 && (
                <span><i style={{ display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: '#a855f7', marginRight: 3 }} />Lat <b>{fmtPct(kb.latUtilPct)}</b></span>
              )}
            </div>
          </div>
        )
      })()}

      {/* Collapsible Compact Advanced Settings (Canvas Overlays + Calculation Options + Outliers + Cluster Breakdown) */}
      <div className={`fp-inst-util-adv${advancedOpen ? ' is-open' : ''}`}>
        <button
          type="button"
          className="fp-inst-util-adv-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen(v => !v)}
          title={t('도면 점선/이탈 마커 표시, 경계 계산 옵션, 떨어진 셀 및 구역별 상세 펼치기')}
        >
          <span className="fp-inst-util-adv-left">
            {advancedOpen ? <ChevronDown size={10} aria-hidden="true" /> : <ChevronRight size={10} aria-hidden="true" />}
            <SlidersHorizontal size={10} aria-hidden="true" />
            <span>{t('고급 설정')}</span>
          </span>
          <span className="fp-inst-util-adv-summary">{advSummary}</span>
        </button>

        {advancedOpen && (
          <div className="fp-inst-util-adv-body">
            <div className="fp-inst-util-controls">
              {/* Canvas Overlay Visibility Toggles (both OFF by default) */}
              <div className="fp-inst-util-ctrl-row">
                <span className="fp-inst-util-ctrl-lbl" title={t('도면 위 보조 오버레이 표시 여부 (기본 꺼짐)')}>{t('도면 표시')}</span>
                <div className="fp-inst-util-chips" role="group" aria-label={t('도면 표시 옵션')}>
                  <button
                    type="button"
                    className={`fp-mini-chip${showTerritory ? ' is-on' : ''}`}
                    aria-pressed={showTerritory}
                    title={t('도면에 인스턴스 구역 점선 경계와 배지 표시')}
                    onClick={() => onShowTerritoryChange(!showTerritory)}
                  >
                    {t('영역 점선')}
                  </button>
                  <button
                    type="button"
                    className={`fp-mini-chip${showOutliers && !options.includeOutliers ? ' is-on' : ''}`}
                    aria-pressed={showOutliers && !options.includeOutliers}
                    disabled={options.includeOutliers || result.outliers.length === 0}
                    title={
                      result.outliers.length === 0
                        ? t('제외된 떨어진 셀이 없습니다')
                        : options.includeOutliers
                          ? t('떨어진 셀이 계산에 포함되어 있어 별도 마커가 없습니다')
                          : t('도면에 계산에서 제외된 떨어진 셀 위치(주황 X) 마커 표시')
                    }
                    onClick={() => onShowOutliersChange(!showOutliers)}
                  >
                    {t('떨어진 셀 X')}
                  </button>
                </div>
              </div>

              <div className="fp-inst-util-ctrl-row">
                <span className="fp-inst-util-ctrl-lbl" title={t('인스턴스 영역의 경계를 계산하는 모양')}>{t('경계 모양')}</span>
                <div className="fp-seg is-tiny" role="group" aria-label={t('인스턴스 영역 경계 모양')}>
                  <button
                    type="button"
                    aria-pressed={options.territoryMode === 'tight'}
                    title={t('셀이 실제 배치된 모양(L자·채널 등)에 맞춰 경계 측정')}
                    onClick={() => onOptionsChange({ territoryMode: 'tight' })}
                  >
                    {t('실제 윤곽')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={options.territoryMode === 'bbox'}
                    title={t('각 구역을 감싸는 사각형(BBox) 기준 측정 (Macro·Hard Blockage 제외)')}
                    onClick={() => onOptionsChange({ territoryMode: 'bbox' })}
                  >
                    {t('사각 박스')}
                  </button>
                </div>
              </div>

              <div className="fp-inst-util-ctrl-row">
                <span className="fp-inst-util-ctrl-lbl" title={t('가까운 셀 사이의 틈을 메워 같은 구역으로 묶는 거리 (클수록 합치고 작을수록 분리)')}>{t('그룹 묶기')}</span>
                <div className="fp-inst-util-chips" role="group" aria-label={t('그룹 묶기 거리')}>
                  {RADIUS_PRESETS.map(r => (
                    <button
                      key={r}
                      type="button"
                      className={`fp-mini-chip${options.mergeRadiusUm === r ? ' is-on' : ''}`}
                      aria-pressed={options.mergeRadiusUm === r}
                      onClick={() => onOptionsChange({ mergeRadiusUm: r })}
                    >
                      {r}µm
                    </button>
                  ))}
                </div>
              </div>

              <div className="fp-inst-util-ctrl-row">
                <span className="fp-inst-util-ctrl-lbl" title={t('전체 대비 이 비율 미만인 소량 이탈 셀을 계산에서 자동 제외')}>{t('떨어진 셀 제외')}</span>
                <div className="fp-inst-util-chips" role="group" aria-label={t('떨어진 셀 제외 기준')}>
                  {OUTLIER_SHARE_PRESETS.map(pct => (
                    <button
                      key={pct}
                      type="button"
                      className={`fp-mini-chip${options.outlierMaxSharePct === pct ? ' is-on' : ''}`}
                      aria-pressed={options.outlierMaxSharePct === pct}
                      onClick={() => onOptionsChange({ outlierMaxSharePct: pct })}
                    >
                      &lt;{pct}%
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Outlier status banner & expandable list */}
            {result.outliers.length > 0 && (
              <div className="fp-inst-util-outlier-bar">
                <button
                  type="button"
                  className="fp-inst-util-outlier-summary"
                  onClick={() => setOutliersExpanded(v => !v)}
                >
                  {outliersExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                  <span>
                    {t('떨어진 셀 {{count}}곳 (~{{outlierCellCount}} cells · {{outlierSharePct}}%)', { count: result.outliers.length, outlierCellCount: result.outlierCellCount.toLocaleString(), outlierSharePct: result.outlierSharePct.toFixed(1) })}
                  </span>
                </button>
                <div className="fp-inst-util-outlier-btns">
                  <button
                    type="button"
                    className={`fp-mini-chip${options.includeOutliers ? ' is-on' : ''}`}
                    aria-pressed={options.includeOutliers}
                    title={options.includeOutliers ? t('클릭하면 떨어진 셀을 계산에서 다시 제외') : t('클릭하면 떨어진 셀도 메인 Util 계산에 포함')}
                    onClick={() => onOptionsChange({ includeOutliers: !options.includeOutliers })}
                  >
                    {t('계산에 포함')}
                  </button>
                </div>
              </div>
            )}

            {outliersExpanded && result.outliers.length > 0 && (
              <div className="fp-inst-util-outlier-list">
                {result.outliers.slice(0, 12).map(out => (
                  <button
                    key={out.id}
                    type="button"
                    className="fp-inst-util-outlier-item"
                    title={t('클릭하여 떨어진 셀 위치로 확대')}
                    onClick={() => onFocusPoint(out.centroid[0], out.centroid[1])}
                  >
                    <span>{t('이탈 #{{id}}', { id: out.id })}</span>
                    <span>~{out.estimatedSelfCells} cells ({out.sharePct.toFixed(2)}%)</span>
                    <code>({Math.round(out.centroid[0])}, {Math.round(out.centroid[1])})</code>
                  </button>
                ))}
                {result.outliers.length > 12 && (
                  <small className="text-muted-foreground">{t('외 {{count}}곳 더 있음', { count: result.outliers.length - 12 })}</small>
                )}
              </div>
            )}

            {/* Valid Multi-Cluster Breakdown */}
            <div className="fp-inst-util-clusters">
              <div className="fp-inst-util-clusters-head">
                <span title={result.clusters.length > 1 ? t('멀리 떨어진 구역은 억지로 합치지 않고 각각 계산한 뒤 배치가능 면적 가중 합산') : undefined}>
                  {result.clusters.length > 1 ? t('분산 구역 {{count}}개', { count: result.clusters.length }) : t('배치 구역 1개')}
                </span>
              </div>
              {result.clusters.slice(0, 12).map(cl => {
                const isSel = selectedClusterId === cl.clusterId
                const clTone = utilSeverityTone(cl.effectiveTotalUtilPct)
                return (
                  <div
                    key={cl.clusterId}
                    className={`fp-inst-util-cluster-row${isSel ? ' is-selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="fp-inst-util-cluster-main"
                      onClick={() => {
                        onSelectCluster(isSel ? null : cl.clusterId)
                        onFocusBbox(cl.bbox)
                      }}
                      title={t('구역 #{{rank}} 위치로 확대 ({{bbox}}×{{bbox2}} µm)', { rank: cl.rank, bbox: Math.round(cl.bbox[2] - cl.bbox[0]), bbox2: Math.round(cl.bbox[3] - cl.bbox[1]) })}
                    >
                      <span className="fp-inst-cl-rank">
                        <b>#{cl.rank}</b>
                        <small>{cl.sharePct.toFixed(1)}%</small>
                      </span>
                      <span className={`fp-inst-cl-util is-${clTone}`}>
                        STD <b>{fmtPct(cl.effectiveTotalUtilPct)}</b>
                        <small>{t('자체 {{effectiveSelfUtilPct}}', { effectiveSelfUtilPct: fmtPct(cl.effectiveSelfUtilPct) })}</small>
                      </span>
                      <span className="fp-inst-cl-area">{fmtArea(cl.placeableAreaUm2)}</span>
                    </button>
                    <button
                      type="button"
                      className="fp-icon-btn"
                      title={t('이 구역 경계를 측정 영역으로 고정해 다른 구역과 비교')}
                      aria-label={t('구역 #{{rank}} 측정 영역으로 고정', { rank: cl.rank })}
                      onClick={() => onPinClusterAsProbe(cl, result.name)}
                    >
                      <Pin size={11} />
                    </button>
                  </div>
                )
              })}
              {result.clusters.length > 12 && (
                <small className="text-muted-foreground">{t('외 소형 구역 {{count}}개', { count: result.clusters.length - 12 })}</small>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
