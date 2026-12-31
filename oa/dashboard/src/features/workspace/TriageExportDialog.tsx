import { useEffect, useState } from 'react'
import { Check, Copy, Download, FileCode2, FileSpreadsheet, FileText, LoaderCircle, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { extractErrorMessage } from '@/lib/apiErrors'
import { copyTextToClipboard } from '@/lib/clipboard'
import { appUrl } from '@/lib/appUrl'
import { workspaceApiBase, workspaceRequest as request } from './workspaceApi'
import type { ExportDeliverable } from './workspaceApi'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

type ExportFormat = 'markdown' | 'waiver_tcl' | 'csv'

const FORMAT_TABS: { key: ExportFormat; label: string; desc: string; icon: typeof FileText }[] = [
  { key: 'markdown', get label() { return i18n.t('검토 요약 (Markdown)') }, get desc() { return i18n.t('Confluence · Jira · 메일 공유용 요약표') }, icon: FileText },
  { key: 'waiver_tcl', get label() { return i18n.t('Waiver 초안 (.tcl)') }, get desc() { return i18n.t('PASS 확정 그룹 기반 Waiver 템플릿 초안') }, icon: FileCode2 },
  { key: 'csv', get label() { return i18n.t('전체 현황 (.csv)') }, get desc() { return i18n.t('Excel 호환 UTF-8 그룹별 판정 대장') }, icon: FileSpreadsheet },
]

export function TriageExportDialog({
  base,
  baselineReportId,
  onClose,
}: {
  base: string
  baselineReportId?: string
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [fmt, setFmt] = useState<ExportFormat>('markdown')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [data, setData] = useState<ExportDeliverable | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    setCopied(false)
    const params = new URLSearchParams({ format: fmt })
    if (baselineReportId) params.set('baseline_report_id', baselineReportId)
    request<ExportDeliverable>(`${base}/export?${params}`, { signal: controller.signal })
      .then(val => {
        if (!controller.signal.aborted) setData(val)
      })
      .catch(cause => {
        if (!controller.signal.aborted) {
          setData(null)
          setError(extractErrorMessage(cause, i18n.t('내보내기 초안을 생성하지 못했습니다.')))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [base, fmt, baselineReportId])

  async function copyContent() {
    if (!data?.content) return
    if (await copyTextToClipboard(data.content)) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } else {
      setError(t('클립보드 복사에 실패했습니다. 파일 다운로드를 이용해 주세요.'))
    }
  }

  const downloadHref = (() => {
    const params = new URLSearchParams({ format: fmt, download: 'true' })
    if (baselineReportId) params.set('baseline_report_id', baselineReportId)
    return appUrl(`${workspaceApiBase()}${base}/export?${params}`)
  })()

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      {/* The workbench's single-key shortcuts listen on the window; keys pressed here must not reach them. */}
      <DialogContent className="ws-export-dialog" showCloseButton={false} onKeyDown={event => event.stopPropagation()}>
        <header className="ws-export-header">
          <div>
            <DialogTitle asChild><h3>{t('검토 산출물 내보내기')}</h3></DialogTitle>
            <DialogDescription asChild><p>{t('확정된 그룹 판정·Diff·근거를 보고서, Waiver 초안, Excel CSV로 바로 출력합니다.')}</p></DialogDescription>
          </div>
          <Button type="button" variant="ghost" size="icon" aria-label={t('닫기')} onClick={onClose}>
            <X size={16} />
          </Button>
        </header>

        <div className="ws-export-tabs" role="tablist" aria-label={t('내보내기 형식 선택')}>
          {FORMAT_TABS.map(tab => {
            const Icon = tab.icon
            const active = fmt === tab.key
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                className={active ? 'is-active' : ''}
                onClick={() => setFmt(tab.key)}
              >
                <Icon size={15} />
                <span>
                  <strong>{tab.label}</strong>
                  <small>{tab.desc}</small>
                </span>
              </button>
            )
          })}
        </div>

        <div className="ws-export-body">
          {loading ? (
            <p className="ws-export-status"><LoaderCircle size={15} className="spin" />{t('산출물을 생성하고 있습니다…')}</p>
          ) : error ? (
            <p className="ws-error" role="alert">{error}</p>
          ) : data ? (
            <pre className="ws-export-preview">{data.content}</pre>
          ) : null}
        </div>

        <footer className="ws-export-footer">
          <span className="ws-muted">{data?.filename || ''}</span>
          <div className="ws-export-actions">
            <Button type="button" variant="outline" size="sm" disabled={loading || !data} onClick={() => void copyContent()}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? t('복사 완료') : t('클립보드 복사')}
            </Button>
            <Button asChild size="sm" variant="default">
              <a href={downloadHref} download={data?.filename || undefined}>
                <Download size={14} />{t('파일 다운로드')}
              </a>
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
