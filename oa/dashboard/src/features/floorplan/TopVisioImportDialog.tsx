import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  FileUp,
  Link2,
  LoaderCircle,
  Lock,
  RefreshCw,
  Sparkles,
  Unlock,
  Upload,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  TOP_IO_INST,
  subblockWorldBbox,
  subblockWorldPolygon,
  type TopCatalogData,
  type TopFloorplanPlan,
} from './topFloorplan'
import type { TopDrawingUpload } from './topDrawing'
import {
  applyVisioImportToPlan,
  computeVisioMergePreview,
  fileToBase64,
  parseTopVisioFile,
  type AuthRequestFn,
  type TopVisioApplyMode,
  type TopVisioBusApplyMode,
  type TopVisioParseResult,
  type VisioApplyConfig,
  type VisioBlockEditOverride,
} from './topVisio'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

export interface TopVisioImportDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  areaProjectId: string
  authRequest: AuthRequestFn
  currentPlan: TopFloorplanPlan
  catalog: TopCatalogData | null
  initialApplyMode?: TopVisioApplyMode
  onApplyPlan: (nextPlan: TopFloorplanPlan, summary: string) => void
  /** Any page not exported by Design Atlas opens for sorting instead of this preview. */
  onOpenDrawing: (drawing: TopDrawingUpload, fileBase64: string) => void
}

