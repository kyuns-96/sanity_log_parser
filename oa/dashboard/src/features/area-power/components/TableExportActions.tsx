import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Download, FileSpreadsheet } from 'lucide-react'
import { Button } from './workspace'
import {
  copyTableToClipboard,
  downloadTableCsv,
  downloadTableXlsx,
  type ExportTable,
} from '../tableExport'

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
  ariaLabel = '표 복사 및 내보내기',
}: TableExportActionsProps) {
  const [feedback, setFeedback] = useState<{ kind: FeedbackKind; message: string } | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => { clearTimeout(timerRef.current) }, [])

  const flash = (kind: FeedbackKind, message: string, durationMs = 2200) => {
    setFeedback({ kind, message })
    clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setFeedback(null), durationMs)
  }

  const handleCopy = async () => {
    const table = buildCopyTable()
    if (!table.rows.length) return
    const ok = await copyTableToClipboard(table)
    if (ok) {
      flash('copy', `복사됨 (${table.rows.length.toLocaleString()}행)`)
    } else {
      flash('error', '클립보드 복사 실패 · CSV/Excel 내려받기를 이용하세요.', 3600)
    }
  }

  const handleCsv = () => {
    const table = (buildExportTable || buildCopyTable)()
    if (!table.rows.length) return
    downloadTableCsv(table)
    flash('csv', `CSV (${table.rows.length.toLocaleString()}행)`)
  }

  const handleXlsx = () => {
    const table = (buildExportTable || buildCopyTable)()
    if (!table.rows.length) return
    downloadTableXlsx(table)
    flash('xlsx', `Excel (${table.rows.length.toLocaleString()}행)`)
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
        title="현재 표시된 표를 클립보드에 복사합니다 (Excel · 메일 · Confluence 붙여넣기)"
      >
        {feedback?.kind === 'copy' ? <Check size={13} /> : <Copy size={13} />}
        {feedback?.kind === 'copy' ? feedback.message : '복사'}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={isDisabled}
        onClick={handleCsv}
        title="현재 표시된 표를 CSV (.csv, UTF-8) 파일로 내려받습니다"
      >
        {feedback?.kind === 'csv' ? <Check size={13} /> : <Download size={13} />}
        {feedback?.kind === 'csv' ? feedback.message : 'CSV'}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={isDisabled}
        onClick={handleXlsx}
        title="현재 표시된 표를 Excel (.xlsx) 파일로 내려받습니다"
      >
        {feedback?.kind === 'xlsx' ? <Check size={13} /> : <FileSpreadsheet size={13} />}
        {feedback?.kind === 'xlsx' ? feedback.message : 'Excel'}
      </Button>
      {feedback?.kind === 'error' && (
        <span className="table-export-error" role="alert">{feedback.message}</span>
      )}
    </div>
  )
}
