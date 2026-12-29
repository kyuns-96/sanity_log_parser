import { useEffect, useMemo, useState } from 'react'
import { Download, Info, Layers, LoaderCircle } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type {
  ResolvedTopBusGeometry,
  SubblockMacroLayoutResult,
  TopFloorplanPlan,
} from './topFloorplan'
import {
  DEFAULT_TOP_VISIO_EXPORT_OPTIONS,
  type TopVisioExportOptions,
  type TopVisioOrientation,
  type TopVisioPageSize,
  type TopVisioScaleMode,
} from './topVisio'

export interface TopVisioExportDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  plan: TopFloorplanPlan
  resolvedBuses: ResolvedTopBusGeometry[]
  macroLayoutsByInst: Record<string, SubblockMacroLayoutResult>
  initialOptions?: Partial<TopVisioExportOptions> | null
  exporting: boolean
  onConfirmExport: (options: TopVisioExportOptions) => Promise<void>
}

const SCALE_MODE_DESC: Record<TopVisioScaleMode, string> = {
  paper_fit: '용지에 1:1 비율로 배치합니다. MS Visio · LibreOffice · draw.io 등 모든 뷰어에서 동일하게 열립니다.',
  visio_mm: 'Visio DrawingScale을 실제 실리콘 mm(1 mm = 1,000 µm)로 설정합니다. Visio 눈금자에 mm 단위가 표시됩니다.',
  visio_um: 'Visio 건축 축척(1 mm = 1 µm)을 설정합니다. Visio 크기 창에 µm 수치가 그대로 표시됩니다.',
}