function fmtBytes(n: number): string {
  return n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(2)} MB` : `${(n / 1024).toFixed(1)} KB`
}

function shortExcludeLabel(reason: string): string {
  if (!reason) return i18n.t('제외')
  if (reason.includes('Die')) return i18n.t('Die 밖')
  if (reason.includes('텍스트')) return i18n.t('텍스트')
  if (reason.includes('레이어')) return i18n.t('주석 레이어')
  if (reason.includes('미세')) return i18n.t('미세 도형')
  return reason.length <= 8 ? reason : `${reason.slice(0, 7)}…`
}

export function TopVisioImportDialog({
  open,
  onOpenChange,
  areaProjectId,
  authRequest,
  currentPlan,
  catalog,
  initialApplyMode = 'replace',
  onApplyPlan,
  onOpenDrawing,
}: TopVisioImportDialogProps) {
  const { t } = useTranslation()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const fileBase64Ref = useRef<string>('')
  const abortRef = useRef<AbortController | null>(null)

  const [fileName, setFileName] = useState('')
  const [fileSize, setFileSize] = useState(0)
  const [dragActive, setDragActive] = useState(false)
  const [parsing, setParsing] = useState(false)
  const [parseError, setParseError] = useState('')
  const [parsed, setParsed] = useState<TopVisioParseResult | null>(null)

  // Parse query controls
  const [selectedPageIdx, setSelectedPageIdx] = useState<number | null>(null)
  const [dieShapeId, setDieShapeId] = useState<string>('auto')
  const [dieWInput, setDieWInput] = useState('')
  const [dieHInput, setDieHInput] = useState('')
  const [lockAspect, setLockAspect] = useState(true)
  const [snapGridUm, setSnapGridUm] = useState<number>(0)

  // Apply controls & per-item overrides
  const [applyMode, setApplyMode] = useState<TopVisioApplyMode>(initialApplyMode)
  const [planTitle, setPlanTitle] = useState('')
  const [autoMatchCatalog, setAutoMatchCatalog] = useState(true)
  const [mergeAddUnmatched, setMergeAddUnmatched] = useState(true)
  const [mergeUpdateDie, setMergeUpdateDie] = useState(false)
  const [mergeRemoveMissing, setMergeRemoveMissing] = useState(false)
  const [mergeBusMode, setMergeBusMode] = useState<TopVisioBusApplyMode>('merge')
  const [includeTopPins, setIncludeTopPins] = useState(true)

  const [blockOverrides, setBlockOverrides] = useState<Record<string, VisioBlockEditOverride>>({})
  const [includedBusIds, setIncludedBusIds] = useState<Set<string>>(new Set())
  const [listTab, setListTab] = useState<'blocks' | 'buses'>('blocks')
  const [hoveredShapeId, setHoveredShapeId] = useState('')

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort()
      return
    }
    setApplyMode(initialApplyMode)
  }, [open, initialApplyMode])

  const resetFileState = useCallback(() => {
    abortRef.current?.abort()
    fileBase64Ref.current = ''
    setFileName('')
    setFileSize(0)
    setParsed(null)
    setParseError('')
    setSelectedPageIdx(null)
    setDieShapeId('auto')
    setDieWInput('')
    setDieHInput('')
    setSnapGridUm(0)
    setBlockOverrides({})
    setIncludedBusIds(new Set())
    setHoveredShapeId('')
  }, [])

  const hydrateFromResult = useCallback((res: TopVisioParseResult, isFirstLoad: boolean) => {
    setParsed(res)
    setSelectedPageIdx(res.selected_page_index)
    setDieWInput(String(Math.round(res.plan_meta.die_width_um)))
    setDieHInput(String(Math.round(res.plan_meta.die_height_um)))
    if (isFirstLoad) {
      setPlanTitle(res.plan_meta.title)
      // Default to merge if current plan already has subblocks and user didn't force replace on a round-trip file
      if (res.is_design_atlas_roundtrip && currentPlan.subblocks.length > 0 && initialApplyMode !== 'replace') {
        setApplyMode('merge')
      }
      setMergeUpdateDie(res.is_design_atlas_roundtrip)
    }
    const nextOv: Record<string, VisioBlockEditOverride> = {}
    for (const sb of res.subblocks) {
      nextOv[sb._visio_shape_id] = {
        included: sb._included,
        instName: sb.inst_name,
        kind: sb.kind,
      }
    }
    setBlockOverrides(nextOv)
    setIncludedBusIds(new Set(res.bus_links.map(b => b._visio_shape_id)))
  }, [currentPlan.subblocks.length, initialApplyMode])

  const runParse = useCallback(async (opts: {
    filename: string
    base64: string
    pageIndex?: number | null
    dieId?: string | null
    targetDieW?: number | null
    targetDieH?: number | null
    snap?: number
    isFirstLoad?: boolean
  }) => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setParsing(true)
    setParseError('')
    try {
      const res = await parseTopVisioFile({
        authRequest,
        areaProjectId,
        filename: opts.filename,
        contentBase64: opts.base64,
        pageIndex: opts.pageIndex,
        dieShapeId: opts.dieId || 'auto',
        targetDieWidthUm: opts.targetDieW,
        targetDieHeightUm: opts.targetDieH,
        snapGridUm: opts.snap ?? 0,
        signal: ctrl.signal,
      })
      if (ctrl.signal.aborted) return
      if (res.drawing) {
        onOpenDrawing(res.drawing, opts.base64)
        onOpenChange(false)
        return
      }
      hydrateFromResult(res, Boolean(opts.isFirstLoad))
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setParseError(err instanceof Error ? err.message : i18n.t('Visio(.vsdx) 분석에 실패했습니다.'))
      }
    } finally {
      if (!ctrl.signal.aborted) setParsing(false)
    }
  }, [authRequest, areaProjectId, hydrateFromResult, onOpenDrawing, onOpenChange])

  const handleSelectedFile = useCallback(async (file: File) => {
    if (!file) return
    setParseError('')
    if (file.size > 25 * 1024 * 1024) {
      setParseError(i18n.t('파일 크기가 25 MB 제한을 초과했습니다.'))
      return
    }
    setFileName(file.name)
    setFileSize(file.size)
    setDieShapeId('auto')
    setSnapGridUm(0)
    try {
      const b64 = await fileToBase64(file)
      fileBase64Ref.current = b64
      await runParse({
        filename: file.name,
        base64: b64,
        pageIndex: null,
        dieId: 'auto',
        snap: 0,
        isFirstLoad: true,
      })
    } catch (err) {
      setParseError(err instanceof Error ? err.message : i18n.t('파일을 읽지 못했습니다.'))
    }
  }, [runParse])

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setDragActive(false)
    const f = e.dataTransfer.files?.[0]
    if (f) void handleSelectedFile(f)
  }

  const reparseWithParams = (next: {
    pageIndex?: number | null
    dieId?: string
    targetDieW?: number | null
    targetDieH?: number | null
    snap?: number
  }) => {
    if (!fileBase64Ref.current || !fileName) return
    void runParse({
      filename: fileName,
      base64: fileBase64Ref.current,
      pageIndex: next.pageIndex !== undefined ? next.pageIndex : selectedPageIdx,
      dieId: next.dieId !== undefined ? next.dieId : dieShapeId,
      targetDieW: next.targetDieW,
      targetDieH: next.targetDieH,
      snap: next.snap !== undefined ? next.snap : snapGridUm,
      isFirstLoad: false,
    })
  }

  const handleApplyCalibration = () => {
    const w = Number(dieWInput)
    const h = Number(dieHInput)
    if (!Number.isFinite(w) || w < 40) return
    reparseWithParams({
      targetDieW: w,
      targetDieH: !lockAspect && Number.isFinite(h) && h >= 40 ? h : null,
    })
  }

  const handleMatchCurrentDie = () => {
    setDieWInput(String(Math.round(currentPlan.die_width_um)))
    setDieHInput(String(Math.round(currentPlan.die_height_um)))
    setLockAspect(false)
    reparseWithParams({
      targetDieW: currentPlan.die_width_um,
      targetDieH: currentPlan.die_height_um,
    })
  }

  const includedBlockCount = useMemo(() => {
    if (!parsed) return 0
    return parsed.subblocks.filter(sb => (blockOverrides[sb._visio_shape_id]?.included ?? sb._included)).length
  }, [parsed, blockOverrides])

  const mergePreview = useMemo(() => {
    if (!parsed) return null
    return computeVisioMergePreview(
      currentPlan,
      parsed.subblocks,
      blockOverrides,
      includedBusIds.size,
      { mergeAddUnmatched, mergeRemoveMissing },
    )
  }, [currentPlan, parsed, blockOverrides, includedBusIds.size, mergeAddUnmatched, mergeRemoveMissing])

  const svgPreviewData = useMemo(() => {
    if (!parsed) return null
    const dieW = Math.max(100, parsed.plan_meta.die_width_um)
    const dieH = Math.max(100, parsed.plan_meta.die_height_um)
    const padX = dieW * 0.06
    const padY = dieH * 0.06
    const viewBox = `${-padX} ${-padY} ${dieW + 2 * padX} ${dieH + 2 * padY}`

    const centerByInst = new Map<string, [number, number]>()
    const shapes = parsed.subblocks.map(sb => {
      const ov = blockOverrides[sb._visio_shape_id]
      const included = ov ? ov.included : sb._included
      const instName = (ov ? ov.instName : sb.inst_name) || sb.inst_name
      const worldPts = subblockWorldPolygon(sb)
      const [x0, y0, x1, y1] = subblockWorldBbox(sb)
      const cx = (x0 + x1) * 0.5
      const cy = (y0 + y1) * 0.5
      if (included) centerByInst.set(sb.inst_name, [cx, cy])
      const svgPts = worldPts.map(([x, y]) => `${x.toFixed(1)},${(dieH - y).toFixed(1)}`).join(' ')
      const status = mergePreview?.matchStatusByShapeId[sb._visio_shape_id]?.status ?? (included ? 'add' : 'excluded')
      return {
        shapeId: sb._visio_shape_id,
        instName,
        included,
        status,
        svgPts,
        cx,
        cySvg: dieH - cy,
        w: x1 - x0,
        h: y1 - y0,
        color: sb.color,
      }
    })

    const buses = parsed.bus_links
      .filter(b => includedBusIds.has(b._visio_shape_id))
      .map(b => {
        const p1 = b.src_inst === TOP_IO_INST ? [0, dieH * 0.5] : centerByInst.get(b.src_inst)
        const p2 = b.dst_inst === TOP_IO_INST ? [dieW, dieH * 0.5] : centerByInst.get(b.dst_inst)
        if (!p1 || !p2) return null
        return {
          id: b._visio_shape_id,
          x1: p1[0],
          y1: dieH - p1[1],
          x2: p2[0],
          y2: dieH - p2[1],
          color: b.color || '#2563eb',
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)

    const diePolyPts = parsed.plan_meta.die_polygon && parsed.plan_meta.die_polygon.length >= 3
      ? parsed.plan_meta.die_polygon.map(([x, y]) => `${x.toFixed(1)},${(dieH - y).toFixed(1)}`).join(' ')
      : `0,${dieH} ${dieW},${dieH} ${dieW},0 0,0`

    return { dieW, dieH, viewBox, diePolyPts, shapes, buses }
  }, [parsed, blockOverrides, includedBusIds, mergePreview])

  const handleConfirmApply = () => {
    if (!parsed || includedBlockCount === 0) return
    const config: VisioApplyConfig = {
      mode: applyMode,
      title: planTitle,
      autoMatchCatalog,
      mergeAddUnmatched,
      mergeUpdateDie,
      mergeRemoveMissing,
      mergeBusMode,
      includeTopPins,
    }
    const { nextPlan, summary } = applyVisioImportToPlan({
      currentPlan,
      parsed,
      blockOverrides,
      includedBusIds,
      config,
      catalog,
    })
    onApplyPlan(nextPlan, summary)
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[980px] fp-visio-dialog fp-visio-import-dialog">
        <DialogHeader>
          <DialogTitle className="fp-visio-dialog-title">
            <FileUp size={18} aria-hidden="true" />
            <span>{t('Visio (.vsdx) 가져오기 · 미리보기')}</span>
          </DialogTitle>
          <DialogDescription>
            {t('Design Atlas에서 내보낸 파일은 그대로 복원하고, 그 밖의 도면은 도형을 골라 정리하는 화면으로 엽니다.')}
          </DialogDescription>
        </DialogHeader>

        <input
          ref={fileInputRef}
          type="file"
          accept=".vsdx,.vsd"
          style={{ display: 'none' }}
          onChange={e => {
            const f = e.target.files?.[0]
            if (f) void handleSelectedFile(f)
            e.target.value = ''
          }}
        />

        {!parsed ? (
          <div
            className={`fp-visio-dropzone${dragActive ? ' is-drag' : ''}`}
            onDragOver={e => {
              e.preventDefault()
              setDragActive(true)
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            onClick={() => !parsing && fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={e => {
              if ((e.key === 'Enter' || e.key === ' ') && !parsing) {
                e.preventDefault()
                fileInputRef.current?.click()
              }
            }}
            data-testid="top-visio-dropzone"
          >
            {parsing ? (
              <>
                <LoaderCircle size={32} className="spin" aria-hidden="true" />
                <strong>{t('{{count}} 분석 중…', { count: fileName })}</strong>
                <span>{t('도형을 읽고 있습니다.')}</span>
              </>
            ) : (
              <>
                <Upload size={32} aria-hidden="true" />
                <strong>{t('Visio (.vsdx) 파일을 여기에 끌어놓거나 클릭해 선택하세요')}</strong>
                <span>{t('Microsoft Visio 2013+ (.vsdx, 최대 25 MB)')}</span>
              </>
            )}
          </div>
        ) : (
          <div className="fp-visio-file-bar">
            <div className="fp-visio-file-meta">
              <strong>{fileName}</strong>
              <span className="fp-visio-muted">({fmtBytes(fileSize)})</span>
              {parsed.is_design_atlas_roundtrip ? (
                <span className="fp-visio-badge is-rt">
                  <CheckCircle2 size={12} aria-hidden="true" />{t('Round-trip 메타데이터 감지')}
                </span>
              ) : (
                <span className="fp-visio-badge is-auto">
                  <Sparkles size={12} aria-hidden="true" />{t('일반 Visio 도면 자동 인식')}
                </span>
              )}
              <span className="fp-visio-muted">
                {t('포함 {{includedBlockCount}}/{{subblockCount}}블록 · 폴리곤 {{polygonCount}} · 버스 {{includedBusIdCount}}', { includedBlockCount, subblockCount: parsed.subblocks.length, polygonCount: parsed.stats.polygon_count, includedBusIdCount: includedBusIds.size })}
              </span>
            </div>
            <div className="fp-visio-file-actions">
              <Button size="sm" variant="outline" disabled={parsing} onClick={() => fileInputRef.current?.click()}>
                {t('다른 파일')}
              </Button>
              <Button size="sm" variant="outline" disabled={parsing} onClick={resetFileState}>
                {t('초기화')}
              </Button>
            </div>
          </div>
        )}

        {parseError && (
          <div className="fp-visio-alert is-error" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{parseError}</span>
          </div>
        )}

        {parsed && parsed.warnings.length > 0 && (
          <div className="fp-visio-alert is-warn">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{parsed.warnings.slice(0, 3).map(w => dataText(w)).join(' · ')}{parsed.warnings.length > 3 ? ` ${t('외 {{count}}건', { count: parsed.warnings.length - 3 })}` : ''}</span>
          </div>
        )}

        {parsed && svgPreviewData && (
          <div className="fp-visio-import-body">
            {/* LEFT COLUMN: SVG Preview + Calibration + Apply Mode */}
            <div className="fp-visio-import-left">
              <div className="fp-visio-preview-box">
                <div className="fp-visio-preview-head">
                  <span>{t('도면 미리보기 ({{dieW}} × {{dieH}} µm)', { dieW: Math.round(svgPreviewData.dieW), dieH: Math.round(svgPreviewData.dieH) })}</span>
                  <span className="fp-visio-preview-legend">
                    {applyMode === 'merge' ? (
                      <>
                        <span><i style={{ background: '#2563eb' }} />{t('업데이트')}</span>
                        <span><i style={{ background: '#10b981' }} />{t('신규')}</span>
                      </>
                    ) : (
                      <span><i style={{ background: '#2563eb' }} />{t('포함')}</span>
                    )}
                    <span><i style={{ background: '#94a3b8' }} />{t('제외')}</span>
                  </span>
                </div>
                <svg
                  className="fp-visio-preview-svg"
                  viewBox={svgPreviewData.viewBox}
                  preserveAspectRatio="xMidYMid meet"
                  aria-label={t('Visio 도면 미리보기')}
                >
                  <polygon
                    points={svgPreviewData.diePolyPts}
                    className="fp-visio-svg-die"
                  />
                  {svgPreviewData.shapes.map(sh => {
                    const isHov = hoveredShapeId === sh.shapeId
                    const stroke = !sh.included
                      ? '#94a3b8'
                      : applyMode === 'merge'
                        ? (sh.status === 'update' ? '#2563eb' : sh.status === 'add' ? '#10b981' : '#94a3b8')
                        : (sh.color || '#2563eb')
                    const dispLabel = sh.instName.length > 14 ? `${sh.instName.slice(0, 13)}…` : sh.instName
                    const fontSize = Math.max(
                      svgPreviewData.dieW * 0.016,
                      Math.min(
                        sh.h * 0.22,
                        (sh.w * 0.84) / Math.max(4, dispLabel.length * 0.64),
                        svgPreviewData.dieW * 0.055,
                      ),
                    )
                    return (
                      <g
                        key={sh.shapeId}
                        onMouseEnter={() => setHoveredShapeId(sh.shapeId)}
                        onMouseLeave={() => setHoveredShapeId('')}
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          setBlockOverrides(prev => {
                            const cur = prev[sh.shapeId]
                            if (!cur) return prev
                            return { ...prev, [sh.shapeId]: { ...cur, included: !cur.included } }
                          })
                        }}
                      >
                        <polygon
                          points={sh.svgPts}
                          fill={stroke}
                          fillOpacity={!sh.included ? 0.07 : isHov ? 0.34 : 0.18}
                          stroke={stroke}
                          strokeWidth={Math.max(svgPreviewData.dieW, svgPreviewData.dieH) * (isHov ? 0.005 : 0.003)}
                          strokeDasharray={sh.included ? undefined : `${svgPreviewData.dieW * 0.012} ${svgPreviewData.dieW * 0.008}`}
                        />
                        {sh.included && (
                          <text
                            x={sh.cx}
                            y={sh.cySvg}
                            textAnchor="middle"
                            dominantBaseline="central"
                            fontSize={fontSize}
                            className="fp-visio-svg-label"
                          >
                            {dispLabel}
                          </text>
                        )}
                      </g>
                    )
                  })}
                  {svgPreviewData.buses.map(b => (
                    <line
                      key={b.id}
                      x1={b.x1}
                      y1={b.y1}
                      x2={b.x2}
                      y2={b.y2}
                      stroke={b.color}
                      strokeWidth={Math.max(svgPreviewData.dieW, svgPreviewData.dieH) * 0.003}
                      strokeOpacity={0.72}
                    />
                  ))}
                </svg>
              </div>

              {/* Page, Die Frame & Scale Calibration */}
              <div className="fp-visio-card">
                <div className="fp-visio-card-head">
                  <strong>{t('페이지 · Die 프레임 · 축척 보정')}</strong>
                  <span className="fp-visio-muted">{dataText(parsed.scale_info.label)}</span>
                </div>
                <div className="fp-visio-grid-2">
                  {parsed.pages.length > 1 && (
                    <label className="fp-visio-field">
                      <span>{t('Visio 페이지')}</span>
                      <select
                        value={selectedPageIdx ?? 0}
                        disabled={parsing}
                        onChange={e => {
                          const idx = Number(e.target.value)
                          setSelectedPageIdx(idx)
                          setDieShapeId('auto')
                          reparseWithParams({ pageIndex: idx, dieId: 'auto' })
                        }}
                      >
                        {parsed.pages.map(p => (
                          <option key={p.index} value={p.index}>
                            {t('{{name}} ({{shapeCount}}도형{{isDesignAtlas}})', { name: p.name, shapeCount: p.shape_count, isDesignAtlas: p.is_design_atlas ? ' · Round-trip' : '' })}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="fp-visio-field">
                    <span>{t('Die 외곽 프레임')}</span>
                    <select
                      value={dieShapeId}
                      disabled={parsing}
                      onChange={e => {
                        const val = e.target.value
                        setDieShapeId(val)
                        reparseWithParams({ dieId: val })
                      }}
                    >
                      <option value="auto">{t('자동 감지{{selectedDieShapeId}}', { selectedDieShapeId: parsed.selected_die_shape_id ? ` (Shape #${parsed.selected_die_shape_id})` : '' })}</option>
                      {parsed.die_candidates.map(dc => (
                        <option key={dc.shape_id} value={dc.shape_id}>
                          {t('{{label}} (내부 {{count}}개)', { label: dataText(dc.label), count: dc.enclosed_count })}
                        </option>
                      ))}
                      <option value="none">{t('외곽 프레임 없음 (전체 블록 기준)')}</option>
                    </select>
                  </label>
                  <label className="fp-visio-field">
                    <span>{t('그리드 스냅')}</span>
                    <select
                      value={snapGridUm}
                      disabled={parsing}
                      onChange={e => {
                        const g = Number(e.target.value)
                        setSnapGridUm(g)
                        reparseWithParams({ snap: g })
                      }}
                    >
                      <option value={0}>{t('자유 (원본 좌표)')}</option>
                      <option value={1}>1 µm</option>
                      <option value={5}>5 µm</option>
                      <option value={10}>10 µm</option>
                      <option value={25}>25 µm</option>
                    </select>
                  </label>
                </div>

                <div className="fp-visio-cal-row">
                  <label className="fp-visio-field">
                    <span>Die W (µm)</span>
                    <input
                      type="number"
                      min={40}
                      step={50}
                      value={dieWInput}
                      disabled={parsing}
                      onChange={e => setDieWInput(e.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="fp-visio-icon-btn"
                    title={lockAspect ? t('가로·세로 비율 고정 (클릭해 해제)') : t('가로·세로 독립 스케일')}
                    onClick={() => setLockAspect(v => !v)}
                  >
                    {lockAspect ? <Lock size={13} /> : <Unlock size={13} />}
                  </button>
                  <label className="fp-visio-field">
                    <span>Die H (µm)</span>
                    <input
                      type="number"
                      min={40}
                      step={50}
                      value={dieHInput}
                      disabled={parsing || lockAspect}
                      onChange={e => setDieHInput(e.target.value)}
                    />
                  </label>
                  <Button size="sm" variant="outline" disabled={parsing} onClick={handleApplyCalibration}>
                    <RefreshCw size={12} /><span>{t('적용')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={parsing}
                    title={t('현재 TOP Die({{dieWidthUm}}×{{dieHeightUm}} µm)에 맞춤', { dieWidthUm: Math.round(currentPlan.die_width_um), dieHeightUm: Math.round(currentPlan.die_height_um) })}
                    onClick={handleMatchCurrentDie}
                  >
                    {t('현재 Die 맞춤')}
                  </Button>
                </div>
              </div>

              {/* Apply Mode Card */}
              <div className="fp-visio-card">
                <div className="fp-visio-card-head">
                  <strong>{t('반영 방식')}</strong>
                  <div className="fp-seg is-small" role="group" aria-label={t('Visio 반영 방식')}>
                    <button
                      type="button"
                      aria-pressed={applyMode === 'replace'}
                      data-testid="top-visio-mode-replace"
                      onClick={() => setApplyMode('replace')}
                    >
                      {t('새 TOP 초안')}
                    </button>
                    <button
                      type="button"
                      aria-pressed={applyMode === 'merge'}
                      data-testid="top-visio-mode-merge"
                      onClick={() => setApplyMode('merge')}
                    >
                      {t('현재 계획 병합')}
                    </button>
                  </div>
                </div>

                {applyMode === 'replace' ? (
                  <div className="fp-visio-stack">
                    <label className="fp-visio-field">
                      <span>{t('새 TOP 계획 이름')}</span>
                      <input
                        type="text"
                        value={planTitle}
                        onChange={e => setPlanTitle(e.target.value)}
                        placeholder="Visio Imported TOP Plan"
                      />
                    </label>
                    <label className="fp-visio-check">
                      <input
                        type="checkbox"
                        checked={autoMatchCatalog}
                        onChange={e => setAutoMatchCatalog(e.target.checked)}
                      />
                      <span>{t('프로젝트 카탈로그 자동 매칭 (동일 이름 블록에 Real DB · 면적 자동 연결)')}</span>
                    </label>
                    {parsed.top_pins.length > 0 && (
                      <label className="fp-visio-check">
                        <input
                          type="checkbox"
                          checked={includeTopPins}
                          onChange={e => setIncludeTopPins(e.target.checked)}
                        />
                        <span>{t('TOP IO 핀 {{count}}개 함께 가져오기', { count: parsed.top_pins.length })}</span>
                      </label>
                    )}
                  </div>
                ) : (
                  <div className="fp-visio-stack">
                    {mergePreview && (
                      <div className="fp-visio-merge-chips">
                        <span className="is-update">{t('기존 업데이트')} <strong>{mergePreview.updateCount}</strong></span>
                        <span className="is-add">{t('신규 추가')} <strong>{mergePreview.addCount}</strong></span>
                        <span className="is-keep">{t('기존 유지')} <strong>{mergePreview.keepCount}</strong></span>
                        {mergePreview.removeCount > 0 && (
                          <span className="is-remove">{t('삭제')} <strong>{mergePreview.removeCount}</strong></span>
                        )}
                      </div>
                    )}
                    <div className="fp-visio-check-grid">
                      <label className="fp-visio-check">
                        <input
                          type="checkbox"
                          checked={mergeAddUnmatched}
                          onChange={e => setMergeAddUnmatched(e.target.checked)}
                        />
                        <span>{t('매칭 안 된 Visio 도형을 신규 블록으로 추가')}</span>
                      </label>
                      <label className="fp-visio-check">
                        <input
                          type="checkbox"
                          checked={mergeUpdateDie}
                          onChange={e => setMergeUpdateDie(e.target.checked)}
                        />
                        <span>{t('Die 크기 · 폴리곤도 Visio 기준으로 업데이트')}</span>
                      </label>
                      <label className="fp-visio-check">
                        <input
                          type="checkbox"
                          checked={mergeRemoveMissing}
                          onChange={e => setMergeRemoveMissing(e.target.checked)}
                        />
                        <span>{t('Visio에 없는 기존 블록 삭제')}</span>
                      </label>
                    </div>
                    <label className="fp-visio-field">
                      <span>{t('버스 연결 반영')}</span>
                      <select
                        value={mergeBusMode}
                        onChange={e => setMergeBusMode(e.target.value as TopVisioBusApplyMode)}
                      >
                        <option value="keep">{t('현재 TOP 버스 유지 (위치만 비율 조정)')}</option>
                        <option value="merge">{t('현재 버스에 Visio 커넥터 병합 ({{count}}개)', { count: includedBusIds.size })}</option>
                        <option value="replace">{t('Visio 커넥터로 버스 전체 교체 ({{count}}개)', { count: includedBusIds.size })}</option>
                      </select>
                    </label>
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT COLUMN: Detected Blocks & Buses Table */}
            <div className="fp-visio-import-right">
              <div className="fp-visio-list-head">
                <div className="fp-seg is-small" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={listTab === 'blocks'}
                    onClick={() => setListTab('blocks')}
                  >
                    {t('감지된 블록 ({{includedBlockCount}}/{{subblockCount}})', { includedBlockCount, subblockCount: parsed.subblocks.length })}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={listTab === 'buses'}
                    onClick={() => setListTab('buses')}
                  >
                    <Link2 size={12} aria-hidden="true" />{t('버스 ({{includedBusIdCount}}/{{busLinkCount}})', { includedBusIdCount: includedBusIds.size, busLinkCount: parsed.bus_links.length })}
                  </button>
                </div>
                {listTab === 'blocks' && (
                  <div className="fp-visio-list-bulk">
                    <button
                      type="button"
                      className="fp-top-mini-btn"
                      onClick={() => {
                        setBlockOverrides(prev => {
                          const next = { ...prev }
                          for (const sb of parsed.subblocks) {
                            next[sb._visio_shape_id] = { ...(next[sb._visio_shape_id] || { instName: sb.inst_name, kind: sb.kind }), included: true }
                          }
                          return next
                        })
                      }}
                    >
                      {t('전체 포함')}
                    </button>
                    <button
                      type="button"
                      className="fp-top-mini-btn"
                      onClick={() => {
                        setBlockOverrides(prev => {
                          const next = { ...prev }
                          for (const sb of parsed.subblocks) {
                            next[sb._visio_shape_id] = { ...(next[sb._visio_shape_id] || { instName: sb.inst_name, kind: sb.kind }), included: sb._included }
                          }
                          return next
                        })
                      }}
                    >
                      {t('자동 추천')}
                    </button>
                  </div>
                )}
              </div>

              {listTab === 'blocks' ? (
                <div className="fp-visio-table-wrap">
                  <table className="fp-top-table fp-visio-table">
                    <thead>
                      <tr>
                        <th style={{ width: 28 }}>{t('포함')}</th>
                        <th>{t('블록 이름')}</th>
                        <th style={{ width: 54 }}>{t('유형')}</th>
                        <th style={{ width: 92 }}>{t('크기 (µm)')}</th>
                        <th style={{ width: 84 }}>{t('상태')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.subblocks.map(sb => {
                        const ov = blockOverrides[sb._visio_shape_id] || {
                          included: sb._included,
                          instName: sb.inst_name,
                          kind: sb.kind,
                        }
                        const matchInfo = mergePreview?.matchStatusByShapeId[sb._visio_shape_id]
                        return (
                          <tr
                            key={sb._visio_shape_id}
                            className={`${hoveredShapeId === sb._visio_shape_id ? 'is-selected' : ''}${!ov.included ? ' is-muted' : ''}`}
                            onMouseEnter={() => setHoveredShapeId(sb._visio_shape_id)}
                            onMouseLeave={() => setHoveredShapeId('')}
                          >
                            <td>
                              <input
                                type="checkbox"
                                checked={ov.included}
                                aria-label={t('{{instName}} 포함', { instName: ov.instName })}
                                onChange={e => setBlockOverrides(prev => ({
                                  ...prev,
                                  [sb._visio_shape_id]: { ...ov, included: e.target.checked },
                                }))}
                              />
                            </td>
                            <td>
                              <input
                                type="text"
                                className="fp-visio-inline-name"
                                value={ov.instName}
                                disabled={!ov.included}
                                onChange={e => setBlockOverrides(prev => ({
                                  ...prev,
                                  [sb._visio_shape_id]: { ...ov, instName: e.target.value },
                                }))}
                              />
                            </td>
                            <td>
                              <button
                                type="button"
                                className={`fp-visio-kind-pill${ov.kind === 'macro' ? ' is-macro' : ''}`}
                                disabled={!ov.included}
                                title={t('클릭해 BLK / MACRO 전환')}
                                onClick={() => setBlockOverrides(prev => ({
                                  ...prev,
                                  [sb._visio_shape_id]: { ...ov, kind: ov.kind === 'macro' ? 'subblock' : 'macro' },
                                }))}
                              >
                                {ov.kind === 'macro' ? 'MACRO' : 'BLK'}
                              </button>
                            </td>
                            <td className="fp-visio-mono">
                              {Math.round(sb.width)}×{Math.round(sb.height)}
                              {sb._is_polygon && <span className="fp-visio-poly-tag">L/T</span>}
                            </td>
                            <td>
                              {!ov.included ? (
                                <span className="fp-visio-status-tag is-excluded" title={dataText(sb._exclude_reason) || t('제외됨')}>
                                  {shortExcludeLabel(sb._exclude_reason)}
                                </span>
                              ) : applyMode === 'merge' && matchInfo?.status === 'update' ? (
                                <span className="fp-visio-status-tag is-update" title={t('기존 {{matchedInst}} 위치·크기 업데이트', { matchedInst: matchInfo.matchedInst })}>
                                  {t('업데이트')}
                                </span>
                              ) : (
                                <span className="fp-visio-status-tag is-add">
                                  {sb._is_roundtrip ? t('RT 복원') : t('신규')}
                                </span>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                      {parsed.subblocks.length === 0 && (
                        <tr>
                          <td colSpan={5} className="fp-visio-empty-cell">{t('감지된 블록 도형이 없습니다.')}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="fp-visio-table-wrap">
                  <table className="fp-top-table fp-visio-table">
                    <thead>
                      <tr>
                        <th style={{ width: 28 }}>{t('포함')}</th>
                        <th>{t('버스 이름')}</th>
                        <th>{t('연결')}</th>
                        <th style={{ width: 52 }}>Bits</th>
                        <th style={{ width: 64 }}>{t('매칭')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.bus_links.map(b => {
                        const checked = includedBusIds.has(b._visio_shape_id)
                        return (
                          <tr key={b._visio_shape_id} className={!checked ? 'is-muted' : ''}>
                            <td>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={e => setIncludedBusIds(prev => {
                                  const next = new Set(prev)
                                  if (e.target.checked) next.add(b._visio_shape_id)
                                  else next.delete(b._visio_shape_id)
                                  return next
                                })}
                              />
                            </td>
                            <td>
                              <strong>{b.bus_name}</strong>{' '}
                              <span className="fp-visio-muted">[{b.protocol}]</span>
                            </td>
                            <td className="fp-visio-mono">
                              {(b.src_inst === TOP_IO_INST ? 'TOP IO' : b.src_inst)} → {(b.dst_inst === TOP_IO_INST ? 'TOP IO' : b.dst_inst)}
                            </td>
                            <td className="fp-visio-mono">{b.bit_width}b</td>
                            <td>
                              <span className="fp-visio-status-tag is-add">
                                {b._matched_by === 'glued' ? t('연결점') : b._matched_by === 'roundtrip' ? 'RT' : t('근접')}
                              </span>
                            </td>
                          </tr>
                        )
                      })}
                      {parsed.bus_links.length === 0 && (
                        <tr>
                          <td colSpan={5} className="fp-visio-empty-cell">{t('감지된 버스 커넥터가 없습니다.')}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        <DialogFooter className="fp-visio-import-footer">
          <span className="fp-visio-footer-note">
            <Trans t={t} i18nKey="적용 후 <strong>Ctrl+Z</strong>로 되돌릴 수 있으며, DB 저장은 [계획 저장]을 눌러야 반영됩니다." components={{ strong: <strong /> }} />
          </span>
          <div className="fp-visio-footer-btns">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t('취소')}
            </Button>
            <Button
              data-testid="top-visio-import-apply-btn"
              disabled={!parsed || parsing || includedBlockCount === 0}
              onClick={handleConfirmApply}
            >
              {applyMode === 'merge' ? t('현재 계획에 병합 ({{includedBlockCount}}블록)', { includedBlockCount }) : t('새 TOP 초안으로 적용 ({{includedBlockCount}}블록)', { includedBlockCount })}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
