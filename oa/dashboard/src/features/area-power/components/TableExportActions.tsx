import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Download, FileSpreadsheet } from 'lucide-react'
import { Toast } from '@/components/ui/toast'
import { Button } from './workspace'
import {
  copyTableToClipboard,
  downloadTableCsv,
  downloadTableXlsx,
  type ExportTable,
} from '../tableExport'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

interface TableExportActionsProps {
  disabled?: boolean
  rowCount: number
  /** Table payload for clipboard copy (can mirror the active table view). */
  buildCopyTable: () => ExportTable
  /** Table payload for CSV / Excel download (defaults to buildCopyTable if omitted). */
  buildExportTable?: () => ExportTable
  ariaLabel?: string
}

type FeedbackKind = 'copy' | 'csv' | 'xlsx' | 'error'

export function TableExportActions({
  disabled = false,
  rowCount,
  buildCopyTable,
  buildExportTable,
  ariaLabel = i18n.t('표 복사 및 내보내기'),
}: TableExportActionsProps) {
  const { t } = useTranslation()
  const [feedback, setFeedback] = useState<{ kind: FeedbackKind; message: string } | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => { clearTimeout(timerRef.current) }, [])

  const flash = (kind: FeedbackKind, message: string, durationMs = 2600) => {
    setFeedback({ kind, message })
    clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setFeedback(null), durationMs)
  }

  const handleCopy = async () => {
    const table = buildCopyTable()
    if (!table.rows.length) return
    const ok = await copyTableToClipboard(table)
    if (ok) {
      flash('copy', t('표를 복사했습니다 ({{count}}행)', { count: table.rows.length.toLocaleString() }))
    } else {
      flash('error', t('클립보드 복사 실패 · CSV/Excel 내려받기를 이용하세요.'), 6000)
    }
  }

  const handleCsv = () => {
    const table = (buildExportTable || buildCopyTable)()
    if (!table.rows.length) return
    downloadTableCsv(table)
    flash('csv', t('CSV 파일을 내려받았습니다 ({{count}}행)', { count: table.rows.length.toLocaleString() }))
  }

  const handleXlsx = () => {
    const table = (buildExportTable || buildCopyTable)()
    if (!table.rows.length) return
    downloadTableXlsx(table)
    flash('xlsx', t('Excel 파일을 내려받았습니다 ({{count}}행)', { count: table.rows.length.toLocaleString() }))
  }

  const isDisabled = disabled || rowCount === 0

  return (
    <div className="table-export-group" role="group" aria-label={ariaLabel}>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={isDisabled}
        onClick={() => void handleCopy()}
        title={t('현재 표시된 표를 클립보드에 복사합니다 (Excel · 메일 · Confluence 붙여넣기)')}
      >
        {feedback?.kind === 'copy' ? <Check size={13} /> : <Copy size={13} />}
        {t('복사')}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={isDisabled}
        onClick={handleCsv}
        title={t('현재 표시된 표를 CSV (.csv, UTF-8) 파일로 내려받습니다')}
      >
        {feedback?.kind === 'csv' ? <Check size={13} /> : <Download size={13} />}
        CSV
      </Button>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={isDisabled}
        onClick={handleXlsx}
        title={t('현재 표시된 표를 Excel (.xlsx) 파일로 내려받습니다')}
      >
        {feedback?.kind === 'xlsx' ? <Check size={13} /> : <FileSpreadsheet size={13} />}
        Excel
      </Button>
      <Toast tone={feedback?.kind === 'error' ? 'error' : 'status'} message={feedback?.message} onDismiss={() => setFeedback(null)} />
    </div>
  )
}
