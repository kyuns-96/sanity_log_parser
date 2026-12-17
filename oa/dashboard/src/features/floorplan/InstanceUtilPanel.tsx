import { useState } from 'react'
import { ChevronDown, ChevronRight, Crosshair, Eye, EyeOff, Gauge, Pin, X } from 'lucide-react'
import {
  utilSeverityTone,
  type InstanceStdUtilResult,
  type InstanceUtilCluster,
  type InstanceUtilOptions,
} from './stdUtilization'

export interface InstanceUtilPanelProps {
  result: InstanceStdUtilResult
  options: InstanceUtilOptions
  onOptionsChange: (patch: Partial<InstanceUtilOptions>) => void
  selectedClusterId: number | null
  onSelectCluster: (clusterId: number | null) => void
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
  showOutliers,
  onShowOutliersChange,
  onFocusBbox,
  onFocusPoint,
  onPinClusterAsProbe,
  onClose,
}: InstanceUtilPanelProps) {
  const [outliersExpanded, setOutliersExpanded] = useState(false)
  const s = result.summary
  const tone = utilSeverityTone(s.effectiveTotalUtilPct)
  const selfBarPct = s.effectiveSelfUtilPct !== null ? Math.min(100, s.effectiveSelfUtilPct) : 0
  const otherBarPct = s.effectiveOtherUtilPct !== null ? Math.min(100 - selfBarPct, s.effectiveOtherUtilPct) : 0
  const freeBarPct = Math.max(0, 100 - selfBarPct - otherBarPct)

  return (
    <div className="fp-inst-util-panel" data-testid="instance-util-panel">
      <div className="fp-inst-util-head">
        <div className="fp-inst-util-title">
          <Gauge size={13} aria-hidden="true" />
          <strong title={result.path}>{result.name}</strong>
          <span className="fp-inst-util-sub">영역 STD Util</span>
        </div>
        <div className="fp-inst-util-head-actions">
          {s.includedClusterCount > 0 && (
            <button
              type="button"
              className="fp-icon-btn"
              title="전체 유효 군집 범위로 확대"
              aria-label={`${result.name} 영역 포커스`}
              onClick={() => onFocusBbox(s.bbox)}
            >
              <Crosshair size={12} />
            </button>
          )}
          <button
            type="button"
            className="fp-icon-btn"
            title="Instance STD Util 분석 닫기"
            aria-label="Instance STD Util 분석 닫기"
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
        <div className="fp-inst-util-loading">L0 커버리지 로딩 중…</div>
      )}

      {/* Main KPI Card: Total STD Util = Self + Other */}
      <div className="fp-inst-util-kpi">
        <div className={`fp-inst-util-kpi-main is-${tone}`}>
          <span>Effective STD Util</span>
          <strong>{fmtPct(s.effectiveTotalUtilPct)}</strong>
        </div>
        <div className="fp-inst-util-kpi-breakdown">
          <span><i className="fp-swatch-self" />자체 <b>{fmtPct(s.effectiveSelfUtilPct)}</b></span>
          <span><i className="fp-swatch-other" />타 모듈 <b>{fmtPct(s.effectiveOtherUtilPct)}</b></span>
          <span>Gross <b>{fmtPct(s.grossTotalUtilPct)}</b></span>
          <span>순도 <b>{fmtPct(s.selfPurityPct)}</b></span>
        </div>
      </div>

      {/* Stacked utilization bar: Self / Other / Free */}
      <div
        className="fp-inst-util-bar"
        title={`자체 ${fmtPct(s.effectiveSelfUtilPct)} + 타 Instance ${fmtPct(s.effectiveOtherUtilPct)} + 여유 ${freeBarPct.toFixed(1)}%`}
      >
        <span className="is-self" style={{ width: `${selfBarPct.toFixed(1)}%` }} />
        <span className="is-other" style={{ width: `${otherBarPct.toFixed(1)}%` }} />
        <span className="is-free" style={{ width: `${freeBarPct.toFixed(1)}%` }} />
      </div>

      <div className="fp-inst-util-areas">
        <span>배치가능 <b>{fmtArea(s.placeableAreaUm2)}</b></span>
        <span>총 STD <b>{fmtArea(s.totalStdAreaUm2)}</b></span>
        <span>자체 <b>{fmtArea(s.selfStdAreaUm2)}</b></span>
      </div>

      {/* Territory & Clustering Controls */}
      <div className="fp-inst-util-controls">
        <div className="fp-inst-util-ctrl-row">
          <span className="fp-inst-util-ctrl-lbl">영역 방식</span>
          <div className="fp-seg is-tiny" role="group" aria-label="Instance 영역 계산 방식">
            <button
              type="button"
              aria-pressed={options.territoryMode === 'tight'}
              title="Morphological Closing 기반 정밀 비정형 윤곽 (L자·채널 왜곡 최소화)"
              onClick={() => onOptionsChange({ territoryMode: 'tight' })}
            >
              정밀 윤곽
            </button>
            <button
              type="button"
              aria-pressed={options.territoryMode === 'bbox'}
              title="Outlier 제외 후 각 군집별 사각형 BBox 기준 (Macro·Hard Blockage 제외)"
              onClick={() => onOptionsChange({ territoryMode: 'bbox' })}
            >
              군집 BBox
            </button>
          </div>
        </div>

        <div className="fp-inst-util-ctrl-row">
          <span className="fp-inst-util-ctrl-lbl" title="인접 셀 틈새를 하나의 군집으로 결합할 최대 반경">결합 반경</span>
          <div className="fp-inst-util-chips" role="group" aria-label="군집 결합 반경">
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
          <span className="fp-inst-util-ctrl-lbl" title="전체 대비 이 비중 미만이고 소량인 섬을 외딴 셀(Outlier)로 분리">Outlier 기준</span>
          <div className="fp-inst-util-chips" role="group" aria-label="Outlier 비중 기준">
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

      {/* Outlier status banner */}
      {result.outliers.length > 0 && (
        <div className="fp-inst-util-outlier-bar">
          <button
            type="button"
            className="fp-inst-util-outlier-summary"
            onClick={() => setOutliersExpanded(v => !v)}
          >
            {outliersExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>
              외딴 셀 {result.outliers.length}곳 (~{result.outlierCellCount.toLocaleString()} cells · {result.outlierSharePct.toFixed(1)}%)
              {' '}
              <b>{options.includeOutliers ? '포함됨' : '제외됨'}</b>
            </span>
          </button>
          <div className="fp-inst-util-outlier-btns">
            <button
              type="button"
              className={`fp-mini-chip${options.includeOutliers ? ' is-on' : ''}`}
              title={options.includeOutliers ? '외딴 셀을 메인 Util 계산에서 제외' : '외딴 셀도 메인 Util 합산에 포함해 비교'}
              onClick={() => onOptionsChange({ includeOutliers: !options.includeOutliers })}
            >
              {options.includeOutliers ? '제외' : '포함'}
            </button>
            {!options.includeOutliers && (
              <button
                type="button"
                className="fp-icon-btn"
                title={showOutliers ? '도면에서 외딴 셀 마커 숨기기' : '도면에 외딴 셀 마커 표시'}
                aria-label={showOutliers ? '외딴 셀 마커 숨기기' : '외딴 셀 마커 표시'}
                onClick={() => onShowOutliersChange(!showOutliers)}
              >
                {showOutliers ? <Eye size={11} /> : <EyeOff size={11} />}
              </button>
            )}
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
              title="클릭하여 외딴 셀 위치로 확대"
              onClick={() => onFocusPoint(out.centroid[0], out.centroid[1])}
            >
              <span>Outlier #{out.id}</span>
              <span>~{out.estimatedSelfCells} cells ({out.sharePct.toFixed(2)}%)</span>
              <code>({Math.round(out.centroid[0])}, {Math.round(out.centroid[1])})</code>
            </button>
          ))}
          {result.outliers.length > 12 && (
            <small className="text-muted">외 {result.outliers.length - 12}곳 더 있음</small>
          )}
        </div>
      )}

      {/* Valid Multi-Cluster Breakdown */}
      <div className="fp-inst-util-clusters">
        <div className="fp-inst-util-clusters-head">
          <span>
            {result.clusters.length > 1 ? `분리 군집 ${result.clusters.length}개 (개별 유지 · 가중 합산)` : '배치 군집 1개'}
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
                title={`군집 #${cl.rank} 위치로 확대 (${Math.round(cl.bbox[2] - cl.bbox[0])}×${Math.round(cl.bbox[3] - cl.bbox[1])} µm)`}
              >
                <span className="fp-inst-cl-rank">
                  <b>#{cl.rank}</b>
                  <small>{cl.sharePct.toFixed(1)}%</small>
                </span>
                <span className={`fp-inst-cl-util is-${clTone}`}>
                  STD <b>{fmtPct(cl.effectiveTotalUtilPct)}</b>
                  <small>자체 {fmtPct(cl.effectiveSelfUtilPct)}</small>
                </span>
                <span className="fp-inst-cl-area">{fmtArea(cl.placeableAreaUm2)}</span>
              </button>
              <button
                type="button"
                className="fp-icon-btn"
                title="이 군집 경계를 영역 Util(ROI)로 고정해 다른 구역과 비교"
                aria-label={`군집 #${cl.rank} ROI로 고정`}
                onClick={() => onPinClusterAsProbe(cl, result.name)}
              >
                <Pin size={11} />
              </button>
            </div>
          )
        })}
        {result.clusters.length > 12 && (
          <small className="text-muted">외 소형 군집 {result.clusters.length - 12}개</small>
        )}
      </div>
    </div>
  )
}