export function TopVisioExportDialog({
  open,
  onOpenChange,
  plan,
  resolvedBuses,
  macroLayoutsByInst,
  initialOptions,
  exporting,
  onConfirmExport,
}: TopVisioExportDialogProps) {
  const [opts, setOpts] = useState<TopVisioExportOptions>(DEFAULT_TOP_VISIO_EXPORT_OPTIONS)

  useEffect(() => {
    if (!open) return
    setOpts({
      ...DEFAULT_TOP_VISIO_EXPORT_OPTIONS,
      ...(initialOptions || {}),
    })
  }, [open, initialOptions])

  const stats = useMemo(() => {
    let polygonCount = 0
    let internalMacroCount = 0
    let haloCount = 0
    for (const sb of plan.subblocks) {
      if (sb.polygon && sb.polygon.length > 4) polygonCount += 1
      if (sb.halo_um?.some(v => v > 0)) haloCount += 1
      if (sb.mode === 'real_db') {
        internalMacroCount += macroLayoutsByInst[sb.inst_name]?.totalCount ?? 0
      }
    }
    return {
      subblockCount: plan.subblocks.length,
      polygonCount,
      internalMacroCount,
      haloCount,
      busCount: resolvedBuses.length,
      pinCount: plan.top_pins.length,
    }
  }, [plan, resolvedBuses, macroLayoutsByInst])

  const update = <K extends keyof TopVisioExportOptions>(key: K, value: TopVisioExportOptions[K]) => {
    setOpts(prev => ({ ...prev, [key]: value }))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px] fp-visio-dialog">
        <DialogHeader>
          <DialogTitle className="fp-visio-dialog-title">
            <Layers size={18} aria-hidden="true" />
            <span>Visio (.vsdx) 내보내기</span>
          </DialogTitle>
          <DialogDescription>
            현재 TOP Planning 레이아웃을 Microsoft Visio 2013+ 네이티브 <code>.vsdx</code> 도면으로 생성합니다.
          </DialogDescription>
        </DialogHeader>

        <div className="fp-visio-summary-strip">
          <span><strong>Die</strong> {Math.round(plan.die_width_um)} × {Math.round(plan.die_height_um)} µm</span>
          <span><strong>블록</strong> {stats.subblockCount}개{stats.polygonCount > 0 ? ` (폴리곤 ${stats.polygonCount})` : ''}</span>
          <span><strong>버스</strong> {stats.busCount}개</span>
          {stats.internalMacroCount > 0 && <span><strong>내부 매크로</strong> {stats.internalMacroCount}개</span>}
          {stats.pinCount > 0 && <span><strong>IO 핀</strong> {stats.pinCount}개</span>}
        </div>

        <div className="fp-visio-section">
          <div className="fp-visio-section-title">용지 · 축척 설정</div>
          <div className="fp-visio-grid-2">
            <label className="fp-visio-field">
              <span>용지 크기</span>
              <select
                value={opts.pageSize}
                onChange={e => update('pageSize', e.target.value as TopVisioPageSize)}
                disabled={exporting}
              >
                <option value="A3">A3 (420 × 297 mm)</option>
                <option value="A4">A4 (297 × 210 mm)</option>
                <option value="LETTER">Letter (11 × 8.5 in)</option>
                <option value="CUSTOM">Die 비율 맞춤 (Custom)</option>
              </select>
            </label>
            <label className="fp-visio-field">
              <span>용지 방향</span>
              <select
                value={opts.orientation}
                onChange={e => update('orientation', e.target.value as TopVisioOrientation)}
                disabled={exporting || opts.pageSize === 'CUSTOM'}
              >
                <option value="landscape">가로 (Landscape)</option>
                <option value="portrait">세로 (Portrait)</option>
              </select>
            </label>
          </div>
          <label className="fp-visio-field">
            <span>축척 모드 (DrawingScale)</span>
            <select
              value={opts.scaleMode}
              onChange={e => update('scaleMode', e.target.value as TopVisioScaleMode)}
              disabled={exporting}
            >
              <option value="paper_fit">1:1 용지 맞춤 (Visio · 범용 호환 권장)</option>
              <option value="visio_mm">Visio 실제 mm 축척 (1 mm = 1,000 µm)</option>
              <option value="visio_um">Visio 1 mm = 1 µm 축척 (눈금자 µm 직독)</option>
            </select>
          </label>
          <p className="fp-visio-hint">{SCALE_MODE_DESC[opts.scaleMode]}</p>
        </div>

        <div className="fp-visio-section">
          <div className="fp-visio-section-title">포함 레이어 · 요소 (Visio 레이어 자동 분리)</div>
          <div className="fp-visio-check-grid">
            <label className="fp-visio-check">
              <input
                type="checkbox"
                checked={opts.includeBuses}
                onChange={e => update('includeBuses', e.target.checked)}
                disabled={exporting}
              />
              <span>Bus 커넥터 ({stats.busCount}개 · 채널 라우팅 &amp; 블록 연결)</span>
            </label>
            <label className="fp-visio-check">
              <input
                type="checkbox"
                checked={opts.includeInternalMacros}
                onChange={e => update('includeInternalMacros', e.target.checked)}
                disabled={exporting || stats.internalMacroCount === 0}
              />
              <span>Real DB 내부 매크로 ({stats.internalMacroCount}개)</span>
            </label>
            <label className="fp-visio-check">
              <input
                type="checkbox"
                checked={opts.includeHalo}
                onChange={e => update('includeHalo', e.target.checked)}
                disabled={exporting || stats.haloCount === 0}
              />
              <span>Keepout Halo 외곽선 ({stats.haloCount}개)</span>
            </label>
            <label className="fp-visio-check">
              <input
                type="checkbox"
                checked={opts.includeTopPins}
                onChange={e => update('includeTopPins', e.target.checked)}
                disabled={exporting || stats.pinCount === 0}
              />
              <span>TOP IO 핀 마커 ({stats.pinCount}개)</span>
            </label>
            <label className="fp-visio-check">
              <input
                type="checkbox"
                checked={opts.includeKpiBox}
                onChange={e => update('includeKpiBox', e.target.checked)}
                disabled={exporting}
              />
              <span>제목 배너 및 우측 KPI · Util 요약표</span>
            </label>
            <label className="fp-visio-check">
              <input
                type="checkbox"
                checked={opts.leafNamesOnly}
                onChange={e => update('leafNamesOnly', e.target.checked)}
                disabled={exporting}
              />
              <span>블록 이름 마지막 계층 세그먼트만 표시</span>
            </label>
          </div>
        </div>

        <div className="fp-visio-callout">
          <Info size={15} aria-hidden="true" />
          <span>
            <strong>Round-trip 지원:</strong> 각 블록의 DB 바인딩·면적·방향·버스 정보가 Visio <em>Shape Data</em>와 메타데이터에 자동 저장됩니다. Visio에서 위치·크기·폴리곤을 수정한 뒤 <strong>Visio 가져오기</strong>로 무손실 재반입할 수 있습니다.
          </span>
        </div>

        <DialogFooter>
          <Button variant="outline" disabled={exporting} onClick={() => onOpenChange(false)}>
            취소
          </Button>
          <Button
            data-testid="top-visio-export-confirm-btn"
            disabled={exporting}
            onClick={() => void onConfirmExport(opts)}
          >
            {exporting ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}
            <span><StableLabel reserve=".vsdx 다운로드">{exporting ? '생성 중…' : '.vsdx 다운로드'}</StableLabel></span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
