import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, ClipboardPaste, FileText, Route, Sparkles, Trash2, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { EffectiveMacroBox, FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'
import type { CellNamePackStore, ResolvedCellNameEntry } from './cellNamePack'
import type { CtsPackStore } from './ctsPack'
import {
  PT_RESOLUTION_LABEL,
  buildSamplePrimeTimeReport,
  extractPtLookupCandidates,
  formatPtTime,
  parsePrimeTimeTimingReport,
  resolvePtTimingPaths,
  shortPtName,
  type PtInputTimeUnit,
  type PtTimingPath,
} from './ptTiming'
import { Trans, useTranslation } from 'react-i18next'

interface PtTimingImportDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  scene: FloorplanScene
  effectiveMacros: EffectiveMacroBox[]
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  ctsPackStore: CtsPackStore | null
  existingPathCount: number
  onApplyPaths: (paths: PtTimingPath[], mode: 'replace' | 'append') => void
}

const PLACEHOLDER_TEXT = `Startpoint: u_alu_cluster/u_pipe/reg_a_reg_0_
            (rising edge-triggered flip-flop clocked by clk_core)
Endpoint: sram_buf_0
          (rising edge-triggered flip-flop clocked by clk_core)
Path Group: clk_core
Path Type: max

Point                                     Incr       Path
------------------------------------------------------------
u_alu_cluster/u_pipe/reg_a_reg_0_/Q      118.0      530.0 f
sram_buf_0/D[0] (SRAM_512x128)             0.0      711.0 r
data arrival time                                   711.0
...
slack (VIOLATED)                                   -142.0`

