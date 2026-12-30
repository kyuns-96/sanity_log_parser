import { StableLabel } from '@/components/ui/stable-label'
import { useState, type Dispatch, type SetStateAction } from 'react'
import { X } from 'lucide-react'
import {
  ROUTING_DENSITY_GRADIENT_CSS,
  ROUTING_DENSITY_TICKS,
  type RenderedRoutingHeatmap,
  type RoutingPackStore,
  type RoutingViewportRenderResult,
} from '../routingPack'
import type { CellGpuHeatmapKind } from '../cellGl'
import {
  DEFAULT_VT_TARGET_LVT_PCT,
  DENSITY_DELTA_GRADIENT_CSS,
  DENSITY_DELTA_TICKS,
  DENSITY_MAP_META,
  DRIVE_CROSS_QUADRANTS,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  DRIVE_POWER_VERDICT_META,
  HEATMAP_CELL_SCOPE_LABELS,
  VT_DETAIL_CLASS_MAP,
  VT_DETAIL_CLASSES,
  buildVtLegendSpec,
  computeDensityDeltaMap,
  computeDensityMap,
  formatVtPct,
  isDriveDensityMapMode,
  isKindRatioDensityMapMode,
  isVtDensityMapMode,
  isVtLvtFocus,
  sortDriveModuleRankings,
  type DensityMapMode,
  type DriveFocusBucket,
  type DriveHotspotCluster,
  type DriveModuleRanking,
  type DriveModuleSortMode,
  type HeatmapCellScope,
  type VtFilterMode,
  type VtFocusClass,
} from '../densityMap'
import { HUD_HEATMAP_MODES } from './types'
import { VtTargetControl } from '../VtTargetEditor'

export type DensityDeltaResult = ReturnType<typeof computeDensityDeltaMap>
export type DensityMapResult = ReturnType<typeof computeDensityMap>
export type VtLegendSpec = ReturnType<typeof buildVtLegendSpec>

export interface DensityHudOverlayProps {
  routingHeatmapResult: RenderedRoutingHeatmap | null
  routingPackStore?: RoutingPackStore | null
  setDensityMap: (next: DensityMapMode) => void
  setRoutingLayerId: Dispatch<SetStateAction<number>>
  routingMinPct: number
  setRoutingMinPct: Dispatch<SetStateAction<number>>
  densityMapResult: DensityMapResult | null
  densityMap: DensityMapMode
  vtCellsActive?: boolean
  gpuHeatmapKind?: CellGpuHeatmapKind
  routingRenderInfo?: RoutingViewportRenderResult | null
  selectDensityMap: (next: DensityMapMode) => void
  hasKindRatioData?: boolean
  hasVtData: boolean
  hasDriveData: boolean
  heatmapCellScope?: HeatmapCellScope
  setHeatmapCellScope?: Dispatch<SetStateAction<HeatmapCellScope>>
  hasCellScopeSplit?: boolean
  hasClockScopeSplit?: boolean
  canPersistTargetLvt: boolean
  vtTargetDraftPct: number | null
  setVtTargetDraftPct: (next: number | null) => void
  effectiveTargetLvtPct: number | null
  vtTargetSaving: boolean
  setVtTargetSavedFlash: Dispatch<SetStateAction<boolean>>
  vtTargetSavedFlash: boolean
  vtTargetDirty: boolean
  targetLvtPct?: number | null
  commitVtTarget: (nextVal: number | null) => Promise<void>
  vtFilterMode: VtFilterMode
  setVtFilterMode: Dispatch<SetStateAction<VtFilterMode>>
  vtSplitLlp: boolean
  setVtSplitLlp: (next: boolean) => void
  vtFocusClass: VtFocusClass
  setVtFocusClass: Dispatch<SetStateAction<VtFocusClass>>
  setDriveFocusBucket: Dispatch<SetStateAction<DriveFocusBucket>>
  driveMinPct: number
  setDriveMinPct: Dispatch<SetStateAction<number>>
  driveRelativeScale: boolean
  setDriveRelativeScale: Dispatch<SetStateAction<boolean>>
  driveExcludeClock: boolean
  setDriveExcludeClock: Dispatch<SetStateAction<boolean>>
  driveShowHotspots: boolean
  setDriveShowHotspots: Dispatch<SetStateAction<boolean>>
  onFocusDriveHotspot?: (hs: DriveHotspotCluster) => void
  onFocusDriveModule?: (mod: DriveModuleRanking) => void
  vtLegendSpec: VtLegendSpec | null
  densityDeltaResult: DensityDeltaResult | null
  onDensityDeltaChange?: (enabled: boolean) => void
}

