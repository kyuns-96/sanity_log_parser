import { type ReactNode } from 'react'
import { type EffectiveMacroBox, type FloorplanScene } from '../floorplanApi'
import { LOD_LABEL } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import { type CellGpuHeatmapKind, type CellRenderMode } from '../cellGl'
import { type CtsPackStore } from '../ctsPack'
import { type RenderedRoutingHeatmap } from '../routingPack'
import { DENSITY_MAP_META } from '../densityMap'
import { PtTimingImportDialog } from '../PtTimingImportDialog'
import { type PtTimingPath } from '../ptTiming'
import type { CellNamePackStore } from '../cellNamePack'
import { KIND_LABEL, TOOL_HINT, type CanvasTool } from './types'
import { formatUm } from './helpers'
import { useTranslation } from 'react-i18next'

export interface FloorplanCanvasFooterProps {
  isOffscreenCapture: boolean
  bottomDock: string | number | bigint | boolean | import("react").ReactElement<unknown, string | import("react").JSXElementConstructor<any>> | Iterable<ReactNode> | import("react").ReactPortal | Promise<string | number | bigint | boolean | import("react").ReactPortal | import("react").ReactElement<unknown, string | import("react").JSXElementConstructor<any>> | Iterable<ReactNode> | null | undefined> | null
  kindsPresent: ("subblock" | "macro" | "sram")[]
  tool: CanvasTool
  readoutRef: import("react").RefObject<HTMLSpanElement | null>
  densityDeltaResult: import("../densityMap").ComputedDensityDeltaMap | null
  densityReadoutRef: import("react").RefObject<HTMLSpanElement | null>
  routingHeatmapResult: RenderedRoutingHeatmap | null
  densityMapResult: import("../densityMap").ComputedDensityMap | null
  dw: number
  dh: number
  cellPackStore: CellPackStore | null
  cellRenderMode: CellRenderMode
  vtCellsActive?: boolean
  gpuHeatmapKind?: CellGpuHeatmapKind
  lod: import("../moduleContours").ModuleLodTier
  view: { zoom: number; panX: number; panY: number; }
  zoomPctRef?: import("react").RefObject<HTMLElement | null>
  ptImportOpen: boolean
  setPtImportOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  scene: FloorplanScene
  sandbox: { effectiveMacros: EffectiveMacroBox[]; outOfBounds: Set<string>; overlapping: Set<string>; liveBist: import("../floorplanApi").BistGroupSummary[]; changedCount: number; lockedCount: number; }
  cellNamePackStore: CellNamePackStore | null
  ctsPackStore: CtsPackStore | null
  ptPaths: PtTimingPath[]
  handleApplyPtPaths: (incoming: PtTimingPath[], mode: "replace" | "append") => void
}

