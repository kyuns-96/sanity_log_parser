import { StableLabel } from '@/components/ui/stable-label'
import { round1 } from '@/lib/math'
import { VtTargetControl } from '../VtTargetEditor'
import {
  DENSITY_MAP_META,
  DRIVE_POWER_VERDICT_META,
  formatVtPct,
  type DensityMapMode,
  type DriveModuleRanking,
  type DriveModuleSortMode,
  type VtTargetThresholds,
} from '../densityMap'
import { fmtMetric, num } from './InspectorPrimitives'
import type { VtTargetEditorState } from './inspectorTypes'

export function VtTargetAndHeatmapBlock({
  vtEditor,
  vtTargetThresholds,
  targetLvtPct,
  actualLvtPct = null,
  activeDensityMap,
  canShowVtHeatmap,
  ctsEnabled,
  onToggleDensityMap,
}: {
  vtEditor: VtTargetEditorState
  vtTargetThresholds: VtTargetThresholds
  targetLvtPct: number | null
  actualLvtPct?: number | null
  activeDensityMap: DensityMapMode
  canShowVtHeatmap: boolean
  ctsEnabled: boolean
  onToggleDensityMap?: (mode: DensityMapMode) => void
}) {
  return (
    <>
      <div className="fp-vth-target-block">
        <VtTargetControl
          label="블록 목표 LVT"
          labelTitle={
            vtTargetThresholds.isCustomTarget
              ? `이 블록의 목표 LVT 비율 ${formatVtPct(vtTargetThresholds.targetPct)}% (근접 ≥${formatVtPct(vtTargetThresholds.nearPct)}%, 초과 ≥${formatVtPct(vtTargetThresholds.targetPct)}%)`
              : '블록 목표 LVT 미설정 상태 — 슬라이더를 움직여 히트맵 기준을 실시간으로 조절하고 저장하세요'
          }
          targetLvtPct={targetLvtPct}
          effectiveTargetLvtPct={vtEditor.effectiveTargetLvtPct}
          canPersistTargetLvt={vtEditor.canPersistTargetLvt}
          vtTargetDraftPct={vtEditor.vtTargetDraftPct}
          setVtTargetDraftPct={vtEditor.setVtTargetDraftPct}
          vtTargetSaving={vtEditor.vtTargetSaving}
          vtTargetSavedFlash={vtEditor.vtTargetSavedFlash}
          setVtTargetSavedFlash={vtEditor.setVtTargetSavedFlash}
          vtTargetDirty={vtEditor.vtTargetDirty}
          commitVtTarget={vtEditor.commitVtTarget}
          actualLvtPct={actualLvtPct}
          onUserSlideStart={() => {
            if (onToggleDensityMap && canShowVtHeatmap && activeDensityMap === 'off' && !ctsEnabled) {
              onToggleDensityMap('vt_ratio')
            }
          }}
        />
        <small className="fp-vth-target-hint">
          히트맵 강조 기준: 근접 ≥{formatVtPct(vtTargetThresholds.nearPct)}% · 초과 ≥{formatVtPct(vtTargetThresholds.targetPct)}%
        </small>
      </div>
      {onToggleDensityMap && (
        <div className="fp-vth-heatmap-row" role="group" aria-label="Vth Std-cell 히트맵">
          <span className="fp-vth-heatmap-lbl">Std-cell 히트맵</span>
          <button
            type="button"
            className={`fp-vth-hm-btn${activeDensityMap === 'vt_ratio' ? ' is-active' : ''}`}
            aria-pressed={activeDensityMap === 'vt_ratio'}
            disabled={!canShowVtHeatmap}
            title={
              canShowVtHeatmap
                ? `LVT·RVT·HVT 통합 히트맵 (목표 ${formatVtPct(vtTargetThresholds.targetPct)}% 기준 근접·초과 강조) ${activeDensityMap === 'vt_ratio' ? '끄기' : '보기'}`
                : 'DEF VT 그리드 또는 Area CSV Vth 데이터가 필요합니다'
            }
            onClick={() => onToggleDensityMap('vt_ratio')}
          >
            <span className="fp-density-mini-grad" style={{ background: DENSITY_MAP_META.vt_ratio.gradientCss }} aria-hidden="true" />
            <StableLabel reserve="Vth 히트맵 켜짐">{activeDensityMap === 'vt_ratio' ? 'Vth 히트맵 켜짐' : 'Vth 히트맵 보기'}</StableLabel>
          </button>
        </div>
      )}
    </>
  )
}

