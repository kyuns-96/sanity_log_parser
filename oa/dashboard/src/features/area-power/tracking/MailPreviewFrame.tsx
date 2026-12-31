import { useState } from 'react'
import { Code2, Copy, FileText, Mail } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { copyTextToClipboard } from '@/lib/clipboard'
import { Button } from '../components/workspace'
import { useTranslation } from 'react-i18next'

interface MailPreviewFrameProps {
  title: string
  subject?: string | null
  textBody: string
  htmlBody?: string | null
  defaultHeight?: number
}

export function MailPreviewFrame({
  title,
  subject,
  textBody,
  htmlBody,
  defaultHeight = 560,
}: MailPreviewFrameProps) {
  const { t } = useTranslation()
  const hasHtml = Boolean(htmlBody && htmlBody.trim())
  const [view, setView] = useState<'html' | 'text'>(hasHtml ? 'html' : 'text')
  const [copiedMode, setCopiedMode] = useState<'text' | 'html' | null>(null)
  const activeView = view === 'html' && hasHtml ? 'html' : 'text'

  function copyContent(mode: 'text' | 'html') {
    const payload = mode === 'html' && htmlBody
      ? htmlBody
      : (subject ? `${subject}\n\n${textBody}` : textBody)
    void copyTextToClipboard(payload).then(ok => {
      if (!ok) return
      setCopiedMode(mode)
      window.setTimeout(() => setCopiedMode(null), 1800)
    })
  }

  return (
    <div className="mail-preview-frame">
      <div className="mail-preview-bar">
        {hasHtml ? (
          <div className="view-switch" role="group" aria-label={t('메일 미리보기 형식')}>
            <button type="button" aria-pressed={activeView === 'html'} onClick={() => setView('html')}>
              <Mail size={12} aria-hidden="true" /> {t('HTML 메일')}
            </button>
            <button type="button" aria-pressed={activeView === 'text'} onClick={() => setView('text')}>
              <FileText size={12} aria-hidden="true" /> {t('텍스트 원문')}
            </button>
          </div>
        ) : (
          <small className="muted">{t('텍스트 원문')}</small>
        )}
        <div className="mail-preview-actions">
          <Button variant="outline" size="xs" onClick={() => copyContent('text')}>
            <Copy size={12} /><StableLabel reserve={t('텍스트 복사')}>{copiedMode === 'text' ? t('복사됨') : t('텍스트 복사')}</StableLabel>
          </Button>
          {hasHtml && (
            <Button variant="outline" size="xs" onClick={() => copyContent('html')}>
              <Code2 size={12} /><StableLabel reserve={t('HTML 복사됨')}>{copiedMode === 'html' ? t('HTML 복사됨') : t('HTML 복사')}</StableLabel>
            </Button>
          )}
        </div>
      </div>

      {activeView === 'html' && htmlBody ? (
        <iframe
          className="mail-preview-iframe"
          title={title}
          sandbox=""
          srcDoc={htmlBody}
          style={{ height: defaultHeight }}
        />
      ) : (
        <pre className="report-mail-body">{textBody}</pre>
      )}
    </div>
  )
}
