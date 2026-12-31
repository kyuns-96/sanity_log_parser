import { memo, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import {
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Crosshair,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  Flame,
  GitFork,
  Layers,
  Paintbrush,
  Route,
  Scan,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { FloatingLegendPanel } from '../FloatingLegendPanel'
import type { ColorBy, ModuleRegionSummary } from '../floorplanApi'
import type { ModuleContour, ModuleLayer, PreparedModuleRegion } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import {
  type CtsPackStore,
  type CtsViewState,
  branchColorHex,
  clockColorHex,
  depthColorHex,
  metalColorHex,
} from '../ctsPack'
import {
  PT_RESOLUTION_LABEL,
  formatPtTime,
  shortPtName,
  type ResolvedPtTimingPath,
} from '../ptTiming'
import { STA_ROOT_CAUSE_LABELS, type StaHeatmapMetric, type StaRootCause } from '../staFloorplanAnalysis'
import { formatNsValue, formatPsAsNsCompact } from '../../timing/timingUnits'
import type { FloorplanStaController } from './useFloorplanPtTimingPaths'
import type { BistVisualGroup, CellLabelMode, CellLegendItem } from './types'
import type { CellLabelLayoutResult, GroupFlowOverlayResult } from './flowLabelLayout'
import { formatArea, formatUm } from './helpers'
import { useTranslation } from 'react-i18next'

export interface LegacyModuleShapeEntry {
  layer: ModuleLayer
  mr: ModuleRegionSummary
  prepared: PreparedModuleRegion
  contour: ModuleContour
}

export interface FloatingCtsAndPtPanelsProps {
  stageSize: { w: number; h: number }
  stageRef: RefObject<HTMLDivElement | null>
  marqueeRef: RefObject<HTMLDivElement | null>
  subbarHeight: number
  isDarkTheme: boolean
  hasCtsLegend: boolean
  ctsActive: boolean
  ctsPackStore?: CtsPackStore | null
  ctsView?: CtsViewState | null
  onCtsViewChange?: (next: CtsViewState) => void
  ctsDefaultRight: number
  ctsLegendZIndex: number
  ctsLegendOpen: boolean
  toggleCtsLegend: () => void
  resolvedPtPaths: ResolvedPtTimingPath[]
  visiblePtPaths: ResolvedPtTimingPath[]
  ptResolvedCount: number
  ptViolatedCount: number
  staCtrl?: FloorplanStaController
  ptDefaultRight: number
  ptLegendZIndex: number
  ptPanelOpen: boolean
  togglePtPanel: () => void
  setPtImportOpen: Dispatch<SetStateAction<boolean>>
  ptShowWaypoints: boolean
  setPtShowWaypoints: Dispatch<SetStateAction<boolean>>
  fitPtPaths: (targets: ResolvedPtTimingPath[]) => void
  clearAllPtPaths: () => void
  selectedPtPathId: string
  setSelectedPtPathId: Dispatch<SetStateAction<string>>
  hiddenPtPathIds: Set<string>
  expandedPtStagesId: string
  setExpandedPtStagesId: Dispatch<SetStateAction<string>>
  setHoveredPtOnCanvas: Dispatch<SetStateAction<boolean>>
  setHoveredPtPathId: Dispatch<SetStateAction<string>>
  togglePtPathVisibility: (id: string) => void
  removePtPath: (id: string) => void
  focusPtCoord: (xUm: number, yUm: number) => void
  moduleLayers: ModuleLayer[]
  selectedModules?: string[]
  onSelectModules?: (next: string[]) => void
  onToggleModuleLayer: (path: string) => void
  cellPackStore?: CellPackStore | null
  cellLegendItems: CellLegendItem[]
  moduleShapes: LegacyModuleShapeEntry[]
  colorBy: ColorBy
  bistVisualGroups: BistVisualGroup[]
  baseRightEdge: number
  modLegendZIndex: number
  modLegendOpen: boolean
  toggleModLegend: () => void
  setModLegendRightSpan: Dispatch<SetStateAction<number>>
  cellLabelMode: CellLabelMode
  setCellLabelMode: Dispatch<SetStateAction<CellLabelMode>>
  hasCustomFlowOffsets: boolean
  resetAllFlowOffsets: () => void
  cellLabelLayout: CellLabelLayoutResult
  groupFlowOverlay: GroupFlowOverlayResult
  selectedModule: string
  hoveredModule: string
  setHoveredModule: Dispatch<SetStateAction<string>>
  onFocusModule: (path: string) => void
  selectedBistGroup: string
  hoveredBistGroup: string
  setHoveredBistGroup: Dispatch<SetStateAction<string>>
  onSelectBistGroup?: (group: string) => void
  flowDragRef: MutableRefObject<{ kind: 'pill' | 'arc'; id: string } | null>
  focusLegend: (panel: 'mod' | 'cts' | 'pt') => void
  handleLegendInteracting: (active: boolean) => void
}

export const FloatingCtsAndPtPanels = memo(function FloatingCtsAndPtPanels({
  stageSize,
  stageRef,
  marqueeRef,
  subbarHeight,
  isDarkTheme,
  hasCtsLegend,
  ctsActive,
  ctsPackStore,
  ctsView,
  onCtsViewChange,
  ctsDefaultRight,
  ctsLegendZIndex,
  ctsLegendOpen,
  toggleCtsLegend,
  resolvedPtPaths,
  visiblePtPaths,
  ptResolvedCount,
  ptViolatedCount,
  staCtrl,
  ptDefaultRight,
  ptLegendZIndex,
  ptPanelOpen,
  togglePtPanel,
  setPtImportOpen,
  ptShowWaypoints,
  setPtShowWaypoints,
  fitPtPaths,
  clearAllPtPaths,
  selectedPtPathId,
  setSelectedPtPathId,
  hiddenPtPathIds,
  expandedPtStagesId,
  setExpandedPtStagesId,
  setHoveredPtOnCanvas,
  setHoveredPtPathId,
  togglePtPathVisibility,
  removePtPath,
  focusPtCoord,
  moduleLayers,
  selectedModules = [],
  onSelectModules,
  onToggleModuleLayer,
  cellPackStore,
  cellLegendItems,
  moduleShapes,
  colorBy,
  bistVisualGroups,
  baseRightEdge,
  modLegendZIndex,
  modLegendOpen,
  toggleModLegend,
  setModLegendRightSpan,
  cellLabelMode,
  setCellLabelMode,
  hasCustomFlowOffsets,
  resetAllFlowOffsets,
  cellLabelLayout,
  groupFlowOverlay,
  selectedModule,
  hoveredModule,
  setHoveredModule,
  onFocusModule,
  selectedBistGroup,
  hoveredBistGroup,
  setHoveredBistGroup,
  onSelectBistGroup,
  flowDragRef,
  focusLegend,
  handleLegendInteracting,
}: FloatingCtsAndPtPanelsProps) {
  const { t } = useTranslation()
  return (
    <>
        {hasCtsLegend && ctsPackStore && ctsView && (() => {
          const dScale = ctsPackStore.resolveDepthScale(ctsView)
          const sinkDepthRange = { min: dScale.scaleMin, max: dScale.scaleMax }
          const timing = ctsPackStore.resolveTimingScale(ctsView)
          const groupColoring = ctsView.colorBy === 'subtree'
            ? ctsPackStore.resolveSubtreeColoring(ctsView)
            : ctsView.colorBy === 'icg'
              ? ctsPackStore.resolveIcgColoring(ctsView)
              : null
          const fmtCompact = (n: number) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
          const legendTitle = ctsView.colorBy === 'depth'
            ? `Depth L${dScale.scaleMin}~L${dScale.scaleMax}`
            : ctsView.colorBy === 'subtree'
              ? `Branch · Subtree (${groupColoring?.groups.length ?? 0})`
              : ctsView.colorBy === 'icg'
                ? t('ICG 도메인 ({{groupCount}})', { groupCount: groupColoring?.groups.length ?? 0 })
                : ctsView.colorBy === 'latency'
                  ? 'Latency (ps)'
                  : ctsView.colorBy === 'skew'
                    ? 'Skew (ps)'
                    : ctsView.colorBy === 'slew'
                      ? 'Slew (ps)'
                      : ctsView.colorBy === 'bound'
                        ? t('Bound 소속·이탈')
                        : t('Clock 도메인')
          const depthChips = ctsView.selectedDepth !== null && !dScale.chipDepths.includes(ctsView.selectedDepth)
            ? [...dScale.chipDepths, ctsView.selectedDepth].sort((a, b) => a - b)
            : dScale.chipDepths
          return (
          <FloatingLegendPanel
            storageKey="design_atlas.fp.cts_legend.v1"
            className="fp-cts-hud"
            ariaLabel={t('CTS 컬러 범례')}
            title={<strong>CTS · {legendTitle}</strong>}
            stageSize={stageSize}
            stageRef={stageRef}
            topInset={subbarHeight}
            defaultTop={12}
            defaultRight={ctsDefaultRight}
            defaultMaxWidth={310}
            defaultMaxHeightRatio={0.45}
            minWidth={196}
            minHeight={82}
            zIndex={ctsLegendZIndex}
            onFocus={() => focusLegend('cts')}
            collapsed={!ctsLegendOpen}
            onToggleCollapse={toggleCtsLegend}
            hideLabel={t('CTS 범례 숨기기 (한 줄로 접기)')}
            hideTitle={t('숨기기 (한 줄로 접기)')}
            expandLabel={t('CTS 범례 다시 보기')}
            expandTitle={t('다시 보기 (클릭하여 펼치기 · 드래그로 이동)')}
            onInteractingChange={handleLegendInteracting}
          >
            <div className="fp-cts-hud-hint">
              {groupColoring ? t('□ Branch 클릭 → 서브트리 강조') : t('□ Sink 셀 클릭 → 상세')}
            </div>
            {ctsView.colorBy === 'depth' ? (
              <>
                <div className="fp-cts-swatches">
                  {depthChips.map(d => (
                    <button
                      key={d}
                      type="button"
                      className={`fp-cts-sw-btn${ctsView.selectedDepth === d ? ' is-active' : ''}`}
                      title={`L${d}: ${dScale.depthCounts[d].toLocaleString()} sinks`}
                      onClick={() => onCtsViewChange?.({ ...ctsView, selectedDepth: ctsView.selectedDepth === d ? null : d })}
                    >
                      <i style={{ background: depthColorHex(d, isDarkTheme, sinkDepthRange) }} aria-hidden="true" />L{d}
                    </button>
                  ))}
                </div>
                {(dScale.absMin < dScale.scaleMin || dScale.absMax > dScale.scaleMax) && (
                  <div className="fp-cts-hud-hint">
                    {t('P2~P98 스케일 L{{scaleMin}}~L{{scaleMax}} (전체 L{{absMin}}~L{{absMax}})', { scaleMin: dScale.scaleMin, scaleMax: dScale.scaleMax, absMin: dScale.absMin, absMax: dScale.absMax })}
                  </div>
                )}
              </>
            ) : groupColoring ? (
              <div className="fp-cts-swatches">
                {groupColoring.groups.slice(0, 12).map(g => (
                  <button
                    key={g.nodeId}
                    type="button"
                    className={`fp-cts-sw-btn${ctsView.selectedNodeId === g.nodeId ? ' is-active' : ''}`}
                    title={t('{{label}} · {{sinkCount}} sinks (클릭하여 서브트리 강조)', { label: g.label, sinkCount: g.sinkCount.toLocaleString() })}
                    onClick={() => onCtsViewChange?.({
                      ...ctsView,
                      selectedNodeId: ctsView.selectedNodeId === g.nodeId ? null : g.nodeId,
                      selectedSinkIdx: null,
                    })}
                  >
                    <i style={{ background: branchColorHex(g.groupIdx, isDarkTheme) }} aria-hidden="true" />
                    {g.label} ({fmtCompact(g.sinkCount)})
                  </button>
                ))}
                {groupColoring.groups.length > 12 && (
                  <span className="fp-cts-hud-more">{t('+ 외 {{count}}개', { count: groupColoring.groups.length - 12 })}</span>
                )}
                {ctsView.colorBy === 'icg' && groupColoring.ungroupedSinkCount > 0 && (
                  <span title={t('상위 ICG가 없는 Ungated Sink')}>
                    <i style={{ background: branchColorHex(-1, isDarkTheme) }} aria-hidden="true" />
                    Ungated ({fmtCompact(groupColoring.ungroupedSinkCount)})
                  </span>
                )}
                {groupColoring.groups.length === 0 && (
                  <span className="fp-cts-hud-more">
                    {ctsView.colorBy === 'icg' ? t('감지된 ICG 셀 없음') : t('분기 노드 없음')}
                  </span>
                )}
              </div>
            ) : ctsView.colorBy === 'bound' ? (
              <div className="fp-cts-swatches">
                <span><i style={{ background: isDarkTheme ? '#60a5fa' : '#2563eb' }} aria-hidden="true" />{t('Bound 정상')}</span>
                <span><i style={{ background: isDarkTheme ? '#f87171' : '#dc2626' }} aria-hidden="true" />{t('Bound 이탈 ({{outOfBoundSinks}})', { outOfBoundSinks: ctsPackStore.index.totals.out_of_bound_sinks })}</span>
                <span><i style={{ background: '#94a3b8' }} aria-hidden="true" />{t('미지정')}</span>
              </div>
            ) : ctsView.colorBy === 'clock' ? (
              (() => {
                const activeSet = ctsPackStore.resolveActiveClockIds(ctsView)
                const pool = activeSet !== null
                  ? ctsPackStore.index.clocks.filter(c => activeSet.has(c.id))
                  : ctsPackStore.index.clocks
                const visible = pool.slice(0, 8)
                const hiddenCount = Math.max(0, pool.length - visible.length)
                return (
                  <div className="fp-cts-swatches">
                    {visible.map(ck => (
                      <span key={ck.id}><i style={{ background: clockColorHex(ck.id, isDarkTheme) }} aria-hidden="true" />{ck.name}</span>
                    ))}
                    {hiddenCount > 0 && <span className="fp-cts-hud-more">{t('+ 외 {{count}}개', { count: hiddenCount })}</span>}
                  </div>
                )
              })()
            ) : (
              <div
                className="fp-cts-grad-wrap"
                title={
                  ctsView.colorBy === 'skew'
                    ? t('P98 스케일 ±{{maxAbsSkew}}ps (전체 최대 ±{{absMaxSkew}}ps)', { maxAbsSkew: Math.round(timing.maxAbsSkew), absMaxSkew: Math.round(timing.absMaxSkew) })
                    : ctsView.colorBy === 'latency'
                      ? t('P2~P98 스케일 {{minLat}}~{{maxLat}}ps (전체 {{absMinLat}}~{{absMaxLat}}ps)', { minLat: Math.round(timing.minLat), maxLat: Math.round(timing.maxLat), absMinLat: Math.round(timing.absMinLat), absMaxLat: Math.round(timing.absMaxLat) })
                      : t('P2~P98 스케일 {{minSlew}}~{{maxSlew}}ps', { minSlew: Math.round(timing.minSlew), maxSlew: Math.round(timing.maxSlew) })
                }
              >
                <div className={`fp-cts-grad-bar${ctsView.colorBy === 'skew' ? ' is-skew' : ''}`} />
                <div className="fp-cts-grad-ticks">
                  {ctsView.colorBy === 'skew' ? (
                    <>
                      <span>-{Math.round(timing.maxAbsSkew)}ps</span>
                      <span>0 ps</span>
                      <span>+{Math.round(timing.maxAbsSkew)}ps</span>
                    </>
                  ) : ctsView.colorBy === 'latency' ? (
                    <>
                      <span>{Math.round(timing.minLat)}ps</span>
                      <span>{Math.round((timing.minLat + timing.maxLat) / 2)}ps</span>
                      <span>{Math.round(timing.maxLat)}ps</span>
                    </>
                  ) : (
                    <>
                      <span>{Math.round(timing.minSlew)}ps</span>
                      <span>{Math.round((timing.minSlew + timing.maxSlew) / 2)}ps</span>
                      <span>{Math.round(timing.maxSlew)}ps</span>
                    </>
                  )}
                </div>
              </div>
            )}
            {(ctsView.showTrunkRoutes || ctsView.showLeafRoutes) && ctsView.routeColorBy === 'metal' && (
              <div className="fp-cts-swatches is-metal">
                {ctsPackStore.index.metal_layers.map((m, i) => (
                  <span key={m}><i style={{ background: metalColorHex(m, i, isDarkTheme) }} aria-hidden="true" />{m}</span>
                ))}
              </div>
            )}
          </FloatingLegendPanel>
          )
        })()}

        {(resolvedPtPaths.length > 0 || staCtrl?.active || (ptPanelOpen && staCtrl?.matched)) && (
          <FloatingLegendPanel
            storageKey="design_atlas.fp.pt_timing.v1"
            className="fp-pt-panel"
            ariaLabel={t('PrimeTime Timing 경로 목록')}
            title={
              <span className="fp-pt-panel-title">
                <Route size={13} aria-hidden="true" />
                {staCtrl?.active ? 'STA · PT Timing' : 'PT Timing'}
              </span>
            }
            count={`${visiblePtPaths.length}/${resolvedPtPaths.length}`}
            stageSize={stageSize}
            stageRef={stageRef}
            topInset={subbarHeight}
            defaultTop={12}
            defaultRight={ptDefaultRight}
            defaultMaxWidth={396}
            defaultMaxHeightRatio={0.68}
            minWidth={286}
            minHeight={160}
            zIndex={ptLegendZIndex}
            onFocus={() => focusLegend('pt')}
            collapsed={!ptPanelOpen}
            onToggleCollapse={togglePtPanel}
            hideLabel={t('PT Timing 패널 숨기기 (한 줄로 접기)')}
            hideTitle={t('숨기기 (한 줄로 접기 · 도면 경로는 유지됩니다)')}
            expandLabel={t('PT Timing 패널 다시 보기')}
            expandTitle={t('다시 보기 (클릭하여 펼치기 · 드래그로 이동)')}
            onInteractingChange={handleLegendInteracting}
          >
            {staCtrl?.matched && (
              <div className="fp-sta-db-box">
                <div className="fp-sta-db-head">
                  <span className="fp-sta-db-badge" title={t('DB STA 자동 연결 ({{matchKind}})', { matchKind: staCtrl.matchKind })}>
                    <Database size={11} aria-hidden="true" />
                    {t('DB STA · {{scenarioCount}}시나리오', { scenarioCount: staCtrl.scenarioCount })}
                  </span>
                  <span className="fp-sta-db-kpi">
                    {staCtrl.setupWnsPs !== null && <>S <b>{formatPsAsNsCompact(staCtrl.setupWnsPs, { space: false })}</b>({staCtrl.setupNvp})</>}
                    {staCtrl.holdWnsPs !== null && <> · H <b>{formatPsAsNsCompact(staCtrl.holdWnsPs, { space: false })}</b>({staCtrl.holdNvp})</>}
                  </span>
                  {staCtrl.onOpenTimingPage && (
                    <button
                      type="button"
                      className="fp-pt-mini-btn"
                      title={t('Timing · STA 상세 페이지로 이동')}
                      onClick={staCtrl.onOpenTimingPage}
                    >
                      <ExternalLink size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {!staCtrl.active ? (
                  <button
                    type="button"
                    className="fp-pt-ctrl-btn is-primary fp-sta-load-btn"
                    disabled={staCtrl.loading}
                    onClick={() => void staCtrl.loadFromDb({ openPanel: true })}
                  >
                    <Database size={12} aria-hidden="true" />
                    {staCtrl.loading ? t('DATIM2 로드 중…') : t('DB STA 위반 경로 불러오기 (ALL_WORST)')}
                  </button>
                ) : (
                  <div className="fp-sta-filters">
                    <div className="fp-sta-row">
                      {staCtrl.availableVersions.length > 1 && (
                        <select
                          className="fp-sta-select"
                          aria-label={t('STA 버전 선택')}
                          value={staCtrl.selectedSummaryId}
                          onChange={e => void staCtrl.selectVersion(e.target.value)}
                        >
                          {staCtrl.availableVersions.filter(v => v.has_pack).map(v => (
                            <option key={v.id} value={v.id}>{v.version_label}</option>
                          ))}
                        </select>
                      )}
                      <select
                        className="fp-sta-select"
                        aria-label={t('STA 시나리오')}
                        value={staCtrl.scenario}
                        onChange={e => staCtrl.setScenario(e.target.value)}
                      >
                        {staCtrl.hasEnvelope && <option value="__ALL_WORST__">{t('★ ALL_WORST (전체 최악)')}</option>}
                        <option value="ALL">{t('전체 시나리오 ({{scenarioCount}})', { scenarioCount: staCtrl.scenarios.length })}</option>
                        {staCtrl.scenarios.map(sc => (
                          <option key={sc} value={sc}>{sc}</option>
                        ))}
                      </select>
                    </div>

                    <div className="fp-sta-row">
                      {staCtrl.modes.length > 1 && (
                        <select
                          className="fp-sta-select is-sm"
                          aria-label={t('Mode 필터')}
                          value={staCtrl.modeFilter}
                          onChange={e => staCtrl.setModeFilter(e.target.value)}
                        >
                          <option value="ALL">{t('전 Mode')}</option>
                          {staCtrl.modes.map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                      )}
                      <div className="fp-label-seg" role="group" aria-label={t('Setup/Hold 필터')}>
                        {(['all', 'setup', 'hold'] as const).map(ck => (
                          <button
                            key={ck}
                            type="button"
                            className={staCtrl.checkFilter === ck ? 'is-on' : undefined}
                            onClick={() => staCtrl.setCheckFilter(ck)}
                          >
                            {ck === 'all' ? 'All' : ck === 'setup' ? 'Setup' : 'Hold'}
                          </button>
                        ))}
                      </div>
                      <select
                        className="fp-sta-select is-sm"
                        aria-label={t('원인 필터')}
                        value={staCtrl.causeFilter}
                        onChange={e => staCtrl.setCauseFilter(e.target.value as StaRootCause)}
                      >
                        {(Object.keys(STA_ROOT_CAUSE_LABELS) as StaRootCause[]).map(c => (
                          <option key={c} value={c}>
                            {STA_ROOT_CAUSE_LABELS[c]} ({staCtrl.causeCounts[c] ?? 0})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="fp-sta-row fp-sta-overlays-row">
                      <select
                        className="fp-sta-select is-sm"
                        aria-label={t('STA 히트맵')}
                        value={staCtrl.heatmapMetric}
                        onChange={e => staCtrl.setHeatmapMetric(e.target.value as StaHeatmapMetric)}
                      >
                        <option value="off">{t('히트맵 끔')}</option>
                        <option value="wns">{t('히트맵: WNS')}</option>
                        <option value="tns">{t('히트맵: TNS')}</option>
                        <option value="nvp">{t('히트맵: NVP')}</option>
                      </select>
                      <button
                        type="button"
                        className={`fp-pt-ctrl-btn${staCtrl.showBundles ? ' is-primary' : ''}`}
                        title={t('매크로/영역 간 Critical Path 번들 화살표 표시')}
                        onClick={() => staCtrl.setShowBundles(!staCtrl.showBundles)}
                      >
                        <Layers size={11} aria-hidden="true" />{t('번들')}
                      </button>
                      <button
                        type="button"
                        className={`fp-pt-ctrl-btn${staCtrl.showClockPaths ? ' is-primary' : ''}`}
                        title={t('Launch Clock(파랑) · Capture Clock(청록) · Common Point(금색) 오버레이')}
                        onClick={() => staCtrl.setShowClockPaths(!staCtrl.showClockPaths)}
                      >
                        <GitFork size={11} aria-hidden="true" />Clock L/C
                      </button>
                      <select
                        className="fp-sta-select is-xs"
                        aria-label={t('표시 경로 상한')}
                        value={staCtrl.topN}
                        onChange={e => staCtrl.setTopN(Number(e.target.value))}
                      >
                        {[20, 40, 80, 150].map(n => <option key={n} value={n}>Top {n}</option>)}
                      </select>
                    </div>
                  </div>
                )}
                {staCtrl.error && <div className="fp-sta-err">{staCtrl.error}</div>}
              </div>
            )}

            <div className="fp-pt-panel-controls">
              <button
                type="button"
                className="fp-pt-ctrl-btn is-primary"
                title={t('PrimeTime Timing Report를 붙여넣어 경로를 추가하거나 교체합니다')}
                onClick={() => setPtImportOpen(true)}
              >
                <ClipboardPaste size={12} aria-hidden="true" />{t('리포트 붙여넣기')}
              </button>
              <div className="fp-label-seg" role="group" aria-label={t('경로 표시 방식')}>
                <button
                  type="button"
                  className={!ptShowWaypoints ? 'is-on' : undefined}
                  aria-pressed={!ptShowWaypoints}
                  title={t('Startpoint → Endpoint 직선 경로만 깔끔하게 표시')}
                  onClick={() => setPtShowWaypoints(false)}
                >
                  Start–End
                </button>
                <button
                  type="button"
                  className={ptShowWaypoints ? 'is-on' : undefined}
                  aria-pressed={ptShowWaypoints}
                  title={t('리포트의 중간 경유 계층/매크로/좌표를 거쳐 연결')}
                  onClick={() => setPtShowWaypoints(true)}
                >
                  {t('경유 포함')}
                </button>
              </div>
              <button
                type="button"
                className="fp-pt-icon-btn"
                disabled={visiblePtPaths.length === 0}
                aria-label={t('표시 중인 모든 경로에 화면 맞춤')}
                title={t('표시 중인 모든 경로에 화면 맞춤')}
                onClick={() => fitPtPaths(visiblePtPaths)}
              >
                <Scan size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="fp-pt-icon-btn is-danger"
                aria-label={t('모든 Timing 경로 지우기')}
                title={t('모든 Timing 경로 지우기')}
                onClick={clearAllPtPaths}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </div>

            <div className="fp-pt-panel-summary">
              <span>{t('도면 매칭')} <b>{ptResolvedCount}/{resolvedPtPaths.length}</b></span>
              {ptViolatedCount > 0 && <span className="is-viol">{t('위반')} <b>{ptViolatedCount}</b></span>}
              <button
                type="button"
                disabled={!selectedPtPathId}
                className="fp-pt-clear-sel"
                onClick={() => setSelectedPtPathId('')}
              >
                {t('전체 보기')}
              </button>
            </div>

            <div className="fp-pt-path-list">
              {resolvedPtPaths.map(rp => {
                const isHidden = hiddenPtPathIds.has(rp.path.id)
                const isSelected = selectedPtPathId === rp.path.id
                const isExpanded = expandedPtStagesId === rp.path.id
                const distUm = ptShowWaypoints && rp.waypoints.length > 2 ? rp.hopManhattanUm : rp.manhattanUm
                const startHier = rp.start.hierPath
                const endHier = rp.end.hierPath
                const uniqueHiers = Array.from(new Set([startHier, endHier].filter((h): h is string => Boolean(h))))
                const allHiersColored = uniqueHiers.length > 0 && uniqueHiers.every(h => moduleLayers.some(l => l.path === h))

                return (
                  <div
                    key={rp.path.id}
                    className={`fp-pt-card${isSelected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${!rp.resolved ? ' is-unmatched' : ''}`}
                    onMouseEnter={() => {
                      if (rp.resolved && !isHidden) {
                        setHoveredPtOnCanvas(false)
                        setHoveredPtPathId(rp.path.id)
                      }
                    }}
                    onMouseLeave={() => setHoveredPtPathId(prev => (prev === rp.path.id ? '' : prev))}
                  >
                    <div className="fp-pt-card-head">
                      <button
                        type="button"
                        className="fp-pt-vis-btn"
                        disabled={!rp.resolved}
                        aria-label={isHidden ? t('경로 #{{index}} 표시', { index: rp.path.index + 1 }) : t('경로 #{{index}} 숨기기', { index: rp.path.index + 1 })}
                        title={!rp.resolved ? t('좌표 미매칭 경로') : isHidden ? t('도면에 표시') : t('도면에서 숨기기')}
                        onClick={() => togglePtPathVisibility(rp.path.id)}
                      >
                        {isHidden || !rp.resolved ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        className="fp-pt-card-select"
                        onClick={() => {
                          if (!rp.resolved) return
                          if (isHidden) togglePtPathVisibility(rp.path.id)
                          setSelectedPtPathId(prev => (prev === rp.path.id ? '' : rp.path.id))
                        }}
                      >
                        <i className="fp-pt-swatch" style={{ background: rp.color }} aria-hidden="true" />
                        <strong className="fp-pt-card-num">#{rp.path.index + 1}</strong>
                        <span className={`fp-pt-slack is-${rp.path.status.toLowerCase()}`}>
                          {rp.path.slack !== null
                            ? `${formatPtTime(rp.path.slack, rp.path.timeUnit, true)}${rp.path.status === 'VIOLATED' ? ' VIOL' : rp.path.status === 'MET' ? ' MET' : ''}`
                            : rp.path.status !== 'UNKNOWN' ? rp.path.status : 'slack —'}
                        </span>
                        {rp.path.pathGroup && <span className="fp-pt-grp">{rp.path.pathGroup}</span>}
                        {rp.path.pathType && <span className="fp-pt-type">{rp.path.pathType}</span>}
                      </button>
                      <div className="fp-pt-card-acts">
                        {rp.resolved && (
                          <button
                            type="button"
                            className="fp-pt-mini-btn"
                            title={t('이 경로에 맞게 확대/이동')}
                            aria-label={t('경로 #{{index}}로 이동', { index: rp.path.index + 1 })}
                            onClick={() => {
                              if (isHidden) togglePtPathVisibility(rp.path.id)
                              setSelectedPtPathId(rp.path.id)
                              fitPtPaths([rp])
                            }}
                          >
                            <Crosshair size={12} aria-hidden="true" />
                          </button>
                        )}
                        <button
                          type="button"
                          className="fp-pt-mini-btn"
                          title={t('경로 삭제')}
                          aria-label={t('경로 #{{index}} 삭제', { index: rp.path.index + 1 })}
                          onClick={() => removePtPath(rp.path.id)}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div
                      className="fp-pt-endpoints"
                      onClick={() => {
                        if (!rp.resolved) return
                        if (isHidden) togglePtPathVisibility(rp.path.id)
                        setSelectedPtPathId(prev => (prev === rp.path.id ? '' : rp.path.id))
                      }}
                    >
                      <div className="fp-pt-ep-row">
                        <span className="fp-pt-tag is-s">S</span>
                        <code title={rp.start.rawName}>{shortPtName(rp.start.rawName, 34)}</code>
                        <em className={`fp-pt-res-chip is-${rp.start.kind}`} title={rp.start.matchedLabel || t('매칭 실패')}>
                          {PT_RESOLUTION_LABEL[rp.start.kind]}
                        </em>
                      </div>
                      <div className="fp-pt-ep-row">
                        <span className="fp-pt-tag is-e">E</span>
                        <code title={rp.end.rawName}>{shortPtName(rp.end.rawName, 34)}</code>
                        <em className={`fp-pt-res-chip is-${rp.end.kind}`} title={rp.end.matchedLabel || t('매칭 실패')}>
                          {PT_RESOLUTION_LABEL[rp.end.kind]}
                        </em>
                      </div>
                    </div>

                    <div className="fp-pt-card-foot">
                      {distUm !== null ? (
                        <span>
                          {t('거리')} <b>{formatUm(distUm)} µm</b>
                          {rp.detourRatio !== null && rp.detourRatio >= 1.4 && ` (${rp.detourRatio}×)`}
                          {rp.sameLocation && ` ${t('(동일 계층)')}`}
                        </span>
                      ) : (
                        <span className="is-warn">{t('현재 블록에서 좌표를 찾지 못함')}</span>
                      )}
                      {(() => {
                        const rc = staCtrl?.rootCauseMap.get(rp.path.id)
                        return rc ? (
                          <span className={`fp-sta-cause-chip is-${rc.cause}`} title={rc.reason}>
                            <Flame size={10} aria-hidden="true" />{rc.reason}
                          </span>
                        ) : null
                      })()}
                      {rp.path.arrivalTime !== null && (
                        <span>Arr <b>{formatPtTime(rp.path.arrivalTime, rp.path.timeUnit)}</b></span>
                      )}
                      {uniqueHiers.length > 0 && (
                        <button
                          type="button"
                          className={`fp-pt-foot-btn${allHiersColored ? ' is-on' : ''}`}
                          title={t('Start/End 매칭 계층({{uniqueHiers}})을 도면에 색칠합니다', { uniqueHiers: uniqueHiers.join(', ') })}
                          onClick={() => {
                            for (const h of uniqueHiers) {
                              const already = moduleLayers.some(l => l.path === h)
                              if (allHiersColored ? already : !already) {
                                onToggleModuleLayer(h)
                              }
                            }
                          }}
                        >
                          {t('계층 색칠')}
                        </button>
                      )}
                      {rp.stages.length > 0 && (
                        <button
                          type="button"
                          className={`fp-pt-foot-btn${isExpanded ? ' is-on' : ''}`}
                          onClick={() => setExpandedPtStagesId(prev => (prev === rp.path.id ? '' : rp.path.id))}
                        >
                          {isExpanded ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
                          {t('{{stageCount}}단계', { stageCount: rp.stages.length })}
                        </button>
                      )}
                    </div>

                    {isExpanded && rp.stages.length > 0 && (
                      <div className="fp-pt-stages">
                        {rp.stages.map((rs, si) => {
                          const hasCoord = rs.resolved.x !== null && rs.resolved.y !== null
                          const sec = rs.stage.section
                          const secTag = sec === 'launch_clock' ? 'LC' : sec === 'capture_clock' ? 'CC' : sec === 'data' ? 'D' : ''
                          return (
                            <button
                              key={`${rp.path.id}-st-${si}`}
                              type="button"
                              className={`fp-pt-stage-row${hasCoord ? ' is-clickable' : ''}${sec ? ` is-sec-${sec}` : ''}${rs.stage.isCommonPoint ? ' is-common' : ''}`}
                              disabled={!hasCoord}
                              title={`${rs.stage.point}${rs.stage.cellType ? ` (${rs.stage.cellType})` : ''}${hasCoord ? ` ${t('· ({{resolved}}, {{resolved2}}) µm — 클릭하여 이동', { resolved: formatUm(rs.resolved.x!), resolved2: formatUm(rs.resolved.y!) })}` : ''}`}
                              onClick={() => {
                                if (rs.resolved.x !== null && rs.resolved.y !== null) {
                                  focusPtCoord(rs.resolved.x, rs.resolved.y)
                                }
                              }}
                            >
                              <span className="fp-pt-stage-pt">
                                {secTag && <em className={`fp-pt-sec-pill is-${sec}`}>{secTag}</em>}
                                {rs.stage.isCommonPoint && <Star size={10} className="fp-pt-cp-star" aria-label="Common Point" />}
                                {shortPtName(rs.stage.point, 24)}
                              </span>
                              <span className="fp-pt-stage-num">{rs.stage.incr !== null ? formatNsValue(rs.stage.incr, { unit: false }) : '—'}</span>
                              <span className="fp-pt-stage-num is-arr">
                                {rs.stage.arrival !== null ? formatNsValue(rs.stage.arrival, { unit: false }) : '—'}
                                {rs.stage.edge ? ` ${rs.stage.edge}` : ''}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </FloatingLegendPanel>
        )}

        <div ref={marqueeRef} className="fp-marquee" aria-hidden="true" />

        {(cellPackStore && cellLegendItems.length > 0 ? (
            <FloatingLegendPanel
              storageKey="design_atlas.fp.mod_legend.v1"
              className="fp-mod-legend"
              ariaLabel={t('표시 중인 Instance 위치')}
              title={<span>Instance</span>}
              count={cellLegendItems.length}
              stageSize={stageSize}
              stageRef={stageRef}
              topInset={subbarHeight}
              defaultTop={12}
              defaultRight={baseRightEdge}
              defaultMaxWidth={320}
              defaultMaxHeightRatio={0.45}
              minWidth={220}
              minHeight={116}
              zIndex={modLegendZIndex}
              onFocus={() => focusLegend('mod')}
              collapsed={!modLegendOpen}
              onToggleCollapse={toggleModLegend}
              hideLabel={t('Instance 범례 숨기기 (한 줄로 접기)')}
              hideTitle={t('숨기기 (한 줄로 접기)')}
              expandLabel={t('Instance 범례 다시 보기')}
              expandTitle={t('다시 보기 (클릭하여 펼치기 · 드래그로 이동)')}
              onInteractingChange={handleLegendInteracting}
              onAnchoredRightSpanChange={setModLegendRightSpan}
            >
              <div className="fp-legend-label-row">
                <span>{t('라벨')}</span>
                <div className="fp-label-seg" role="group" aria-label={t('도면 라벨 표시 모드')}>
                  {([
                    ['auto', t('자동'), t('겹치지 않는 라벨을 실제 셀 중심에 표시 (드래그로 위치 미세 조정)')],
                    ['number', t('번호'), t('그룹을 컴팩트 원형 번호(①②③)로만 표시해 근접 화살표 시야 확보')],
                    ['focus', t('선택'), t('선택하거나 마우스를 올린 항목 라벨만 표시')],
                    ['off', t('끔'), t('도면 라벨 숨김')],
                  ] as const).map(([mode, text, tip]) => (
                    <button
                      key={mode}
                      type="button"
                      className={cellLabelMode === mode ? 'is-on' : undefined}
                      aria-pressed={cellLabelMode === mode}
                      title={tip}
                      onClick={() => setCellLabelMode(mode)}
                    >
                      {text}
                    </button>
                  ))}
                </div>
              </div>
              {hasCustomFlowOffsets && (
                <div className="fp-legend-reset-bar">
                  <span>{t('라벨·화살표 수동 조정됨')}</span>
                  <button type="button" onClick={resetAllFlowOffsets}>{t('위치 초기화')}</button>
                </div>
              )}
              {cellLabelMode === 'auto' && cellLabelLayout.hiddenCount > 0 && (
                <div className="fp-legend-cull-note">{t('겹치는 라벨 {{count}}개 생략 · 줌인 또는 항목 hover 시 표시', { count: cellLabelLayout.hiddenCount })}</div>
              )}
              <div className="fp-mod-legend-list">
                {(groupFlowOverlay.isDag && groupFlowOverlay.orderByKey.size > 0
                  ? [...cellLegendItems].sort((a, b) => (groupFlowOverlay.orderByKey.get(a.key) ?? 9999) - (groupFlowOverlay.orderByKey.get(b.key) ?? 9999))
                  : cellLegendItems
                ).map(({ key, layer, groupName, memberPaths, cellCount, macroCount, areaUm2, isSelectionPreview }) => {
                  const isFocused = key === selectedModule
                  const isHovered = key === hoveredModule
                  const grpOrder = (groupFlowOverlay.segments.length > 0 || groupFlowOverlay.orderByKey.size >= 2) ? groupFlowOverlay.orderByKey.get(key) : undefined
                  const titleName = groupName || layer.path
                  const metaText = groupName
                    ? t('{{count}}개{{cellCount}}{{macroCount}}', { count: memberPaths.length, cellCount: cellCount > 0 ? ` · ${cellCount.toLocaleString()}` : '', macroCount: macroCount > 0 ? ` · M${macroCount}` : '' })
                    : `${cellCount > 0 ? cellCount.toLocaleString() : `M${macroCount}`} · ${formatArea(areaUm2)}`
                  const tip = groupName
                    ? t('{{grpOrder}}{{groupName}} ({{memberPaths}}) — 클릭: 단독 강조/해제', { grpOrder: grpOrder ? `${grpOrder}. ` : '', groupName, memberPaths: memberPaths.join(', ') })
                    : t('{{path}} — {{cellCount}} cells · 셀 면적 {{areaUm2}}{{isSelectionPreview}} (hover: 위치 강조 · 클릭: 단독 고정/해제)', { path: layer.path, cellCount: cellCount.toLocaleString(), areaUm2: formatArea(areaUm2), isSelectionPreview: isSelectionPreview ? ` ${t('· 선택 미리보기 (팔레트에서 색칠 가능)')}` : '' })
                  return (
                    <div
                      key={key}
                      data-pill-key={key}
                      className={`fp-mod-legend-row${isFocused || isHovered ? ' is-focused' : ''}${isSelectionPreview ? ' is-preview' : ''}`}
                      onMouseEnter={() => {
                        if (!flowDragRef.current) setHoveredModule(key)
                      }}
                      onMouseLeave={() => {
                        if (!flowDragRef.current) setHoveredModule(prev => (prev === key ? '' : prev))
                      }}
                    >
                      <button
                        type="button"
                        className="fp-mod-legend-name"
                        title={tip}
                        onClick={() => onFocusModule(isFocused && cellLegendItems.length > 1 ? '' : key)}
                      >
                        {grpOrder ? (
                          <em className="fp-cell-pill-order" style={{ background: layer.color }}>{grpOrder}</em>
                        ) : (
                          <i style={{ background: layer.color }} aria-hidden="true" />
                        )}
                        <span>{titleName}</span>
                        {isSelectionPreview && <em className="fp-mod-legend-sel-tag">{t('선택')}</em>}
                        <small>{metaText}</small>
                      </button>
                      {onSelectModules && !isSelectionPreview && (
                        <button
                          type="button"
                          className={`fp-mod-legend-x${memberPaths.length > 0 && memberPaths.every(p => selectedModules.includes(p)) ? ' is-selected' : ''}`}
                          aria-label={t('{{titleName}} 선택하여 색 변경', { titleName })}
                          title={t('선택하여 색상 변경 · 지우기')}
                          onClick={() => onSelectModules(memberPaths.length > 0 ? memberPaths : [layer.path])}
                        >
                          <Paintbrush size={11} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="fp-mod-legend-x"
                        aria-label={isSelectionPreview ? t('{{titleName}} 선택 해제', { titleName }) : t('{{name}} 숨기기', { name: titleName })}
                        title={isSelectionPreview ? t('선택 해제') : t('숨기기')}
                        onClick={() => {
                          if (isSelectionPreview) {
                            onSelectModules?.(selectedModules.filter(p => p !== layer.path))
                          } else {
                            onToggleModuleLayer(key)
                            const removeSet = new Set(memberPaths.length > 0 ? memberPaths : [layer.path])
                            if (selectedModules.some(p => removeSet.has(p))) {
                              onSelectModules?.(selectedModules.filter(p => !removeSet.has(p)))
                            }
                          }
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )
                })}
              </div>
            </FloatingLegendPanel>
        ) : !cellPackStore && moduleShapes.length > 0 ? (
            <FloatingLegendPanel
              storageKey="design_atlas.fp.mod_legend.v1"
              className="fp-mod-legend"
              ariaLabel={t('표시 중인 Instance 위치')}
              title={<span>{t('Instance 위치')}</span>}
              count={moduleShapes.length}
              stageSize={stageSize}
              stageRef={stageRef}
              topInset={subbarHeight}
              defaultTop={12}
              defaultRight={baseRightEdge}
              defaultMaxWidth={320}
              defaultMaxHeightRatio={0.45}
              minWidth={220}
              minHeight={96}
              zIndex={modLegendZIndex}
              onFocus={() => focusLegend('mod')}
              collapsed={!modLegendOpen}
              onToggleCollapse={toggleModLegend}
              hideLabel={t('Instance 범례 숨기기 (한 줄로 접기)')}
              hideTitle={t('숨기기 (한 줄로 접기)')}
              expandLabel={t('Instance 범례 다시 보기')}
              expandTitle={t('다시 보기 (클릭하여 펼치기 · 드래그로 이동)')}
              onInteractingChange={handleLegendInteracting}
              onAnchoredRightSpanChange={setModLegendRightSpan}
            >
              <div className="fp-mod-legend-list">
                {moduleShapes.map(({ layer, mr, prepared, contour }) => {
                  const isPreview = !moduleLayers.some(l => l.path === layer.path)
                  const peakPct = Math.round(prepared.peakOcc * 100)
                  const ptNote = prepared.pointsUm
                    ? (prepared.isExactPoints ? ` ${t('· 실제 셀 100% ({{pointsUmCount}}점)', { pointsUmCount: prepared.pointsUm.length / 2 })}` : ` ${t('· 균등 샘플 {{pointsUmCount}}점', { pointsUmCount: prepared.pointsUm.length / 2 })}`)
                    : ` ${t('· 구버전 32×32 추정')}`
                  const tip = t('{{path}} — {{cellCount}} cells · 셀 면적 {{areaUm2}}{{outerAreaUm2}} · 최대 타일 점유 {{peakPct}}%{{ptNote}}', { path: layer.path, cellCount: mr.cell_count.toLocaleString(), areaUm2: formatArea(mr.area_um2), outerAreaUm2: contour.outerAreaUm2 > 0 ? ` ${t('· 윤곽 {{outerAreaUm2}}', { outerAreaUm2: formatArea(contour.outerAreaUm2) })}` : '', peakPct, ptNote })
                  return (
                    <div key={layer.path} className={`fp-mod-legend-row${layer.path === selectedModule ? ' is-focused' : ''}${isPreview ? ' is-preview' : ''}`}>
                      <button type="button" className="fp-mod-legend-name" title={tip} onClick={() => onFocusModule(layer.path)}>
                        <i style={{ background: layer.color }} aria-hidden="true" />
                        <span>{layer.path}</span>
                        {isPreview && <em className="fp-mod-legend-sel-tag">{t('선택')}</em>}
                        <small>{mr.cell_count.toLocaleString()} · {formatArea(mr.area_um2)}</small>
                      </button>
                      {onSelectModules && !isPreview && (
                        <button
                          type="button"
                          className={`fp-mod-legend-x${selectedModules.includes(layer.path) ? ' is-selected' : ''}`}
                          aria-label={t('{{titleName}} 선택하여 색 변경', { titleName: layer.path })}
                          title={t('선택하여 색상 변경 · 지우기')}
                          onClick={() => onSelectModules([layer.path])}
                        >
                          <Paintbrush size={11} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="fp-mod-legend-x"
                        aria-label={isPreview ? t('{{titleName}} 선택 해제', { titleName: layer.path }) : t('{{name}} 숨기기', { name: layer.path })}
                        title={isPreview ? t('선택 해제') : t('숨기기')}
                        onClick={() => {
                          if (isPreview) {
                            onSelectModules?.(selectedModules.filter(p => p !== layer.path))
                          } else {
                            onToggleModuleLayer(layer.path)
                            if (selectedModules.includes(layer.path)) {
                              onSelectModules?.(selectedModules.filter(p => p !== layer.path))
                            }
                          }
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )
                })}
              </div>
            </FloatingLegendPanel>
        ) : !ctsActive && colorBy === 'bist' && bistVisualGroups.length > 0 ? (
            <FloatingLegendPanel
              storageKey="design_atlas.fp.mod_legend.v1"
              className="fp-mod-legend"
              ariaLabel={t('표시 중인 BIST 그룹')}
              title={<span>BIST</span>}
              count={bistVisualGroups.length}
              stageSize={stageSize}
              stageRef={stageRef}
              topInset={subbarHeight}
              defaultTop={12}
              defaultRight={baseRightEdge}
              defaultMaxWidth={320}
              defaultMaxHeightRatio={0.45}
              minWidth={220}
              minHeight={116}
              zIndex={modLegendZIndex}
              onFocus={() => focusLegend('mod')}
              collapsed={!modLegendOpen}
              onToggleCollapse={toggleModLegend}
              hideLabel={t('BIST 범례 숨기기 (한 줄로 접기)')}
              hideTitle={t('숨기기 (한 줄로 접기)')}
              expandLabel={t('BIST 범례 다시 보기')}
              expandTitle={t('다시 보기 (클릭하여 펼치기 · 드래그로 이동)')}
              onInteractingChange={handleLegendInteracting}
              onAnchoredRightSpanChange={setModLegendRightSpan}
            >
              <div className="fp-legend-label-row">
                <span>{t('라벨')}</span>
                <div className="fp-label-seg" role="group" aria-label={t('BIST 라벨 표시 모드')}>
                  {([
                    ['auto', t('자동'), t('모든 BIST 그룹 라벨을 중심에 표시 (드래그로 위치 미세 조정)')],
                    ['focus', t('선택'), t('선택하거나 마우스를 올린 BIST 그룹 라벨만 표시')],
                    ['off', t('끔'), t('도면 라벨 숨김')],
                  ] as const).map(([mode, text, tip]) => (
                    <button
                      key={mode}
                      type="button"
                      className={(cellLabelMode === 'number' ? 'auto' : cellLabelMode) === mode ? 'is-on' : undefined}
                      aria-pressed={(cellLabelMode === 'number' ? 'auto' : cellLabelMode) === mode}
                      title={tip}
                      onClick={() => setCellLabelMode(mode)}
                    >
                      {text}
                    </button>
                  ))}
                </div>
              </div>
              {hasCustomFlowOffsets && (
                <div className="fp-legend-reset-bar">
                  <span>{t('라벨 위치 수동 조정됨')}</span>
                  <button type="button" onClick={resetAllFlowOffsets}>{t('위치 초기화')}</button>
                </div>
              )}
              <div className="fp-mod-legend-list">
                {bistVisualGroups.map(bg => {
                  const isFocused = bg.bist.bist_group === selectedBistGroup
                  const isHovered = bg.bist.bist_group === hoveredBistGroup
                  const ctrlNote = bg.ctrlCellCount > 0
                    ? ` · ${bg.ctrlCellCount.toLocaleString()}c`
                    : (bg.ctrlMacroCount > 0 ? ` · +Ctrl` : '')
                  const tip = t('{{bistGroup}} · {{count}}개 SRAM{{controller}} · 최대 이격 {{maxManhattanSpanUm}} µm (hover: 강조 · 클릭: 단독 고정/해제)', { bistGroup: bg.bist.bist_group, count: bg.bist.member_count, controller: bg.bist.controller ? ` · Ctrl: ${bg.bist.controller}${bg.ctrlCellCount > 0 ? ` (${bg.ctrlCellCount.toLocaleString()} cells)` : ''}` : '', maxManhattanSpanUm: bg.bist.max_manhattan_span_um })
                  return (
                    <div
                      key={bg.key}
                      data-pill-key={bg.key}
                      className={`fp-mod-legend-row${isFocused || isHovered ? ' is-focused' : ''}`}
                      onMouseEnter={() => {
                        if (!flowDragRef.current) setHoveredBistGroup(bg.bist.bist_group)
                      }}
                      onMouseLeave={() => {
                        if (!flowDragRef.current) setHoveredBistGroup(prev => (prev === bg.bist.bist_group ? '' : prev))
                      }}
                    >
                      <button
                        type="button"
                        className="fp-mod-legend-name"
                        title={tip}
                        onClick={() => onSelectBistGroup?.(isFocused ? '' : bg.bist.bist_group)}
                      >
                        <i style={{ background: bg.color }} aria-hidden="true" />
                        <span>{bg.bist.bist_group}</span>
                        <small>{bg.bist.member_count}M{ctrlNote}</small>
                      </button>
                    </div>
                  )
                })}
              </div>
            </FloatingLegendPanel>
        ) : null)}
    </>
  )
})