export function FloorplanCanvasFooter({
  isOffscreenCapture,
  bottomDock,
  kindsPresent,
  tool,
  readoutRef,
  densityDeltaResult,
  densityReadoutRef,
  routingHeatmapResult,
  densityMapResult,
  dw,
  dh,
  cellPackStore,
  cellRenderMode,
  vtCellsActive = false,
  gpuHeatmapKind = 'none',
  lod,
  view,
  zoomPctRef,
  ptImportOpen,
  setPtImportOpen,
  scene,
  sandbox,
  cellNamePackStore,
  ctsPackStore,
  ptPaths,
  handleApplyPtPaths,
}: FloorplanCanvasFooterProps) {
  const { t } = useTranslation()
  return (
    <>
      {!isOffscreenCapture && (
        <>
      {bottomDock}

      <div className="fp-statusbar">
        <div className="fp-legend">
          {kindsPresent.map(kind => (
            <span key={kind}><i className={`fp-swatch k-${kind}`} aria-hidden="true" />{KIND_LABEL[kind]}</span>
          ))}
        </div>
        <span className="fp-status-hint" title={TOOL_HINT[tool]}>{TOOL_HINT[tool]}</span>
        <div className="fp-readout">
          <span>X, Y <b ref={readoutRef}>—</b> µm</span>
          {densityDeltaResult ? (
            <span className="fp-readout-density">{t('Δ 밀도')} <b ref={densityReadoutRef}>—</b></span>
          ) : routingHeatmapResult ? (
            <span className="fp-readout-density">{t('배선({{name}})', { name: routingHeatmapResult.layer.name })} <b ref={densityReadoutRef}>—</b></span>
          ) : densityMapResult ? (
            <span className="fp-readout-density">
              {densityMapResult.vtBreakdown
                ? 'Vth(Std-cell)'
                : densityMapResult.driveBreakdown
                  ? 'Drive(Std-cell)'
                  : DENSITY_MAP_META[densityMapResult.mode].readoutLabel}{' '}
              <b ref={densityReadoutRef}>—</b>
            </span>
          ) : null}
          <span>Die <b>{formatUm(dw)} × {formatUm(dh)}</b> µm</span>
          {cellPackStore ? (
            <span
              className={`fp-lod-badge ${vtCellsActive || gpuHeatmapKind !== 'none' || cellRenderMode === 'cells' ? 'is-detail' : cellRenderMode === 'coverage' ? 'is-regional' : ''}`}
              title={
                vtCellsActive || (gpuHeatmapKind === 'gpu_cells' && densityMapResult?.mode === 'vt_ratio')
                  ? t('DAFPCELL v3 개별 Std-cell Vth 컬러링 모드 (줌아웃: 고해상도 Vth 래스터 · 줌인: GPU 실시간 → 개별 셀 Vth)')
                  : gpuHeatmapKind === 'gpu_cells' && densityMapResult?.mode === 'drive_strength'
                    ? t('DAFPCELL v3 개별 Std-cell Drive Strength 컬러링 모드 (줌아웃: 고해상도 Drive 래스터 · 줌인: GPU 실시간 → 개별 셀 Drive)')
                    : gpuHeatmapKind === 'gpu_heatmap'
                      ? t('WebGL2 GPU 뷰포트 해상도 실시간 합성 히트맵 (확대 시 실제 Std-cell 좌표에서 실시간 합성)')
                      : t('실제 Std-cell 사각형 배치 뷰 (줌아웃: L0 면적 개요 · 줌인: 개별 셀 사각형 + 1px 테두리)')
              }
            >
              {vtCellsActive || (gpuHeatmapKind === 'gpu_cells' && densityMapResult?.mode === 'vt_ratio') ? (
                <>{t('셀 뷰')} <b>{t('Vth 셀')}</b></>
              ) : gpuHeatmapKind === 'gpu_cells' && densityMapResult?.mode === 'drive_strength' ? (
                <>{t('셀 뷰')} <b>{t('Drive 셀')}</b></>
              ) : gpuHeatmapKind === 'gpu_heatmap' ? (
                <>{t('셀 뷰')} <b>{t('GPU 맵')}</b></>
              ) : cellRenderMode === 'cells' ? (
                <>{t('셀 뷰')} <b>{t('셀')}</b></>
              ) : cellRenderMode === 'coverage' ? (
                <>{t('셀 뷰')} <b>{t('L0 개요')}</b></>
              ) : (
                <>{t('셀 팩')} <b>{cellPackStore.index.totals.cell_count.toLocaleString()}</b></>
              )}
            </span>
          ) : (
            <span className={`fp-lod-badge is-${lod}`} title={t('줌 배율에 따라 광역(뭉갬) → 구역(64×64) → 정밀(타일·셀) 단계로 자동 전환됩니다')}>LOD <b>{LOD_LABEL[lod]}</b></span>
          )}
          <span><b ref={zoomPctRef}>{Math.round(view.zoom * 100).toLocaleString()}</b>%</span>
        </div>
      </div>
      <PtTimingImportDialog
        open={ptImportOpen}
        onOpenChange={setPtImportOpen}
        scene={scene}
        effectiveMacros={sandbox.effectiveMacros}
        cellPackStore={cellPackStore}
        cellNamePackStore={cellNamePackStore}
        ctsPackStore={ctsPackStore}
        existingPathCount={ptPaths.length}
        onApplyPaths={handleApplyPtPaths}
      />
        </>
      )}
    </>
  )
}