export function DensityHudOverlay({
  routingHeatmapResult,
  routingPackStore,
  setDensityMap,
  setRoutingLayerId,
  routingMinPct,
  setRoutingMinPct,
  densityMapResult,
  densityMap,
  vtCellsActive = false,
  gpuHeatmapKind = 'none',
  routingRenderInfo = null,
  selectDensityMap,
  hasKindRatioData = false,
  hasVtData,
  hasDriveData,
  heatmapCellScope = 'all',
  setHeatmapCellScope,
  hasCellScopeSplit = false,
  hasClockScopeSplit = false,
  canPersistTargetLvt,
  vtTargetDraftPct,
  setVtTargetDraftPct,
  effectiveTargetLvtPct,
  vtTargetSaving,
  setVtTargetSavedFlash,
  vtTargetSavedFlash,
  vtTargetDirty,
  targetLvtPct,
  commitVtTarget,
  vtFilterMode,
  setVtFilterMode,
  vtSplitLlp,
  setVtSplitLlp,
  vtFocusClass,
  setVtFocusClass,
  setDriveFocusBucket,
  driveMinPct,
  setDriveMinPct,
  driveRelativeScale,
  setDriveRelativeScale,
  driveExcludeClock,
  setDriveExcludeClock,
  driveShowHotspots,
  setDriveShowHotspots,
  onFocusDriveHotspot,
  onFocusDriveModule,
  vtLegendSpec,
  densityDeltaResult,
  onDensityDeltaChange,
}: DensityHudOverlayProps) {
  const [driveTriageTab, setDriveTriageTab] = useState<'modules' | 'hotspots'>('modules')
  const [driveModSort, setDriveModSort] = useState<DriveModuleSortMode>('impact')
  return (
    <>
        {routingHeatmapResult && routingPackStore && (
          <div className="fp-density-hud is-routing" aria-label="Routing Density 범례">
            <div className="fp-density-hud-head">
              <strong>Routing Density · {routingHeatmapResult.layer.name}</strong>
              {routingHeatmapResult.isTiledV2 && (
                <span
                  className={`fp-density-src-tag ${routingRenderInfo?.mode === 'l1_tiles' ? 'is-cell-vt' : 'is-hires'}`}
                  title={
                    routingRenderInfo?.mode === 'l1_tiles'
                      ? `DAFPRTG1 v2 L1 고해상도 타일 스트리밍 중 (${routingRenderInfo.loadedTiles}/${routingRenderInfo.totalVisibleTiles} 타일)`
                      : 'DAFPRTG1 v2 Max-pool 피크 보존 L0 개요 (확대 시 512×512 정밀 타일 자동 로드)'
                  }
                >
                  {routingRenderInfo?.mode === 'l1_tiles' ? 'L1 타일' : 'L0 Max'}
                </span>
              )}
              <span className="fp-density-bin-tag">
                {routingHeatmapResult.isTiledV2 && routingRenderInfo
                  ? `${routingRenderInfo.mode === 'l1_tiles' ? `${routingHeatmapResult.cols}×${routingHeatmapResult.rows}` : `${routingHeatmapResult.overviewCols}×${routingHeatmapResult.overviewRows}`} · ${routingRenderInfo.effectiveBinUmW.toFixed(1)}×${routingRenderInfo.effectiveBinUmH.toFixed(1)} µm`
                  : `${routingHeatmapResult.cols}×${routingHeatmapResult.rows} · ${routingHeatmapResult.binUmW.toFixed(1)}×${routingHeatmapResult.binUmH.toFixed(1)} µm`}
              </span>
              <button type="button" className="fp-preset-x" aria-label="Routing Density 닫기" title="Routing Density 끄기" onClick={() => setDensityMap('off')}>
                <X size={12} aria-hidden="true" />
              </button>
            </div>
            <div className="fp-routing-layer-pills" role="group" aria-label="Routing 레이어 선택">
              {routingPackStore.index.layers.map(lay => (
                <button
                  key={lay.id}
                  type="button"
                  className={`fp-routing-pill${lay.id === routingHeatmapResult.layer.id ? ' is-active' : ''}`}
                  aria-pressed={lay.id === routingHeatmapResult.layer.id}
                  title={`${lay.name} (${lay.direction}${lay.pitch_um ? ` · pitch ${lay.pitch_um}µm` : ''}) — 최대 ${lay.peak_pct}% · 평균 ${lay.mean_pct}% · P95 ${lay.p95_pct}%`}
                  onClick={() => setRoutingLayerId(lay.id)}
                >
                  {lay.name}
                  {lay.overflow_bins > 0 && <span className="is-hot-dot" aria-hidden="true" />}
                </button>
              ))}
            </div>
            <div className="fp-routing-filter-row">
              <span>
                {routingHeatmapResult.layer.direction}
                {routingHeatmapResult.layer.pitch_um ? ` · pitch ${routingHeatmapResult.layer.pitch_um}µm` : ''}
                {routingHeatmapResult.layer.segment_count > 0 ? ` · ${(routingHeatmapResult.layer.segment_count / 1000).toFixed(0)}k segs` : ''}
              </span>
              <div className="fp-routing-filter-btns" role="group" aria-label="임계치 필터">
                {([0, 70, 85, 101] as const).map(th => (
                  <button
                    key={th}
                    type="button"
                    className={`fp-routing-filter-btn${routingMinPct === th ? ' is-active' : ''}`}
                    aria-pressed={routingMinPct === th}
                    onClick={() => setRoutingMinPct(th)}
                  >
                    {th === 0 ? '전체' : th === 101 ? '>100%' : `≥${th}%`}
                  </button>
                ))}
              </div>
            </div>
            <div className="fp-density-ramp">
              <div className="fp-density-grad" style={{ background: ROUTING_DENSITY_GRADIENT_CSS }} />
              <div className="fp-density-ticks">
                {ROUTING_DENSITY_TICKS.map(t => <span key={t}>{t}</span>)}
              </div>
            </div>
            <div className="fp-density-kpis">
              <span>최대 <b className={routingHeatmapResult.layer.peak_pct > 100 ? 'is-hot' : ''}>{routingHeatmapResult.layer.peak_pct}%</b></span>
              <span>평균 <b>{routingHeatmapResult.layer.mean_pct}%</b></span>
              <span>P95 <b>{routingHeatmapResult.layer.p95_pct}%</b></span>
              <span>≥85% <b className={routingHeatmapResult.layer.hotspot_bins > 0 ? 'is-hot' : ''}>{routingHeatmapResult.layer.hotspot_bins.toLocaleString()}</b></span>
              <span>&gt;100% <b className={routingHeatmapResult.layer.overflow_bins > 0 ? 'is-hot' : ''}>{routingHeatmapResult.layer.overflow_bins.toLocaleString()}</b></span>
            </div>
          </div>
        )}

        {densityMapResult && (() => {
          const drv = densityMapResult.driveBreakdown
          const drvMeta = drv ? DRIVE_FOCUS_META[drv.focusBucket] : null
          const activeGradientCss = drvMeta ? drvMeta.gradientCss : DENSITY_MAP_META[densityMapResult.mode].gradientCss
          const activeTicks = drv ? drv.dynamicTicks : (drvMeta ? drvMeta.ticks : DENSITY_MAP_META[densityMapResult.mode].ticks)
          const activeTitle = drvMeta ? drvMeta.shortLabel : DENSITY_MAP_META[densityMapResult.mode].shortLabel
          const activeHotspotCut = drv && drvMeta
            ? (drv.minPct > 0 ? drv.minPct : drvMeta.defaultHotspotPct)
            : 0
          return (
          <div
            className={`fp-density-hud${densityMapResult.vtBreakdown ? ' is-vt' : ''}${densityMapResult.vtBreakdown?.splitLlp ? ' is-llp' : ''}${drv ? ' is-drive' : ''}`}
            aria-label="Std-Cell Heatmap 범례"
          >
            <div className="fp-density-hud-head">
              <strong>
                {activeTitle}
                {heatmapCellScope !== 'all' && (densityMap === 'cell_fc' || densityMap === 'vt_ratio' || densityMap === 'drive_strength')
                  ? ` · ${HEATMAP_CELL_SCOPE_LABELS[heatmapCellScope]}`
                  : ''}
              </strong>
              {(densityMapResult.vtBreakdown || drv) && (
                <span
                  className="fp-density-basis-tag"
                  title="Macro · SRAM · Filler를 제외한 Std-cell 전용 면적 기준 비율"
                >
                  Std-cell
                </span>
              )}
              {drv?.excludeClock && (
                <span
                  className="fp-density-basis-tag is-logic"
                  title="Clock 버퍼·인버터·ICG를 제외한 순수 Logic 셀 기준"
                >
                  Logic 전용
                </span>
              )}
              {(densityMapResult.vtBreakdown && (vtCellsActive || gpuHeatmapKind === 'gpu_cells')) ? (
                <span
                  className="fp-density-src-tag is-cell-vt"
                  title="DAFPCELL v3 개별 Std-cell Vth 컬러링 중 (축소 시 고해상도 Vth 래스터 자동 전환)"
                >
                  개별 셀 Vth
                </span>
              ) : (drv && gpuHeatmapKind === 'gpu_cells') ? (
                <span
                  className="fp-density-src-tag is-cell-vt"
                  title="DAFPCELL v3 개별 Std-cell Drive Strength 컬러링 중 (축소 시 고해상도 Drive 래스터 자동 전환)"
                >
                  개별 셀 Drive
                </span>
              ) : gpuHeatmapKind === 'gpu_heatmap' ? (
                <span
                  className="fp-density-src-tag is-cell-vt"
                  title="WebGL2 GPU 뷰포트 해상도 실시간 합성 히트맵 (실제 Std-cell 좌표 기반 · 확대 배율과 무관하게 선명)"
                >
                  GPU 실시간
                </span>
              ) : densityMapResult.source === 'cell_pack_vt_raster' ? (
                <span
                  className="fp-density-src-tag is-hires"
                  title={`DAFPCELL v3 정사각형 물리 픽셀(${(densityMapResult.vtBreakdown?.vtRasterPixelUm ?? densityMapResult.binUmW).toFixed(1)} µm) Vth 래스터 · 확대 시 GPU/개별 셀 자동 전환`}
                >
                  고해상도
                </span>
              ) : densityMapResult.source === 'cell_pack_drive_raster' ? (
                <span
                  className="fp-density-src-tag is-hires"
                  title={`DAFPCELL v3 정사각형 물리 픽셀(${(drv?.driveRasterPixelUm ?? densityMapResult.binUmW).toFixed(1)} µm) Drive 래스터 · 확대 시 GPU/개별 셀 자동 전환`}
                >
                  고해상도
                </span>
              ) : densityMapResult.source === 'csv_hierarchy' ? (
                <span
                  className={`fp-density-src-tag${drv?.sourceDetail === 'csv_root_uniform' ? ' is-warn' : ''}`}
                  title={
                    drv?.sourceDetail === 'csv_root_uniform'
                      ? '계층별 공간 분포가 없어 블록 전체 평균을 표시 중입니다. DEF Drive 그리드 또는 계층 CSV를 연결하세요.'
                      : drv
                        ? 'DEF Drive 그리드가 없어 Area CSV 계층 Drive Strength 비율(Std-cell 면적 기준)을 셀 위치에 투영해 표시합니다'
                        : 'DEF VT 그리드가 없어 Area CSV 계층 Vth 비율(Std-cell 면적 기준)을 셀 위치에 투영해 표시합니다'
                  }
                >
                  {drv?.sourceDetail === 'csv_root_uniform' ? '전체 평균' : 'CSV 계층'}
                </span>
              ) : null}
              <span className="fp-density-bin-tag">
                {((densityMapResult.vtBreakdown && (vtCellsActive || gpuHeatmapKind === 'gpu_cells')) || (drv && gpuHeatmapKind === 'gpu_cells'))
                  ? 'Cell 단위'
                  : gpuHeatmapKind === 'gpu_heatmap'
                    ? '뷰포트 실시간'
                    : densityMapResult.vtBreakdown?.vtRasterPixelUm
                      ? (() => {
                          const pxUm = densityMapResult.vtBreakdown.vtRasterPixelUm
                          const s = pxUm < 10 ? pxUm.toFixed(1) : String(Math.round(pxUm))
                          return `${s}×${s} µm`
                        })()
                      : drv?.driveRasterPixelUm
                        ? (() => {
                            const pxUm = drv.driveRasterPixelUm
                            const s = pxUm < 10 ? pxUm.toFixed(1) : String(Math.round(pxUm))
                            return `${s}×${s} µm`
                          })()
                        : densityMapResult.rasterPixelUm
                          ? (() => {
                              const pxUm = densityMapResult.rasterPixelUm
                              const s = pxUm < 10 ? pxUm.toFixed(1) : String(Math.round(pxUm))
                              return `${s}×${s} µm`
                            })()
                          : `${Math.round(densityMapResult.binUmW)}×${Math.round(densityMapResult.binUmH)} µm`}
              </span>
              <button type="button" className="fp-preset-x" aria-label="Heatmap 닫기" title="Heatmap 끄기" onClick={() => selectDensityMap('off')}>
                <X size={12} aria-hidden="true" />
              </button>
            </div>
            <div className="fp-density-switch" role="group" aria-label="Std-Cell Heatmap 빠른 전환">
              {HUD_HEATMAP_MODES.map(item => {
                const disabled =
                  (isKindRatioDensityMapMode(item.mode) && !hasKindRatioData)
                  || (isVtDensityMapMode(item.mode) && !hasVtData)
                  || (isDriveDensityMapMode(item.mode) && !hasDriveData)
                const isActive = densityMap === item.mode
                const disabledTitle = isKindRatioDensityMapMode(item.mode)
                  ? 'DAFPCELL v2/v3 셀 종류 데이터가 필요합니다'
                  : isDriveDensityMapMode(item.mode)
                    ? 'DEF Drive 그리드 또는 Area CSV 연결 시 표시됩니다'
                    : 'DEF VT 그리드 또는 Area CSV 연결 시 표시됩니다'
                return (
                  <button
                    key={item.mode}
                    type="button"
                    className={`fp-density-sw-btn${isActive ? ' is-active' : ''}`}
                    aria-pressed={isActive}
                    disabled={disabled}
                    title={disabled ? disabledTitle : DENSITY_MAP_META[item.mode].label}
                    onClick={() => selectDensityMap(item.mode)}
                  >
                    {item.label}
                  </button>
                )
              })}
            </div>
            {hasCellScopeSplit && setHeatmapCellScope && (densityMap === 'cell_fc' || densityMap === 'vt_ratio' || densityMap === 'drive_strength') && (
              <div className="fp-routing-filter-row" style={{ marginTop: 4 }}>
                <span title="히트맵 계산 대상 셀 범위(전체 / Combi / F/F / Clock)를 선택합니다">셀 범위</span>
                <div className="fp-routing-filter-btns" role="group" aria-label="히트맵 셀 범위 필터">
                  {((hasClockScopeSplit ? ['all', 'comb', 'ff', 'clk'] : ['all', 'comb', 'ff']) as HeatmapCellScope[]).map(sc => (
                    <button
                      key={sc}
                      type="button"
                      className={`fp-routing-filter-btn${heatmapCellScope === sc ? ' is-active' : ''}`}
                      aria-pressed={heatmapCellScope === sc}
                      onClick={() => setHeatmapCellScope(sc)}
                    >
                      {HEATMAP_CELL_SCOPE_LABELS[sc]}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {densityMapResult.vtBreakdown && (() => {
              const vt = densityMapResult.vtBreakdown
              const targetLabel = formatVtPct(vt.targetLvtPct)
              const nearLabel = formatVtPct(vt.nearLvtPct)
              const showTargetControls = isVtLvtFocus(vt.focusClass)
              return (
                <>
                  <div className="fp-vt-llp-row">
                    <span title="일반 Vth(LVT·RVT·HVT)와 LLP(LVT_LLP·RVT_LLP·HVT_LLP)를 구분해 상세히 봅니다">
                      Vth 세부 구분
                      {vt.splitLlp && !vt.hasLlpData && <em className="fp-vt-target-default-tag">LLP 0%</em>}
                    </span>
                    <button
                      type="button"
                      className={`fp-vt-llp-toggle${vtSplitLlp ? ' is-active' : ''}`}
                      aria-pressed={vtSplitLlp}
                      title="LVT_LLP · RVT_LLP · HVT_LLP 구분 보기 켜기/끄기"
                      onClick={() => setVtSplitLlp(!vtSplitLlp)}
                    >
                      LLP 구분
                    </button>
                  </div>
                  {vtSplitLlp && (
                    <div className="fp-vt-class-strip" role="group" aria-label="Vth 세부 클래스 선택">
                      <button
                        type="button"
                        className={`fp-vt-cls-btn${vtFocusClass === 'all' ? ' is-active' : ''}`}
                        aria-pressed={vtFocusClass === 'all'}
                        title="6개 클래스(LVT·LVT_LLP·RVT·RVT_LLP·HVT·HVT_LLP) 통합 히트맵"
                        onClick={() => setVtFocusClass('all')}
                      >
                        전체
                      </button>
                      {VT_DETAIL_CLASSES.map(cls => {
                        const active = vtFocusClass === cls.key
                        return (
                          <button
                            key={cls.key}
                            type="button"
                            className={`fp-vt-cls-btn${active ? ' is-active' : ''}`}
                            aria-pressed={active}
                            title={`${cls.label} 단독 히트맵 (Std-cell 면적 기준)`}
                            onClick={() => setVtFocusClass(active ? 'all' : cls.key)}
                          >
                            <i style={{ background: cls.color }} aria-hidden="true" />
                            {cls.shortLabel}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {showTargetControls && (
                    <>
                      <VtTargetControl
                        label={`목표 ${vt.focusClass === 'lvt_llp' ? 'LVT_LLP' : 'LVT'}`}
                        labelTitle={
                          vt.isCustomTarget
                            ? `이 블록의 목표 LVT 비율 ${targetLabel}% (근접 ≥${nearLabel}%, 초과 ≥${targetLabel}%)`
                            : `블록 목표 LVT 미설정 상태 — 기본 ${DEFAULT_VT_TARGET_LVT_PCT}% 기준으로 표시 중입니다. 슬라이더로 실시간 조절 후 저장하세요.`
                        }
                        targetLvtPct={targetLvtPct}
                        effectiveTargetLvtPct={effectiveTargetLvtPct}
                        canPersistTargetLvt={canPersistTargetLvt}
                        vtTargetDraftPct={vtTargetDraftPct}
                        setVtTargetDraftPct={setVtTargetDraftPct}
                        vtTargetSaving={vtTargetSaving}
                        vtTargetSavedFlash={vtTargetSavedFlash}
                        setVtTargetSavedFlash={setVtTargetSavedFlash}
                        vtTargetDirty={vtTargetDirty}
                        commitVtTarget={commitVtTarget}
                        actualLvtPct={
                          vt.focusClass === 'lvt'
                            ? vt.meanLvtRegPct
                            : vt.focusClass === 'lvt_llp'
                              ? vt.meanLvtLlpPct
                              : vt.meanLvtPct
                        }
                        sliderTitle={
                          canPersistTargetLvt
                            ? `슬라이더를 움직여 목표 LVT 기준을 실시간으로 조절합니다 (현재 ${targetLabel}% · 저장 버튼으로 블록 기본값 반영)`
                            : `슬라이더를 움직여 목표 LVT 기준을 실시간으로 미리봅니다 (현재 ${targetLabel}%)`
                        }
                        compact
                        stopKeyPropagation
                      />
                      <div className="fp-routing-filter-row">
                        <span title={`목표(${targetLabel}%) 대비 근접(≥${nearLabel}%)·초과(≥${targetLabel}%) 구간 강조 필터`}>강조 필터</span>
                        <div className="fp-routing-filter-btns" role="group" aria-label="목표 LVT 강조 필터">
                          <button
                            type="button"
                            className={`fp-routing-filter-btn${vtFilterMode === 'all' ? ' is-active' : ''}`}
                            aria-pressed={vtFilterMode === 'all'}
                            title="전체 배경 + 목표 근접(노랑/호박) + 목표 초과(주황/빨강)"
                            onClick={() => setVtFilterMode('all')}
                          >
                            전체
                          </button>
                          <button
                            type="button"
                            className={`fp-routing-filter-btn${vtFilterMode === 'near' ? ' is-active' : ''}`}
                            aria-pressed={vtFilterMode === 'near'}
                            title={`목표 근접 및 초과 구간만 표시 (≥${nearLabel}%)`}
                            onClick={() => setVtFilterMode('near')}
                          >
                            근접 ≥{nearLabel}%
                          </button>
                          <button
                            type="button"
                            className={`fp-routing-filter-btn${vtFilterMode === 'over' ? ' is-active' : ''}`}
                            aria-pressed={vtFilterMode === 'over'}
                            title={`목표 초과 구간만 표시 (≥${targetLabel}%)`}
                            onClick={() => setVtFilterMode('over')}
                          >
                            초과 ≥{targetLabel}%
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </>
              )
            })()}
            {drv && drvMeta && (
              <>
                {drv.sourceDetail === 'csv_root_uniform' && (
                  <div className="fp-drive-uniform-warn" role="status">
                    공간 분포 없음 — 블록 전체 평균만 표시 중입니다 (DEF Drive 재추출 또는 계층 CSV 연결 필요)
                  </div>
                )}
                <div className="fp-drive-mode-strip" role="group" aria-label="Drive 전력 분석 모드">
                  {DRIVE_FOCUS_ORDER.map(bucket => {
                    const bMeta = DRIVE_FOCUS_META[bucket]
                    const isActive = drv.focusBucket === bucket
                    const disabled =
                      (bucket === 'd8_plus' && !drv.hasD8Data)
                      || (bucket === 'lvt_x_drive' && !drv.hasLvtData)
                      || (bucket === 'delta' && !drv.hasDeltaData)
                    const titleText =
                      bucket === 'all'
                        ? '고구동 전력밀도 열화상 (셀밀도 × D4+ · D8+ 가중) — 저구동 배경을 비우고 진짜 전력·IR 집중 구역만 표시'
                        : bucket === 'd4_plus'
                          ? 'D4+ (≥4x) 순수 비율(%) — 셀 밀도와 무관하게 큰 셀 비중이 높은 장거리 버퍼·스파인 확인'
                          : bucket === 'd8_plus'
                            ? (drv.hasD8Data ? 'D8+ (≥8x) 초고구동 집중 구역 — 피크 전류·EM·IR-drop 최우선 점검' : 'D8+ 세부 그리드 또는 CSV D8~D16 데이터가 필요합니다')
                            : bucket === 'lvt_x_drive'
                              ? (drv.hasLvtData ? 'LVT(누설) × Drive(동적) 2×2 이중 전력·타이밍 병목 교차 맵' : 'Vth(LVT) 데이터가 필요합니다')
                              : (drv.hasDeltaData ? '이전 비교 버전/단계 대비 D4+ 변화량(%p) — Upsize 급증 구역 추적' : '비교 버전/단계(DEF Drive 포함)가 선택되면 활성화됩니다')
                    return (
                      <button
                        key={bucket}
                        type="button"
                        className={`fp-drive-mode-btn${isActive ? ' is-active' : ''}`}
                        aria-pressed={isActive}
                        disabled={disabled}
                        title={titleText}
                        onClick={() => {
                          setDriveFocusBucket(bucket)
                          setDriveMinPct(0)
                        }}
                      >
                        {bMeta.label}
                      </button>
                    )
                  })}
                </div>
                <div className="fp-drive-opt-row">
                  {drv.hasClockSplit && (
                    <button
                      type="button"
                      className={`fp-drive-opt-chip${driveExcludeClock ? ' is-active' : ''}`}
                      aria-pressed={driveExcludeClock}
                      title={
                        drv.meanAllD4PlusPct !== null && drv.meanLogicD4PlusPct !== null
                          ? `Clock 버퍼·ICG 제외 토글 (전체 D4+ ${drv.meanAllD4PlusPct}% → Logic 전용 ${drv.meanLogicD4PlusPct}%, Clock 영향 ~${drv.clockD4ImpactPct ?? 0}%p)`
                          : 'Clock 버퍼·인버터·ICG를 제외하고 순수 Logic 셀의 고구동 분포만 봅니다'
                      }
                      onClick={() => setDriveExcludeClock(v => !v)}
                    >
                      Clock 제외
                      {drv.clockD4ImpactPct !== null && drv.clockD4ImpactPct >= 1 && (
                        <em style={driveExcludeClock ? { visibility: 'hidden' } : undefined}> -{drv.clockD4ImpactPct}%p</em>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={drv.focusBucket === 'delta'}
                    className={`fp-drive-opt-chip${!driveRelativeScale ? ' is-active' : ''}`}
                    aria-pressed={!driveRelativeScale}
                    title={
                      driveRelativeScale
                        ? '현재 블록 분포 기준 자동 스케일(최소 기준선 보호 포함) — 클릭 시 절대 기준(%)으로 전환'
                        : '현재 절대 기준(%) 표시 중 — 클릭 시 블록 평균·P95 대비 스케일로 전환'
                    }
                    onClick={() => setDriveRelativeScale(v => !v)}
                  >
                    <StableLabel reserve="자동 스케일">{driveRelativeScale ? '자동 스케일' : '절대 기준'}</StableLabel>
                  </button>
                  <button
                    type="button"
                    className={`fp-drive-opt-chip${driveShowHotspots ? ' is-active' : ''}`}
                    aria-pressed={driveShowHotspots}
                    title="도면 위에 실제 고구동 밀집 핫스팟 마커(#1~#5) 표시"
                    onClick={() => setDriveShowHotspots(v => !v)}
                  >
                    핫스팟 핀
                  </button>
                </div>
                <div className="fp-drive-takeaway" title={drv.summaryLine}>
                  {drv.summaryLine}
                </div>
                <div className="fp-routing-filter-row">
                  <span title="임계치 이상인 영역만 강조 표시">{drvMeta.filterLabel}</span>
                  <div className="fp-routing-filter-btns" role="group" aria-label="Drive Strength 강조 임계치">
                    {drvMeta.thresholds.map(th => {
                      const label =
                        th === 0
                          ? '전체'
                          : drv.focusBucket === 'mean'
                            ? `≥${(th / 10).toFixed(1)}x`
                            : drv.focusBucket === 'lvt_x_drive'
                              ? (th === 1 ? '고구동' : '이중병목만')
                              : drv.focusBucket === 'delta'
                                ? `±${th}%p`
                                : `≥${th}%`
                      return (
                        <button
                          key={th}
                          type="button"
                          className={`fp-routing-filter-btn${driveMinPct === th ? ' is-active' : ''}`}
                          aria-pressed={driveMinPct === th}
                          onClick={() => setDriveMinPct(th)}
                        >
                          {label}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </>
            )}
            {drv && drv.focusBucket === 'lvt_x_drive' ? (
              <div className="fp-drive-cross-legend" aria-label="LVT x Drive 2x2 범례">
                <div className="fp-drive-cross-cut">
                  기준선: LVT ≥<b>{drv.lvtCrossCutPct ?? 25}%</b> · D4+ ≥<b>{drv.driveCrossCutPct}%</b>
                </div>
                <div className="fp-drive-cross-grid">
                  {DRIVE_CROSS_QUADRANTS.map(q => {
                    const cnt =
                      q.id === 4 ? drv.crossCounts.bottleneck
                        : q.id === 3 ? drv.crossCounts.bufferClock
                          : q.id === 2 ? drv.crossCounts.lvtOnly
                            : drv.crossCounts.normal
                    return (
                      <div key={q.id} className={`fp-drive-cross-cell${q.id === 4 && cnt > 0 ? ' is-hot' : ''}`} title={q.desc}>
                        <i style={{ background: q.color }} aria-hidden="true" />
                        <span><b>{q.short}</b> <em>{q.desc}</em></span>
                        <b className="fp-drive-cross-cnt">{cnt}</b>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : (
            <div className="fp-density-ramp">
              <div className="fp-density-grad-wrap">
                <div
                  className="fp-density-grad"
                  style={{ background: vtLegendSpec ? vtLegendSpec.gradientCss : activeGradientCss }}
                />
                {vtLegendSpec && vtLegendSpec.targetStopPct !== null && (
                  <span
                    className="fp-density-target-mark"
                    style={{ left: `${vtLegendSpec.targetStopPct}%` }}
                    title={`블록 목표 LVT ${formatVtPct(densityMapResult.vtBreakdown!.targetLvtPct)}%`}
                    aria-hidden="true"
                  />
                )}
                {drv && drv.meanMarkerPct !== null && (
                  <span
                    className="fp-density-target-mark is-drive-mean"
                    style={{ left: `${drv.meanMarkerPct}%` }}
                    title={
                      drv.focusBucket === 'mean'
                        ? `블록 평균 구동력 ${drv.meanDriveX.toFixed(1)}x`
                        : drv.focusBucket === 'delta'
                          ? '변화 없음 (0%p)'
                          : `블록 평균 위치 (D4+ ${drv.meanD4PlusPct}%)`
                    }
                    aria-hidden="true"
                  />
                )}
              </div>
              <div className="fp-density-ticks">
                {vtLegendSpec
                  ? vtLegendSpec.ticks.map(t => (
                      <span key={t.label} className={t.isTarget ? 'is-target' : undefined}>{t.label}</span>
                    ))
                  : activeTicks.map(t => <span key={t}>{t}</span>)}
              </div>
            </div>
            )}
            {densityMapResult.vtBreakdown ? (() => {
              const vt = densityMapResult.vtBreakdown
              if (vt.splitLlp && vt.focusClass !== 'all' && !isVtLvtFocus(vt.focusClass)) {
                const cls = VT_DETAIL_CLASS_MAP[vt.focusClass]
                return (
                  <div className="fp-density-kpis">
                    <span><i className="fp-vt-kpi-dot" style={{ background: cls.color }} />{cls.label} 최대 <b>{vt.focusPeakPct}%</b></span>
                    <span>평균 <b>{vt.focusMeanPct}%</b></span>
                  </div>
                )
              }
              const peakCls = densityMapResult.peakPct >= vt.targetLvtPct
                ? 'is-hot'
                : densityMapResult.peakPct >= vt.nearLvtPct
                  ? 'is-warn'
                  : ''
              const meanCls = vt.meanLvtPct >= vt.targetLvtPct
                ? 'is-hot'
                : vt.meanLvtPct >= vt.nearLvtPct
                  ? 'is-warn'
                  : ''
              if (vt.splitLlp) {
                const activeLbl = vt.focusClass === 'all' ? 'LVT' : VT_DETAIL_CLASS_MAP[vt.focusClass].label
                return (
                  <div className="fp-density-kpis is-llp-stack">
                    <div className="fp-density-kpi-row">
                      <span>{activeLbl} 최대 <b className={peakCls}>{densityMapResult.peakPct}%</b></span>
                      <span title={`목표(${formatVtPct(vt.targetLvtPct)}%) 초과 bin 수 / 근접(≥${formatVtPct(vt.nearLvtPct)}%) bin 수`}>
                        초과 <b className={vt.overBins > 0 ? 'is-hot' : ''}>{vt.overBins}</b> · 근접 <b className={vt.nearBins > 0 ? 'is-warn' : ''}>{vt.nearBins}</b>
                      </span>
                    </div>
                    <div className="fp-density-kpi-row is-llp-means" title="Std-cell 면적 가중 평균 (일반+LLP %)">
                      <span>L <b className={meanCls}>{vt.meanLvtRegPct}+{vt.meanLvtLlpPct}%</b></span>
                      <span>R <b>{vt.meanRvtRegPct}+{vt.meanRvtLlpPct}%</b></span>
                      <span>H <b>{vt.meanHvtRegPct}+{vt.meanHvtLlpPct}%</b></span>
                    </div>
                  </div>
                )
              }
              return (
                <div className="fp-density-kpis">
                  <span>최대 <b className={peakCls}>{densityMapResult.peakPct}%</b></span>
                  <span title="Std-cell 면적 가중 평균 (LVT / RVT / HVT)">
                    평균 <b className={meanCls}>L{vt.meanLvtPct}%</b>·R{vt.meanRvtPct}%·H{vt.meanHvtPct}%
                  </span>
                  <span title={`목표(${formatVtPct(vt.targetLvtPct)}%) 초과 bin 수 / 근접(≥${formatVtPct(vt.nearLvtPct)}%) bin 수`}>
                    초과 <b className={vt.overBins > 0 ? 'is-hot' : ''}>{vt.overBins}</b> · 근접 <b className={vt.nearBins > 0 ? 'is-warn' : ''}>{vt.nearBins}</b>
                  </span>
                </div>
              )
            })() : drv && drvMeta ? (
              <>
                <div className="fp-density-kpis">
                  {drv.focusBucket === 'all' ? (
                    <>
                      <span title="단위 면적당 D4+ 셀 점유율 최대치 (셀밀도 × D4+비율)">
                        밀도 최대 <b className={drv.peakD4AreaDensityPct >= 18 ? 'is-hot' : ''}>{drv.peakD4AreaDensityPct}%</b>
                      </span>
                      <span title="블록 전체 Std-cell 중 D4+ 비율 및 평균 구동력">
                        D4+ <b>{drv.meanD4PlusPct}%</b> · <b>{drv.meanDriveX.toFixed(1)}x</b>
                      </span>
                      {drv.totalPowerMw !== null ? (
                        <span title="연결된 Power CSV 총 전력">
                          Power <b>{drv.totalPowerMw}mW</b>
                        </span>
                      ) : (
                        <span>
                          고밀도 <b className={densityMapResult.hotspotBins > 0 ? 'is-hot' : ''}>{densityMapResult.hotspotBins}</b>
                        </span>
                      )}
                    </>
                  ) : drv.focusBucket === 'mean' ? (
                    <>
                      <span>평균 <b className={drv.meanDriveX >= 2.8 ? 'is-hot' : ''}>{drv.meanDriveX.toFixed(1)}x</b></span>
                      <span>최대 <b className={drv.peakDriveX >= 4.0 ? 'is-hot' : ''}>{drv.peakDriveX.toFixed(1)}x</b></span>
                      <span>≥{(activeHotspotCut / 10).toFixed(1)}x <b className={densityMapResult.hotspotBins > 0 ? 'is-hot' : ''}>{densityMapResult.hotspotBins}</b></span>
                    </>
                  ) : drv.focusBucket === 'delta' ? (
                    <>
                      <span>최대 증가 <b className={(drv.maxIncDeltaD4Pct ?? 0) >= 8 ? 'is-hot' : ''}>+{drv.maxIncDeltaD4Pct ?? 0}%p</b></span>
                      <span>최대 감소 <b>{drv.maxDecDeltaD4Pct ?? 0}%p</b></span>
                      <span>평균 Δ <b>{(drv.meanDeltaD4Pct ?? 0) >= 0 ? '+' : ''}{drv.meanDeltaD4Pct ?? 0}%p</b></span>
                    </>
                  ) : drv.focusBucket === 'lvt_x_drive' ? (
                    <>
                      <span>이중병목 <b className={drv.crossCounts.bottleneck > 0 ? 'is-hot' : ''}>{drv.crossCounts.bottleneck}</b> bin</span>
                      <span>버퍼·클럭 <b>{drv.crossCounts.bufferClock}</b></span>
                      <span>평균 <b>{drv.meanDriveX.toFixed(1)}x</b></span>
                    </>
                  ) : (
                    <>
                      <span>
                        {drvMeta.peakLabel}{' '}
                        <b className={(drv.focusBucket === 'd4_plus' || drv.focusBucket === 'd8_plus') && densityMapResult.peakPct >= activeHotspotCut ? 'is-hot' : ''}>
                          {densityMapResult.peakPct}%
                        </b>
                      </span>
                      <span>평균 <b>{drv.meanDriveX.toFixed(1)}x</b></span>
                      <span>
                        {drvMeta.hotspotPrefix} ≥{activeHotspotCut}%{' '}
                        <b className={densityMapResult.hotspotBins > 0 ? 'is-hot' : ''}>{densityMapResult.hotspotBins}</b>
                      </span>
                    </>
                  )}
                </div>
                <div className="fp-density-kpis-sub" title="고구동(D4+/D8+) 비중 및 Clock vs Logic 분리 요약">
                  <span className={drv.focusBucket === 'all' || drv.focusBucket === 'd4_plus' ? 'is-focus' : ''}>
                    <i style={{ background: '#f97316' }} />D4+ <b>{drv.meanD4PlusPct}%</b>
                  </span>
                  {drv.meanD8PlusPct !== null && (
                    <span className={drv.focusBucket === 'd8_plus' ? 'is-focus' : ''}>
                      <i style={{ background: '#be123c' }} />D8+ <b>{drv.meanD8PlusPct}%</b>
                    </span>
                  )}
                  {drv.hasClockSplit && drv.meanLogicD4PlusPct !== null && (
                    <span title={`전체 D4+ ${drv.meanAllD4PlusPct}% 중 순수 Logic ${drv.meanLogicD4PlusPct}% (Clock 영향 ~${drv.clockD4ImpactPct ?? 0}%p)`}>
                      Logic <b>{drv.meanLogicD4PlusPct}%</b>
                    </span>
                  )}
                  {drv.dynamicPowerMw !== null && drv.leakagePowerMw !== null && (
                    <span title={`Dynamic ${drv.dynamicPowerMw}mW / Leakage ${drv.leakagePowerMw}mW`}>
                      Dyn <b>{Math.round((drv.dynamicPowerMw / Math.max(0.01, drv.dynamicPowerMw + drv.leakagePowerMw)) * 100)}%</b>
                    </span>
                  )}
                </div>
                {(() => {
                  const hasModules = drv.moduleRankings.length > 0
                  const activeTab: 'modules' | 'hotspots' =
                    driveTriageTab === 'modules' && hasModules ? 'modules' : (drv.hotspots.length > 0 || !hasModules ? 'hotspots' : 'modules')
                  const effectiveSort: DriveModuleSortMode =
                    driveModSort === 'power' && !drv.hasPowerData ? 'impact' : driveModSort
                  const rankedModules = hasModules
                    ? sortDriveModuleRankings(drv.moduleRankings, effectiveSort).slice(0, 5)
                    : []
                  return (
                    <div className="fp-drive-hs-list" aria-label="고구동 전력 분석 리스트">
                      <div className="fp-drive-triage-bar">
                        <div className="fp-drive-triage-tabs" role="tablist" aria-label="전력 분석 보기 전환">
                          {hasModules && (
                            <button
                              type="button"
                              role="tab"
                              aria-selected={activeTab === 'modules'}
                              className={`fp-drive-triage-tab${activeTab === 'modules' ? ' is-active' : ''}`}
                              onClick={() => setDriveTriageTab('modules')}
                            >
                              범인 모듈 ({rankedModules.length})
                            </button>
                          )}
                          <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'hotspots'}
                            className={`fp-drive-triage-tab${activeTab === 'hotspots' ? ' is-active' : ''}`}
                            onClick={() => setDriveTriageTab('hotspots')}
                          >
                            핫스팟 구역 ({drv.hotspots.length})
                          </button>
                        </div>
                        {activeTab === 'modules' && hasModules && (
                          <div className="fp-drive-sort-mini" role="group" aria-label="모듈 정렬">
                            <button
                              type="button"
                              className={effectiveSort === 'impact' ? 'is-active' : undefined}
                              title="전체 고구동(D4+) 실면적 기여도 순 (작은 wrapper 오탐 제거)"
                              onClick={() => setDriveModSort('impact')}
                            >
                              기여
                            </button>
                            {drv.hasPowerData && (
                              <button
                                type="button"
                                className={effectiveSort === 'power' ? 'is-active' : undefined}
                                title="실제 Power(mW) 순으로 정렬해 Drive와 교차 진단"
                                onClick={() => setDriveModSort('power')}
                              >
                                Power
                              </button>
                            )}
                            <button
                              type="button"
                              className={effectiveSort === 'ratio' ? 'is-active' : undefined}
                              title="D4+ 비율(%) 순"
                              onClick={() => setDriveModSort('ratio')}
                            >
                              비율
                            </button>
                          </div>
                        )}
                      </div>
                      {activeTab === 'modules' && rankedModules.length > 0 ? (
                        rankedModules.map((mod, idx) => {
                          const vMeta = DRIVE_POWER_VERDICT_META[mod.verdict]
                          const rightVal = effectiveSort === 'power' && mod.powerMw !== null
                            ? `${mod.powerMw}mW`
                            : effectiveSort === 'ratio'
                              ? `D4+ ${mod.d4PlusPct}%`
                              : mod.d4SharePct > 0
                                ? `기여 ${mod.d4SharePct}%`
                                : `D4+ ${mod.d4PlusPct}%`
                          const titleTip = `${mod.path}\n• 전체 D4+ 실면적 기여 ${mod.d4SharePct}% (D4+ ${mod.d4PlusPct}%${mod.d8PlusPct !== null ? ` · D8+ ${mod.d8PlusPct}%` : ''} · 평균 ${mod.meanX.toFixed(1)}x)${mod.powerMw !== null ? `\n• 실제 Power ${mod.powerMw} mW${mod.powerSharePct !== null ? ` (전체의 ${mod.powerSharePct}%)` : ''}` : ''}${mod.lvtPct !== null ? `\n• LVT ${mod.lvtPct}%` : ''}\n• 진단: ${vMeta.label} — ${mod.actionHint}\n(클릭 시 도면 확대 · 인스펙터 선택)`
                          return (
                            <button
                              key={mod.path}
                              type="button"
                              className={`fp-drive-hs-item is-mod is-tone-${vMeta.tone}`}
                              title={titleTip}
                              onClick={() => onFocusDriveModule?.(mod)}
                            >
                              <span className={`fp-drive-hs-rank is-tone-${vMeta.tone}`}>#{idx + 1}</span>
                              <span className="fp-drive-hs-name">{mod.shortName}</span>
                              <span className={`fp-drive-verdict-pill is-tone-${vMeta.tone}`}>{mod.verdictLabel}</span>
                              <b className="fp-drive-hs-val">{rightVal}</b>
                            </button>
                          )
                        })
                      ) : drv.hotspots.length > 0 ? (
                        drv.hotspots.map(hs => (
                          <button
                            key={hs.rank}
                            type="button"
                            className={`fp-drive-hs-item is-${hs.severity}`}
                            title={`${hs.modulePath || `(${hs.xUm}, ${hs.yUm} µm)`}\n• ${hs.reasonTag}${hs.modulePowerMw !== null ? `\n• 소속 모듈 Power ${hs.modulePowerMw} mW` : ''}\n• 점검: ${hs.actionHint}\n(클릭 시 확대)`}
                            onClick={() => onFocusDriveHotspot?.(hs)}
                          >
                            <span className="fp-drive-hs-rank">#{hs.rank}</span>
                            <span className="fp-drive-hs-name">
                              {hs.modulePath ? hs.modulePath.split('/').pop() : `(${Math.round(hs.xUm)}, ${Math.round(hs.yUm)})`}
                            </span>
                            <span className="fp-drive-hs-tag">{hs.reasonTag}</span>
                            <b className="fp-drive-hs-val">{hs.scoreLabel}</b>
                          </button>
                        ))
                      ) : (
                        <div className="fp-drive-empty-note">뚜렷한 고구동 전력 밀집 구역이 없습니다.</div>
                      )}
                    </div>
                  )
                })()}
              </>
            ) : densityMapResult.kindBreakdown ? (() => {
              const kb = densityMapResult.kindBreakdown
              return (
                <div className="fp-density-kpis">
                  <span>Combi <b>{kb.combPct}%</b></span>
                  <span>F/F <b className={kb.ffPct >= 40 ? 'is-hot' : ''}>{kb.ffPct}%</b></span>
                  {kb.clkPct > 0 && <span>Clock <b>{kb.clkPct}%</b></span>}
                  <span>F/F 집중(≥50%) <b className={kb.hotspotFfBins > 0 ? 'is-hot' : ''}>{kb.hotspotFfBins}</b></span>
                </div>
              )
            })() : (
              <div className="fp-density-kpis">
                <span>최대 <b>{densityMapResult.peakPct}%</b></span>
                <span>평균 <b>{densityMapResult.meanPct}%</b></span>
                <span>{DENSITY_MAP_META[densityMapResult.mode].hotspotLabel} <b className={densityMapResult.hotspotBins > 0 ? 'is-hot' : ''}>{densityMapResult.hotspotBins}</b></span>
              </div>
            )}
          </div>
          )
        })()}

        {densityDeltaResult && (
          <div className="fp-density-hud fp-density-delta-hud" aria-label="Density Δ Map 범례">
            <div className="fp-density-hud-head">
              <strong>Δ 밀도 (현재 − 비교)</strong>
              <span className="fp-density-bin-tag">{Math.round(densityDeltaResult.binUmW)}×{Math.round(densityDeltaResult.binUmH)} µm</span>
              {onDensityDeltaChange && (
                <button type="button" className="fp-preset-x" aria-label="Δ 밀도 맵 닫기" title="Δ 밀도 맵 끄기" onClick={() => onDensityDeltaChange(false)}>
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="fp-density-ramp">
              <div className="fp-density-grad" style={{ background: DENSITY_DELTA_GRADIENT_CSS }} />
              <div className="fp-density-ticks">
                {DENSITY_DELTA_TICKS.map(t => <span key={t}>{t}</span>)}
              </div>
            </div>
            <div className="fp-density-kpis">
              <span>최대 증가 <b className={densityDeltaResult.maxIncPct >= 8 ? 'is-hot' : ''}>+{densityDeltaResult.maxIncPct}%p</b></span>
              <span>최대 감소 <b>{densityDeltaResult.maxDecPct}%p</b></span>
              <span>평균 Δ <b>{densityDeltaResult.meanDeltaPct > 0 ? '+' : ''}{densityDeltaResult.meanDeltaPct}%p</b></span>
              <span>증가(≥+8%p) <b className={densityDeltaResult.incBins > 0 ? 'is-hot' : ''}>{densityDeltaResult.incBins}</b></span>
            </div>
          </div>
        )}
    </>
  )
}