export function PtTimingImportDialog({
  open,
  onOpenChange,
  scene,
  effectiveMacros,
  cellPackStore,
  cellNamePackStore = null,
  ctsPackStore,
  existingPathCount,
  onApplyPaths,
}: PtTimingImportDialogProps) {
  const { t } = useTranslation()
  const [rawText, setRawText] = useState('')
  const [inputUnit, setInputUnit] = useState<PtInputTimeUnit>('ps')
  const [importMode, setImportMode] = useState<'replace' | 'append'>('replace')
  const [fileError, setFileError] = useState('')
  const [exactCellHits, setExactCellHits] = useState<Map<string, ResolvedCellNameEntry> | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setFileError('')
    setImportMode(existingPathCount > 0 ? 'append' : 'replace')
    const id = window.setTimeout(() => {
      textareaRef.current?.focus()
    }, 40)
    return () => window.clearTimeout(id)
  }, [open, existingPathCount])

  const parsed = useMemo(() => parsePrimeTimeTimingReport(rawText, inputUnit), [rawText, inputUnit])

  useEffect(() => {
    if (!open || !cellNamePackStore || !parsed.paths.length) {
      setExactCellHits(null)
      return
    }
    const ctrl = new AbortController()
    const candidates = extractPtLookupCandidates(parsed.paths)
    void cellNamePackStore
      .lookupExactBatch(candidates, ctrl.signal)
      .then(hits => {
        if (!ctrl.signal.aborted) setExactCellHits(hits)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setExactCellHits(null)
      })
    return () => ctrl.abort()
  }, [open, cellNamePackStore, parsed.paths])

  const resolvedPreview = useMemo(
    () => resolvePtTimingPaths(parsed.paths, scene, effectiveMacros, cellPackStore, ctsPackStore, exactCellHits),
    [parsed.paths, scene, effectiveMacros, cellPackStore, ctsPackStore, exactCellHits],
  )

  const summary = useMemo(() => {
    let resolvedCount = 0
    let violatedCount = 0
    let metCount = 0
    for (const rp of resolvedPreview) {
      if (rp.resolved) resolvedCount++
      if (rp.path.status === 'VIOLATED') violatedCount++
      else if (rp.path.status === 'MET') metCount++
    }
    return {
      total: resolvedPreview.length,
      resolvedCount,
      unresolvedCount: resolvedPreview.length - resolvedCount,
      violatedCount,
      metCount,
    }
  }, [resolvedPreview])

  function handleApply(mode: 'replace' | 'append' = importMode) {
    if (!parsed.paths.length) return
    onApplyPaths(parsed.paths, mode)
    setRawText('')
    onOpenChange(false)
  }

  function handleFileSelected(file: File | null | undefined) {
    if (!file) return
    setFileError('')
    if (file.size > 15 * 1024 * 1024) {
      setFileError(t('15MB 이하의 Timing Report 텍스트 파일만 불러올 수 있습니다.'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      setRawText(typeof reader.result === 'string' ? reader.result : '')
    }
    reader.onerror = () => {
      setFileError(t('파일을 읽지 못했습니다.'))
    }
    reader.readAsText(file)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="fp-pt-dialog sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="fp-pt-dialog-title">
            <Route size={17} aria-hidden="true" />
            {t('PrimeTime Timing Report 가져오기')}
          </DialogTitle>
          <DialogDescription>
            <Trans t={t} i18nKey="PrimeTime <code>report_timing</code> 결과를 그대로 복사해 붙여넣으면 Start → End 경로를 현재 도면(<code2>{{designName}}</code2>)에 바로 표시합니다." values={{ designName: scene.design_name }} components={{ code: <code />, code2: <code /> }} />
          </DialogDescription>
        </DialogHeader>

        <div className="fp-pt-dialog-bar">
          <div className="fp-pt-dialog-bar-left">
            <span className="fp-pt-format-hint">
              <ClipboardPaste size={13} aria-hidden="true" />
              <Trans t={t} i18nKey="full · short · summary · 다중 경로 · 물리 좌표<code>(x, y)</code> 지원" components={{ code: <code /> }} />
            </span>
          </div>
          <div className="fp-pt-dialog-bar-actions">
            <div className="fp-pt-mode-switch" role="group" aria-label={t('입력 리포트 단위')}>
              <button
                type="button"
                aria-pressed={inputUnit === 'ps'}
                title={t('Time Unit 헤더가 없는 리포트를 ps 기준으로 해석해 ns로 변환합니다')}
                onClick={() => setInputUnit('ps')}
              >
                ps→ns
              </button>
              <button
                type="button"
                aria-pressed={inputUnit === 'ns'}
                title={t('Time Unit 헤더가 없는 리포트를 ns 기준으로 해석합니다')}
                onClick={() => setInputUnit('ns')}
              >
                ns
              </button>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".rpt,.txt,.log,.timing,text/plain"
              className="sr-only"
              onChange={e => {
                handleFileSelected(e.target.files?.[0])
                e.target.value = ''
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={13} aria-hidden="true" />{t('파일 열기')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              title={t('현재 블록의 실제 Macro·Port·계층 이름으로 PrimeTime 리포트 예시를 채웁니다')}
              onClick={() => {
                setFileError('')
                setRawText(buildSamplePrimeTimeReport(scene, cellPackStore))
              }}
            >
              <Sparkles size={13} aria-hidden="true" />{t('예시 넣기')}
            </Button>
            {rawText && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setRawText('')
                  setFileError('')
                  textareaRef.current?.focus()
                }}
              >
                <Trash2 size={13} aria-hidden="true" />{t('지우기')}
              </Button>
            )}
          </div>
        </div>

        <textarea
          ref={textareaRef}
          className="fp-pt-textarea"
          aria-label={t('PrimeTime Timing Report 텍스트')}
          placeholder={PLACEHOLDER_TEXT}
          value={rawText}
          spellCheck={false}
          onChange={e => setRawText(e.target.value)}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && parsed.paths.length > 0) {
              e.preventDefault()
              handleApply()
            }
          }}
        />

        {fileError && (
          <div className="fp-pt-preview-warn" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{fileError}</span>
          </div>
        )}

        {rawText.trim() !== '' && (
          summary.total > 0 ? (
            <div className="fp-pt-preview">
              <div className="fp-pt-preview-head">
                <span className="fp-pt-preview-stat is-ok">
                  <CheckCircle2 size={13} aria-hidden="true" />
                  <Trans t={t} i18nKey="경로 <b>{{total}}</b>개 인식{{format}}" values={{ total: summary.total, format: parsed.format === 'summary' ? ' (summary)' : parsed.format === 'arrow' ? ' (start→end)' : '' }} components={{ b: <b /> }} />
                </span>
                <span className="fp-pt-preview-stat">
                  {t('도면 매칭')} <b>{summary.resolvedCount}/{summary.total}</b>
                </span>
                <span className="fp-pt-preview-stat">
                  {parsed.detectedTimeUnit
                    ? t('입력 {{srcUnit}} (헤더) → ns', { srcUnit: parsed.detectedTimeUnit })
                    : t('입력 {{srcUnit}} → ns', { srcUnit: parsed.sourceTimeUnit })}
                </span>
                {summary.violatedCount > 0 && (
                  <span className="fp-pt-preview-stat is-viol">VIOLATED <b>{summary.violatedCount}</b></span>
                )}
                {summary.metCount > 0 && (
                  <span className="fp-pt-preview-stat is-met">MET <b>{summary.metCount}</b></span>
                )}
              </div>
              <div className="fp-pt-preview-list">
                {resolvedPreview.slice(0, 6).map((rp, idx) => (
                  <div key={rp.path.id} className={`fp-pt-preview-row${rp.resolved ? '' : ' is-unmatched'}`}>
                    <span className="fp-pt-idx">#{idx + 1}</span>
                    <span className="fp-pt-ep-pair">
                      <span className="fp-pt-tag is-s">S</span>
                      <code title={rp.start.rawName}>{shortPtName(rp.start.rawName, 28)}</code>
                      <em className={`fp-pt-res-chip is-${rp.start.kind}`}>{PT_RESOLUTION_LABEL[rp.start.kind]}</em>
                      <span className="fp-pt-arrow">→</span>
                      <span className="fp-pt-tag is-e">E</span>
                      <code title={rp.end.rawName}>{shortPtName(rp.end.rawName, 28)}</code>
                      <em className={`fp-pt-res-chip is-${rp.end.kind}`}>{PT_RESOLUTION_LABEL[rp.end.kind]}</em>
                    </span>
                    <span className={`fp-pt-slack is-${rp.path.status.toLowerCase()}`}>
                      {formatPtTime(rp.path.slack, rp.path.timeUnit, true)}
                    </span>
                  </div>
                ))}
                {resolvedPreview.length > 6 && (
                  <div className="fp-pt-preview-more">{t('외 {{count}}개 경로 더 있음', { count: resolvedPreview.length - 6 })}</div>
                )}
              </div>
            </div>
          ) : (
            <div className="fp-pt-preview-warn" role="status">
              <FileText size={14} aria-hidden="true" />
              <span>
                <Trans t={t} i18nKey="Timing 경로를 인식하지 못했습니다. <code>Startpoint:</code> / <code2>Endpoint:</code2>가 포함된 PrimeTime 리포트나 <code3>Start -> End</code3> 형식으로 붙여넣어 주세요." components={{ code: <code />, code2: <code />, code3: <code /> }} />
              </span>
            </div>
          )
        )}

        <div className="fp-pt-privacy-note">
          <Trans t={t} i18nKey="붙여넣은 리포트는 브라우저 메모리에서만 파싱되며 서버·DB로 전송되지 않습니다. (단축키 <code>Ctrl+Enter</code>로 바로 표시)" components={{ code: <code /> }} />
        </div>

        <DialogFooter className="fp-pt-dialog-foot">
          {existingPathCount > 0 && (
            <div className="fp-pt-mode-switch" role="group" aria-label={t('기존 경로 처리 방식')}>
              <button
                type="button"
                aria-pressed={importMode === 'append'}
                onClick={() => setImportMode('append')}
              >
                {t('기존({{existingPathCount}})에 추가', { existingPathCount })}
              </button>
              <button
                type="button"
                aria-pressed={importMode === 'replace'}
                onClick={() => setImportMode('replace')}
              >
                {t('새로 교체')}
              </button>
            </div>
          )}
          <div className="fp-pt-dialog-foot-btns">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('취소')}
            </Button>
            <Button
              type="button"
              disabled={summary.total === 0}
              onClick={() => handleApply()}
            >
              <Route size={14} aria-hidden="true" />
              {t('도면에 표시{{total}}', { total: summary.total > 0 ? ` ${t('({{count}}개)', { count: summary.total })}` : '' })}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