export function DriveModuleRankingBlock({
  rankings,
  effectiveSort,
  hasPower,
  onSortChange,
  matchedPath,
  sourceLabel,
  onFocusModule,
  onSelectModule,
  onFocusCtsPoint,
}: {
  rankings: DriveModuleRanking[]
  effectiveSort: DriveModuleSortMode
  hasPower: boolean
  onSortChange: (next: DriveModuleSortMode) => void
  matchedPath: string
  sourceLabel: string
  onFocusModule?: (key: string) => void
  onSelectModule: (mod: string) => void
  onFocusCtsPoint?: (xUm: number, yUm: number) => void
}) {
  if (rankings.length === 0) return null
  const normalizedMatched = matchedPath ? matchedPath.replace(/^\/+|\/+$/g, '').toLowerCase() : ''

  return (
    <div className="fp-drive-mod-list" aria-label="고구동 전력 기여 모듈 랭킹">
      <div className="fp-drive-mod-head">
        <span>고구동 전력 기여 Top {rankings.length}</span>
        <div className="fp-drive-sort-mini" role="group" aria-label="모듈 정렬 기준">
          <button
            type="button"
            className={effectiveSort === 'impact' ? 'is-active' : undefined}
            title="전체 고구동(D4+) 실면적 기여도 순 (소형 wrapper 오탐 제외)"
            onClick={() => onSortChange('impact')}
          >
            기여도
          </button>
          {hasPower && (
            <button
              type="button"
              className={effectiveSort === 'power' ? 'is-active' : undefined}
              title="실제 Power(mW) 순으로 정렬해 Drive·LVT와 교차 진단"
              onClick={() => onSortChange('power')}
            >
              Power
            </button>
          )}
          <button
            type="button"
            className={effectiveSort === 'ratio' ? 'is-active' : undefined}
            title="D4+ 비율(%) 순"
            onClick={() => onSortChange('ratio')}
          >
            D4+%
          </button>
        </div>
      </div>
      {rankings.map((mod, idx) => {
        const vMeta = DRIVE_POWER_VERDICT_META[mod.verdict]
        const isSelected = Boolean(normalizedMatched && normalizedMatched === mod.path.toLowerCase())
        const metricPrimary = effectiveSort === 'power' && mod.powerMw !== null
          ? `${mod.powerMw}mW`
          : effectiveSort === 'ratio'
            ? `D4+ ${mod.d4PlusPct}%`
            : mod.d4SharePct > 0
              ? `기여 ${mod.d4SharePct}%`
              : `D4+ ${mod.d4PlusPct}%`
        const metricSecondary = effectiveSort === 'power'
          ? `D4+ ${mod.d4PlusPct}%`
          : mod.powerMw !== null
            ? `${mod.powerMw}mW`
            : `D4+ ${mod.d4PlusPct}%`
        const tip = `${mod.path} (${sourceLabel})\n• 전체 D4+ 실면적 기여 ${mod.d4SharePct}% (D4+ ${mod.d4PlusPct}%${mod.d8PlusPct !== null ? ` · D8+ ${mod.d8PlusPct}%` : ''} · 평균 ${mod.meanX.toFixed(1)}x)${mod.powerMw !== null ? `\n• Power ${mod.powerMw} mW${mod.powerSharePct !== null ? ` (전체의 ${mod.powerSharePct}%)` : ''}${mod.powerDeltaMw !== null ? ` · Δ ${mod.powerDeltaMw >= 0 ? '+' : ''}${mod.powerDeltaMw} mW` : ''}` : ''}${mod.lvtPct !== null ? `\n• LVT ${mod.lvtPct}%` : ''}\n• 진단: ${vMeta.label} — ${mod.actionHint}\n(클릭 시 도면 이동 · 상세 선택)`
        return (
          <button
            key={mod.path}
            type="button"
            className={`fp-drive-mod-row is-triage${isSelected ? ' is-selected' : ''}`}
            title={tip}
            onClick={() => {
              if (onFocusModule) onFocusModule(mod.path)
              else onSelectModule(mod.path)
              if (mod.cxUm !== null && mod.cyUm !== null && onFocusCtsPoint) {
                onFocusCtsPoint(mod.cxUm, mod.cyUm)
              }
            }}
          >
            <span className="fp-drive-mod-rank">#{idx + 1}</span>
            <span className="fp-drive-mod-name">{mod.shortName}</span>
            <span className={`fp-drive-verdict-pill is-tone-${vMeta.tone}`}>{mod.verdictLabel}</span>
            <span className="fp-drive-mod-sub">{metricSecondary}</span>
            <strong className={vMeta.tone === 'hot' ? 'is-hot' : ''}>{metricPrimary}</strong>
          </button>
        )
      })}
    </div>
  )
}

export function DriveStrengthCard({
  hasSlice,
  drvMeanX,
  drvSub1xVal,
  drvD1d3Val,
  drvD4PlusVal,
  drvD8PlusVal,
  drvSub1x,
  drvD1d3,
  drvD4ToD7,
  drvD8Plus,
  drvBarTotal,
  drvBarScale,
  drvBins,
  drvClockSplit,
  matchedPath,
  rootD4PlusPct,
  selectedDriveModuleInfo,
  activeDensityMap,
  canShowDriveHeatmap,
  onToggleDensityMap,
  driveModuleRankings,
  effectiveDriveModSort,
  hasDriveModulePower,
  onDriveModSortChange,
  onFocusModule,
  onSelectModule,
  onFocusCtsPoint,
}: {
  hasSlice: boolean
  drvMeanX: number | null
  drvSub1xVal: unknown
  drvD1d3Val: unknown
  drvD4PlusVal: unknown
  drvD8PlusVal: unknown
  drvSub1x: number
  drvD1d3: number
  drvD4ToD7: number
  drvD8Plus: number
  drvBarTotal: number
  drvBarScale: number
  drvBins: [string, unknown][]
  drvClockSplit: { allPct: number; logicPct: number; clockDiffPct: number } | null
  matchedPath: string
  rootD4PlusPct: number | null
  selectedDriveModuleInfo: DriveModuleRanking | null
  activeDensityMap: DensityMapMode
  canShowDriveHeatmap: boolean
  onToggleDensityMap?: (mode: DensityMapMode) => void
  driveModuleRankings: DriveModuleRanking[]
  effectiveDriveModSort: DriveModuleSortMode
  hasDriveModulePower: boolean
  onDriveModSortChange: (next: DriveModuleSortMode) => void
  onFocusModule?: (key: string) => void
  onSelectModule: (mod: string) => void
  onFocusCtsPoint?: (xUm: number, yUm: number) => void
}) {
  const sourceLabel = hasSlice
    ? (driveModuleRankings[0]?.source === 'csv' ? 'CSV 계층' : 'DEF 공간 추정')
    : 'DEF 공간 추정'

  const renderLegend = () => (
    <div className="fp-vth-legend">
      <span><i style={{ background: '#94a3b8' }} />Sub-1x {fmtMetric(drvSub1xVal, '%')}</span>
      <span><i style={{ background: '#64748b' }} />D1~D3 {fmtMetric(drvD1d3Val, '%')}</span>
      <span><i style={{ background: '#f97316' }} />D4+ {fmtMetric(drvD4PlusVal, '%')}</span>
      {drvD8PlusVal !== null && num(drvD8PlusVal) > 0 && (
        <span><i style={{ background: '#be123c' }} />D8+ {fmtMetric(drvD8PlusVal, '%')}</span>
      )}
    </div>
  )

  return (
    <section className="fp-card">
      <div className="fp-card-head">
        <div>
          <h4>Drive Strength · 전력 분석</h4>
          <small className="fp-card-sub">
            {hasSlice ? 'Std-cell 면적 기준' : 'DEF 공간 그리드 기준'}
            {drvMeanX !== null ? ` · 평균 ${drvMeanX.toFixed(1)}x` : ''}
          </small>
        </div>
        {hasSlice ? (
          <strong>
            D4+ {fmtMetric(drvD4PlusVal, '%')}
            {drvD8PlusVal !== null && num(drvD8PlusVal) > 0 && (
              <em className="fp-drive-d8-head"> (D8+ {fmtMetric(drvD8PlusVal, '%')})</em>
            )}
          </strong>
        ) : (
          drvD4PlusVal !== null && <strong>D4+ {fmtMetric(drvD4PlusVal, '%')}</strong>
        )}
      </div>

      {drvBarTotal > 0 && (
        <div className="fp-vth-bar" aria-label="Drive Strength 비율 바">
          {drvSub1x > 0 && (
            <span
              style={{ width: `${drvSub1x * drvBarScale}%`, background: '#94a3b8' }}
              title={hasSlice ? `Sub-1x (<D1) ${drvSub1x}%` : undefined}
            />
          )}
          {drvD1d3 > 0 && (
            <span
              style={{ width: `${drvD1d3 * drvBarScale}%`, background: '#64748b' }}
              title={hasSlice ? `D1~D3 ${drvD1d3}%` : undefined}
            />
          )}
          {drvD4ToD7 > 0 && (
            <span
              style={{ width: `${drvD4ToD7 * drvBarScale}%`, background: '#f97316' }}
              title={hasSlice ? `D4~D7 ${round1(drvD4ToD7)}%` : undefined}
            />
          )}
          {drvD8Plus > 0 && (
            <span
              style={{ width: `${drvD8Plus * drvBarScale}%`, background: '#be123c' }}
              title={hasSlice ? `D8+ (≥D8 초고구동) ${drvD8Plus}%` : undefined}
            />
          )}
        </div>
      )}
      {(hasSlice || drvBarTotal > 0) && renderLegend()}

      {drvClockSplit && (!hasSlice || !matchedPath) && (
        <div className="fp-drive-split-strip" title="DEF 공간 그리드에서 Clock 버퍼·ICG 제외 전후 D4+ 비중 비교">
          <span>Clock vs Logic</span>
          <b>전체 {drvClockSplit.allPct}% → Logic {drvClockSplit.logicPct}%</b>
          <em>Clock ~{drvClockSplit.clockDiffPct}%p</em>
        </div>
      )}

      {hasSlice && matchedPath && rootD4PlusPct !== null && drvD4PlusVal !== null && (() => {
        const diff = round1(num(drvD4PlusVal) - rootD4PlusPct)
        const vMeta = selectedDriveModuleInfo ? DRIVE_POWER_VERDICT_META[selectedDriveModuleInfo.verdict] : null
        return (
          <div className="fp-drive-split-strip">
            <span>블록 평균({rootD4PlusPct}%) 대비</span>
            <b className={diff >= 5 ? 'is-hot' : undefined}>{diff >= 0 ? `+${diff}` : diff}%p</b>
            {selectedDriveModuleInfo && vMeta && (
              <span className={`fp-drive-verdict-pill is-tone-${vMeta.tone}`} title={selectedDriveModuleInfo.actionHint}>
                기여 {selectedDriveModuleInfo.d4SharePct}% · {vMeta.shortLabel}
              </span>
            )}
          </div>
        )
      })()}

      {onToggleDensityMap && (
        <div className="fp-vth-heatmap-row" role="group" aria-label="고구동 전력밀도 히트맵">
          <span className="fp-vth-heatmap-lbl">고구동 전력밀도 맵</span>
          <button
            type="button"
            className={`fp-vth-hm-btn${activeDensityMap === 'drive_strength' ? ' is-active' : ''}`}
            aria-pressed={activeDensityMap === 'drive_strength'}
            disabled={hasSlice ? !canShowDriveHeatmap : undefined}
            title={
              hasSlice
                ? (canShowDriveHeatmap
                    ? `고구동 전력밀도 맵 (셀밀도×D4+ 열화상 · Clock 분리 · LVT×Drive 이중병목 · 범인 모듈) ${activeDensityMap === 'drive_strength' ? '끄기' : '보기'}`
                    : 'DEF Drive 그리드 또는 Area CSV Drive 데이터가 필요합니다')
                : undefined
            }
            onClick={() => onToggleDensityMap('drive_strength')}
          >
            <span className="fp-density-mini-grad" style={{ background: DENSITY_MAP_META.drive_strength.gradientCss }} aria-hidden="true" />
            <StableLabel reserve="전력밀도 맵 켜짐">{activeDensityMap === 'drive_strength' ? '전력밀도 맵 켜짐' : '전력밀도 맵 보기'}</StableLabel>
          </button>
        </div>
      )}

      <DriveModuleRankingBlock
        rankings={driveModuleRankings}
        effectiveSort={effectiveDriveModSort}
        hasPower={hasDriveModulePower}
        onSortChange={onDriveModSortChange}
        matchedPath={matchedPath}
        sourceLabel={sourceLabel}
        onFocusModule={onFocusModule}
        onSelectModule={onSelectModule}
        onFocusCtsPoint={onFocusCtsPoint}
      />

      {hasSlice && drvBins.length > 0 && (
        <div className="fp-drive-bars">
          {drvBins.map(([bin, pct]) => {
            const val = num(pct)
            const binKey = bin.toUpperCase()
            const barColor =
              binKey === 'D0P5' || binKey === 'D0P7'
                ? '#94a3b8'
                : binKey === 'D1' || binKey === 'D2' || binKey === 'D3'
                  ? '#64748b'
                  : binKey === 'OTHER'
                    ? 'var(--text-muted)'
                    : (binKey === 'D8' || binKey === 'D10' || binKey === 'D12' || binKey === 'D14' || binKey === 'D16')
                      ? '#be123c'
                      : '#f97316'
            return (
              <div key={bin} className="fp-drive-row">
                <code>{bin}</code>
                <div className="fp-drive-track"><span style={{ width: `${Math.min(100, val * 2)}%`, background: barColor }} /></div>
                <span>{fmtMetric(pct, '%')}</span>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
